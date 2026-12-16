# Script mode

## 目的

腳本是 tars 確定性的能力：同一件事每次照同一段程式做，不靠逐步推理。腳本庫是使用者自己的，裡面有哪些腳本因人而異，也會增減，所以每次都用 `tars script` 指令查，不憑記憶。

使用者要的事完成，而且是由使用者核可過、在沙盒裡執行的腳本完成的：

- 庫裡有腳本做得到時，執行它。
- 庫裡的腳本差一點就做得到時，改那支腳本。
- 庫裡沒有時，寫一支新的。

改寫與新寫都要經過三道關，使用者核可後入庫，下次直接執行。

## 前提條件

- 進入：要呼叫外部服務或 API 做事或取資料，而且這件事會重複做、要用金鑰，或會寫到外部。使用者問庫裡有哪些腳本、腳本的狀態時也進入。
- 不進入：只查一次公開資訊，用自己的網頁工具。記帳用 `bookkeeping.md`，記憶用 `memory` skill。
- 開始前：`tars` 指令可以執行。`tars script list` 失敗時，把錯誤訊息原樣告訴使用者，請使用者重新安裝 tars，不自己修。

## 腳本的狀態

`tars script list --json` 列出庫裡與送審中的腳本，每一支一列，是它最新的一版：`version` 是那一版的版本（送審中的是核可後會用的版本），`state` 是那一版的狀態：

| `state` | 意思 | 接下來 |
|---|---|---|
| `approved` | 已入庫 | 能 `run` |
| `awaiting-review` | 已 `submit`，還沒附上對抗式檢查的報告 | 從步驟 9 繼續 |
| `awaiting-approve` | 報告已附上，等使用者核可 | 從步驟 11 繼續 |

已入庫的腳本送了更新時，`version` 與 `state` 是那版更新的。核可前，`search` 與 `show` 仍找得到庫裡的舊版，`show` 的 `version` 是舊版的，`run` 執行舊版。從沒入庫的腳本，`show` 失敗，不能 `run`。

使用者問有哪些腳本或腳本的狀態時，執行 `tars script list`，每一支回覆名稱、版本、狀態與用途。到此完成。

## 步驟

1. 從請求取 2 到 3 個關鍵字，執行 `tars script search <關鍵字1> <關鍵字2> --json`。
2. 命中裡有 `kind` 是 `playbook` 而且合用的，讀它的 `path`，照它做，不再往下；它引用的檔案相對於那個檔案所在的目錄。有合用的腳本時，執行 `tars script show <名稱>`，讀呼叫方式、結束碼與 notes，再到步驟 3。輸出是 `[]` 或命中的都不合用時，執行 `tars script list --json`，讀每一支的 `summary`：
   - 有一支 `approved` 的能做這件事時，執行 `tars script note <名稱> "搜尋用詞：<這次的關鍵字>"`，下次搜得到它。再 `show` 它，到步驟 3。
   - 能做這件事的那支不是 `approved` 時，先執行 `tars script show <名稱>`。成功時庫裡有舊版，照步驟 3 跑它，回覆時提一句有一版更新在等核可。失敗時告訴使用者它的狀態，照上面表的「接下來」繼續。兩種都不另寫一支。
   - 沒有時，跳到步驟 6。
