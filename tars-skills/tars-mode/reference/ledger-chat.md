---
name: beancount-ledger
description: 在擁有者的 beancount 帳本記帳與查帳。這個入口用入庫的 fava-ledger 腳本，網頁上欄位不齊時顯示記帳表單。
upstream_path: beancount-ledger/SKILL.md
upstream_sha256: 1aab9877072e443311db70f7b360abe972ea2213e955edaf0e088665e6ed02cc
---

# 在 beancount 帳本記帳（tars chat 與遠端網頁）

這是 `beancount-ledger` 在 tars chat 與遠端網頁的版本。這裡讀帳與寫帳都只用入庫的 `fava-ledger` 腳本，透過 `tars` 工具執行。不要找別的方式連帳本。

你只能讀取帳本與新增交易。新增的交易一律是 `!`（待核准）。核准、修改、刪除由擁有者在網頁操作，你不能做。

以擁有者的語言回覆。擁有者寫中文時，用繁體中文與台灣用語。

## 用法

1. 先執行 `script show fava-ledger`，照它列出的用法帶參數。下面的子指令名稱以那份用法為準。
2. `fava-ledger` 會寫到外部，每次執行前擁有者會看到核准卡。被拒絕時不要換個方式再試，問擁有者要怎麼做。
3. 輸出是一行 JSON：成功時有 `status` 與 `body`，fava 拒絕時（結束碼 4）有 `status`、`error`、`message`。直接讀它。

| 動作 | 子指令 |
|---|---|
| 查交易、帳戶、餘額 | `query`，帶 BQL |
| 讀一天或那個月的花費 | `spending`，帶日期 |
| 新增交易 | `add` |

## 記一筆帳

1. 確認日期、金額、付款帳戶（`source`）、品項（`target`）、摘要都有。缺的就問，不猜。
   - 在遠端網頁欄位不齊時，先 `file_read tars-mode/reference/ledger-form.md`，照它呼叫 `ui_show` 顯示表單。顯示後這一輪就結束。
   - 在終端的 tars chat 沒有表單，用一個問題問完缺的欄位。
2. 決定帳戶：先用 wiki 的帳戶對應頁（`<wiki-index>` 裡記帳帳戶的那一頁，還沒讀過就 `file_read` 讀一次）。wiki 頁已經能決定 `source` 與 `target` 時，不要用 `query` 查帳戶。只有 wiki 頁沒有那個帳戶、或對到不只一個時，才查一次帳戶，而且要用的東西放在同一個 BQL 裡，不分開查。
3. 用 `query` 查同一天、同金額的交易，例如 `SELECT date, flag, narration, account, position, links WHERE date = 2026-09-24 AND number = 190`。查到時列出那筆並問擁有者是否仍要新增，不要寫入。
   - 擁有者沒給日期、只說今天或只給時刻時，不要另外查今天的日期：在這一次查詢裡用 `today()`，例如 `SELECT today() AS today, date, flag, narration, account, position, links WHERE date = today() AND number = 128`，`add` 的日期用回應裡的 `today`。
   - 欄位齊全、wiki 頁能決定帳戶時，這一筆總共兩張核准卡：查重複與 `add`。要查帳戶時最多三張。
4. 欄位齊全、查過重複後，直接執行 `add` 寫入。`add` 的核准卡會列出完整的指令與參數，擁有者在那張卡確認，不另外預覽。只有擁有者要求預覽時才帶 `--dry-run`。
   - 帳戶可以寫全名或中文名稱。照擁有者的用詞送出，不要自己換成別的帳戶。
   - 日期寫 `YYYY-MM-DD`，擁有者沒寫年份時用今年。擁有者給了時刻時改用時刻（RFC 3339，帶 `+08:00`），兩者只給一個。
   - `payee`、標籤、`meta` 只有擁有者提到時才帶。標籤只能用英數字與 `- _ / .`，中文放 `meta`，例如 `note=還代墊`。
   - 每筆交易用一個新的 key，只用英數字與 `- _ / .`，例如 `20260924-dinner-190-k3f9`。
5. 把回應中的 `entry` 原文給擁有者看，說明交易是 `!`，要由擁有者核准。

一次記多筆時，每筆各自一個 key。查重複只查一次，條件涵蓋所有日期。

## 讀新增的回應

| 回應 | 意思與動作 |
|---|---|
| 201 | 已寫入。給擁有者看 `entry`。 |
| 200，`created` 為 false | 擁有者要求預覽而帶了 `--dry-run` 時是預覽，沒有寫入。沒帶時是同一個 key 已寫入過，帳本沒有變，告訴擁有者這筆已存在。 |
| `key_conflict` | 這個 key 已用在另一筆交易。不要換 key 重送，先問擁有者。 |
| `ambiguous_account` | 列出候選帳戶，問擁有者要哪一個。 |
| `unknown_account`、`invalid_account_name` | 用 `query` 讀帳戶清單，告訴擁有者找不到哪個帳戶，列出相近的帳戶。不要猜。 |
| 其他 422 | 依 `message` 修正該參數後重送，沿用同一個 key。 |
| 結束碼 1、逾時 | 不確定有沒有寫入。以同一個 key 與完全相同的參數重送一次。 |
| 結束碼 3 | 腳本的金鑰有問題。告訴擁有者，請擁有者在自己的終端處理。不要自己找金鑰。 |
| 403 | 這個動作不開放給 agent。不要換方式重試。 |

## 查花費

擁有者問某一天花了什麼、某天或那個月的合計、還有哪些花費待核准時，用 `spending`，不要自己寫 BQL。其他問題用 `query`，例如一段日期區間、某個帳戶的交易、餘額。問「這個月」時送這個月的任一天，讀 `month`。

- `transactions`：那天有費用的交易。`flag` 是 `!` 時待核准，`*` 是已核准。`name_zh` 是帳戶的中文名稱，回覆時優先用它。
- `month.total`：那個月每種幣別的費用淨額，含待核准的交易。`month.pending` 只算待核准的。
- 不同幣別分開列，不要自己加總。
- `ledger_errors` 大於 0 時，帳本有錯誤，合計可能不完整。告訴擁有者，請擁有者到 fava 網頁檢查。
- 剛新增或剛核准後數字看起來沒更新時，再讀一次。

擁有者要合計時，用 `query` 的 `sum(position)` 算，並寫出算式。

## 核准、修改、刪除

擁有者要你核准、修改或刪除交易時，說明你做不到，也不要找別的方式做。核准在 tars 網頁的「紀錄」→「花費」分頁按「核准」；修改與刪除在 fava 網頁做。要改日期、金額或帳戶時，請擁有者在 fava 刪掉原本那筆，用 `query` 確認刪掉了，再用新的 key 寫入一筆正確的交易。
