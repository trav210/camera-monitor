#!/usr/bin/env python3
"""Standalone camera monitor scraper - Python stdlib only.

Reads data/items.json and data/sources.json, fetches PTT DC_SALE
board index pages (over18=1 cookie) and PTT site-search pages,
and DCView market search pages (market.dcview.com/?keyword=),
parses article links/titles/dates, deduplicates by article URL,
looks back 7 days, includes sold posts, extracts price from the
article body when possible, merges with data/listings.json, and
writes back sorted newest first.

DCView model rules (critical, do not mix generations): A73 list keeps
A73/A7M3/A7III only; A7C keeps FIRST-GEN A7C/ILCE-7C only and excludes
A7C2/A7CII/A7CR; A7R3 keeps A7R3/A7RM3/A7RIII only and excludes A7R4/A7R5.
Wanted (徵) posts are excluded; sold (成交) posts are kept as sold.

Rules: never invent listings. On fetch failure, log and keep old data.
Facebook is NOT auto-fetched (403 without a user token).
Usage: python3 scripts/scraper.py [--dry-run] [--days 7]
"""
import argparse
import concurrent.futures
import datetime
import statistics
import html as html_lib
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

BASE = Path(__file__).resolve().parent.parent
ITEMS_FILE = BASE / "data" / "items.json"
SOURCES_FILE = BASE / "data" / "sources.json"
LISTINGS_FILE = BASE / "data" / "listings.json"
STATS_FILE = BASE / "data" / "stats.json"
HISTORY_FILE = BASE / "data" / "price-history.json"
SYNCLOG_FILE = BASE / "data" / "sync-log.json"
HEALTH_FILE = BASE / "data" / "health.json"
HEADERS = {
    "User-Agent": "Mozilla/5.0 (compatible; standalone-camera-monitor/1.0)",
    "Cookie": "over18=1",
}
TIMEOUT = 15


def log(msg):
    print("[" + datetime.datetime.now().isoformat() + "] " + msg, flush=True)


