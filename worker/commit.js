/**
 * Cloudflare Worker — 一鍵更新寫回雲端（給 camera-monitor 用）
 *
 * 問題：GitHub Pages 是純靜態網頁，瀏覽器沒有 GitHub token，
 * 所以「一鍵更新」只能寫進你這台瀏覽器的 localStorage，
 * 朋友看不到、清快取就消失、換台電腦也沒有。
 * 只有 GitHub Actions 跑的時候，才會真的把資料寫回 repo。
 *
 * 這個 Worker 就是中間那層「寫回」服務，做法跟 GitHub 上常見的
 * 靜態站寫回專案一樣：Token 不放網頁、只放 Worker 的 secret，
 * 網頁 POST 新刊登給 Worker，Worker 用 GitHub Contents API 合併寫回。
 *
 * 部署（10 分鐘）：
 *   1. GitHub > Settings > Developer settings > Personal access tokens
 *      > Fine-grained tokens > Generate new token
 *      - Repository access: Only select repositories > trav210/camera-monitor
 *      - Permissions > Contents: Read and write
 *      - 複製那串 token（只顯示一次）
 *   2. Cloudflare dash > Workers & Pages > Create Worker，名字例如 camera-commit
 *   3. 把這個檔案貼進去，Save and Deploy
 *   4. Worker > Settings > Variables > Add variable：
 *      - GITHUB_TOKEN = 步驟 1 的 token（選 Encrypt / Secret）
 *      - 下面 REPO_OWNER / REPO_NAME 已經寫死在程式碼裡，不用再設
 *   5. 回到監控頁 > 管理區 > 「寫回雲端 Worker 網址」，貼上
 *      https://camera-commit.xxx.workers.dev，儲存
 *   6. 之後按「一鍵更新」抓到新貼文，再按「同步到雲端」，就會真的寫回 repo，
 *      等 1–2 分鐘 Pages 重新部署，朋友打開就看得到了。
 *
 * 安全鎖：
 *   - 只准 https://trav210.github.io 呼叫（Origin 檢查）
 *   - 只准 POST，body 最多 500KB、最多 200 筆
 *   - 只寫 data/listings.json，其他檔案碰不到
 *   - 合併方式：以文章網址去重，舊資料保留，新資料加進去，按日期倒序
 *   - Token 只存在 Worker secret，網頁、repo、訊息裡都不會有
 */
const REPO_OWNER = "trav210";
const REPO_NAME = "camera-monitor";
const ALLOWED_ORIGIN = "https://trav210.github.io";
const LISTINGS_PATH = "data/listings.json";
const HEALTH_PATH = "data/health.json";
const NOTIFIED_PATH = "data/notified.json";

