/**
 * Cloudflare Worker — 每 30 分鐘檢查一次，取代每天一次的 Actions 推播
 *
 * 為什麼需要它：PTT / DCView 沒有「有新貼文就主動推」的功能，只能一直去問。
 * GitHub Actions 每天 09:30 才跑一次，好價貼文常常等不到你就被買走了。
 * 這個 Worker 用 Cloudflare 的 Cron Trigger 每 30 分鐘跑一次：
 *   抓 PTT DC_SALE + DCView → 合併去重 → 好價/降價就發 Telegram → 寫回 repo
 * 一次跑完通常 5–20 秒，不用等 Actions 開 runner，免費額度每天 10 萬次、
 * 每 30 分鐘一次一天才 48 次，遠遠用不完。
 *
 * 跟 Actions 的分工（兩個都留著，互為備份）：
 *   - Worker（每 30 分鐘）：抓新貼文、發 Telegram、寫回 listings.json + notified.json
 *   - Actions（每天 09:30）：完整同步一次，順便更新 stats.json、price-history.json、
 *     sync-log.json。Telegram 不會重複發，因為去重紀錄 notified.json 是共用的，
 *     Worker 發過的，Actions 讀到就跳過。
 *
 * 部署（15 分鐘）：
 *   1. GitHub > Settings > Developer settings > Personal access tokens
 *      > Fine-grained tokens > Generate new token
 *      - Repository access: Only select repositories > trav210/camera-monitor
 *      - Permissions > Contents: Read and write
 *      - 複製 token（只顯示一次）。如果只想先測試抓取、不寫回，可以先不設，
 *        Worker 會只抓不寫、只印日誌。
 *   2. Cloudflare dash > Workers & Pages > Create Worker，名字例如 camera-monitor
 *   3. 把這個檔案整份貼進去，Save and Deploy
 *   4. Worker > Settings > Variables > Add variable（選 Encrypt / Secret）：
 *      - GITHUB_TOKEN       = 步驟 1 的 token（寫回 repo 用）
 *      - TELEGRAM_BOT_TOKEN = 你的 Telegram Bot token（推播用，設定方式見 README）
 *      - TELEGRAM_CHAT_ID   = 你的 Telegram chat id
 *   5. Worker > Settings > Triggers > Cron Triggers > Add trigger：
 *      - 表達式填  每 30 分鐘  （每 30 分鐘）
 *   6. 測試：開 Worker 網址 https://camera-monitor.xxx.workers.dev/?test=1
 *      跑一次看看，會回傳 {added, alertsSent, total}；去 Worker > Logs 看詳細日誌，
 *      有新好價的話 Telegram 就會收到。
 *   7. 也可以用 wrangler：把同目錄的 wrangler.toml 一起放進專案，
 *      `npx wrangler deploy`，cron 會自動帶上去。
 *
 * 注意（老實說的限制）：
 *   - PTT 有時會擋 Cloudflare 的 IP（回 403），那次 PTT 就抓不到，只剩 DCView；
 *     下一次排程會再試，Actions 每天那次是另一個 IP，仍是備份。
 *   - 不建議改成 5 分鐘一次：PTT / DCView 會把一直來問的 IP 擋掉，
 *     30 分鐘是速度跟被擋風險的平衡點。
 *   - Token 到期要換：Fine-grained Token 最多一年，到期寫回跟推播會失敗，
 *     到時換一組、更新 Secret 就好。
 */
const REPO_OWNER = "trav210";
const REPO_NAME = "camera-monitor";
const RAW_BASE = `https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/main`;
const TARGETS = { A73: 22000, A7C: 28000, A7R3: 30000 };
const KEYWORDS = { A73: ["A73", "A7M3"], A7C: ["A7C"], A7R3: ["A7R3", "A7RM3"] };
const UA = "Mozilla/5.0 (compatible; standalone-camera-monitor/1.0)";

function taipeiTodayStr() {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const g = (t) => parts.find((p) => p.type === t).value;
  return `${g("year")}-${g("month")}-${g("day")}`;
}
function addDaysStr(isoStr, n) {
  // Parse as UTC midnight so adding days never shifts the calendar date.
  const x = new Date(isoStr + "T00:00:00Z");
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
}
function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

