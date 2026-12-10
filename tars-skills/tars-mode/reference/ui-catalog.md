# 畫面的元件與資料（ui_show）

在遠端網頁把工具結果排成一個畫面時，照這份組 `ui_show` 的輸入。表單（有 `TextField`、`DateTimeInput`、`AccountSelect`、`Button`）照 `ledger-form.md`，不在這裡。終端的 `tars chat` 呼叫畫面會回同樣資料的文字摘要，照它回覆。

## 輸入的形狀

```json
{
  "components": [{ "id": "root", "component": "Column", "children": ["a", "b"] }, ...],
  "dataModel": { ... }
}
```

- `components` 是扁平清單，每個元件有 `id` 與 `component`，`id` 是 `root` 的元件是根。`id` 以英文字母或底線開頭，只能有英數字與底線。子元件用 `children`（id 陣列）、`child`、`detail`、`actions` 或 `Tabs` 的 `tabs[].child` 指名，不能形成迴圈。
- 元件的屬性要讀資料時寫 `{"@path": "/絕對路徑"}`。在 `Collection` 的範本裡寫相對路徑（不加 `/`），指每一項自己的欄位，例如 `{"@path": "closes"}`。
- 寫 `field`、`nameField` 之類的欄位名稱時寫 `a` 或 `a/b`，不加開頭的 `/`。
- 不能有 Vega／Vega-Lite 規格的鍵（`mark`、`encoding`、`$schema`、`data` 等）、函式、動作（`action`）、檢查（`checks`）或 `catalogId`。圖由網頁依固定範本畫。

## 資料：引用與計算，不抄數字

`dataModel` 裡只能直接寫文字：標題、標籤、說明、新聞標題、選項的值。數字、布林與看起來像數字的字串（`2330`、`1,234`、`+12.5%`）都會被拒絕，一律從工具結果引用或計算。

**引用**：`{"@result": "<工具呼叫 id>", "path": "<JSON pointer>"}`。

- 工具呼叫 id 是這個對話裡一次 `tars script run`、`file_read` 或 `mcp_call` 的 id。tars 讀那次的完整結果，給你時被截斷也一樣。結果要是一份完整的 JSON；`tars script run` 讀 stdout。
- `path` 是 JSON pointer，例如 `/stocks`、`/stocks/0/closes`；整份結果寫 `""`。
- 加 `"where": {"欄位": "值"}` 從陣列裡挑出欄位相等的第一項，例如 `{"@result": "p1", "path": "/stocks", "where": {"id": "2330"}}`。`where` 的值是比對用的字串，可以是代號。

**計算**：`{"@calc": "<運算>", "of": <清單>, ...}`。`of` 是引用、`{"@path": "/絕對路徑"}`（讀已填好的 dataModel），或清單。

| 運算 | 結果 |
|---|---|
| `last`、`first` | 最後、第一個值 |
| `count` | 有值的筆數 |
| `min`、`max` | 最小、最大（數字或日期字串） |
| `sum`、`average` | 加總、平均 |
| `change` | 最後一筆減掉 `back` 筆前（預設 1） |
| `changePercent` | 同上，換成百分比 |

- 加 `"field": "欄位"` 先取每一項的欄位再算。
- `change`、`changePercent` 加 `"days": 30, "dates": <日期清單>` 時，比的是日期最接近 30 天前（28 到 35 天）的那一筆，取不到時是空值，網頁顯示資料不足。
- **`each`**：`{"@calc": "each", "of": <物件清單>, "set": {"新欄位": {"calc": "<運算>", "of": "欄位", ...}}}`，替清單的每一項加上算好的欄位，其他欄位照留。`set` 裡的 `of`、`dates`、`field` 都是那一項底下的欄位。

每檔一項、資料來自不同結果時，在 `dataModel` 寫一個物件陣列，每項用引用接起來，再用 `each` 加上算好的欄位：

```json
"rows": [
  { "p": { "@result": "p1", "path": "/stocks", "where": { "id": "2330" } }, "tags": ["台股", "持有"], "market": "TW" }
],
"stocks": { "@calc": "each", "of": { "@path": "/rows" }, "set": {
  "last": { "calc": "last", "of": "p/closes" },
  "d1": { "calc": "changePercent", "of": "p/closes", "back": 1 },
  "m1": { "calc": "changePercent", "of": "p/closes", "days": 30, "dates": "p/dates" }
} }
```

篩選、排序、配色與切換的狀態也放在 `dataModel`，寫文字，例如 `"view": { "market": "all", "sort": "default", "palette": "tw" }`。選擇元件改的是這裡，不會傳回本機端。

## 連結

只有 `Links` 會開連結。網址要是這個對話裡 `tars script run`、`file_read` 或 `mcp_call` 結果裡原樣出現過的 https 網址，可以引用，也可以完整照抄（結尾的標點也照抄）。網頁在新分頁開，旁邊標出網站。其他元件裡的網址只是文字。