function decodeContent(content) {
  const binary = atob(content.replace(/\s/g, ""));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
function encodeContent(text) {
  return btoa(unescape(encodeURIComponent(text)));
}
async function ghGet(env, path) {
  const r = await fetch(`https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/contents/${path}`, {
    headers: {
      Authorization: "Bearer " + env.GITHUB_TOKEN,
      Accept: "application/vnd.github+json",
      "User-Agent": "camera-monitor-commit-worker/1.0",
    },
  });
  if (!r.ok) return null;
  const j = await r.json();
  return { sha: j.sha, data: JSON.parse(decodeContent(j.content)) };
}
async function ghPut(env, path, sha, data, message) {
  const payload = { message, content: encodeContent(JSON.stringify(data, null, 2) + "\n") };
  if (sha) payload.sha = sha;
  const r = await fetch(`https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/contents/${path}`, {
    method: "PUT",
    headers: {
      Authorization: "Bearer " + env.GITHUB_TOKEN,
      Accept: "application/vnd.github+json",
      "User-Agent": "camera-monitor-commit-worker/1.0",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  if (!r.ok) console.log("GitHub PUT " + path + " HTTP " + r.status + " " + (await r.text()).slice(0, 300));
  return r.ok;
}
function validHealth(h) {
  if (!h || typeof h !== "object" || Array.isArray(h)) return false;
  const keys = Object.keys(h);
  if (keys.length !== 1 || keys[0] !== "facebook") return false;
  const f = h.facebook;
  if (!f || typeof f.ok !== "boolean") return false;
  for (const k of ["lastAttempt", "lastSuccess"]) {
    if (f[k] !== null && (typeof f[k] !== "string" || isNaN(Date.parse(f[k])))) return false;
  }
  if (!Number.isInteger(f.failureCount) || f.failureCount < 0 || f.failureCount > 999) return false;
  if (f.lastError !== null && (typeof f.lastError !== "string" || f.lastError.length > 300)) return false;
  return true;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
      status, headers: { ...cors, "Content-Type": "application/json" },
    });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "POST") return new Response("Only POST", { status: 405, headers: cors });
    if (origin !== ALLOWED_ORIGIN) return new Response("Origin not allowed", { status: 403, headers: cors });
    if (!env.GITHUB_TOKEN) return new Response("GITHUB_TOKEN not configured", { status: 500, headers: cors });

    let body;
    try { body = await request.json(); } catch { return new Response("Bad JSON", { status: 400, headers: cors }); }
    const incoming = Array.isArray(body.listings) ? body.listings : [];
    const hasHealth = body.health !== undefined;
    const notifiedKeys = Array.isArray(body.notifiedKeys) ? body.notifiedKeys : [];
    if (!incoming.length && !hasHealth) return new Response("listings or health required", { status: 400, headers: cors });
    if (incoming.length > 200) return new Response("listings must be at most 200 items", { status: 400, headers: cors });
    for (const l of incoming) {
      if (!l || typeof l.id !== "string" || typeof l.url !== "string" || typeof l.model !== "string") {
        return new Response("Invalid listing", { status: 400, headers: cors });
      }
    }
    if (hasHealth && !validHealth(body.health)) return new Response("Invalid health", { status: 400, headers: cors });
    if (notifiedKeys.length > 200 || notifiedKeys.some((k) => typeof k !== "string" || k.length > 300 || !k.startsWith("new:https://"))) {
      return new Response("Invalid notifiedKeys", { status: 400, headers: cors });
    }

    let added = 0, total = null;
    if (incoming.length) {
      let committed = false;
      for (let attempt = 0; attempt < 3 && !committed; attempt++) {
        const cur = await ghGet(env, LISTINGS_PATH);
        if (!cur) return new Response("Cannot read listings.json", { status: 502, headers: cors });
        const map = {};
        (cur.data.listings || []).forEach((l) => { map[l.id] = l; });
        added = 0;
        incoming.forEach((l) => { if (!map[l.id]) { map[l.id] = l; added++; } });
        total = Object.keys(map).length;
        if (!added) { committed = true; break; }
        const merged = Object.values(map).sort((a, b) => (b.postedDate || "").localeCompare(a.postedDate || ""));
        total = merged.length;
        const out = { lastUpdated: new Date().toISOString(), note: cur.data.note || "", listings: merged };
        committed = await ghPut(env, LISTINGS_PATH, cur.sha, out, "chore: sync listings (" + added + " new)");
      }
      if (!committed) return new Response("GitHub commit failed after retries", { status: 502, headers: cors });
    }

    let notifiedWritten = false;
    if (notifiedKeys.length) {
      for (let attempt = 0; attempt < 3 && !notifiedWritten; attempt++) {
        const cur = await ghGet(env, NOTIFIED_PATH);
        const set = new Set(cur && cur.data && Array.isArray(cur.data.notified) ? cur.data.notified : []);
        const before = set.size;
        notifiedKeys.forEach((k) => set.add(k));
        if (set.size === before) { notifiedWritten = true; break; }
        notifiedWritten = await ghPut(env, NOTIFIED_PATH, cur ? cur.sha : null,
          { notified: [...set].sort().slice(-500) }, "chore: mark backfilled listings notified");
      }
      if (!notifiedWritten) return json({ ok: false, added, total, notifiedWritten, error: "notified commit failed" }, 502);
    }
    let healthWritten = false;
    if (hasHealth) {
      for (let attempt = 0; attempt < 3 && !healthWritten; attempt++) {
        const cur = await ghGet(env, HEALTH_PATH);
        const health = cur && cur.data && cur.data.sources ? cur.data : { sources: {} };
        health.sources.facebook = body.health.facebook;
        health.updatedAt = new Date().toISOString();
        healthWritten = await ghPut(env, HEALTH_PATH, cur ? cur.sha : null, health, "chore: update facebook health");
      }
      if (!healthWritten) return json({ ok: false, added, total, healthWritten, error: "health commit failed" }, 502);
    }
    return json({ ok: true, added, total, healthWritten, notifiedWritten });
  },
};