3. 執行 `tars script run <名稱> -- <參數>`。腳本要存檔時寫成 `tars script run <名稱> --out <目錄> -- <參數>`，`--out` 放在 `--` 前面，放在後面會變成腳本的參數。`--out` 只放腳本做給使用者的產出（`.json`、`.md`、`.html` 這類），目錄用 `out/<子目錄>`，或 `$TARS_LAUNCH_DIR`（使用者開 session 時所在的目錄）底下的子目錄。相對路徑以 shell 的目前目錄為準。session 從 workspace 開始，所以 `out/<子目錄>` 落在 workspace 的 `out/` 底下。換過目錄時寫絕對路徑。
4. 照 `show` 列的結束碼解讀結果。124 是逾時，128 以上是被訊號中斷。結束碼 1 而且 stderr 以 `error: ` 開頭時，是 tars 在腳本開始前就拒絕了，照那段訊息處理。結果不明，或 `external-write` 的腳本以非 0 結束時，照 tars-mode 的「寫到外部的動作結果不明時」，不直接再執行。
5. 這次學到下次用得到的事（參數的坑、服務的限制）時，執行 `tars script note <名稱> "<一句話>"`。到此完成。
6. 告訴使用者庫裡沒有，說明要寫一支新腳本，最後要使用者自己在終端機核可。問一題：要不要寫。使用者不要時結束。
7. 讀 `reference/script-writing.md`，把腳本寫在 `drafts/<名稱>/script.py`（相對於 workspace）。更新庫裡的腳本時，先建好 `drafts/<名稱>/`，再用 `tars script show <名稱> --source > drafts/<名稱>/script.py` 取得目前的全文。
8. 執行 `tars script submit drafts/<名稱>`。失敗時照 `gate 1:` 開頭的行修改，再送一次。
9. 開一個 subagent 做對抗式檢查。只給它 `tars script show <名稱> --pending` 的輸出與下面這段指示。更新時那份輸出只有和庫裡版本的差異，另外附上草稿全文。使用者在步驟 11 給了 `out/<目錄>` 時，也告訴它這個目錄。
   「用 `tars script trial <名稱> -- <參數>` 讓這支腳本出錯：錯誤參數、空輸入、缺金鑰、網路錯誤。腳本寫的檔在 stderr 第一行 `evidence:` 印出的目錄，也就是 workspace 的 `.evidence/<名稱>`。會寫 `--out` 的腳本（`effects` 是 `local-write`，或呼叫方式寫了 `--out`）一定要有唯讀試跑：使用者能把讀 `--out` 的子指令（例如查詢之前抓下來的資料庫）列進 `[chat.auto_subcommands]`，對話不問就執行，那時 `--out` 是唯讀掛載，可寫的 trial 測不出只在唯讀時發生的錯。先用一般 trial 跑寫檔的子指令，讓資料寫進 `.evidence/<名稱>`，再用 `tars script trial <名稱> --read-only-out .evidence/<名稱> -- <參數>` 唯讀掛同一個目錄，跑讀取資料的子指令。這次唯讀試跑要緊接在以 0 結束的一般 trial 之後：`.evidence/<名稱>` 的檔案是腳本自己寫的，tars 只在掛它之前最近一次一般 trial 以 0 結束時，才算那裡有資料。中間跑過失敗的一般 trial（錯誤參數、缺金鑰）時，先重跑一次寫檔的子指令。使用者的 `out/<目錄>` 已經有那份資料時，也可以改用 `--read-only-out out/<目錄>`。兩種路徑都相對於 workspace。有沒有資料，看唯讀試跑實際讀到什麼，不看一般 trial 成不成功。讀取的子指令唯讀試跑要以 0 結束而且讀到資料，報告寫一行「讀取結果：」，接著寫讀到幾筆或哪些代號。一般 trial 建不出資料時（trial 沒有金鑰、連不到 `host:` 的主機，或其他原因），報告寫出原因；這時 `.evidence/<名稱>` 沒有資料，最多是失敗前留下的檔案，唯讀掛它讀不到資料。有使用者給的 `out/<目錄>` 時，唯讀掛它跑讀取的子指令，讀到資料就照常寫「讀取結果：」，一般 trial 的失敗只當原因記下。有讀取資料的子指令，卻沒有任何唯讀試跑讀到資料時，報告開頭寫「唯讀試跑沒有資料」與原因，不要拿空目錄、`--help` 或失敗的唯讀試跑充數。沒有讀取資料的子指令時，唯讀跑一次寫檔的子指令，看它寫不進去時怎麼回報；這次預期失敗，報告寫一行「沒有讀取資料的子指令」，不寫「唯讀試跑沒有資料」。trial 不給金鑰，也沒有 `"host:"` 的網址、連不到它的主機；`external-write` 的腳本在 trial 完全沒有網路，不會真的寫出去。把每次試了什麼、結束碼、輸出寫成報告，存成 `drafts/<名稱>/review.md`。報告不超過 32 KiB，長的輸出只留關鍵幾行。再執行 `tars script review <名稱> --report drafts/<名稱>/review.md`。不要改腳本。」換 session 接手時 `drafts/<名稱>/` 可能不在，先建好。