## 元件

A2UI 基本元件（照官方 basic catalog）：

| 元件 | 用途 | 屬性 |
|---|---|---|
| `Column`、`Row` | 直排、橫排 | `children`，`justify`，`align` |
| `List` | 清單 | `children`，`direction`，`align` |
| `Text` | 一段文字 | `text`，`variant`：`caption`、`body` |
| `Divider` | 分隔線 | `axis` |
| `Card` | 一張卡片 | `child` |
| `Tabs` | 分頁 | `tabs`：`[{ "title", "child" }]` |

畫面元件（網頁自己的，不限用途）：

| 元件 | 用途 | 屬性 |
|---|---|---|
| `Panel` | 整個畫面的外框：標題、類型、資料截至哪天、配色 | `title`，`label`（例如「儀表板」），`asOf`，`asOfFrom`，`palette`（`tw` 紅漲綠跌、`intl` 綠漲紅跌），`children` |
| `Section` | 有標題的一區，標題旁可放控制項 | `title`，`actions`（一個元件 id），`children` |
| `Group` | 排版：`stack` 直排、`columns` 自動換行的欄、`toolbar` 一列控制項 | `children`，`layout`，`label` |
| `Choice` | 選擇，寫回 `value` 綁定的路徑 | `label`，`value`（`@path`），`options`：`[{ "value", "label" }]`，`variant`：`radio`、`buttons`、`select`、`toggle`（在選項間輪替），`items` 與 `countBy`（在選項旁標出各有幾項，`all` 算全部） |
| `Collection` | 一項一個子元件，可篩選與排序 | `items`，`children`：`{ "componentId", "path" }`（範本與清單的路徑），`filters`：`[{ "field", "value" }]`（值為 `all` 或空字串時不篩），`sort`：`欄位:asc` 或 `欄位:desc`（`default` 照原順序，空值排最後），`layout`：`grid`、`list`，`unit`，`empty` |
| `Ranking` | 某欄位漲幅與跌幅最大的幾項 | `items`，`field`（可綁定，切換用），`nameField`，`codeField`，`format`，`limit`（預設 3），`upTitle`、`downTitle`、`upEmpty`、`downEmpty` |
| `Timeline` | 有日期的事項 | `items`，`show`：`upcoming`（今天以後）、`all`（已過的標示）、`next`（下一件，卡片展開時不顯示），`within`（每項底下的事項清單欄位），`dateField`、`textField`、`tagField`、`codeField`，`limit`，`empty` |
| `Tile` | 一張可展開的卡片：名稱、標籤、數值、漲跌 | `title`，`code`，`tags`，`value`，`prefix`（例如幣別），`changes`：`[{ "label", "value" }]`（百分比），`children`，`detail`（展開後的元件 id） |
| `Sparkline` | 走勢線；`size: large` 加上座標軸與數值表 | `values`，`dates`，`label`（1 到 6 段，照原樣接成圖的說明，空白自己寫），`valueLabel`，`trend`（決定顏色的漲跌值，1 到 3 個，用第一個有漲跌的，例如 `[近 1 月, 單日]`），`size` |
| `Chart` | 折線圖或長條圖，最多 4 個數列 | `type`：`line`、`bar`，`title`，`labels` 與每個數列的 `values`；或 `items` 加 `labelField` 與每個數列的 `field`，`series`：`[{ "name", ... }]`，`unit` |
| `Table` | 表格 | `rows`，`columns`：`[{ "field", "label", "format" }]`，`caption`，`limit` |
| `Links` | 外部連結 | `items`，`titleField`、`urlField`、`sourceField`、`dateField`（預設 `title`、`url`、`source`、`date`），`closedLimit`（卡片收合時顯示幾則），`empty` |
| `Facts` | 幾組標籤與數值 | `items`：`[{ "label", "parts" 或 "range", "empty" }]`，`range` 是 `{ "low", "high", "value", "format" }` |
| `Note` | 一行文字與數值 | `parts`：`[{ "text" }]` 或 `[{ "value", "format", "before", "prefix", "suffix", "optional" }]`；`optional` 的值是空的時，連同 `before`、`suffix` 一起不顯示，否則整行改顯示 `empty` |
| `Metric` | 一個數字與它的變動 | `label`，`value`，`format`，`prefix`，`suffix`，`change`，`changeLabel` |
| `Badge` | 一個短標籤 | `text` |

`format`：`text`、`number`（千分位）、`raw`（數字照原樣，不加千分位）、`signed`（帶正負號）、`percent`（帶正負號的百分比）、`date`。漲跌除了顏色，也用正負號與文字表示。

## 檢查與上限

- 輸入上限 64 KiB、300 個元件、16 層；填好資料後的畫面上限 1 MiB。超過時少放幾項、縮短期間或只引用需要的路徑。
- 工具回錯時，錯誤會指出哪個欄位、為什麼。照錯誤改好再呼叫一次，不要改抄數字。
