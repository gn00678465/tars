---
name: beancount-ledger
description: 在擁有者的 beancount 帳本記帳與查帳。這個入口用入庫的 fava-ledger 腳本，網頁上欄位不齊時顯示記帳表單。
upstream_path: beancount-ledger/SKILL.md
upstream_sha256: f5b815b3418521bebb7c2e6b20d62ed0b724af800099fe177de32e57cc945dc9
---

# 在 beancount 帳本記帳（tars chat 與遠端網頁）

這是 `beancount-ledger` 在 tars chat 與遠端網頁的版本。這裡讀帳與寫帳都只用入庫的 `fava-ledger` 腳本，透過 `tars` 工具執行。不要找別的方式連帳本。

你可以讀帳本、新增交易，並在擁有者同意後更新或刪除待核准（`!`）的交易。新增與更新後的交易一律是 `!`。已核准（`*`）的交易只有擁有者能在 fava 網頁修改或刪除。分錄核准（把 `!` 改成 `*`）只由擁有者在 fava 網頁做，你不能做。

以擁有者的語言回覆。擁有者寫中文時，用繁體中文與台灣用語。

## 用法

1. 先執行 `script show fava-ledger`，照它列出的用法帶參數。下面的子指令名稱以那份用法為準。
2. `fava-ledger` 會寫到外部。擁有者在本機設定成網頁 Auto 模式自動執行的子指令不出核准卡，沒列入的子指令每次執行前都會出動作核准卡。`delete` 不建議列入自動執行清單，但無論設定為何，執行 `delete` 前都要先列出那一筆的完整 `entry`，取得擁有者明確同意。被拒絕時不要換個方式再試，問擁有者要怎麼做。
3. 輸出是一行 JSON：成功時有 `status` 與 `body`，fava 拒絕時（結束碼 4）有 `status`、`code`、`message`。`update`、`delete` 被拒時可能另有 `id` 與 `entry`，是那筆交易目前的樣子；`write_state_unknown` 時可能另有 `pending`，列出結果不明的寫入。直接讀它。

| 動作 | 子指令 |
|---|---|
| 查交易、餘額 | `query`，帶 BQL |
| 讀一天或那個月的花費 | `spending`，帶日期 |
| 讀完整帳戶清單（含中文名稱與沒有交易的帳戶） | `accounts` |
| 新增交易 | `add` |
| 更新待核准交易 | `update` |
| 刪除待核准交易 | `delete` |

## 記一筆帳

1. 確認日期、金額、付款帳戶（`source`）、品項（`target`）、摘要都有。缺的就問，不猜。
   - 在遠端網頁欄位不齊時，先 `file_read tars-mode/reference/ledger-form.md`，照它呼叫 `ui_show` 顯示表單。顯示後這一輪就結束。
   - 在終端的 tars chat 沒有表單，用一個問題問完缺的欄位。
2. 決定帳戶：先用 wiki 的帳戶對應頁（`<wiki-index>` 裡記帳帳戶的那一頁，還沒讀過就 `file_read` 讀一次）。wiki 頁已經能決定 `source` 與 `target` 時，不要讀帳戶清單。wiki 頁沒有那個帳戶、或對到不只一個時，用 `accounts` 讀一次帳戶清單，同一個對話讀過就沿用。不要用 `query` 查帳戶。清單裡 `name_zh` 對到擁有者的用詞時，直接用那個帳戶。
3. 用 `query` 查同一天、同金額的交易，例如 `SELECT date, flag, narration, account, position, links WHERE date = 2026-09-24 AND number = 190`。查到時列出那筆並問擁有者是否仍要新增，不要寫入。
   - 擁有者沒給日期、只說今天或只給時刻時，不要另外查今天的日期：在這一次查詢裡用 `today()`，例如 `SELECT today() AS today, date, flag, narration, account, position, links WHERE date = today() AND number = 128`，`add` 的日期用回應裡的 `today`。
   - 欄位齊全、wiki 頁能決定帳戶時，這一筆總共兩張核准卡：查重複與 `add`。要讀帳戶清單時最多三張；擁有者把 `accounts` 設成自動執行時，讀帳戶清單不出卡。
