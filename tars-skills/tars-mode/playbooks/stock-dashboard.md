# 股票儀表板

## 目的

使用者在遠端網頁得到一份股票儀表板，看持有與關注的股票的價格、漲跌、走勢、新聞與事件。聊天文字列出納入的股票與依據、哪些資料來自搜尋、資料的時間，並問要不要增減股票。

## 前提條件

- 進入：股票儀表板、看板、一次看持有與關注的股票的價格與新聞。
- 不進入：只要市值、損益或占比，用 `holdings.md`。研究單一公司或題材，用路由表的研究 playbook。
- 需要 `ui_show` 工具與 `beancount-ledger` skill。股價要用腳本庫裡讀收盤價的腳本，沒有時照判斷標準處理。
- 畫面的元件、`@result` 與 `@calc` 照 `reference/ui-catalog.md`。這份只寫取哪些資料、引用哪些欄位；版面由你依元件清單決定。

## 步驟

1. 載入 `beancount-ledger` skill，用它的 `query` 執行下面這句 BQL，原樣送出，記下這次 `tars script run` 的工具呼叫 id。每個「帳戶 × 商品」一列，股數與平均成本都是數字。`HAVING` 去掉股數是 0 的列（那個帳戶已經賣光），所以留下的每一列都是持股。

   ```sql
   SELECT account, currency, sum(number) AS units, sum(number * cost_number) / sum(number) AS average_cost WHERE account ~ '^Assets:' AND cost_currency IS NOT NULL GROUP BY account, currency HAVING sum(number) != 0 ORDER BY account, currency
   ```

   不要改用 `holdings.md` 的查詢：那句的股數與成本是以商品或幣別為鍵的物件，每檔的鍵不同，畫面的範本讀不到。
2. 用同一個查詢方式查關注的股票：`SELECT DISTINCT currency FROM #prices`。帳本有價格紀錄、但步驟 1 沒有持股的股票代號算關注。這句查詢失敗時跳過，只用持股，在回覆說明。
3. 兩步都沒有股票時，回覆說查了帳本的持股與價格紀錄，問使用者要納入哪些股票代號，到此結束，不呼叫 `ui_show`。使用者在訊息裡直接給了代號時，跳過步驟 1 到 3，那些代號都算關注。
4. 照 `holdings.md` 的判斷標準把商品名轉成代號。執行 `tars script search 股價 收盤價 --json`，挑一支 `approved`、能讀收盤價的腳本，照 `script-mode.md` 的步驟 2 讀用法，取每檔最近 1 年的每日收盤價。能一次查多檔時一次查齊。記下這次 `tars script run` 的工具呼叫 id。
5. 有能查 52 週高低、財報或除息日程的腳本時一併執行，記下 id。
6. 找新聞：有合適的 MCP 搜尋工具時用 `mcp_call` 搜每檔的最新新聞；沒有時用 `tars script search 讀網頁 新聞 --json` 找讀網頁或搜尋的腳本。每檔最多取 1 到 3 則，只留結果裡有標題、網址、來源與日期的。記下每次呼叫的 id。
7. 讀 `reference/ui-catalog.md`，照「要引用的資料」組畫面，呼叫 `ui_show`。工具回錯時，依錯誤訊息改好再呼叫一次。
8. 照「輸出格式」回覆。

## 要引用的資料