async function fetchText(url, headers = {}) {
  try {
    const r = await fetch(url, { headers: { "User-Agent": UA, ...headers }, signal: AbortSignal.timeout(25000) });
    if (!r.ok) { console.log("fetch HTTP " + r.status + ": " + url); return null; }
    return await r.text();
  } catch (e) {
    console.log("fetch failed: " + url + " — " + (e && e.message));
    return null;
  }
}
function stripTags(s) { return s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(); }
function unescapeHtml(s) { return s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, " "); }

function pttDateToIso(mmdd, todayStr) {
  const m = mmdd.match(/(\d{1,2})\/(\d{1,2})/);
  if (!m) return null;
  const year = +todayStr.slice(0, 4);
  const mm = String(+m[1]).padStart(2, "0"), dd = String(+m[2]).padStart(2, "0");
  let cand = `${year}-${mm}-${dd}`;
  if (cand > todayStr) cand = `${year - 1}-${mm}-${dd}`;
  return cand;
}
function isWantedPost(title) {
  return /^\s*[\[【]?\s*徵/.test(title) || title.slice(0, 8).includes("誠徵");
}
function modelForTitle(title) {
  if (isWantedPost(title)) return null;
  for (const model of ["A7R3", "A7C", "A73"]) {
    if (dcviewKeepModel(title, model)) return model;
  }
  return null;
}
function extractPrice(body) {
  const text = unescapeHtml(stripTags(body));
  for (const pat of [/希望價格[^0-9]{0,5}([\d,]{4,6})/, /希望售價[^0-9]{0,5}([\d,]{4,6})/, /售價[^0-9]{0,5}([\d,]{4,6})/, /價格[^0-9]{0,5}([\d,]{4,6})/]) {
    const m = text.match(pat);
    if (m) { const v = parseInt(m[1].replace(/,/g, ""), 10); if (v >= 1000 && v <= 500000) return v; }
  }
  return null;
}
function extractPttTime(body) {
  const text = unescapeHtml(stripTags(body));
  const m = text.match(/時間\s*(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})/);
  if (!m) return null;
  const months = { Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06", Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12" };
  return `${m[6]}-${months[m[1]]}-${m[2].padStart(2, "0")}T${m[3]}:${m[4]}:${m[5]}+08:00`;
}
function postedTimeText(l) {
  if (l.postedAt) {
    const m = String(l.postedAt).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
    if (m) return `\n🕐 刊登 ${m[2]}/${m[3]} ${m[4]}:${m[5]}`;
  }
  return l.postedDate ? `\n🕐 刊登 ${l.postedDate}` : "";
}
function extractShutter(body) {
  const text = unescapeHtml(stripTags(body));
  const m = text.match(/快門[數：:\s]*([\d,]{2,7})/);
  return m ? parseInt(m[1].replace(/,/g, ""), 10) : null;
}