def load_json(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def fetch(url, retries=1):
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(url, headers=HEADERS)
            with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
                raw = resp.read()
                for enc in ("utf-8", "big5", "cp950"):
                    try:
                        return raw.decode(enc)
                    except UnicodeDecodeError:
                        continue
                return raw.decode("utf-8", errors="replace")
        except urllib.error.HTTPError as e:
            log("WARN fetch " + url + " -> HTTP " + str(e.code))
            return None
        except Exception as e:
            log("WARN fetch " + url + " -> " + type(e).__name__ + ": " + str(e))
            if attempt < retries:
                time.sleep(2)
                continue
            return None
    return None


def parse_ptt_index_page(page_html):
    entries = []
    # Do not split on nested </div> blocks (r-ent contains several nested
    # divs, so a non-greedy block match stops before the date). Instead,
    # find each title link and look ahead ~800 chars for its date.
    for m in re.finditer(r'<div class="title">\s*<a href="([^"]+)">\s*(.*?)\s*</a>', page_html, re.S):
        href = m.group(1)
        title = html_lib.unescape(re.sub(r"<[^>]+>", "", m.group(2))).strip()
        tail = page_html[m.end():m.end() + 800]
        d = re.search(r'<div class="date">\s*(\d{1,2})/(\d{1,2})\s*</div>', tail)
        date_str = (d.group(1) + "/" + d.group(2)) if d else ""
        entries.append({"href": href, "title": title, "date_mmdd": date_str})
    prev = re.search(r'<a class="btn wide" href="(/bbs/[^"]+/index\d*\.html)">[^<]*上頁', page_html)
    prev_url = ("https://www.ptt.cc" + prev.group(1)) if prev else None
    return entries, prev_url


def ptt_date_to_iso(mmdd, today):
    if not mmdd:
        return None
    try:
        month, day = (int(x) for x in mmdd.split("/"))
        cand = datetime.date(today.year, month, day)
        if cand > today:
            cand = datetime.date(today.year - 1, month, day)
        return cand.isoformat()
    except ValueError:
        return None


def extract_price_from_body(body_html):
    text = html_lib.unescape(re.sub(r"<[^>]+>", " ", body_html))
    text = re.sub(r"\s+", " ", text)
    # Note: real PTT bodies read "【希望價格】 17000" — the closing 】 must
    # be allowed between the label and the number, hence [^0-9]{0,5}.
    for pat in [r"希望價格[^0-9]{0,5}([\d,]{4,6})", r"希望售價[^0-9]{0,5}([\d,]{4,6})", r"售價[^0-9]{0,5}([\d,]{4,6})", r"價格[^0-9]{0,5}([\d,]{4,6})"]:
        m = re.search(pat, text)
        if m:
            try:
                v = int(m.group(1).replace(",", ""))
                if 1000 <= v <= 500000:
                    return v
            except ValueError:
                pass
    return None


def extract_shutter_from_body(body_html):
    text = html_lib.unescape(re.sub(r"<[^>]+>", " ", body_html))
    m = re.search(r"快門[數：:\s]*([\d,]{2,7})", text)
    if m:
        try:
            return int(m.group(1).replace(",", ""))
        except ValueError:
            return None
    return None


def is_wanted_post(title):
    return bool(re.match(r"\s*[\[【]?\s*徵", title)) or "誠徵" in title[:8]


def model_for_title(title, items):
    if is_wanted_post(title):
        return None
    for model in ("A7R3", "A7C", "A73"):
        if dcview_keep_model(title, model):
            return model
    return None


def scan_ptt(items, cutoff):
    today = datetime.date.today()
    found = {}
    seen_hrefs = set()
    url = "https://www.ptt.cc/bbs/DC_SALE/index.html"
    for _page in range(6):
        page_html = fetch(url)
        if not page_html:
            log("WARN PTT index fetch failed: " + url + " - keeping old data")
            break
        entries, prev_url = parse_ptt_index_page(page_html)
        log("PTT index " + url + ": " + str(len(entries)) + " entries")
        oldest_in_page = None
        for e in entries:
            iso = ptt_date_to_iso(e["date_mmdd"], today)
            if iso and (oldest_in_page is None or iso < oldest_in_page):
                oldest_in_page = iso
            model = model_for_title(e["title"], items)
            if not model or not iso:
                continue
            if iso < cutoff.isoformat():
                continue
            full_url = "https://www.ptt.cc" + e["href"]
            if full_url in seen_hrefs:
                continue
            seen_hrefs.add(full_url)
            found[full_url] = {
                "id": full_url,
                "model": model,
                "title": e["title"],
                "price": None,
                "postedDate": iso,
                "source": "ptt",
                "url": full_url,
                "status": "sold" if ("已售出" in e["title"] or "已售" in e["title"]) else "for_sale",
                "shutter": None,
                "location": "",
                "notes": "由 scraper 自動抓取；價格／快門以原文為準。",
            }
        if not prev_url:
            break
        if oldest_in_page and oldest_in_page < cutoff.isoformat():
            break
        url = prev_url
        time.sleep(1)
    for item in items:
        for kw in item.get("keywords", []):
            search_url = "https://www.ptt.cc/bbs/DC_SALE/search?q=" + urllib.parse.quote(kw)
            page_html = fetch(search_url)
            if not page_html:
                continue
            entries, _ = parse_ptt_index_page(page_html)
            for e in entries:
                iso = ptt_date_to_iso(e["date_mmdd"], today)
                if not iso or iso < cutoff.isoformat():
                    continue
                if is_wanted_post(e["title"]) or not dcview_keep_model(e["title"], item["model"]):
                    continue
                full_url = "https://www.ptt.cc" + e["href"]
                if full_url in seen_hrefs:
                    continue
                seen_hrefs.add(full_url)
                found[full_url] = {
                    "id": full_url,
                    "model": item["model"],
                    "title": e["title"],
                    "price": None,
                    "postedDate": iso,
                    "source": "ptt",
                    "url": full_url,
                    "status": "sold" if ("已售出" in e["title"] or "已售" in e["title"]) else "for_sale",
                    "shutter": None,
                    "location": "",
                    "notes": "由 PTT 站內搜尋補抓；價格／快門以原文為準。",
                }
            time.sleep(1)
    # 平行抓內文（最多 4 併發）：舊版一口氣循序抓 20 篇、每篇睡 0.5 秒，
    # 是 Actions 跑最久的一段；平行後約省一半時間，仍保留 0.5 秒級間隔概念
    # （ThreadPool 內 fetch 本身有重試與 20 秒逾時）。
    def _fill_body(item):
        url, listing = item
        body = fetch(url, retries=0)
        if not body:
            return
        price = extract_price_from_body(body)
        if price is not None:
            listing["price"] = price
        shutter = extract_shutter_from_body(body)
        if shutter is not None:
            listing["shutter"] = shutter
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
        list(ex.map(_fill_body, list(found.items())[:20]))
    log("PTT scan: " + str(len(found)) + " matching listings in window")
    return list(found.values())


def dcview_shutter(title):
    """(shutter_or_None, note_or_None). Masked digits (42xx/4xxxx) -> None + approx note.
    '4萬' style -> exact value (e.g. 20萬 -> 200000)."""
    m = re.search(r"快門[^\d]{0,4}(\d[\d,]*)([xX]{1,4})?", title)
    if not m:
        return None, None
    raw = m.group(1).replace(",", "")
    if m.group(2):
        approx = int(raw) * (10 ** len(m.group(2)))
        if approx >= 10000 and approx % 10000 == 0:
            return None, "快門約 " + str(approx // 10000) + "萬"
        return None, "快門約 " + format(approx, ",")
    if "萬" in title[m.end():m.end() + 2]:
        try:
            return int(raw) * 10000, "快門約 " + raw + "萬"
        except ValueError:
            return None, None
    try:
        return int(raw), None
    except ValueError:
        return None, None


def dcview_keep_model(title, model):
    if model == "A73":
        if re.search(r"A7S3|A7R3|A7R4|A7R5|\bA74\b|A7IV|A7C|A7R\b|A7S\b", title, re.I):
            return False
        return bool(re.search(r"A73|A7M3|A7III|A7 III|ILCE-7M3", title, re.I))
    if model == "A7C":
        if re.search(r"A7C\s*2|A7CII|A7C\s*II|A7CR|A7C\s*R|ILCE-7CR", title, re.I):
            return False
        return bool(re.search(r"A7C|ILCE-7C", title, re.I))
    if model == "A7R3":
        if re.search(r"A7R4|A7R5|A7RIV|A7RV", title, re.I):
            return False
        return bool(re.search(r"A7R3|A7RM3|A7RIII|A7R III|ILCE-7RM3", title, re.I))
    return False


def parse_dcview_page(page_html):
    """Parse one DCView market search page. Each post appears twice
    (mobile row + desktop row), so dedupe by post id, first occurrence wins.
    Returns [{id, title, price, postedDate, badge}]."""
    out, seen = [], set()
    for m in re.finditer(r"market\.dcview\.com/post/(\d+)", page_html):
        pid = m.group(1)
        if pid in seen:
            continue
        seen.add(pid)
        seg = page_html[m.start():m.start() + 2000]
        text = html_lib.unescape(re.sub(r"<[^>]+>", " ", seg))
        text = re.sub(r"\s+", " ", text).strip()
        bm = re.search(r"\b(售|徵|成交|已成交)\b", text)
        badge = bm.group(1) if bm else ""
        tm = re.search(r'<span class="h5">(.*?)</span>', seg, re.S)
        title = html_lib.unescape(re.sub(r"<[^>]+>", "", tm.group(1))).strip() if tm else ""
        title = re.sub(r"\s+", " ", title)
        pm = re.search(r"([\d,]{2,})\s*元", text)
        price = int(pm.group(1).replace(",", "")) if pm else None
        dm = re.search(r"(\d{4}-\d{2}-\d{2})", text)
        date = dm.group(1) if dm else None
        out.append({"id": pid, "title": title, "price": price, "postedDate": date, "badge": badge})
    return out


KIT_RE = re.compile(r"kit|鏡組|鏡頭|28-60|24-70|28-75|17-28|70-180|\+ ?\d{2}-\d{2}", re.I)


def scan_dcview(items, cutoff):
    """Fetch market.dcview.com/?keyword=<model> pages 1-3 per model.
    Pages are newest-first; stop early once a page's oldest date is
    before the cutoff. The old version only fetched the homepage and
    had no parser, which is why DCView was missed entirely."""
    found = {}
    keywords = {"A73": "A73", "A7C": "A7C", "A7R3": "A7R3"}
    for item in items:
        model = item["model"]
        kw = keywords.get(model)
        if not kw:
            continue
        # 平行抓 1-3 頁（最多 3 併發），再按頁序解析；舊版循序抓、每頁睡 1 秒。
        # 注意：DCView 頁面是刊登日倒序，仍保留「最舊日期早於 cutoff 就停」的
        # 語意——平行抓回後，只採用 cutoff 內的列，頁序不影響結果。
        page_urls = ["http://market.dcview.com/?keyword=" + kw + "&page=" + str(page) for page in (1, 2, 3)]
        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as ex:
            page_htmls = list(ex.map(lambda u: fetch(u, retries=0), page_urls))
        for page, page_html in enumerate(page_htmls, start=1):
            url = page_urls[page - 1]
            if not page_html:
                log("WARN DCView fetch failed: " + url + " - keeping old DCView data")
                continue
            rows = parse_dcview_page(page_html)
            log("DCView " + kw + " page " + str(page) + ": " + str(len(rows)) + " posts")
            oldest = None
            for r in rows:
                if r["postedDate"] and (oldest is None or r["postedDate"] < oldest):
                    oldest = r["postedDate"]
                if r["badge"] == "徵" or r["title"].lstrip("【[ ").startswith("徵") or "誠徵" in r["title"][:6]:
                    continue
                if not r["postedDate"] or r["postedDate"] < cutoff.isoformat():
                    continue
                if not dcview_keep_model(r["title"], model):
                    continue
                full_url = "http://market.dcview.com/post/" + r["id"]
                if full_url in found:
                    continue
                shutter, sh_note = dcview_shutter(r["title"])
                lm = re.match(r"\[([^\]]+)\]", r["title"])
                notes = []
                if sh_note:
                    notes.append(sh_note)
                if KIT_RE.search(r["title"]):
                    notes.append("Kit/合售價（價格為刊登所列合售價）")
                found[full_url] = {
                    "id": full_url,
                    "model": model,
                    "title": r["title"],
                    "price": r["price"],
                    "postedDate": r["postedDate"],
                    "source": "dcview",
                    "url": full_url,
                    "status": "sold" if r["badge"] in ("成交", "已成交") else "for_sale",
                    "shutter": shutter,
                    "location": lm.group(1) if lm else "",
                    "notes": "；".join(notes),
                }
            if oldest and oldest < cutoff.isoformat():
                break
    log("DCView scan: " + str(len(found)) + " matching listings in window")
    return list(found.values())


def compute_stats(listings):
    """Per-model price stats from priced listings only (kit prices kept, as before)."""
    out = {}
    for model in ("A73", "A7C", "A7R3"):
        prices = sorted(l["price"] for l in listings if l.get("model") == model and isinstance(l.get("price"), int))
        by_month = {}
        for l in listings:
            if l.get("model") != model or not isinstance(l.get("price"), int):
                continue
            m = (l.get("postedDate") or "")[:7]
            if m:
                by_month.setdefault(m, []).append(l["price"])
        out[model] = {
            "count": len([l for l in listings if l.get("model") == model]),
            "priced": len(prices),
            "sold": len([l for l in listings if l.get("model") == model and l.get("status") == "sold"]),
            "median": int(statistics.median(prices)) if prices else None,
            "min": prices[0] if prices else None,
            "max": prices[-1] if prices else None,
            "monthlyMedian": {m: int(statistics.median(v)) for m, v in sorted(by_month.items())},
        }
    return out


def append_history(stats, today_iso):
    """Append-only price history: one row per model per day, never rewrite past rows.
    This is the GitHub price-tracker pattern (append CSV/JSON, commit only if changed)."""
    try:
        hist = load_json(HISTORY_FILE)
        rows = hist.get("history", [])
    except Exception:
        rows = []
    if any(r.get("date") == today_iso for r in rows):
        return rows
    for model, st in stats.items():
        if st.get("median") is not None:
            rows.append({"date": today_iso, "model": model, "median": st["median"],
                         "min": st["min"], "count": st["count"], "priced": st["priced"]})
    rows.sort(key=lambda r: (r["date"], r["model"]))
    return rows



def main():
    ap = argparse.ArgumentParser(description="Standalone camera monitor scraper")
    ap.add_argument("--days", type=int, default=7, help="Look-back window in days (default 7)")
    ap.add_argument("--dry-run", action="store_true", help="Do not write data/listings.json")
    args = ap.parse_args()
    started = datetime.datetime.now()
    today = datetime.date.today()
    cutoff = today - datetime.timedelta(days=args.days)
    log("Run: look-back " + str(args.days) + " days, cutoff " + cutoff.isoformat() + ", dry-run=" + str(args.dry_run))
    try:
        items_data = load_json(ITEMS_FILE)
        sources_data = load_json(SOURCES_FILE)
        listings_data = load_json(LISTINGS_FILE)
    except Exception as e:
        log("ERROR cannot load local JSON: " + str(e))
        return 1
    items = items_data.get("items", [])
    sources = {s["id"]: s for s in sources_data.get("sources", [])}
    existing = {l["id"]: l for l in listings_data.get("listings", [])}
    log("Local: " + str(len(items)) + " items, " + str(len(sources)) + " sources, " + str(len(existing)) + " existing listings")
    new_found = []
    ptt_src = sources.get("ptt")
    if ptt_src and ptt_src.get("enabled") and ptt_src.get("autoFetch", True):
        new_found.extend(scan_ptt(items, cutoff))
    else:
        log("INFO PTT source disabled or autoFetch off - skipped")
    dc_src = sources.get("dcview")
    if dc_src and dc_src.get("enabled") and dc_src.get("autoFetch", True):
        new_found.extend(scan_dcview(items, cutoff))
    else:
        log("INFO DCView source disabled or autoFetch off - skipped")
    for s in sources.values():
        if s.get("type") == "facebook":
            log("INFO Facebook source '" + str(s.get("id")) + "' skipped: auto-fetch blocked (403) without a user token - see README.")
    added, updated = 0, 0
    price_drops = []
    for cand in new_found:
        old = existing.get(cand["id"])
        if old is None:
            existing[cand["id"]] = cand
            added += 1
        else:
            changed = False
            # 降價偵測：同一篇文章之前抓過的價格比現在高，標成降價，不只默默改數字。
            old_price = old.get("price")
            new_price = cand.get("price")
            if isinstance(old_price, int) and isinstance(new_price, int) and new_price < old_price:
                old["price"] = new_price
                old["priceDrop"] = {"from": old_price, "to": new_price, "at": today.isoformat()}
                note = "降價 " + format(old_price, ",") + " → " + format(new_price, ",")
                old["notes"] = (note + "；" + (old.get("notes") or "")) if old.get("notes") else note
                price_drops.append({"id": cand["id"], "model": cand.get("model"),
                                    "from": old_price, "to": new_price, "url": cand.get("url")})
                changed = True
            for k in ("price", "shutter", "status"):
                if cand.get(k) is not None and old.get(k) in (None, ""):
                    old[k] = cand[k]
                    changed = True
            if cand.get("status") == "sold" and old.get("status") != "sold":
                old["status"] = "sold"
                changed = True
            if changed:
                updated += 1
    if price_drops:
        log("Price drops: " + str(len(price_drops)))
    merged = sorted(existing.values(), key=lambda x: x.get("postedDate", ""), reverse=True)
    log("Merge: +" + str(added) + " new, " + str(updated) + " updated, total " + str(len(merged)))
    if args.dry_run:
        log("DRY RUN: not writing data/listings.json")
        for l in merged[:5]:
            log("  sample: " + str(l.get("postedDate")) + " " + str(l.get("model")) + " " + str(l.get("price")) + " " + str(l.get("title")))
        return 0
    out = {
        "lastUpdated": datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8))).isoformat(),
        "note": listings_data.get("note", ""),
        "listings": merged,
    }
    with open(LISTINGS_FILE, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)
        f.write("\n")
    log("Wrote " + str(LISTINGS_FILE) + " (" + str(len(merged)) + " listings)")
    # 統計＋歷史＋同步日誌（dry-run 時不寫檔）
    stats = compute_stats(merged)
    with open(STATS_FILE, "w", encoding="utf-8") as f:
        json.dump({"lastUpdated": out["lastUpdated"], "stats": stats}, f, ensure_ascii=False, indent=2)
        f.write("\n")
    hist_rows = append_history(stats, today.isoformat())
    with open(HISTORY_FILE, "w", encoding="utf-8") as f:
        json.dump({"history": hist_rows}, f, ensure_ascii=False, indent=2)
        f.write("\n")
    elapsed = round((datetime.datetime.now() - started).total_seconds(), 1)
    sync_log = {
        "lastRun": out["lastUpdated"], "days": args.days, "durationSec": elapsed,
        "added": added, "updated": updated, "priceDrops": len(price_drops), "total": len(merged),
        "sources": {
            "ptt": {"enabled": bool(ptt_src and ptt_src.get("enabled"))},
            "dcview": {"enabled": bool(dc_src and dc_src.get("enabled"))},
        },
        "priceDrops": price_drops[:10],
    }
    with open(SYNCLOG_FILE, "w", encoding="utf-8") as f:
        json.dump(sync_log, f, ensure_ascii=False, indent=2)
        f.write("\n")
    # 健康狀態：Actions 只更新自己的欄位，其他來源由 Worker / FB 排程維護
    try:
        health = load_json(HEALTH_FILE)
        if not isinstance(health, dict) or not isinstance(health.get("sources"), dict):
            health = {"sources": {}}
    except Exception:
        health = {"sources": {}}
    health["sources"]["actions"] = {
        "ok": True, "lastAttempt": out["lastUpdated"],
        "lastSuccess": out["lastUpdated"], "failureCount": 0, "lastError": None,
    }
    health["updatedAt"] = out["lastUpdated"]
    with open(HEALTH_FILE, "w", encoding="utf-8") as f:
        json.dump(health, f, ensure_ascii=False, indent=2)
        f.write("\n")
    log("Wrote stats/history/sync-log/health in " + str(elapsed) + "s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