- 每檔一項：在 `dataModel` 寫一個物件陣列，每項用 `{"@result": "<步驟 4 的 id>", "path": "/stocks", "where": {"id": "<代號>"}}` 接到價格結果裡那一檔，代號照結果寫。價格結果是 finmind-market `query --dataset price` 的格式：頂層 `stocks` 陣列，每項有 `id`、`name`、`market`（`tw`、`us`）、`currency`、`last_date`、`dates`（由舊到新）、`closes`（和 `dates` 一一對應），有除權息時有 `events`（`date`、`kind`、`dividend`）；查不到的代號在頂層 `missing`。
- 步驟 5、6 的結果也用 `where` 依代號接到同一項（例如 `"q": {...}`、`"n": {...}`）；結果是一檔一份時直接引用那一份。元件用 `p/closes`、`q/news` 這種路徑讀。
- 每項再用 `each` 加上算好的欄位：最新收盤（`last` of `p/closes`）、單日漲跌（`changePercent` of `p/closes`，`back: 1`，`dates` 指向 `p/dates`，`maxGapDays: 14`）、近 1 月漲跌（`changePercent` of `p/closes`，`days: 30`，`dates` 指向 `p/dates`）、交易日數（`count` of `p/closes`）。畫面上的資料截至哪天，用各檔 `p/last_date` 的 `max` 與 `min`。
- 市場篩選用結果的 `p/market`。標籤寫文字：市場（台股、美股）、類別（個股、ETF）、持有或關注。類別篩選的欄位（例如 `kind: "stock"`）也寫文字。
- 新聞引用步驟 6 的結果，路徑指到那一檔的結果清單；欄位名稱和結果不同時，在 `Links` 用 `titleField`、`urlField`、`sourceField`、`dateField` 指定。
- 財報、除息等日程只放工具結果寫明日期的，引用那份結果（價格結果的 `events` 或步驟 5 的結果）。已過的也照放，網頁依當天日期判斷。
- 持股引用步驟 1 的結果。`fava-ledger` 的 stdout 是 `{"status": 200, "body": {"data": {"rows": [...], "t": "table", "types": [...]}, "mtime": ...}}`，每列是 `[帳戶, 商品, 股數, 平均成本]`，例如 `["Assets:Broker:TW", "TW2330", 40, 663.75]`。持有的每檔用 `{"@result": "<步驟 1 的 id>", "path": "/body/data/rows", "where": {"0": "<帳戶>", "1": "<商品>"}}` 接到同一項（例如 `"h": {...}`），帳戶與商品照那一列寫；元件用 `h/0`（帳戶）、`h/2`（股數）、`h/3`（平均成本）讀。關注的股票不接這一欄。同一個商品在兩個帳戶都有時，`where` 接第一列的帳戶，另一個帳戶的股數寫在聊天文字。
- 持有或關注寫成標籤文字。

## 判斷標準

- 數字一律引用或計算，不抄、不估、不補。結果給你時被截斷也一樣引用，tars 讀完整結果。
- 某檔查不到價格時不放進畫面，回覆說明哪一檔、為什麼。
- 新聞網址從 `tars script run`、`file_read` 或 `mcp_call` 的結果完整照抄或引用，只能是 https。結果沒有日期的新聞不放。
- 工具說超過上限時，先把每檔新聞減到 1 則，再用較短的區間重新查收盤價，最後才減檔數，並在回覆說明少了哪些。
- 不給買進、賣出、加碼、減碼的建議。

## 輸出格式

畫面顯示後，聊天文字依序寫：

1. 納入的股票，每檔一行：代號、名稱、幾個字的依據（例如「帳本持有 40 股」「帳本有價格紀錄」「你指定的」）。
2. 資料來源與時間：價格來自哪支腳本、截至哪一天；哪些新聞與事件來自搜尋，搜尋的時間。
3. 一句問題：要不要新增或移除股票，或加入產業配置等其他檢視方式。

## 驗證

- 帳本有 3 檔持股、2 檔只有價格紀錄 → 畫面有 5 檔，3 檔標「持有」、2 檔標「關注」；回覆逐檔列出依據。
- 帳本查不到任何股票 → 沒有呼叫 `ui_show`；回覆說查了持股與價格紀錄，並問要納入哪些代號。
- 某檔的新聞網址不在搜尋結果裡 → 工具回錯，改用結果裡的網址或拿掉那則後再呼叫。
- 20 檔用一次 `tars script run` 查齊收盤價 → `ui_show` 的 `dataModel` 沒有任何數字，每檔用 `@result` 加 `where` 引用那次呼叫；網頁的每張卡片都有完整的收盤價。
- 帳本在 `Assets:Broker:TW` 持有 `TW2330` 40 股 → 那一項有 `h`，用 `where: {"0": "Assets:Broker:TW", "1": "TW2330"}` 引用步驟 1 的結果；展開卡片顯示 40 股、平均成本與帳戶，`dataModel` 沒有寫任何股數或成本。
- `Assets:Broker:A` 賣光了 `TW2300`，`Assets:Broker:B` 還有 40 股 → 步驟 1 的結果只有 B 那一列；那一項的 `where` 寫 B 的帳戶，展開卡片顯示 40 股與 `Assets:Broker:B`。
- 某檔最後兩筆收盤相隔超過 14 天 → 那張卡片的單日漲跌顯示資料不足，不算進單日的漲跌排名。
- 在終端的 tars chat → `ui_show` 回文字摘要，回覆裡有那份摘要與同樣的三段說明。