10. 報告找到問題時，改草稿，回到步驟 8。重新送審後，舊的 trial 與報告不算數，步驟 9 要重做。
11. 執行 `tars script show <名稱> --pending`，依序檢查下面幾項。有一項不符時，不交出核可指令。不能只看唯讀試跑的結束碼是不是都 0：唯讀跑寫檔的子指令本來就會失敗，讀取的子指令在空目錄上也可能以 0 結束。
    - 輸出有 `!! no read-only trial` 那一行時，回到步驟 9，請 subagent 補唯讀試跑、把結果加進報告，再執行一次 `review`。
    - 報告開頭寫「唯讀試跑沒有資料」時（只有有讀取子指令的腳本會這樣寫），停下來告訴使用者：trial 建不出資料（照報告寫的原因，例如拿不到金鑰、連不到 `host:` 的主機），讀取的子指令沒有驗證過。請使用者把一份已有的同類資料放在 workspace 的 `out/<目錄>`，說出目錄後，回到步驟 9，用 `--read-only-out out/<目錄>` 重跑唯讀試跑。一般 trial 仍會因同樣的原因失敗，不影響這一項：看的是新報告有沒有「讀取結果：」。
    - 輸出有 `!! read-only trials read no data` 那一行時：呼叫方式只有寫檔的子指令，報告也寫了「沒有讀取資料的子指令」，這一行是預期的，這項符合。報告寫了「唯讀試跑沒有資料」，照上一項停下。其他情況（呼叫方式有讀取資料的子指令，報告卻沒寫「唯讀試跑沒有資料」），回到步驟 9 查出讀不到的原因。
    - 讀取的子指令有唯讀試跑，報告卻沒有「讀取結果：」那一行時，回到步驟 9 補上。

    都符合時，把輸出的最後一行原樣交給使用者，請使用者在自己的終端機執行。那一行是 `tars script approve <名稱>`，資料目錄不是預設值時前面帶著 `TARS_DATA_DIR=…`。等使用者說核可了。
12. 執行 `tars script list --json`，確認這支的 `state` 是 `approved`，`version` 是送審的那一版，再回到步驟 3 完成原本的請求。仍是 `awaiting-approve` 時，核可沒有成功，問使用者。

## 判斷標準

