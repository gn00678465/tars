---
name: beancount-ledger
description: 在擁有者的 beancount 帳本（fava）記帳與查帳。擁有者給出支出、收入或轉帳（例如「9/24 晚餐 190（錢包）」），問某天或某月花了多少，問帳本的帳戶、餘額或交易，或要修改、刪除待核准的交易時，先載入這個 Skill。這個入口用入庫的 fava-ledger 腳本，金鑰留在 keyring。
upstream_path: beancount-ledger/SKILL.md
upstream_sha256: 9df4516b2bebabd0ac3c9998501d0e512241bddbd600c6c81cf587181fec115b
---

# 在 beancount 帳本記帳（tars claude 與 agy）

讀帳與寫帳只用入庫的 `fava-ledger` 腳本：`tars script run fava-ledger -- <子指令> ...`。金鑰由 tars 從 keyring 交給腳本。不要用 curl、MCP 或環境變數連帳本，也不要自己找金鑰。

先讀 `../tars-mode/reference/ledger-chat.md`，照它的「用法」「記一筆帳」「讀新增的回應」「查花費」「更新待核准交易」「刪除待核准交易」「分錄核准與已核准交易」做。子指令、回應碼與 key 的規則以它為準。那份寫給 tars chat，下面幾處在這裡不同：

- 它的 `script show fava-ledger` 在這裡是 `tars script show fava-ledger`。
- 核准卡：這裡沒有。執行前的確認由 harness 的權限詢問取代。
- 記帳表單、`ui_show`、`file_read`：這裡沒有。欄位不齊時用一個問題問完。
- `<tars-time>`：這裡沒有。今天的日期用 `date +%F` 取得。
- `<wiki-index>`：這裡沒有。決定帳戶時用 `accounts` 讀一次帳戶清單，同一個對話讀過就沿用。

腳本以結束碼 1 結束、訊息是 `cannot reach the OS keyring` 時，帳本沒有被讀寫。把訊息照實告訴擁有者，請擁有者在自己的電腦前執行一次 `tars script run fava-ledger -- accounts` 允許 tars 讀取 keyring。不要改用其他方式連帳本。