async function scanPTT(cutoffIso, today) {
  const found = {};
  let fetchOk = false;
  let url = "https://www.ptt.cc/bbs/DC_SALE/index.html";
  for (let page = 0; page < 3; page++) {
    const html = await fetchText(url, { Cookie: "over18=1" });
    if (!html) break;
    fetchOk = true;
    const re = /<div class="title">\s*<a href="([^"]+)">\s*(.*?)\s*<\/a>/gs;
    let m, oldest = null, anyInWindow = false;
    while ((m = re.exec(html)) !== null) {
      const href = m[1], title = unescapeHtml(stripTags(m[2]));
      const tail = html.slice(m.index + m[0].length, m.index + m[0].length + 800);
      const d = tail.match(/<div class="date">\s*(\d{1,2}\/\d{1,2})\s*<\/div>/);
      const posted = d ? pttDateToIso(d[1], today) : null;
      if (posted && (!oldest || posted < oldest)) oldest = posted;
      const model = modelForTitle(title);
      if (!model || !posted || posted < cutoffIso) continue;
      anyInWindow = true;
      const full = "https://www.ptt.cc" + href;
      if (found[full]) continue;
      found[full] = { id: full, model, title, price: null, postedDate: posted, source: "ptt", url: full, status: /已售出|已售/.test(title) ? "sold" : "for_sale", shutter: null, location: "", notes: "由 Worker 定時檢查抓取；價格／快門以原文為準。" };
    }
    const prev = html.match(/<a class="btn wide" href="(\/bbs\/[^"]+\/index\d*\.html)">[^<]*上頁/);
    if (!prev) break;
    if (oldest && oldest < cutoffIso && !anyInWindow) break;
    if (oldest && oldest < cutoffIso) break;
    url = "https://www.ptt.cc" + prev[1];
  }
  // 內文補價：只抓最新 8 篇新的（Worker 單次執行時間有限）
  const fresh = Object.values(found).sort((a, b) => b.postedDate.localeCompare(a.postedDate)).slice(0, 8);
  await Promise.all(fresh.map(async (l) => {
    const body = await fetchText(l.url, { Cookie: "over18=1" });
    if (!body) return;
    const p = extractPrice(body);
    if (p !== null) l.price = p;
    const sh = extractShutter(body);
    if (sh !== null) l.shutter = sh;
    const pt = extractPttTime(body);
    if (pt) l.postedAt = pt;
  }));
  console.log("PTT scan: " + Object.keys(found).length + " in window, ok=" + fetchOk);
  return { list: Object.values(found), ok: fetchOk };
}

function dcviewKeepModel(title, model) {
  if (model === "A73") {
    if (/A7S3|A7R3|A7R4|A7R5|\bA74\b|A7IV|A7C|A7R\b|A7S\b/i.test(title)) return false;
    return /A73|A7M3|A7III|A7 III|ILCE-7M3/i.test(title);
  }
  if (model === "A7C") {
    if (/A7C\s*2|A7CII|A7C\s*II|A7CR|A7C\s*R|ILCE-7CR/i.test(title)) return false;
    return /A7C|ILCE-7C/i.test(title);
  }
  if (model === "A7R3") {
    if (/A7R4|A7R5|A7RIV|A7RV/i.test(title)) return false;
    return /A7R3|A7RM3|A7RIII|A7R III|ILCE-7RM3/i.test(title);
  }
  return false;
}
function dcviewShutter(title) {
  const m = title.match(/快門[^\d]{0,4}(\d[\d,]*)([xX]{1,4})?/);
  if (!m) return [null, null];
  const raw = m[1].replace(/,/g, "");
  if (m[2]) {
    const approx = parseInt(raw, 10) * Math.pow(10, m[2].length);
    return [null, approx >= 10000 && approx % 10000 === 0 ? "快門約 " + approx / 10000 + "萬" : "快門約 " + approx.toLocaleString()];
  }
  return [parseInt(raw, 10), null];
}
async function scanDCView(cutoffIso) {
  const found = {};
  let fetchOk = false;
  const pageJobs = [];
  for (const model of ["A73", "A7C", "A7R3"]) {
    for (const page of [1, 2]) pageJobs.push({ model, page });
  }
  const pageResults = await Promise.all(pageJobs.map(async ({ model, page }) => {
    const url = `http://market.dcview.com/?keyword=${model}&page=${page}`;
    return { model, html: await fetchText(url) };
  }));
  for (const { model, html } of pageResults) {
      if (!html) continue;
      fetchOk = true;
      const seen = new Set();
      const re = /market\.dcview\.com\/post\/(\d+)/g;
      let m;
      while ((m = re.exec(html)) !== null) {
        const pid = m[1];
        if (seen.has(pid)) continue;
        seen.add(pid);
        const seg = html.slice(m.index, m.index + 2000);
        const text = unescapeHtml(stripTags(seg));
        const badge = (text.match(/\b(售|徵|成交|已成交)\b/) || [])[1] || "";
        const tm = seg.match(/<span class="h5">(.*?)<\/span>/s);
        const title = tm ? unescapeHtml(stripTags(tm[1])) : "";
        const pm = text.match(/([\d,]{2,})\s*元/);
        const price = pm ? parseInt(pm[1].replace(/,/g, ""), 10) : null;
        const dm = text.match(/(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?/);
        const date = dm ? dm[1] : null;
        if (badge === "徵" || title.replace(/^【\[ ]+/, "").startsWith("徵") || title.slice(0, 6).includes("誠徵")) continue;
        if (!date || date < cutoffIso) continue;
        if (!dcviewKeepModel(title, model)) continue;
        const full = "http://market.dcview.com/post/" + pid;
        if (found[full]) continue;
        const [shutter, shNote] = dcviewShutter(title);
        const notes = [];
        if (shNote) notes.push(shNote);
        if (/kit|鏡組|鏡頭|28-60|24-70|28-75|17-28|70-180|\+ ?\d{2}-\d{2}/i.test(title)) notes.push("Kit/合售價（價格為刊登所列合售價）");
        const lm = title.match(/\[([^\]]+)\]/);
        found[full] = { id: full, model, title, price, postedDate: date, postedAt: dm[2] ? `${date}T${dm[2]}:00+08:00` : null, source: "dcview", url: full, status: badge === "成交" || badge === "已成交" ? "sold" : "for_sale", shutter, location: lm ? lm[1] : "", notes: notes.join("；") };
      }
  }
  console.log("DCView scan: " + Object.keys(found).length + " in window, ok=" + fetchOk);
  return { list: Object.values(found), ok: fetchOk };
}