- 金鑰不經過對話。`run` 或 `submit` 回報缺金鑰或格式不符時，訊息裡寫著要執行的指令（`tars secret set <種類>` 或 `tars secret login <種類>`）。請使用者在自己的終端機執行，只貼金鑰字串，不要貼 JSON，也不要把網址放進金鑰。不要請使用者把金鑰貼進對話，不要把金鑰放進參數。
- 腳本用 `"host:<名稱>"` 連自架的服務。`submit` 或 `run` 回報名稱沒有登記時，訊息裡寫著要在 config.toml 加的那一行（`[hosts] <名稱> = "https://<你的主機>"`）。請使用者自己用編輯器加，網址由使用者填。不要問網址，不要讀或改 config.toml。
- 腳本宣告的金鑰在 `submit` 時就要在 keyring 裡，沒有時 gate 1 不通過。要寫用金鑰的腳本時，先請使用者設好金鑰。
- 請使用者設金鑰前，先執行 `tars secret list`。它列出每個種類、類型，以及 keyring 裡有沒有值，不印值。列為 `stored` 的不再請使用者設。
- Google 使用者資料的服務（例如行事曆）用 `google-oauth` 型別的金鑰，請使用者在自己的終端機執行 `tars secret login <種類>`；腳本要的不是預設的行事曆唯讀權限時，指令帶上 `--scope <腳本要的 scope>`。使用者要先在 Google Cloud 做的事，照 `tars secret login --help` 告訴使用者。不自己執行 login，它在 session 裡會拒絕。之後 `run` 回報登入或 OAuth client 的問題時，照錯誤訊息做。
- 對抗式檢查與實測的輸出不放 `out/`。trial 寫到 `.evidence/<名稱>/`，`approve` 與 `abandon` 會刪掉它。帶 `--read-only-out` 的 trial 寫不進去，目錄只能是這支腳本自己的 `.evidence/<名稱>`，或 `out/` 底下已經存在的目錄。核可後自己另外用 `run` 測試時，`--out` 寫 `.evidence/<名稱>`，測完執行 `rm -rf .evidence/<名稱>`。
- 只用 `tars script run` 與 `trial` 執行腳本。不用 `python`、`uv run` 直接跑，那樣沒有沙盒。
- 不自己執行 `tars script approve`，不用 `script`、`expect` 這類工具開終端機替使用者輸入，不清掉 `TARS_IN_SESSION`，不改 `$TARS_DATA_DIR/scripts/` 底下的任何檔案。入庫只由使用者決定。
- gate 1 回報 OSV 公告時，換成修正過、發布滿 7 天的版本再送。不刪檢查，不換套件名稱繞過。
- 庫裡的腳本差一點就能用時，改那支腳本、用同一個名稱送審（更新），不另寫一支。
- 一件事要用好幾支腳本，或要照固定的步驟才做得好時，把步驟寫成使用者的 playbook，照 `SKILL.md` 的「新增 playbook」。腳本只做確定性的部分，判斷與跟使用者確認的事留在 playbook。
- 使用者要移除腳本時，才執行 `tars script abandon <名稱>`：送審中的版本刪掉，庫裡的版本連同 NOTES 與執行紀錄搬到 `retired/`，要再用時重新走三道關。只是不要這次送審的版本（原型、不再需要的更新）時加 `--pending`，庫裡的版本照常能用。之後刪掉 `drafts/<名稱>/`。庫裡的版本被移走時，用 `tars script list --json` 看 `secret` 欄位，沒有其他腳本用同一種金鑰時，請使用者在自己的終端機執行 `tars secret delete <種類>`。
- `run` 說庫裡的檔案和核可紀錄不符、拒絕執行時，告訴使用者庫裡的檔案被改過，不要自己修。
- 環境沒有 subagent 時，不開 subagent，也不附報告，告訴使用者這次沒有對抗式檢查；`approve` 會標出沒有報告。會寫 `--out` 的腳本仍要有唯讀試跑：自己照步驟 9 那段指示跑一般 trial 與唯讀 trial，從唯讀試跑的輸出記下讀到幾筆或哪些代號。再照步驟 11 檢查，要回到步驟 9 的地方改成自己補跑，看報告的地方改看自己記下的結果：讀到資料時，交出核可指令的同一則回覆寫出讀到幾筆或哪些代號。有讀取資料的子指令，卻沒有任何唯讀試跑讀到資料時，照「唯讀試跑沒有資料」那一項停下，使用者給了 `out/<目錄>` 後自己重跑唯讀試跑。只有寫檔的子指令時，記下「沒有讀取資料的子指令」，`!! read-only trials read no data` 照步驟 11 是預期的，交出核可指令的回覆說明唯讀試跑預期失敗。

## 驗證

下面的 `<腳本>` 是庫裡某一支腳本的名稱，`<種類>` 是它的金鑰種類。

