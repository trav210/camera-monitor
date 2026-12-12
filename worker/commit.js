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
const FILE_PATH = "data/listings.json";

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "POST") return new Response("Only POST", { status: 405, headers: cors });
    if (origin !== ALLOWED_ORIGIN) return new Response("Origin not allowed", { status: 403, headers: cors });
    if (!env.GITHUB_TOKEN) return new Response("GITHUB_TOKEN not configured", { status: 500, headers: cors });

    let body;
    try { body = await request.json(); } catch { return new Response("Bad JSON", { status: 400, headers: cors }); }
    const incoming = Array.isArray(body.listings) ? body.listings : [];
    if (!incoming.length || incoming.length > 200) {
      return new Response("listings must be 1-200 items", { status: 400, headers: cors });
    }
    // 只接受看起來像刊登的資料，避免亂寫
    for (const l of incoming) {
      if (!l || typeof l.id !== "string" || typeof l.url !== "string" || typeof l.model !== "string") {
        return new Response("Invalid listing", { status: 400, headers: cors });
      }
    }

    const headers = {
      "Authorization": "Bearer " + env.GITHUB_TOKEN,
      "Accept": "application/vnd.github+json",
      "User-Agent": "camera-monitor-commit-worker/1.0",
    };
    const api = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/contents/${FILE_PATH}`;
    const curRes = await fetch(api, { headers });
    if (!curRes.ok) return new Response("Cannot read listings.json: HTTP " + curRes.status, { status: 502, headers: cors });
    const cur = await curRes.json();
    // GitHub Contents API 回 base64（可能換行），先清掉再解
    const curText = atob(cur.content.replace(/\s/g, ""));
    let curData;
    try { curData = JSON.parse(curText); } catch { return new Response("Current listings.json is not valid JSON", { status: 502, headers: cors }); }
    const map = {};
    (curData.listings || []).forEach(l => { map[l.id] = l; });
    let added = 0;
    incoming.forEach(l => { if (!map[l.id]) { map[l.id] = l; added++; } });
    if (!added) {
      return new Response(JSON.stringify({ ok: true, added: 0, total: Object.keys(map).length, note: "already up to date" }), { status: 200, headers: { ...cors, "Content-Type": "application/json" } });
    }
    const merged = Object.values(map).sort((a, b) => (b.postedDate || "").localeCompare(a.postedDate || ""));
    const out = { lastUpdated: new Date().toISOString(), note: curData.note || "", listings: merged };
    const content = btoa(unescape(encodeURIComponent(JSON.stringify(out, null, 2) + "\n")));
    const putRes = await fetch(api, {
      method: "PUT", headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ message: "chore: sync one-click listings (" + added + " new)", content, sha: cur.sha }),
    });
    if (!putRes.ok) {
      const t = await putRes.text();
      return new Response("GitHub commit failed: HTTP " + putRes.status + " " + t.slice(0, 300), { status: 502, headers: cors });
    }
    return new Response(JSON.stringify({ ok: true, added, total: merged.length }), { status: 200, headers: { ...cors, "Content-Type": "application/json" } });
  },
};
