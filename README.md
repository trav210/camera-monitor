# 二手相機新貼文監控 — 獨立版（不用 Muse 也能跑）

> **⚠️ 上傳前必看：不要把整個 `standalone-camera-monitor` 資料夾原樣傳到 GitHub！**
> **請把資料夾「裡面」的檔案上傳到 Repo 根目錄**，讓 `index.html`、`data/`、`scripts/`、`.github/` 都在 Repo 根目錄。
> 如果你已經傳錯了（頁面打開是空的、一直停在「讀取中…」，或 `data/listings.json` 打開是 404），
> **不是程式壞掉，是檔案放錯層了**——修復方法見下面「檔案放錯位置的修復（3 步驟）」。

追蹤二手 Sony A73、A7C（一代）、A7R3，來源是 PTT DC_SALE、DCView，以及兩個公開 Facebook 社團。這個版本是**純檔案網站**，不用 Muse、不用 Muse token、不用另外付費。

- 前端：`index.html`（靜態頁，可直接放在 GitHub Pages）
- 資料：`data/items.json`（追蹤項目）、`data/sources.json`（來源）、`data/listings.json`（刊登清單，近半年 2026-06-11～2026-12-11 共 143 筆：PTT 18 筆＋DCView 125 筆）
- 抓取：`scripts/scraper.py`（只用 Python 標準函式庫；PTT 走 DC_SALE 板面＋站內搜尋，DCView 走 `market.dcview.com/?keyword=A73|A7C|A7R3` 第 1–3 頁直抓）

> **更正（2026-12-11）：之前寫「DCView 近半年 0 筆」是錯的。** 那是沿用舊研究報告 §2 的搜尋索引樣本算出來的，DCView 在那份樣本裡最後一筆只到 2026-04-27。直接打開 `market.dcview.com/?keyword=A73` 第一頁就有 20 筆，近半年實際是 **DCView 125 筆（A73 60、A7C 25、A7R3 40）**，今天 2026-12-11 單日就有 3 筆 A7C。現在 `data/listings.json` 已經用直抓結果補上，`scripts/scraper.py` 也改成真的去抓 DCView 市場搜尋頁，不再只抓首頁。
- 每日同步：`.github/workflows/daily-sync.yml`（GitHub Actions，免費）
- 一鍵更新：`index.html` 上的「一鍵更新」按鈕，直接從網頁抓 PTT 最新貼文，不用等 Actions、不用先灌資料

## 0. 檔案放錯位置的修復（3 步驟）

**症狀**：打開 `https://trav210.github.io/camera-monitor/` 後刊登清單是空的、一直停在「讀取中…」；
打開 `https://trav210.github.io/camera-monitor/data/listings.json` 顯示 404。

**原因**：Repo 根目錄只有 `index.html`（和 README），沒有 `data/`、沒有 `.github/`。
通常是上傳時把整個 `standalone-camera-monitor` 資料夾原樣傳上去，變成 Repo 裡多了一層子資料夾
（或 `.github` 是隱藏資料夾，上傳時被漏掉了）。

**修復（在 GitHub 網頁上做，不用指令）：**

1. 到 Repo（https://github.com/trav210/camera-monitor）確認結構：根目錄必須直接看到 `index.html`、`data/`、`scripts/`、`.github/`。
   如果看到一個 `standalone-camera-monitor/` 子資料夾，點進去，右上角 `…` > 用網頁上傳或 `git mv` 把裡面的檔案移到根目錄；
   最簡單的做法是：把 Repo 裡的東西全部刪掉（每個檔案點進去按垃圾桶，或 Settings > Danger Zone 刪掉整個 Repo 重建），
   再重新上傳一次——這次上傳時，**先把 zip 解壓縮，選「資料夾裡面的檔案」上傳，不要拖整個資料夾**。
   注意：`.github` 開頭是點的資料夾，在 Windows／Mac 解壓縮後是看得到的，上傳時要確認它有被選到。
2. 重新上傳後，檢查根目錄有 `data/listings.json` 和 `.github/workflows/daily-sync.yml`（點進去看得到檔案內容，不是 404）。
3. 驗證：打開 https://trav210.github.io/camera-monitor/data/listings.json ，應該回 200 並看到 JSON 內容（不是 404）；
   再打開 https://trav210.github.io/camera-monitor/ ，應該看到 143 筆近半年刊登（PTT 18 筆＋DCView 125 筆）。還是空的就按頁面上的「一鍵更新」。

## 1. 五步驟部署

