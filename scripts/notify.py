#!/usr/bin/env python3
"""Telegram push for good-price / price-drop listings — stdlib only.

Why Telegram, not LINE (verified 2026-12-11):
  - LINE Notify ended 2025-03-31: all APIs and tokens stopped, site deleted 2025-05-12.
  - LINE Messaging API free "Light" plan is only 200 messages/month, counted
    per recipient (1 msg to a 100-person group = 100), and cannot be topped up.
  - Telegram Bot API is completely free, no per-message fee; limits are only
    ~1 msg/sec per chat, ~20/min per group, ~30/sec bulk — far above this
    monitor's volume (a few alerts a day at most).

What it sends, and only once per listing+price:
  - New listing in the last 2 days whose price <= target price ("good price")
  - Listing whose price dropped (scraper sets priceDrop) in the last 2 days
  - Sold listings are skipped; kit prices are sent as-is with the title.

Setup (no token ever in code — GitHub Secrets only):
  1. Telegram: search @BotFather > /newbot > copy the token.
  2. Open your new bot, press Start, send any message.
  3. Get your chat id: open
       https://api.telegram.org/bot<TOKEN>/getUpdates
     in a browser, find "chat":{"id": 123456789}.
  4. GitHub repo > Settings > Secrets and variables > Actions > New secret:
       TELEGRAM_BOT_TOKEN = the token from step 1
       TELEGRAM_CHAT_ID   = the id from step 3
  5. Actions > Daily sync > Run workflow. A test alert is sent only if
     there is a new good-price / price-drop listing; otherwise it prints
     "nothing to notify" and exits 0.

Usage: python3 scripts/notify.py [--dry-run]
  --dry-run prints the message that would be sent, without sending it,
  and without writing data/notified.json.
  Without secrets set, it prints a skip message and exits 0 (so a run
  without Telegram configured never fails the workflow).
"""
import argparse
import datetime
import json
import os
import sys
import urllib.parse
import urllib.request
from pathlib import Path

BASE = Path(__file__).resolve().parent.parent
ITEMS_FILE = BASE / "data" / "items.json"
LISTINGS_FILE = BASE / "data" / "listings.json"
NOTIFIED_FILE = BASE / "data" / "notified.json"


def load_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def send_telegram(token, chat_id, text):
    url = "https://api.telegram.org/bot" + token + "/sendMessage"
    data = urllib.parse.urlencode({
        "chat_id": chat_id,
        "text": text,
        "disable_web_page_preview": "true",
    }).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/x-www-form-urlencoded"})
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.load(resp)


def main():
    ap = argparse.ArgumentParser(description="Send Telegram alerts for good-price / price-drop listings")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    chat_id = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    if args.dry_run:
        print("[notify] dry-run: message preview only, nothing sent")
    elif not token or not chat_id:
        print("[notify] skip: TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set — configure GitHub Secrets to enable alerts")
        return 0

    items = load_json(ITEMS_FILE, {"items": []}).get("items", [])
    targets = {i["model"]: i.get("targetPrice") for i in items}
    listings = load_json(LISTINGS_FILE, {"listings": []}).get("listings", [])
    notified = load_json(NOTIFIED_FILE, {"notified": []}).get("notified", [])
    seen = set(notified)

    today = datetime.date.today()
    cutoff = (today - datetime.timedelta(days=2)).isoformat()
    alerts = []  # (key, line)
    for l in listings:
        if l.get("status") == "sold":
            continue
        price = l.get("price")
        drop = l.get("priceDrop")
        if drop and isinstance(drop, dict):
            key = "drop:%s:%s" % (l["id"], drop.get("to"))
            if key not in seen:
                alerts.append((key, "🔻 降價 %s %s：%s → %s 元\n%s\n%s" % (
                    l.get("model"), l.get("title", ""),
                    format(drop.get("from"), ","), format(drop.get("to"), ","),
                    l.get("url", ""), "")))
            continue
        if (l.get("postedDate") or "") < cutoff:
            continue  # 降價不論日期都推（上面已處理）；新刊登只推最近 2 天
        # 不論價格：最近 2 天的新刊登都推一次（已用舊好價規則推過的不重推）
        key = "new:%s" % l["id"]
        good_key = "good:%s:%s" % (l["id"], price) if isinstance(price, int) else None
        if key not in seen and not (good_key and good_key in seen):
            target = targets.get(l.get("model"))
            price_text = "%s 元" % format(price, ",") if isinstance(price, int) else "價格未標"
            tag = "💰 好價" if target and isinstance(price, int) and price <= target else "🆕 新刊登"
            alerts.append((key, "%s %s %s：%s\n%s" % (
                tag, l.get("model"), l.get("title", ""), price_text, l.get("url", ""))))

    if not alerts:
        print("[notify] nothing to notify")
        return 0

    # One message per run (max 5 lines, Telegram limit is 1 msg/sec/chat —
    # a single combined message is well within it and less noisy).
    if args.dry_run:
        for i in range(0, len(alerts), 5):
            batch = alerts[i:i + 5]
            lines = ["📷 二手相機新刊登／降價（%s）" % today.isoformat()]
            for _key, line in batch:
                lines.append("")
                lines.append(line)
            print("\n".join(lines)[:4000])
        print("[notify] dry-run: %d alert(s) would be sent, not recorded" % len(alerts))
        return 0

    sent = 0
    for i in range(0, len(alerts), 5):
        batch = alerts[i:i + 5]
        lines = ["📷 二手相機新刊登／降價（%s）" % today.isoformat()]
        for _key, line in batch:
            lines.append("")
            lines.append(line)
        text = "\n".join(lines)[:4000]
        result = send_telegram(token, chat_id, text)
        if not result.get("ok"):
            print("[notify] ERROR Telegram API returned not ok: " + str(result)[:500], file=sys.stderr)
            break
        seen.update(k for k, _ in batch)  # 只標記實際送出的這批
        sent += len(batch)
    with open(NOTIFIED_FILE, "w", encoding="utf-8") as f:
        json.dump({"notified": sorted(seen)[-500:]}, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print("[notify] sent %d alert(s)" % sent)
    return 0


if __name__ == "__main__":
    sys.exit(main())