async function ghGet(env, path) {
  const r = await fetch(`https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/contents/${path}`, {
    headers: { Authorization: "Bearer " + env.GITHUB_TOKEN, Accept: "application/vnd.github+json", "User-Agent": "camera-monitor-worker/1.0" },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) { console.log("GitHub GET " + path + " HTTP " + r.status); return null; }
  const j = await r.json();
  const text = atob(j.content.replace(/\s/g, ""));
  return { sha: j.sha, data: JSON.parse(new TextDecoder().decode(Uint8Array.from(text, (c) => c.charCodeAt(0)))) };
}
async function ghPut(env, path, sha, data, message) {
  const content = btoa(unescape(encodeURIComponent(JSON.stringify(data, null, 2) + "\n")));
  const r = await fetch(`https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/contents/${path}`, {
    method: "PUT",
    headers: { Authorization: "Bearer " + env.GITHUB_TOKEN, Accept: "application/vnd.github+json", "User-Agent": "camera-monitor-worker/1.0", "Content-Type": "application/json" },
    body: JSON.stringify(sha ? { message, content, sha } : { message, content }),
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) console.log("GitHub PUT " + path + " HTTP " + r.status + " " + (await r.text()).slice(0, 300));
  return r.ok;
}
async function sendTelegram(env, text) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, disable_web_page_preview: true }),
    signal: AbortSignal.timeout(15000),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) console.log("Telegram send failed: " + JSON.stringify(j).slice(0, 300));
  return !!j.ok;
}


async function updateHealth(env, results) {
  if (!env.GITHUB_TOKEN) return { written: false };
  const nowIso = new Date().toISOString();
  const cur = await ghGet(env, "data/health.json");
  const health = cur && cur.data && cur.data.sources ? cur.data : { sources: {} };
  const prevUpdated = health.updatedAt ? Date.parse(health.updatedAt) : 0;
  let statusChanged = !cur;
  const alerts = [];
  for (const [key, label] of [["ptt", "PTT"], ["dcview", "DCView"]]) {
    const prev = health.sources[key] || { ok: null, lastAttempt: null, lastSuccess: null, failureCount: 0, lastError: null };
    const ok = !!results[key];
    const prevFailures = prev.failureCount || 0;
    const next = {
      ok,
      lastAttempt: nowIso,
      lastSuccess: ok ? nowIso : prev.lastSuccess,
      failureCount: ok ? 0 : prevFailures + 1,
      lastError: ok ? null : "fetch failed",
    };
    if (prev.ok !== ok) statusChanged = true;
    if (!ok && next.failureCount === 3) alerts.push(`⚠️ 相機監控：${label} 已連續 3 次抓取失敗（約 1.5 小時），其他來源照常。`);
    if (ok && prevFailures >= 3) alerts.push(`✅ 相機監控：${label} 已恢復抓取。`);
    health.sources[key] = next;
  }
  // Write health on every 30-minute scan so the page timestamp always
  // matches the latest scan (Pei's choice, 2026-12-12).
  const due = true;
  let written = false;
  if (due) {
    health.updatedAt = nowIso;
    written = await ghPut(env, "data/health.json", cur ? cur.sha : null, health, "chore: update source health");
    if (!written) {
      const fresh = await ghGet(env, "data/health.json");
      if (fresh) {
        const merged = fresh.data && fresh.data.sources ? fresh.data : { sources: {} };
        merged.sources.ptt = health.sources.ptt;
        merged.sources.dcview = health.sources.dcview;
        merged.updatedAt = nowIso;
        written = await ghPut(env, "data/health.json", fresh.sha, merged, "chore: update source health");
      }
    }
  }
  if (alerts.length && env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    for (const text of alerts) await sendTelegram(env, text);
  }
  return { written, pttOk: !!results.ptt, dcviewOk: !!results.dcview };
}