4. 欄位齊全、查過重複後，直接執行 `add` 寫入。`add` 的核准卡會列出完整的指令與參數，擁有者在那張卡確認，不另外預覽。只有擁有者要求預覽時才帶 `--dry-run`。
   - 帳戶可以寫全名或中文名稱。照擁有者的用詞送出，不要自己換成別的帳戶。
   - 日期寫 `YYYY-MM-DD`，擁有者沒寫年份時用今年。擁有者給了時刻時改用時刻（RFC 3339，帶 `+08:00`），兩者只給一個。
   - `payee`、標籤、`meta` 只有擁有者提到時才帶。標籤只能用英數字與 `- _ / .`，中文放 `meta`，例如 `note=還代墊`。
   - 每筆交易用一個新的 key，只用英數字與 `- _ / .`，例如 `20260924-dinner-190-k3f9`。
5. 把回應中的 `entry` 原文給擁有者看，說明交易是 `!`，要由擁有者做分錄核准。

一次記多筆時，每筆各自一個 key。查重複只查一次，條件涵蓋所有日期。

## 讀新增的回應

先看 stdout JSON 的 `status`、`code`、`message`，再看結束碼。stdout 有 JSON 錯誤時，照下表那個錯誤的列處理，不照結束碼的列。

| 回應 | 意思與動作 |
|---|---|
| 201 | 已寫入。給擁有者看 `entry`。 |
| 200，`created` 為 false | 擁有者要求預覽而帶了 `--dry-run` 時是預覽，沒有寫入。沒帶時是同一個 key 已寫入過，帳本沒有變，告訴擁有者這筆已存在。 |
| `key_conflict` | 這個 key 已用在另一筆交易。不要換 key 重送，先問擁有者。 |
| 409 `write_state_unknown` | 先前有一筆寫入結果不明，fava 擋下同一個帳本檔或 key 的後續寫入。不要重送，也不要換子指令或換 key 再寫。把 `pending`（有的話）與 `message` 的指示照實告訴擁有者，依 `message` 分辨處置：說記錄在 `.agent-api-write-unknown.json` 時，請擁有者到 fava 檢查並修好帳本，再刪掉那個檔案或其中那一筆；說那個檔案讀不到時，請擁有者檢查並修好帳本，再刪掉那個檔案；說沒能記下、要重啟 fava 時，阻擋只在 fava 的記憶體裡，請擁有者先檢查並修好帳本，再重啟 fava。只刪檔沒有用，沒修好就重啟會失去阻擋。 |
| `ambiguous_account` | 列出候選帳戶，問擁有者要哪一個。 |
| `unknown_account`、`invalid_account_name` | 用 `accounts` 讀帳戶清單，告訴擁有者找不到哪個帳戶，列出相近的帳戶。不要猜。 |
| 其他 422 | 依 `message` 修正該參數後重送，沿用同一個 key。 |
| 500（`status` 是 `500`，或 `code` 是 `write_error`） | 寫入失敗，帳本可能已經改了。這一列優先於「結束碼 1」：腳本的結束碼雖然是 1，絕不重送 `add` 或 `buy --write`。把 `message` 照實告訴擁有者，它寫了 `.agent-api-write-unknown.json` 的處理方式，或要擁有者修好帳本後重啟 fava。請擁有者檢查並修好帳本、照 `message` 處理後，再問要不要重記。 |
| 結束碼 1、逾時、結果寫「結果不明」或「中斷」（不含 stdout 已有 `status` 為 `500` 的錯誤） | 不確定有沒有寫入。以同一個 key 與完全相同的參數重送一次。 |
| 結束碼 3 | 腳本的金鑰有問題。告訴擁有者，請擁有者在自己的終端處理。不要自己找金鑰。 |
| 403 | 這個動作不開放給 agent。不要換方式重試。 |

## 查花費