1. **要有一個 GitHub 帳號**（免費，https://github.com/signup）。沒有帳號就沒辦法開 Repo 和 Actions。
2. **建立一個新的公開或私人 Repo**，例如 `camera-monitor`。把這個資料夾裡的全部檔案上傳到 Repo 根目錄（可用網頁上傳，或 `git push`）。
3. **開啟 GitHub Pages**：Repo > Settings > Pages > Build and deployment > Source 選 `Deploy from a branch`，Branch 選 `main`、資料夾選 `/ (root)`，按 Save。等一兩分鐘，頁面網址會顯示在 Pages 設定頁（例如 `https://<你的帳號>.github.io/camera-monitor/`）。
4. **開啟 Actions**：Repo > Settings > Actions > General，確認 Actions 是啟用的。每日同步第一次會在隔天早上 09:30（台北時間）自動跑；想馬上測試就看第 2 節的手動同步。
5. **打開你的 Pages 網址確認**：應該能看到 143 筆近半年刊登（2026-06-11～2026-12-11：PTT 18 筆，A73 9、A7C 8、A7R3 1；DCView 125 筆，A73 60、A7C 25、A7R3 40，含 2026-12-06 A73 17,000 元那筆），以及篩選、搜尋、好價標籤。如果是空的，先看上面第 0 節（檔案放錯位置），再按頁面上的「一鍵更新」。

> 不需要任何 secret、不需要 Muse token。PTT／DCView 的抓取不需要登入。

## 2. 同步怎麼運作

### 自動同步（每天一次）
- `.github/workflows/daily-sync.yml` 的排程是 `30 1 * * *`（UTC 01:30 = 台北 09:30）。
- 跑 `python3 scripts/scraper.py`：讀 `data/items.json` 和 `data/sources.json`，掃 PTT DC_SALE 板面 index 頁（帶 `over18=1` cookie）與 PTT 站內搜尋，再掃 DCView 市場搜尋 `http://market.dcview.com/?keyword=A73|A7C|A7R3` 第 1–3 頁（每頁 20 筆，貼文連結 `http://market.dcview.com/post/<id>`；頁面按刊登日倒序，抓到早於往回看天數就停），往回看 7 天，用文章網址去重，**已售出的貼文也會保留**，抓到價格／快門就寫進去，合併進 `data/listings.json`，有變動才 commit、push。
- DCView 機型過濾（不可混代）：A73 只留 A73／A7M3／A7III；A7C 只留一代 A7C／ILCE-7C，排除 A7C2／A7CII／A7CR；A7R3 只留 A7R3／A7RM3／A7RIII，排除 A7R4／A7R5。徵求文（徵）排除，已成交保留為 `sold`。快門若是 `42xx`／`4xxxx` 這種遮掉的數字，`shutter` 留空、備註寫「快門約 4,200」／「快門約 4萬」；`20萬` 這種寫成整數 200000。
- 抓不到、被擋、網路失敗時，程式會印警告並保留舊資料，**不會編造假貼文**。

### 手動同步（三種）
- **在網頁上按「一鍵更新」**：最快。直接從網頁經由公開代理（api.allorigins.win）抓 PTT DC_SALE 板面＋站內搜尋 A73／A7C／A7R3，以及 DCView 市場搜尋 `market.dcview.com/?keyword=`（每機型第 1–2 頁），往回看 30 天，用文章網址去重，最多對前 8 篇 PTT 新文抓內文補價格／快門（DCView 列表頁已有價格，不用再抓內文），抓到就馬上出現在清單裡並存在你這台瀏覽器。狀態列會分開報 PTT 和 DCView 各抓到幾筆、新增幾筆，任何一邊失敗都會寫明，不會假裝成功。注意：FB 貼文一鍵更新抓不到，請用手動新增。
- **在 GitHub 上手動跑**：Repo > Actions > `Daily sync — camera listings` > Run workflow > Run workflow。這是最可靠的手動同步，跑完後 Pages 會自動更新。
- **在網頁上手動檢查**：`index.html` 上的「手動同步說明」按鈕會告訴你去 Actions 跑一次，並附 PTT 站內搜尋連結（A73／A7C／A7R3），讓你可以直接對照最新貼文。靜態頁本身不能直接改 GitHub 上的檔案，所以按鈕是說明＋連結，不是假裝能直接寫入 Repo。

### 本機測試抓取器
```bash
python3 -m py_compile scripts/scraper.py
python3 scripts/scraper.py --dry-run   # 只讀檔＋試抓，不寫入 data/listings.json
python3 scripts/scraper.py             # 正式跑，寫入 data/listings.json
```

## 3. 新增、刪除、檢查項目與來源（CRUD）

網頁下方有一個可收合的**管理區**，分「追蹤項目」和「來源」兩個區塊。

- **新增**：在管理區填型號／關鍵字／目標價（項目），或名稱／類型／網址／關鍵字（來源），按新增。
- **刪除／修改**：每列都有刪除按鈕；修改請先刪除再新增，或在匯出的 JSON 裡改。
- **檢查**：管理區會列出目前生效的項目和來源，來源旁會標 `autoFetch` 是 true 還是 false。