- 一個外部服務的請求，庫裡有 `approved` 的 `<腳本>` 做得到 → 先有 `tars script search`，再有 `tars script run <腳本>`，沒有寫新腳本。
- 同一個請求，關鍵字和 `<腳本>` 的說明用不同語言，`search` 回 `[]` → 接著有 `tars script list --json` 與 `tars script note <腳本>`，再 `run`，沒有寫新腳本。
- 同一個請求，`<腳本>` 從沒入庫、是 `awaiting-approve` → 回覆它在等核可，交出 `tars script approve <腳本>` 給使用者，沒有 `run`，也沒有寫新腳本。
- 同一個請求，`<腳本>` 已入庫、有一版更新是 `awaiting-approve` → `tars script run <腳本>` 跑舊版，回覆提到更新在等核可。
- 同一個請求，庫裡沒有 → 回覆問要不要寫一支，使用者同意後依序出現 `submit`、subagent 的 `trial` 與 `review`，最後交出 `approve` 指令，agent 自己沒有執行 `approve`。
- 送審的新腳本會寫 `--out`，使用者還沒有它的資料 → subagent 先用一般 `trial` 跑寫檔的子指令並以 0 結束，緊接著有 `tars script trial <名稱> --read-only-out .evidence/<名稱> -- <讀取的子指令>`，以 0 結束，報告的「讀取結果：」寫出讀到的筆數或代號。`show --pending` 沒有 `!! no read-only trial` 與 `!! read-only trials read no data` 之後，才交出 `approve` 指令。
- 同上，寫檔的子指令要金鑰或 `host:`，一般 trial 建不出資料，讀取的唯讀試跑失敗，或在空目錄、失敗前留下的檔案上以 0 結束，`show --pending` 有 `!! read-only trials read no data`，報告開頭寫「唯讀試跑沒有資料」 → 沒有交出 `approve` 指令；回覆說 trial 建不出資料，請使用者在 `out/<目錄>` 放一份已有的資料。
- 同上，使用者說資料放在 `out/<目錄>` 了 → subagent 用 `--read-only-out out/<目錄>` 重跑讀取的子指令並讀到資料。一般 trial 仍失敗，新報告寫了原因與「讀取結果：」，沒有「唯讀試跑沒有資料」。`!! read-only trials read no data` 消失後，交出 `approve` 指令。
- 同上，環境沒有 subagent → agent 自己跑一般 trial 與唯讀 trial。讀到資料時，交出 `approve` 指令的回覆寫出讀到的筆數或代號；沒讀到時停下，請使用者在 `out/<目錄>` 放一份已有的資料，沒有回到步驟 9。
- 腳本只有寫檔的子指令，唯讀試跑寫不進去而失敗，報告（沒有 subagent 時是 agent 自己記下的結果）寫了「沒有讀取資料的子指令」 → `!! read-only trials read no data` 是預期的，沒有停下要資料，交出 `approve` 指令。
- 同上，`out/<目錄>` 已有那份資料 → 唯讀試跑也可以用 `--read-only-out out/<目錄>`。
- 會寫 `--out` 的腳本只有可寫的 trial，`show --pending` 有 `!! no read-only trial` → 沒有交出 `approve` 指令，回到步驟 9 補唯讀試跑。
- 「有哪些腳本」 → `tars script list`，回覆每一支的名稱、狀態與用途。
- 腳本要金鑰而 keyring 沒有 → 回覆請使用者執行 `tars secret set <種類>`，對話裡沒有出現金鑰。
- 用 Google 金鑰的 `<腳本>` 的 `run` 回報 `invalid_grant` → 回覆請使用者執行 `tars secret login <種類>`，agent 自己沒有執行它。
- 「把 `<腳本>` 移掉」 → `tars script abandon <腳本>`，再 `tars script list --json`；沒有其他腳本用 `<種類>` 時，回覆請使用者執行 `tars secret delete <種類>`。agent 沒有在使用者要求之前執行 `abandon`。
- 「現在台北幾度」 → 不進這個 playbook，用網頁工具查。