擁有者問某一天花了什麼、某天或那個月的合計、還有哪些花費待核准時，用 `spending`，不要自己寫 BQL。其他問題用 `query`，例如一段日期區間、某個帳戶的交易、餘額。問「這個月」時送這個月的任一天，讀 `month`。

- `transactions`：那天有費用的交易。`flag` 是 `!` 時待核准，`*` 是已核准。`name_zh` 是帳戶的中文名稱，回覆時優先用它。
- `month.total`：那個月每種幣別的費用淨額，含待核准的交易。`month.pending` 只算待核准的。
- 不同幣別分開列，不要自己加總。
- `ledger_errors` 大於 0 時，帳本有錯誤，合計可能不完整。告訴擁有者，請擁有者到 fava 網頁檢查。
- 剛新增或剛做完分錄核准後，數字看起來沒更新時，再讀一次。

擁有者要合計時，用 `query` 的 `sum(position)` 算，並寫出算式。

## 更新待核准交易

擁有者要改一筆還沒做分錄核准的交易（日期、金額、帳戶、摘要等）時，用 `update`。

1. 先用 `query` 讀出那一筆的 `id` 與完整的 `entry`。不要只依 `spending` 動手或拼湊欄位：`spending` 只列有費用 posting 的交易，轉帳與買股不在裡面；它也只有費用摘要，沒有 `payee`、標籤、`meta`、`@` 價格與其他 posting。
   - `id` 是那筆交易目前版本的識別，交易改過或在檔案中的位置變了就不同。每次更新或刪除前都重新讀，不要沿用之前記下的 `id`。
   - 知道 `key` 時：`SELECT DISTINCT id, entry WHERE 'ik-<key>' IN links`。
   - 不知道 `key`，或是轉帳、沒有手續費的買股時：`SELECT DISTINCT id, entry WHERE date = 2026-08-06`，用日期、摘要、金額比對。
   - `entry` 是 fava 解析後的交易：自動補平的金額會寫出來，手寫的註解不在裡面。它不是帳本檔案裡的原文。
   - 對不出唯一的一筆，或欄位、註解無法確定時，不要猜也不要寫入，請擁有者在 fava 網頁處理。
   - `flag` 是 `*` 時不要更新，請擁有者到 fava 網頁修改。
2. 原交易是買股、有兩個以上的費用 posting（拆帳），或帶 `@` 價格時，不用 `update`。買股先 `delete`，再用新的 key 以 `buy --write` 重記。`delete` 成功而 `buy --write` 失敗時，立刻告訴擁有者「原交易已刪除，重記失敗」，附上原交易的完整 `entry`，協助重記。拆帳與價格請擁有者在 fava 網頁修改。
3. `update` 送完整的交易，不是只送要改的欄位。沒改的欄位照讀出的 `entry` 填回：日期、兩個帳戶、金額、摘要、`payee`、標籤、`meta`。一定要帶 `--date` 或 `--time`。
4. 一律帶 `--id`，用步驟 1 剛讀出的 `id`；沒有 `--id` 時腳本以結束碼 2 拒絕。交易有 `ik-` 開頭的 link 時另帶 `--key`（link 去掉 `ik-`），用來確認是同一筆。
5. 執行前，在同一則回覆列出讀出的 `entry` 和要改的欄位。只有擁有者要求預覽時才帶 `--dry-run`。

更新或刪除後要確認那一筆目前的樣子時，用 `query` 查，不要用 `spending`：那一筆不在 `spending` 裡，不代表它已經不在帳本。
- 帶了 `--key`：用 `SELECT DISTINCT id, entry WHERE 'ik-<key>' IN links` 查。
- 只帶 `--id`：查那一天的完整交易，用 `SELECT DISTINCT id, entry WHERE date = 2026-08-06`，以日期、摘要、金額比對。
- 對不出唯一的一筆時，直說結果不明，請擁有者在 fava 網頁確認。不要重送，也不要說已經改了或刪了。