async function runCheck(env) {
  const todayStr = taipeiTodayStr();
  const cutoff = addDaysStr(todayStr, -7);
  const alertCutoff = addDaysStr(todayStr, -2);
  console.log("Worker check: today " + todayStr + ", cutoff " + cutoff);

  // 讀雲端現況（沒 Token 就只抓不寫，方便先測試抓取）
  let cur = null, notifiedCur = null;
  if (env.GITHUB_TOKEN) {
    cur = await ghGet(env, "data/listings.json");
    notifiedCur = await ghGet(env, "data/notified.json");
  } else {
    console.log("No GITHUB_TOKEN: dry scan only, no commit");
    const raw = await fetchText(RAW_BASE + "/data/listings.json");
    cur = raw ? { sha: null, data: JSON.parse(raw) } : { sha: null, data: { listings: [] } };
    const rawN = await fetchText(RAW_BASE + "/data/notified.json");
    notifiedCur = rawN ? { sha: null, data: JSON.parse(rawN) } : { sha: null, data: { notified: [] } };
  }
  const existing = {};
  (cur.data.listings || []).forEach((l) => { existing[l.id] = l; });
  const seenNotified = new Set((notifiedCur.data.notified || []));

  const [pttScan, dcviewScan] = await Promise.all([scanPTT(cutoff, todayStr), scanDCView(cutoff)]);
  const health = await updateHealth(env, { ptt: pttScan.ok, dcview: dcviewScan.ok });
  const found = [...pttScan.list, ...dcviewScan.list];
  let added = 0, updated = 0;
  const priceDrops = [];
  for (const cand of found) {
    const old = existing[cand.id];
    if (!old) { existing[cand.id] = cand; added++; continue; }
    if (typeof old.price === "number" && typeof cand.price === "number" && cand.price < old.price) {
      const from = old.price;
      old.price = cand.price;
      old.priceDrop = { from, to: cand.price, at: todayStr };
      old.notes = "降價 " + from.toLocaleString() + " → " + cand.price.toLocaleString() + (old.notes ? "；" + old.notes : "");
      priceDrops.push({ id: cand.id, model: cand.model, from, to: cand.price, url: cand.url });
      updated++;
    }
    for (const k of ["price", "shutter", "postedAt"]) {
      if (cand[k] != null && (old[k] == null || old[k] === "")) { old[k] = cand[k]; updated++; }
    }
    if (cand.status === "sold" && old.status !== "sold") { old.status = "sold"; updated++; }
  }
  const merged = Object.values(existing).sort((a, b) => (b.postedAt || b.postedDate || "").localeCompare(a.postedAt || a.postedDate || ""));

  // 好價 / 降價推播（最近 2 天、未售出、同一台同一價只推一次）
  const alerts = [];
  for (const l of merged) {
    if (l.status === "sold") continue;
    // 降價不論刊登日期都推；新刊登只推最近 2 天，避免舊資料一次湧入
    if (l.priceDrop && typeof l.priceDrop.to === "number") {
      const key = "drop:" + l.id + ":" + l.priceDrop.to;
      if (!seenNotified.has(key)) alerts.push([key, "drop", `🔻 降價 ${l.model} ${l.title}：${l.priceDrop.from.toLocaleString()} → ${l.priceDrop.to.toLocaleString()} 元${postedTimeText(l)}\n${l.url}`]);
      continue;
    }
    if ((l.postedDate || "") < alertCutoff) continue;
    // 不論價格：最近 2 天的新刊登都推一次（已用舊好價規則推過的不重推）
    const key = "new:" + l.id;
    const goodKey = typeof l.price === "number" ? "good:" + l.id + ":" + l.price : null;
    if (!seenNotified.has(key) && !(goodKey && seenNotified.has(goodKey))) {
      const target = TARGETS[l.model];
      const priceText = typeof l.price === "number" ? l.price.toLocaleString() + " 元" : "價格未標";
      const tag = target && typeof l.price === "number" && l.price <= target ? "💰 好價" : "🆕 新刊登";
      alerts.push([key, "new", `${tag} ${l.model} ${l.title}：${priceText}${postedTimeText(l)}\n${l.url}`]);
    }
  }
  let alertsSent = 0;
  if (alerts.length && env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    // 每則訊息最多 5 筆避免太長，但同一次檢查內分批全部送完，不等下一輪
    for (let i = 0; i < alerts.length; i += 5) {
      const batch = alerts.slice(i, i + 5);
      const kinds = new Set(batch.map(([, kind]) => kind));
      const header = kinds.size > 1 ? "📷 二手相機新刊登與降價" : kinds.has("drop") ? "📷 二手相機降價" : "📷 二手相機新刊登";
      const lines = [header + "（" + todayStr + "）"];
      for (const [, , line] of batch) { lines.push(""); lines.push(line); }
      const text = lines.join("\n").slice(0, 4000);
      if (await sendTelegram(env, text)) {
        alertsSent += batch.length;
        batch.forEach(([k]) => seenNotified.add(k));
      } else {
        break;
      }
    }
  } else if (alerts.length) {
    console.log("Alerts found but Telegram not configured: " + alerts.length);
  }

  // 寫回（有變動才 commit，沒變動不寫，避免空 commit）
  // 與 Actions 同時寫回會 sha 衝突：失敗時重讀最新版、合併後重試，避免遺失或重複推播
  let committed = false;
  if (env.GITHUB_TOKEN && cur.sha && (added || updated || alertsSent)) {
    let listingsData = merged;
    for (let attempt = 0; attempt < 3 && !committed; attempt++) {
      const out = { lastUpdated: new Date().toISOString(), note: cur.data.note || "", listings: listingsData };
      committed = await ghPut(env, "data/listings.json", cur.sha, out, `chore: worker 30-min sync (+${added} new, ${updated} updated)`);
      if (!committed) {
        const fresh = await ghGet(env, "data/listings.json");
        if (!fresh) break;
        cur = fresh;
        const byId = {};
        (fresh.data.listings || []).forEach((l) => { byId[l.id] = l; });
        listingsData.forEach((l) => { byId[l.id] = l; });
        listingsData = Object.values(byId).sort((a, b) => (b.postedDate || "").localeCompare(a.postedDate || ""));
      }
    }
    if (alertsSent && notifiedCur.sha) {
      let notifiedOk = false;
      for (let attempt = 0; attempt < 3 && !notifiedOk; attempt++) {
        notifiedOk = await ghPut(env, "data/notified.json", notifiedCur.sha, { notified: [...seenNotified].sort().slice(-500) }, "chore: worker notified list");
        if (!notifiedOk) {
          const freshN = await ghGet(env, "data/notified.json");
          if (!freshN) break;
          notifiedCur = freshN;
          (freshN.data.notified || []).forEach((k) => seenNotified.add(k));
        }
      }
    }
  }
  const summary = { ok: true, at: new Date().toISOString(), added, updated, priceDrops: priceDrops.length, alertsFound: alerts.length, alertsSent, committed, total: merged.length, health };
  console.log(JSON.stringify(summary));
  return summary;
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCheck(env));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.searchParams.has("test")) {
      const summary = await runCheck(env);
      return new Response(JSON.stringify(summary, null, 2), { headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ ok: true, service: "camera-monitor", cron: "*/30 * * * *", test: "add ?test=1 to run a check once" }, null, 2), { headers: { "Content-Type": "application/json" } });
  },
};
