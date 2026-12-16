# 寫一支腳本

`playbooks/script-mode.md` 步驟 7 用。`tars script submit` 會檢查的規則，違反時它會說哪一條；這裡寫它檢查不到、要靠寫的人做對的事，以及最常被它擋下的寫法。

## 骨架

```python
# /// script
# requires-python = ">=3.12"
# dependencies = []             # 要套件時寫成 ["httpx==<版本>"]
#
# [tool.tars]
# name = "<名稱>"
# summary = "<一句話：這支腳本做什麼>"
# secret = "<金鑰種類>"        # 不用金鑰就刪掉這行
# domains = ["<網域>"]          # 只寫要連的網域；自架的服務寫 "host:<名稱>"；不連網路就寫 []
# effects = "external-write"    # read-only | external-write | local-write
# dangerous = ["delete"]       # 任何核准方式都出卡的子指令；入庫時擁有者會看到。沒有就刪掉這行
# args = "--title <文字> --body <文字>"
# outputs = "成功時 stdout 印一行 JSON：{...}"
# exit = { 0 = "成功", 1 = "失敗", 2 = "參數錯", 3 = "沒有金鑰或金鑰被拒" }
# ///
import argparse, json, os, sys


def main() -> int:
    p = argparse.ArgumentParser()
    # 參數
    a = p.parse_args()
    key = (os.environ.get("TARS_SECRET") or "").strip()
    if not key:
        print("沒有金鑰：請使用者執行 tars secret set <金鑰種類>", file=sys.stderr)
        return 3
    # 做事；結果印成一行 JSON 到 stdout
    return 0


sys.exit(main())
```

## 規則

- **名稱。** 小寫英數與 `-`，不以 `-` 開頭，描述動作，例如 `bark-push`、`download`。
- **Python 版本。** `requires-python` 寫成 `">=3.<minor>"`，要上限時加 `",<3.<minor>"`。腳本跑在 `/usr/bin/python3` 上，tars 只知道它的 major.minor，所以取決於 micro 的條件（`>=3.12.1`、`==3.12`）和讀不懂的寫法（`===`、預發布版），gate 1 都會拒絕。
- **套件。** 能用標準函式庫（`urllib.request`、`json`、`argparse`）就不加套件。要加時：
  - 版本寫死成 `==`。tars 只鎖發布滿 7 天的版本，而且只裝 wheel；太新的版本、只有原始碼包的套件都鎖不到。
  - 選 OSV 沒有公告的版本。
- **網路。** 沙盒只能經過 tars 給的 proxy 連外，proxy 位址在 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`。HTTP 用會讀這些變數的 `urllib.request` 或 `httpx`，不讀的客戶端連不上。`domains` 只寫要連的主機：
  - 寫小寫的主機名稱，可以加 port，例如 `"api.example.com:8443"`；子網域寫 `"*.example.com"`。不支援 IPv6。
  - 自架或私人的服務寫 `"host:<名稱>"`，例如 `"host:memos"`。網址由使用者登記在 config.toml 的 `[hosts]`，tars 放行它的主機，並把網址放進環境變數 `TARS_URL_<名稱>`（名稱轉大寫、`-` 換成 `_`，例如 `TARS_URL_MEMOS`），結尾沒有 `/`，可以帶 port 與路徑。不要把網址寫進腳本，不要問使用者網址，不要讀 config.toml。
  - 名稱沒登記時，`submit` 與 `run` 的訊息寫著要在 config.toml 加的那一行，照原樣請使用者自己加。
  - 舊腳本的 `"secret:url"`（網址和金鑰一起存成 JSON）不再用於新腳本。更新這類腳本時改成 `"host:<名稱>"`，兩者不能一起寫，金鑰請使用者重新 `tars secret set` 存成單純字串。
  - 機器名稱剛好是 `host` 時，不能寫成 `"host:<port>"`，那會被當成登記的名稱。
  - 連本機服務時寫 IP 加 port，例如 `"127.0.0.1:5000"`。寫 `localhost` 時 gate 1 會拒絕。
  - 只有不用金鑰的腳本能寫 `"*"`，而且它要是唯一的一項。`"*"` 只放行主機名稱，IP 位址、loopback 與私有網段都連不到。
- **金鑰。** 從環境變數 `TARS_SECRET` 讀，值是使用者用 `tars secret set` 貼上的一個字串，去掉頭尾空白直接用。不要請使用者貼 JSON；存成 JSON 的舊值 tars 會擋下，不交給腳本。沒有就以宣告的結束碼結束。送審試跑（`trial`）時一定沒有金鑰，也沒有 `TARS_URL_<名稱>`、連不到 `"host:"` 的主機；`external-write` 的腳本完全沒有網路。腳本要能乾淨地結束。不要印出金鑰，也不要印出含金鑰的 URL。
- **Google 的服務。** `secret` 寫使用者登入時用的種類，例如 `gcal`。`TARS_SECRET` 是 access token 原文，不是 JSON，放進 `Authorization: Bearer <token>` 標頭，不放進 URL。
  - `domains` 寫 API 的主機，行事曆是 `"www.googleapis.com"`。
  - token 的權限是使用者登入時同意的 scope，約一小時後失效。腳本拿不到 refresh token，不自己換 token。
  - API 回 401 時以宣告的「金鑰被拒」結束碼結束；回 403 通常是 scope 不夠，或專案沒有啟用那個 API，在 stderr 說明。
- **私人資訊。** 網址、帳號、ID 不寫死在腳本裡。自架服務的網址從 `TARS_URL_<名稱>` 取得，其他從參數或金鑰取得。不要印出 `TARS_URL_<名稱>` 的網址；tars 會遮掉，但遮掉的輸出對使用者沒有用。
- **輸出。** 結果寫 stdout，錯誤與進度寫 stderr。給 agent 讀的結果用一行 JSON。
- **檔案。** 只寫到環境變數 `TARS_OUT` 指的目錄，呼叫時加了 `--out` 才有。沒有 `TARS_OUT` 時，只能用 `tempfile` 寫暫存檔，執行結束就消失。其他地方都寫不進去。
- **結束碼。** 只用 0 到 123，`exit` 一定要有 0，每個用到的都寫進去。124 與 128 以上留給 tars。
- **效果。** 會在外部建立、修改或刪除東西的是 `external-write`；只寫本機檔案的是 `local-write`；其他是 `read-only`。
- **去重鍵。** 每次執行都有環境變數 `TARS_IDEMPOTENCY_KEY`：32 個小寫十六進位字元，不是祕密。`external-write` 的腳本在外部建立東西時，用它當服務端的固定 ID 或去重鍵，例如由它導出事件的 ID，或填進服務的 idempotency key。
  - 服務回「已存在」或 ID 衝突時，讀回那一筆。內容相同就當成功，印出和新建時同樣格式的結果，例如 `{"status": "exists", ...}`，以 0 結束。內容不同才以宣告的失敗碼結束。
  - tars 只在同一個動作上一次結果不明（逾時、被訊號結束、本機端中斷）、之後沒有成功、擁有者也沒有拒絕沿用的卡時，給同一個鍵；擁有者刻意再做一次會拿到新的鍵。
  - 模型改了參數就是另一個動作，會拿到新的鍵，擋不住重複。不能依鍵去重的服務（例如推播）照常送，重做會多一則。

## 寫完先確認

- 缺必要參數時，以 2 結束並印出用法（`argparse` 預設就是這樣）。
- 沒有 `TARS_SECRET` 時，以宣告的結束碼結束，沒有 traceback。
- 服務回錯誤時，stderr 有一行說明，不印出整個回應內容。