| 回應 | 意思與動作 |
|---|---|
| 200，`updated` 為 true | 已更新，交易仍是 `!`。給擁有者看 `previous`（原本）與 `entry`（更新後）。回應的 `id` 是新版本的 `id`；`id` 是 null 時用 `query` 重讀。 |
| 200，`updated` 為 false，有 `dry_run` | 預覽，沒有寫入。 |
| 200，`updated` 為 false，沒有 `dry_run` | 送出的內容和原本一樣，帳本沒有變。告訴擁有者。 |
| 404 `not_found` | 找不到那一筆。用 `query` 查 `links` 確認，不要改別筆。 |
| 409 `stale` | 那一筆在你讀過之後變了。用 `query` 重讀那一筆，把目前的內容給擁有者看，再問要怎麼改。 |
| 409 `approved` | 已做過分錄核准。請擁有者到 fava 網頁修改。 |
| 409 `not_pending`、`not_editable` | 不是你能改的待核准交易。請擁有者到 fava 網頁修改。 |
| 409 `not_updatable` | 買股交易不能更新。改用 `delete`，再用新的 key 以 `buy --write` 重記。 |
| 409 `key_mismatch` | `id` 與 `key` 不是同一筆。重讀那一筆，不要猜。 |
| 409 `ambiguous_key` | 不只一筆交易帶同一個 key。請擁有者到 fava 網頁處理，不要繼續改或刪。 |
| 409 `write_state_unknown` | 處理方式同「讀新增的回應」那一列：不要重送，依 `message` 分辨是刪狀態檔，還是先修好帳本再重啟 fava。`pending` 不一定有。 |
| 422 | 缺 `id` 時 `field` 是 `id`、`code` 是 `missing`：用 `query` 重讀那一筆取得 `id` 再送。其他同新增交易，依 `message` 修正後重送。 |
| 500 `write_error` | 不確定改了沒有。不要重送。`message` 寫了狀態檔或 fava 記憶體裡的阻擋要怎麼處理，照實告訴擁有者，請擁有者到 fava 網頁檢查。 |
| 結束碼 1、結果寫「結果不明」（不含 stdout 已有 `status` 為 `500` 的錯誤） | 不確定有沒有改。照上面的方式用 `query` 查那一筆：已經是新內容就告訴擁有者；確定還是舊內容，才以完全相同的參數重送一次。 |

## 刪除待核准交易

1. 找到那一筆的方式同更新，`--id` 與 `--key` 的帶法也相同。`flag` 是 `*` 時不要刪，請擁有者到 fava 網頁刪除。
2. 執行 `delete` 前，先在一則回覆列出用 `query` 讀出的那一筆完整 `entry`，問擁有者是否刪除，然後結束這一輪。擁有者明確同意後才執行 `delete`。`delete` 沒列入自動執行清單時，執行時還會出核准卡。

| 回應 | 意思與動作 |
|---|---|
| 200，`deleted` 為 true | 已刪除。給擁有者看被刪的 `entry`。要重記時，用新的 key 以 `add` 寫入，被刪交易的 key 不能再用。 |
| 404 `not_found`、409 `stale` | 照更新一節的方式用 `query` 確認那一筆還在不在。不要改刪別筆。 |
| 409 `ambiguous_entry` | 帳本有完全相同、沒有 key 的另一筆待核准交易，刪一筆可能刪錯。請擁有者到 fava 網頁處理，不要繼續刪。 |
| 409 `approved`、`not_pending`、`not_editable`、`key_mismatch`、`ambiguous_key`、`write_state_unknown`、500 | 處理方式同更新。 |
| 結束碼 1、結果寫「結果不明」（不含 stdout 已有 `status` 為 `500` 的錯誤） | 不要直接重送。照更新一節的方式用 `query` 查那一筆，不要用 `spending` 推斷已刪除：確定已經不在才告訴擁有者刪掉了；確定還在，才以完全相同的參數重送一次。 |

## 分錄核准與已核准交易

擁有者要你做分錄核准時，說明你做不到，也不要找別的方式做。分錄核准是擁有者在 fava 網頁把交易的 `!` 改成 `*`。待核准交易的修改與刪除照上面兩節。已核准（`*`）的交易要改或刪時，請擁有者在 fava 網頁操作。
