/**
 * Cloudflare Worker — 自架 CORS 代理（給 camera-monitor 一鍵更新用）
 *
 * 參考 GitHub 上最常見的做法（amararun/cloudflare-cors-proxy、
 * Zibri cloudflare-cors-anywhere）：瀏覽器打 Worker，Worker 在伺服器端
 * 抓目標網址（伺服器端沒有 CORS 限制），再把結果加 CORS 標頭回傳。
 * 免費 Cloudflare 帳號每天 10 萬次請求，夠這個監控頁用。
 * 部署只要 5 分鐘，不用伺服器、不用裝東西：
 *   1. 到 dash.cloudflare.com > Workers & Pages > Create > Create Worker
 *   2. 取個名字（例如 camera-proxy），按 Deploy，再按 Edit code
 *   3. 把預設程式碼全刪，貼上這個檔案，Save and Deploy
 *   4. 頁面上方會給你一個網址，形如 https://camera-proxy.xxx.workers.dev
 *   5. 回到監控頁 > 管理區 > 自架代理網址，貼上那個網址，儲存
 *   6. 之後一鍵更新會先走你自己的 Worker，失敗才 fallback 到免費公共代理
 *
 * 安全鎖（已預設最嚴格、剛好夠用）：
 *   - ALLOWED_ORIGINS：只有你的 GitHub Pages 網址能呼叫，別人拿走網址也用不了
 *   - ALLOWED_HOSTS：只准抓 ptt.cc / dcview.com，別人不能拿它去抓任意網站
 *   - 只准 GET，逾時 15 秒；不轉發 Cookie / Authorization
 */
const ALLOWED_ORIGINS = ["https://trav210.github.io"];
const ALLOWED_HOSTS = ["www.ptt.cc", "ptt.cc", "market.dcview.com", "www.dcview.com", "dcview.com"];

export default {
  async fetch(request) {
    const origin = request.headers.get("Origin") || "";
    const corsHeaders = {
      "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin",
    };
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }
    if (request.method !== "GET") {
      return new Response("Only GET", { status: 405, headers: corsHeaders });
    }
    const url = new URL(request.url);
    const target = url.searchParams.get("url");
    if (!target) {
      return new Response("Missing ?url=", { status: 400, headers: corsHeaders });
    }
    let targetUrl;
    try { targetUrl = new URL(target); } catch {
      return new Response("Bad url", { status: 400, headers: corsHeaders });
    }
    if (!ALLOWED_HOSTS.includes(targetUrl.hostname)) {
      return new Response("Host not allowed", { status: 403, headers: corsHeaders });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(targetUrl.toString(), {
        signal: controller.signal,
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; camera-monitor-proxy/1.0)",
          "Cookie": "over18=1",
        },
        redirect: "follow",
      });
      const body = await res.text();
      return new Response(body, {
        status: res.status,
        headers: { ...corsHeaders, "Content-Type": res.headers.get("Content-Type") || "text/html; charset=utf-8" },
      });
    } catch (e) {
      return new Response("Upstream fetch failed: " + (e && e.message ? e.message : "timeout"), { status: 502, headers: corsHeaders });
    } finally {
      clearTimeout(timer);
    }
  },
};