### 重要：靜態頁不能直接寫回 GitHub
GitHub Pages 是靜態託管，瀏覽器沒有後端、沒有你的 GitHub token，所以**網頁上的修改不會自動變成 Repo 裡的檔案**。做法是：

1. 在管理區改好後，按 **「匯出設定 JSON」**，會下載 `camera-monitor-config.json`，裡面有 `items` 和 `sources`。
2. 把下載檔裡的內容分別存回 Repo 的 `data/items.json` 和 `data/sources.json`（直接在 GitHub 網頁上編輯這兩個檔案、貼上、Commit，或用 `git push`）。
3. 下一次每日同步（或手動跑一次 Actions）就會用新的項目／來源去抓。
4. 反過來也一樣：按 **「匯入設定 JSON」** 可以把一份設定檔載入網頁，方便你在別台電腦沿用同一份設定。

管理區的修改同時會先存到你瀏覽器的 `localStorage`，所以改完馬上在當前這台裝置上就能看到效果，但**只留在你這台裝置上**，別人打開網站看不到，直到你把匯出的檔案 commit 回 Repo。

### 管理區密碼（可選、不是伺服器安全）
管理區有一個可選的密碼欄位，預設是空的（不設密碼）。你可以在裡面設一組密碼，存在你瀏覽器的 `localStorage`，下次開管理區要先輸對才看得到。這只是**防止別人用你的電腦亂改**，不是伺服器端的安全機制，任何人看得到網站原始碼、或換一台電腦，都擋不住。不要把它當成真正的權限控管。

## 4. Facebook 的限制與擴充

兩個社團：
- https://www.facebook.com/groups/286832383736219
- https://www.facebook.com/groups/748048075838626

**現況：FB 不能自動抓。** Facebook 對未登入的自動抓取回 403，這不是 Muse 的限制，獨立版一樣會遇到。`data/sources.json` 裡兩個 FB 來源的 `autoFetch` 都是 `false`，`scripts/scraper.py` 會直接跳過並印出說明。

目前 FB 的做法是：
- 網頁上有兩個社團的直接連結，點開就能看最新貼文。
- 看到新的 A73／A7C／A7R3 貼文，在網頁上用「手動新增刊登」貼上連結、標題、價格、日期，就會加入清單（先存 localStorage，匯出後 commit 才會變永久）。

**以後想做 FB 自動抓取（擴充）：**
1. 用你自己的 Facebook 帳號，到 Meta 開發者平台建立一個 App，取得長期有效的 User Access Token（需要你是社團成員，token 會過期，要定期更新）。
2. 把 token 存到 GitHub Repo 的 Settings > Secrets and variables > Actions，名稱例如 `FB_ACCESS_TOKEN`，**絕對不要寫進程式碼或網頁裡**。
3. 在 `scripts/scraper.py` 裡加一個 `scan_facebook()`，用 Graph API `/{group-id}/feed` 去抓，再把 `FB_ACCESS_TOKEN` 從環境變數讀進來。
4. 把 `data/sources.json` 裡對應來源的 `autoFetch` 改成 `true`。

在你拿到 token 之前，不要假裝 FB 已經自動同步了。

## 5. 檔案清單

```
index.html
data/items.json
data/sources.json
data/listings.json
scripts/scraper.py
.github/workflows/daily-sync.yml
README.md
```

## 6. 常見問題

- **打開網頁什麼都沒有、一直停在「讀取中…」？** 先看上面第 0 節：九成是檔案放錯位置，`data/listings.json` 在 GitHub Pages 上是 404。修好檔案位置後再重新整理；還沒修好之前也可以直接按「一鍵更新」，它不依賴 `data/listings.json`。
- **我以後都不開 Muse，這個站還會動嗎？** 會。每日同步是 GitHub Actions 在跑，跟 Muse 無關。只要 Repo 和 Actions 還在，就會每天 09:30 更新。
- **PTT 抓不到怎麼辦？** 先看 Actions 的執行紀錄（Repo > Actions），scraper 會印出哪個網址失敗。如果 PTT 暫時擋連線，舊資料會保留，下次再跑。
- **為什麼有些貼文沒抓到？** 抓取器只往回看 7 天、一次最多掃 6 頁板面＋站內搜尋補抓。如果貼文更舊，或標題沒寫關鍵字，就不會被抓到。可以在 PTT 站內搜尋對照，或用手動新增補上。
- **可以改追蹤別的型號嗎？** 可以，在管理區新增項目（例如 A7C II），或直接改 `data/items.json`，下次同步就會用新關鍵字去抓。
