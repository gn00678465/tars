# tars 的遠端入口

擁有者在手機的瀏覽器上和本機的 tars 對話，並核准腳本。這個目錄是網頁與轉送層；本機端在 `src/features/serve/`，兩邊共用的訊息定義在 `packages/protocol/`。

```
手機的瀏覽器 ── Access ──> <APP_HOST>/ws ──┐
                                             ├─ Worker ─ Durable Object（轉送）
tars serve ── 用戶端憑證（mTLS）──> <LINK_HOST>/link ──┘
```

- 瀏覽器經 Cloudflare Access 登入，連 `<APP_HOST>`。Worker 驗 Access JWT 與 `Origin`。
- `tars serve` 用用戶端憑證連 `<LINK_HOST>`。Worker 驗憑證的指紋。
- Durable Object 只轉送。本機端自己再驗一次每個瀏覽器的 JWT，不信任轉送層。

這份文件的值都是佔位符。repo 是公開的，實際的網域、email、`aud`、指紋不寫進任何檔案。

| 佔位符            | 意思                                                             |
| ----------------- | ---------------------------------------------------------------- |
| `<OWNER_DOMAIN>`  | 擁有者在 Cloudflare 上的網域                                     |
| `<APP_HOST>`      | 網頁的主機，例如 `app.<OWNER_DOMAIN>`                            |
| `<LINK_HOST>`     | 本機端連的主機，例如 `link.<OWNER_DOMAIN>`                       |
| `<TEAM>`          | Access 的 team 名稱（team 網域是 `<TEAM>.cloudflareaccess.com`） |
| `<ACCESS_AUD>`    | Access 應用程式的 `aud`                                          |
| `<OWNER_EMAIL>`   | 擁有者登入 Access 的 email                                       |
| `<FINGERPRINT>`   | 用戶端憑證的 SHA-256 指紋，`tars link status` 會印出             |
| `<TARS_DATA_DIR>` | tars 的資料目錄，預設 `~/.local/share/tars`                      |

## 首次設定

每一步都由擁有者自己做。agent 不登入 Cloudflare、不部署、不碰憑證與 keyring。

| #   | 在哪裡            | 步驟                                                                                                                                                                                |
| --- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Cloudflare 控制台 | 建 Access 應用程式保護 `<APP_HOST>`（主機名稱這時還不必存在），並替它建一條**專用的原則**（見下面「Access 的原則與登入期限」）。記下 team 網域與 `aud`                              |
| 2   | Cloudflare 控制台 | 發本機端的用戶端憑證（有效期 1 年，加標籤 `tars-serve`），下載憑證與私鑰。私鑰只顯示一次                                                                                            |
| 3   | 終端              | `tars link setup --cert <憑證檔> --key <私鑰檔>`，要輸入 `yes` 確認，所以在自己的終端執行。成功後**刪掉下載的私鑰檔**。憑證與私鑰只在 keyring 裡，下載的檔案刪掉不影響 `tars serve` |
| 4   | 終端              | 設 Worker 的 secret、建置並部署（見下面「Worker」）。Worker 要先存在，下一步才能加自訂網域                                                                                          |
| 5   | Cloudflare 控制台 | 在 Worker 的「網域」加兩個自訂網域：`<APP_HOST>`、`<LINK_HOST>`。替 `<LINK_HOST>` 開 mTLS（主機清單**只放它**），加 WAF 規則擋沒有憑證的請求（見下面「用戶端憑證的 WAF 規則」）     |
| 6   | Cloudflare 控制台 | 在網域既有的封鎖規則裡，替這兩台主機加國別的例外（見下面「封鎖規則的例外」）                                                                                                        |
| 7   | 終端              | 填 `config.toml` 的 `[link]`（見下面「本機端的設定」），`tars link status` 顯示「[link]：齊全」                                                                                     |
| 8   | 終端              | `tars llm key set <provider>`（已設過的不用重做）、`tars models refresh`、啟用模型。金鑰與模型也可以等第 10 步後在網頁的「設定」做                                                  |
| 9   | 終端              | 入庫通知腳本，設 `[notify]`（範本在 `examples/scripts/bark-push/`）                                                                                                                 |
| 10  | 終端              | `tars serve`。另開一個終端跑 `tars serve status`，每一項都正常。登入網頁一次，確認日誌裡登入的期限和第 1 步設的值相符（見下面「Access 的原則與登入期限」）                          |

任何一項缺了，`tars serve` 啟動時印出缺哪一項並結束。keyring 裡沒有憑證時它不連線，每 60 秒重讀一次，`tars serve status` 顯示「keyring 讀不到」。

### 用戶端憑證的 WAF 規則

mTLS 只是讓邊緣向對方要憑證，**不擋沒有憑證的請求**。要加一條自訂規則，動作 Block：

```
(http.host eq "<LINK_HOST>" and not cf.tls_client_auth.cert_verified)
```

- mTLS 的主機清單只放 `<LINK_HOST>`。放進 `<APP_HOST>` 的話，瀏覽器登入時邊緣也會要求出示用戶端憑證，裝過憑證的裝置會跳出選憑證的對話框。
- 沒有憑證打 `<LINK_HOST>`，預期 403。

### 封鎖規則的例外

網域上已經有一條自訂的封鎖規則，對網域內所有主機生效，擋三類請求：來源國不是台灣；Cloudflare 認定的機器人，或 `User-Agent` 含常見的程式庫名稱；`User-Agent` 不含 `/`。

不加例外的話，擁有者人在台灣以外時手機連不上 `<APP_HOST>`，電腦帶出國時 `tars serve` 也連不上 `<LINK_HOST>`。決定是兩台主機不受國別條件限制，機器人與 `User-Agent` 的條件照舊（D33）。`<APP_HOST>` 有 Access 的登入、`<LINK_HOST>` 有用戶端憑證，所以國別過濾對它們不是唯一的防線。代價是兩台主機對全世界可達，Access 的登入頁會收到台灣以外的嘗試。

這條規則是擁有者的既有設定。tars 的程式、`wrangler` 的設定與 agent 都不碰它，由擁有者在控制台自己改。

**做法：只改國別那一項。** 改之前先把整段原本的運算式複製存起來。

原本國別的那一項：

```
(ip.geoip.country ne "TW")
```

改成：

```
(ip.geoip.country ne "TW" and not http.host in {"<APP_HOST>" "<LINK_HOST>"})
```

其餘用 `or` 接著的各項（`cf.client.bot`、`http.user_agent` 的那幾項）一個字都不動。主機名稱寫實際的值。

沒有採用的做法：在前面加一條「略過」的規則。它略過的是整條規則，機器人與 `User-Agent` 的條件也會一起失效，還可能略過 `<LINK_HOST>` 的 mTLS 封鎖規則。

改完之後做四項檢查：

1. 在台灣：手機開 `<APP_HOST>`，看得到 Access 的登入；`tars serve` 連得上 `<LINK_HOST>`。
2. 台灣以外的來源（VPN，或控制台的規則追蹤工具）：`<APP_HOST>` 到得了 Access 的登入頁；網域裡其他主機仍然被擋。
3. 沒有 `User-Agent`、或 `User-Agent` 不含 `/` 的請求打這兩台主機，仍然 403。
4. 沒有用戶端憑證的請求打 `<LINK_HOST>`，仍然 403（mTLS 的那條規則沒有受影響）。

- 〔未確認〕上面的運算式照 Cloudflare 規則語言的文件寫，沒有在擁有者的網域上試過。以這四項檢查的結果為準。
- 這條規則造成的 403 來自 Cloudflare 的邊緣，Worker 的日誌看不到。
- `tars serve` 送的 `User-Agent` 是 `tars-serve/<版本>`，含 `/`，所以第 3 項的條件不會擋它。

### Access 的原則與登入期限

- 原則只放行 `<OWNER_EMAIL>`。
- **登入期限（session duration）設成數小時**，建議 4 到 8 小時。應用程式層最短可以設 15 分鐘。
- **替 `<APP_HOST>` 建一條專用的原則，不重用共用的原則。** 原則的期限會覆寫應用程式的期限：重用共用的原則時，這裡設的值不會生效。
- 為什麼要短：這個期限同時是「手機被拿走」與「本機端憑證外洩」兩種情況下，對方能冒充擁有者的最長時間。

設完後登入網頁一次，看本機端的日誌 `<TARS_DATA_DIR>/agent/log.jsonl` 裡 `event` 是 `conn`、`state` 是 `open` 的那一行：它的 `ms` 是這次登入還剩多少毫秒，應該接近設的期限。

### 本機端的設定

`config.toml` 的範本裡 `[link]` 與 `[notify]` 整段是註解。拿掉註解並填值：

```toml
[link]
url = "wss://<LINK_HOST>/link"
access_team_domain = "<TEAM>.cloudflareaccess.com"
access_aud = "<ACCESS_AUD>"
owner_email = "<OWNER_EMAIL>"

[notify]
script = "<通知腳本的名稱>"
args = ["--title", "{title}", "--body", "{body}"]
on_connect = true
```

- `[link]` 的四個值都要有。值裡還有 `<` 或 `>` 時，`tars serve` 當成沒填。
- `tars link setup` 只存憑證與私鑰，不改 `config.toml`。
- `[notify] args` 裡只認 `{title}` 與 `{body}`，各自整個換成固定的文字。通知的內容不含 argv 與對話內容。

### Worker

設定：

| 名稱                               | 種類   | 內容                                                                   |
| ---------------------------------- | ------ | ---------------------------------------------------------------------- |
| `APP_HOST`、`LINK_HOST`            | 變數   | 兩個主機名稱                                                           |
| `ACCESS_TEAM_DOMAIN`、`ACCESS_AUD` | 變數   | `<TEAM>.cloudflareaccess.com`、`<ACCESS_AUD>`                          |
| `OWNER_EMAIL`                      | secret | `<OWNER_EMAIL>`                                                        |
| `LINK_CERT_FINGERPRINTS`           | secret | 允許的憑證指紋，逗號分隔，最多兩個。值用 `tars link status` 印出的指紋 |

`wrangler.jsonc` 裡的變數只有佔位符，不要把實際的值提交進 repo。

建置與部署（擁有者自己的終端）。四個變數不用手打：`bun run deploy:web`（repo 根目錄）從 `config.toml` 的 `[link]` 讀出來，`tars serve` 本來就要這些值。對應方式：`app_url` 的主機名稱是 `APP_HOST`，`url` 的主機名稱是 `LINK_HOST`，`access_team_domain`、`access_aud` 照原樣。腳本先用 `APP_HOST` 建置，再帶著四個 `--var` 執行 `wrangler deploy`；後面加的參數（例如 `--dry-run`）會交給 `wrangler deploy`。

```sh
# 第一次，或值改了的時候（在 apps/web/）
npx wrangler secret put OWNER_EMAIL
npx wrangler secret put LINK_CERT_FINGERPRINTS
# 每次部署（在 repo 根目錄）
bun run deploy:web
```

- 建置時要有 `APP_HOST`。網頁的 CSP（`_headers`）在建置時由它產生，沒設就建置失敗。
- 快取（`headers.ts`）：
  - `_headers` 有兩條規則。`/*` 只放 CSP；`/assets/*` 另加 `Cache-Control: public, max-age=31536000, immutable`。
  - `assets/` 下只有 Vite 的產物，檔名帶內容的雜湊：內容一變，檔名就變，所以可以快取一年。回訪時瀏覽器不必逐一確認 108 個字體切片、JS 與 CSS。`bundle.test.ts` 檢查每個檔名都帶雜湊、`public/` 沒有東西落在 `assets/`。
  - `index.html` 與 `public/` 的檔（favicon、manifest、圖示）檔名不變，維持 Cloudflare 的預設 `public, max-age=0, must-revalidate`。部署後頁面才會拿到新的 `index.html`，進而載入新的雜湊檔。
  - Cloudflare 的規則（https://developers.cloudflare.com/workers/static-assets/headers/ ）：一個路徑符合多條規則時，繼承每一條的標頭；同一個標頭設兩次會用逗號串起來。`_headers` 設的標頭取代 Cloudflare 原本送的。所以 `/assets/*` 同時有 CSP 與長快取，而只有這一條設 `Cache-Control`，不會和別的值串在一起。規則上限 100 條，每行 2,000 字元。
  - `assets/` 下不存在的檔：符合的靜態檔不經過 Worker，所以進到 Worker 的 `/assets/*` 一定是缺的，例如部署後舊頁面要載入的舊 chunk。Worker 回 404。不這樣做的話，SPA 備援會回 `index.html`，而 `/assets/*` 的長快取也套在它上面，這個網址會被瀏覽器記成那份 HTML 一年（`wrangler dev` 實測）。導覽請求（在網址列直接打這種網址）不經過 Worker，仍然拿到 `index.html` 與長快取；頁面本身不會這樣請求。
- 〔未確認〕`wrangler deploy --var` 能不能蓋過建置產生的設定裡的佔位符，沒有試過。部署後在控制台看 Worker 的變數是不是實際的值。

### 圖示

`public/` 的 PNG 已提交，建置不需要產生它們。換圖時在 `apps/web/` 重新產生。`<ASSETS>` 是素材目錄，需要 `rsvg-convert` 與 ImageMagick 的 `magick`。

來源一律用 24×24 的 SVG，不用 512 的 PNG 縮放：512 不是 24 的整數倍，從它縮會多一次誤差。

```sh
cp <ASSETS>/tars-icon-idle-transparent.svg public/favicon.svg
cp <ASSETS>/tars-icon-idle-512x512-pwa.png public/icons/icon-512.png
rsvg-convert -w 192 -h 192 <ASSETS>/tars-icon-idle-pwa.svg -o public/icons/icon-192.png
rsvg-convert -w 32 -h 32 <ASSETS>/tars-icon-idle-transparent.svg -o public/favicon-32.png
rsvg-convert -w 16 -h 16 <ASSETS>/tars-icon-idle-transparent.svg -o public/favicon-16.png
rsvg-convert -w 168 -h 168 <ASSETS>/tars-icon-idle-pwa.svg -o touch-168.png
magick -size 180x180 xc:'#0d9488' touch-168.png -gravity center -composite PNG24:public/apple-touch-icon.png
rm touch-168.png
cp <ASSETS>/tars-sprite-wheel.svg <ASSETS>/tars-sprite-idle.svg src/assets/
```

- 180 是 ×7 的圖疊在滿版青綠（`#0d9488`）上，不透明（PNG 色彩類型 2）。iOS 把透明處顯示成白色，自己裁圓角，所以這張不留透明的邊與圓角。`public.test.ts` 檢查它。
- `icons/` 的 192 與 512 仍有透明圓角。iOS 用 `apple-touch-icon`，不用它們；Android 與桌面安裝會用。
- 32 與 16 不是 24 的整數倍，像素寬窄會不一，換圖後要用眼睛看過。

## 憑證輪替

除了重啟 `tars serve` 的那幾秒，網頁一直能用。

1. 在 Cloudflare 發新的用戶端憑證 B。
2. 把 B 的指紋加進 Worker 的 `LINK_CERT_FINGERPRINTS`（逗號分隔，這時舊的 A 與 B 都接受）：`npx wrangler secret put LINK_CERT_FINGERPRINTS`，或在控制台編輯這個 secret 後按「部署」。`bun run deploy:web` 只帶變數，不會改到它。
3. `tars link setup --cert <B 的憑證檔> --key <B 的私鑰檔>`，成功後刪掉 B 的私鑰檔。
4. 重啟 `tars serve`。
5. `tars link status`：指紋是 B 的。`tars serve status`：已連上。
6. 從 `LINK_CERT_FINGERPRINTS` 移除 A 的指紋，重新部署。在 Cloudflare 撤銷 A。

- 憑證到期前 30 天，`tars link status` 開始警告。
- 用 curl 測 `<LINK_HOST>` 時，網域的封鎖規則會擋 `User-Agent` 含 `curl` 的請求，回 Cloudflare 的 403 頁面。換一個 `User-Agent` 再測：通過 mTLS 但指紋不在清單上時，回的是 Worker 的純文字 `forbidden`。
- 私鑰外洩時不用等輪替，直接在 Cloudflare 撤銷，再照上面發新的。

## 被另一台取代時

`tars serve status` 顯示「本機端連線被另一台取代」，或手機收到「TARS 的本機端連線被另一台取代」的推播：有另一台機器拿同一張憑證先連上了 `<LINK_HOST>`。

- 網頁這時顯示本機端在線，但對面不是你的電腦。不要在網頁上輸入任何東西。
- 到 Cloudflare 撤銷那張憑證，再照「憑證輪替」發新的。
- `tars serve` 不會結束，每 5 分鐘重試一次。對方的連線被撤銷擋下之後，下一次重試就會連上。
- 網頁的狀態列也會一直顯示「本機端在 <時間> 重新連上」。那個時間不是你自己重啟的時候，就是被換過。

## 疑難排解

- `tars link setup` 執行到一半被中斷，或同時執行兩次時，keyring 裡的憑證與私鑰可能不成對：`tars serve` 連不上 `<LINK_HOST>`，`tars serve status` 顯示連線失敗。重新執行一次 `tars link setup` 即可恢復。
- 在 Worker 加 `<APP_HOST>` 的自訂網域時出現「已有外部管理的 DNS 記錄」：這個主機名稱在 DNS 已有一筆記錄（例如指向已不存在的 Tunnel 的 CNAME）。確認不再使用後刪掉那筆，再加自訂網域。
- Worker 的「網域」分頁剛加完時可能還是空的。以 DNS 頁顯示「Worker → `tars-web`」為準。
- 網頁的對話清單很長時，開著對話會把清單收起來，摘要列寫「目前：<標題>」。點摘要可以展開。

## 常駐

只支援已登入的桌面 session：keyring 要已解鎖，要有 D-Bus。`systemd --user` 的 unit 範本，放在 `~/.config/systemd/user/tars-serve.service`：

```ini
[Unit]
Description=tars serve
After=graphical-session.target
PartOf=graphical-session.target

[Service]
ExecStart=%h/.local/bin/tars serve
Restart=on-failure
RestartSec=10

[Install]
WantedBy=graphical-session.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now tars-serve.service
```

`tars serve` 和 `tars chat` 用同一把鎖，不能同時執行。要在終端用 `tars chat` 時先停掉這個服務。

## 樣式

網頁正在換成 Tailwind 4 加 shadcn/ui 的 Base UI 版（`base-nova`），分階段進行。P0 接上工具鏈與樣式，P1 加表單的元件，P2 把手寫的浮層換成 shadcn 的。並存期間：

- `src/index.css` 先載入 Tailwind 與 shadcn 的樣式，全部在 CSS layer 裡。`src/styles.css`（簽核原型的樣式）與 `src/app.css` 後載入，不在 layer 裡，所以既有畫面不變。不要把 `styles.css` 包進 layer，畫面會走樣。
- Tailwind 不掃既有的標記（`source(none)`），否則 `hidden` 這類普通的類別名稱會變成 utility。加元件的階段在 `index.css` 為它們的目錄加 `@source`。
- 顏色沿用原型：`index.css` 的 `@theme inline` 把 shadcn 的變數名對到 `styles.css` 的變數。
- 焦點外框：`styles.css` 的 `:focus-visible` 外框在 `@layer base` 裡（M4-P2）。放在 layer 外時，它蓋過 shadcn 元件自己的 `outline-none`，元件會有兩圈外框；放進 layer 後元件的 utility 勝出，只剩它自己的那圈。原型裡自己設外框的規則本來就比它具體，畫面不變。
- 浮層（M4-P2）：`src/components/Panel.tsx` 把原型的面板（標題列、內容、底列）放進 shadcn 的浮層。手機（767 px 以下）是底部的 Drawer；較寬時有錨點就是 Popover（例如上下文環、模型按鈕），沒有就是置中的 Dialog。模型與推理強度在桌面是 DropdownMenu 的單選群組，手機是 Drawer。對話列表在 1023 px 以下是 Sheet，關起來仍留在頁面左緣外、帶 `inert`，Tab 與螢幕閱讀器都碰不到。原型的外觀由原型的類別給；`app.css` 末段只抵銷浮層自帶的 utility，並照原型的方式定尺寸。
- 字體（M5-D19）：拉丁字用網站自己提供的 JetBrains Mono（`src/assets/fonts/` 的 latin 與 latin-ext 兩個 woff2，各有自己的 `unicode-range`，授權在同一個資料夾的 `OFL.txt`）。中文只用系統字型，順序是 Noto Sans CJK TC、Noto Sans TC、蘋方、微軟正黑，網站不提供中文字型。`font-src 'self'` 不收 `data:`，所以 `headers.ts` 的 `assetsInlineLimit` 讓字體一律輸出成檔案，不讓 Vite 內嵌；`vite.config.ts`、`bundle.test.ts` 與 `tools/visual/page.ts` 都用它。
- `shadcn` 套件不裝進 repo（它會帶進 `osv-scanner` 擋的漏洞）。`src/vendor/shadcn-tailwind.css` 是它的樣式檔原樣複製，版本記在 `THIRD_PARTY_NOTICES.md`；`vendor/` 不重排格式，才能和上游逐位元組比對。

### 畫面比對

換樣式的階段要證明畫面沒變時，跑 `tools/visual/`。它對 `scenes.ts` 的場景（標了 `measure` 的除外），在桌面 1280 px 與手機 390 px 兩種寬度下截圖，和基準（預設 `main`）逐像素比對：

```
cd apps/web
node tools/visual/run.ts               # 基準是 main
node tools/visual/run.ts --base <ref>  # 換基準
node tools/visual/run.ts --only 7      # 只跑場景 7
node tools/visual/run.ts --control     # 基準和自己比，看雜訊有多少
```

場景依編號與名稱和基準對應；基準沒有的編號或名稱算新場景，只截圖、不比對。M5 改寫了場景（見下一節），拿 M5 之前的基準跑時，大多數場景都會列為新場景。

- 要 Node 24 以上與 Chromium（預設 `/usr/bin/chromium`，可用 `CHROMIUM` 換）。需要瀏覽器，所以不在 `bun run check` 裡。
- 場景頁只在這個工具的建置裡：`tools/visual/fake.ts` 是假的本機端，插在 `main.tsx` 之前，App 本身照常載入。資料與步驟在 `tools/visual/scenes.ts`，都是虛構的。
- 頁面用 `headers.ts` 的 CSP 提供。基準沒有的 CSP 違規與頁面錯誤算失敗，基準也有的另列（例如 zod 4 用 `Function("")` 試探能不能 eval，`main` 就有）。
- 場景的步驟做不到，不論是基準還是這棵樹，一律算失敗：那張截圖畫的不是該場景，比對沒有意義。報表列出場景、哪一邊與哪個步驟。
- 不是逐位元組比對：一個像素的 R、G、B 差值加起來超過 6 才算不同。同一頁畫兩次，文字與半透明層的混色會差一兩階，看不出來；這個容忍度吸收它。設計稿的工具驗過：同一頁比自己 0.00%，只加一條字距規則 15%–23%。
- 雜訊：`--control` 兩次實測的最大差異是 0.04% 與 0.01%，來自狀態列的延遲毫秒數。
- 結果在 `.visual/report.md`，開頭寫兩邊的 commit。截圖在 `.visual/shots/base/` 與 `.visual/shots/head/`。任一張差異超過 0.5% 就失敗，要人看兩張截圖。`--only` 給了不存在的場景時報錯，退出碼 2。

### M5 的 20 個畫面

`scenes.ts` 分兩組：`M5_SCENES` 是 M5 設計稿的 20 個畫面，名稱和順序與 `M5_NAMES` 相同；其後是其他工具用的場景（「知識庫的一頁」、「別的對話的待核准卡」、`scroll.ts` 的量測場景等），沿用同一批虛構資料，依名稱找。`SCENES` 是兩組接在一起，編號從 1 起，20 個畫面在前。

```
cd apps/web
node tools/visual/m5.ts                # 20 個畫面
node tools/visual/m5.ts --only mobile-03-approval
```

`m5.ts` 只跑 `M5_SCENES`：手機畫面用 390×844 觸控，桌面用 1440×900，照場景步驟操作後截圖到 `.visual/m5/<名稱>.png`，最後印 `m5 visual ok 20`。步驟或 `expect` 失敗、console error、page error、CSP 違規（zod 的 eval 試探除外）、橫向溢位、伺服器送出的 `index.html` 有 `style="`、出現 `--warn`／`--ok` 以外的彩色，都算失敗。它也用 `@tars/protocol` 解析 `SCENES` 全部場景的訊息，所以其他工具的場景資料不合協定時同樣會失敗。

### CSP、浮層與記帳表單的 Combobox

**每個階段合併前都要跑，退出碼必須是 0。** 階段的驗收清單要列這一項。焦點圈、Tab 不跑出浮層、斷點切換與核准卡的可讀性，只有這裡查得到：jsdom 不因 Tab 移動焦點，也不排版。

它不在 `bun run check` 裡：要 Chromium，還要建置兩次，跑一次要幾分鐘。`bun run check` 要能在沒有瀏覽器的環境跑完，所以不放進去。

```
cd apps/web
node tools/visual/csp.ts
```

- 用 `headers.ts` 的 CSP 提供場景頁，在桌面與手機兩種寬度打開記帳表單（A2UI）的對話：`scenes.ts` 的 `FORM_CONV`，列在畫面 `mobile-10-sidebar`（`FORM_SCENE`）的對話列表裡。在兩個帳戶欄位分別打中文與英文、選取，填完金額與摘要後送出。
- 有任何 CSP 違規或頁面錯誤，或 `ui.submit` 帶的不是英文帳戶名，就失敗（退出碼 1）。
- 只排除 zod 4 的 eval 試探（`main` 就有）：`script-src` 擋 `eval`、發生在首屏入口檔、行與欄正好落在 zod 的試探程式碼上，而且每次載入最多一筆。zod 升級後那段程式碼變了，工具會報錯要你更新 `tools/visual/page.ts` 的 `PROBE_CODE`。
- 截圖在 `.visual/csp/`。和畫面比對一樣需要 Chromium，不在 `bun run check` 裡。
- 接著在兩種寬度逐一打開每個浮層（M4-P2）：用 Enter 與空白鍵各開一次，查焦點進到裡面、Tab 不跑出去（選單例外：照 WAI-ARIA 的選單模式，Tab 會離開並關閉）、Esc 與按外面會關、焦點回到按鈕；手機上還查是底部 Drawer、外面那一點按到的是遮罩而不是頁面、欄位是 16 px。在桌面打開會變 Drawer 的浮層後把視窗縮到 390 px 再放回：每次都只有一個浮層開著、焦點在裡面，關掉後沒有多出 aria-hidden 或 inert。狀態面板開著時推一張待核准卡：公告與拿到焦點的拒絕鈕都不在 aria-hidden 或 inert 底下，也都在 Chromium 的無障礙樹裡（`tools/visual/fake.ts` 的 `visualPush` 送這張卡）。最後在桌面收起對話列表，查選單按鈕的提示在鍵盤聚焦時出現、按 Esc 消失。jsdom 不會因 Tab 移動焦點，也不排版，這些只能在這裡查。失敗時截圖存在 `.visual/csp/`。

### 連按核准卡

改了核准卡、`Dock.tsx`、`App.tsx` 的 `decide`、焦點的移動之後跑：

```
cd apps/web
node tools/visual/decide.ts
```

- 原本的問題（`M4/research/p4_review.md` 第 5、6 節、`double_decide_review.md` 第 4 節）：決定送出後，下一張卡換到同一個位置，連點、連按 Enter 或按住 Enter 的後幾下，會落在沒看過的那張卡上。
- M5 的 Dock（D14）：所有等待中的卡，不論哪個對話，都在輸入框上方的 Dock，兩張以上就翻頁（‹ 1／2 ›），一次只放一張。防線有兩道：
  - 不讓按鈕換位：決定後卡留在 Dock，按鈕變成停用的「等待結果…」；焦點用 `focus({ preventScroll: true })` 移到卡框，Enter 在卡框上不做事。
  - 時間窗：`decide` 要停手滿 1000 ms，才收另一張卡的決定；翻頁換上的卡也先擋 1000 ms。被擋的那一下不送、不改任何卡，並重新計時。同一張卡不受限。
- 兩種情境，各有兩張等待中的卡：
  - 別的對話（`other`）：場景「別的對話的待核准卡」再推一張別的對話的卡。
  - 自己的對話（`own`）：場景「核准卡：等待中，寫外部加任意主機」再推一張同一個對話的卡。M5 之前兩張上下排在對話串裡，現在也在 Dock 翻頁。
- 每種情境：
  - 對第一張的「允許一次」與「拒絕（預設）」，在同一點按：桌面用滑鼠、手機用觸控，連按兩下的間隔 0、60、150、300、700、900 ms；1.35 秒後再按一下；連按五下，各隔 330 ms。
  - 焦點放在拒絕鈕上，按兩次 Enter；按住 Enter 1.5 秒（每 33 ms 一次 keydown）。決定後焦點要在卡框上，卡框不移動。
  - 假本機端收到的 `approval.decide` 必須只有一筆，是第一張卡。停手 1000 ms 後按「下一張」，再等 1000 ms 對第二張按一下，要送出。
  - 另外印出（不判定）：別的對話那組，第一張收到結果後，原本按的那一點底下是什麼。
- 時鐘：`page.clock.pauseAt` 停住，只靠 `runFor` 前進，所以機器忙時間隔也不會變長。CSP 的判斷和 `csp.ts` 相同。
- 版面不排版的 jsdom 重現在 `src/App.decide.test.tsx` 與 `src/App.pager.test.tsx`。

### 核准卡翻頁

改了 `Dock.tsx`、`dock.css`、`ApprovalCard.tsx` 或 `App.tsx` 選哪張顯示之後跑：

```
cd apps/web
node tools/visual/pager.ts
```

- 場景「別的對話的待核准卡」（開著咖啡烘焙紀錄整理，讀書會的卡從別的對話來）再推卡，桌面 1280 與手機 390 各跑一次，只有深色：
  - 一張：沒有翻頁；顯示「待核准，來自「讀書會十二月選書」」與「跳至該對話」（手機 44 px、桌面 36 px）；收合鈕 × 只有手機有，44×44。
  - 兩張：箭頭手機 44×44、桌面 36×36（desktop-01、02），排成 ‹、1／2、›，在「跳至該對話」左邊；從 1／2 開始，‹ 停用；到頭再按不換張、不循環。打開細節、捲到底後按 ›：第二張從內容頂端開始，在第一張「允許一次」原本的位置立刻按不送，1000 ms 後才送。
  - 決定後：卡留在 1／2，寫「等待結果…」，兩顆按鈕停用，焦點不在任何按鈕上。結果送到後那張離開、另一張補上，在原處立刻按也先擋 1000 ms。M5 之前決定的卡留在翻頁裡、有 ×；現在離開 Dock，對話串留紀錄行。
  - 用 Enter 決定後，卡框有 `:focus-visible`。比對有焦點與沒焦點的截圖，卡框外 4 px 的上下左右四邊至少九成有變化。手機的卡有浮起陰影，`dock.css` 的焦點規則要和它一樣具體才蓋得過。`*-7-ring.png` 是整頁，`*-7-ring-zoom.png` 是左上角放大四倍。
  - 停用的箭頭：字形顏色對卡的底色至少 4.5:1；「拒絕（預設）」的字對它自己的底色至少 4.5:1。
  - 箭頭（桌面）：hover 有自己的填色，按下不位移。M5 沒有按下的填色，M4 那項檢查拿掉。
  - 十一張、腳本名很長：1／11 到 11／11 完整、翻頁列維持一行、頁面不比螢幕寬。M5 的翻頁列沒有腳本名與寫外部標記。
  - 三張（第二張唯讀、第三張寫外部）：只有第三張的「允許一次」是警示色，風險寫「高風險」。M5 的箭頭沒有數字。
  - 新到的卡（另一張收到結果離開後才來，手機另跑 320 寬）：風險與摘要在畫面裡，焦點在「拒絕（預設）」；內容底部的漸層只在下面還有內容時出現。
  - 手機上細節比內容區高的卡：捲到底前有漸層、捲到底後沒有，翻頁列與兩顆按鈕都在畫面裡。
- 截圖在 `.visual/pager/shots/`。jsdom 的版本在 `src/App.pager.test.tsx`。
- jsdom 另外測（`pager_review.md` 第 2、6 節）：換上的卡停手 1000 ms、被擋時重新計時；決定沒送出（斷線）不移焦點；新到的卡不是顯示中那張時的公告；焦點不掉到 body。
- 日後：現在有兩套時間窗各管一段：`lastDecided`（上一個決定）與換上的卡的 `shownBy`。可以收成一條規則：「一張卡要連續顯示滿 1000 ms，而且這段時間沒有按壓，它的決定才送出。」代價是按 › 後 1 秒內不能決定，按鈕要顯示成還不能按。見 `pager_review.md` 第 7 節。這次不做。

### Dock 何時出現

改了 `Dock.tsx`（含 `dockItems`）或 `App.tsx` 交給 Dock 的卡之後跑：

```
cd apps/web
node tools/visual/dock.ts
```

- 擁有者 2026-11-26 的回報，M5 沿用：Dock 只在有東西等擁有者時出現（任何對話的核准卡、開著的對話的提問卡）。桌面 1280 與手機 390，各往「新對話」與「另一個對話」跑一次：
  - 場景「核准卡：等待中，寫外部加任意主機」：讀書會自己的卡在 Dock，沒有「來自」。在那裡按「允許一次」、結果送到：沒有 Dock。
  - 切到新對話或另一個對話：一個 frame 都不出現 Dock（`MutationObserver` 監看 `section.dock`）。
  - 別的對話來一張卡：Dock 只有這一張、沒有翻頁，顯示「待核准，來自「…」」與「跳至該對話」。M5 之前會把先前決定的那張一起留著當脈絡（2/2）；現在決定過的卡不在 Dock。
  - 決定它：等結果時 Dock 留著，寫「等待結果…」；結果送到就消失。
  - 回到第一個對話：對話串的紀錄行寫「已核准並放行執行 · club-notify」。
- 截圖在 `.visual/dock/shots/`。

### 下拉重新整理

從哪裡開始拉：

- 畫面上緣：頂列（`header.top-bar`，標了 `data-pull-edge`）。M5 的對話名稱在頂列裡，沒有另外的標頭。頂列不會捲動，所以不論對話串或知識庫頁面捲到哪裡，從這裡往下拉都會重新整理。手機 390 寬時，扣掉按鈕後可抓的寬度約 294 px。
- 對話串本身：只有捲到最上面時才能拉，和原本一樣。還沒捲到最上面時，往下拖只是捲動。
- 兩者並存，不會互相干擾：判斷看手指落在哪一區，兩區不重疊。其他區域（輸入列、提示）都不會開始下拉。
- 兩區共用的條件：只用一指；不從按鈕、輸入框、程式碼區塊或可橫向捲動的元素開始；鍵盤開著或有浮層開著時不啟動；輸入框有未送出的文字時，拉到底只提示，放開也不重新載入。
- 按鈕照舊：從按鈕上開始的拖曳不會下拉，也不會觸發點擊；點一下按鈕照常有作用。

改了對話串的捲動、`src/usePullToRefresh.ts`、頂列、浮層之後跑：

```
cd apps/web
node tools/visual/pull.ts
```

- 用 CDP 的 `Input.dispatchTouchEvent` 真的拖曳（Playwright 的 `page.touchscreen` 只能點）。
- 手機寬度、觸控裝置：
  - 對話串末尾插入純文字段落撐長，手指往下、往上拖，對話串照常捲動，不重新載入。
  - 回到頂端拉 40 px 放開，不重新載入。
  - 跟手：手指拉 60 px 時，標題列與對話串下移 30 px，輸入列不動。手指拉 400 px 時，下移到上限 120 px。
  - 未過門檻放開：80 ms 時還在回彈途中，之後回到 0。
  - 拉 140 px（下移 70 px）時顯示「放開重新整理」。放開後先往 56 px 收；工具在放開後 90 ms 讀 transition 的終點來確認這一點，接著重新載入。
  - 「下拉重新整理」「放開重新整理」「重新整理中…」三種狀態下，指示盒與文字的位置和高度都相同，文字只佔一行。JetBrains Mono 的「…」比一個中文字窄，所以 `.pull-text` 至少 6em 寬，轉圈與文字才不會偏移。
  - 截圖：`pull-half.png`（拉到一半）、`pull-ready.png`（過門檻）、`pull-released.png`（放開後）。
  - 知識庫的頁面拉 140 px 放開，也重新載入。
  - 重新載入後還在同一個對話（頂欄是原對話的名稱、回覆還在；`src/kept.ts` 存在 sessionStorage 的 `tars.page`）；知識庫的頁面重新載入後，等 `wiki.status` 回來，回到知識庫的同一頁。
  - `tools/visual/overlays.ts` 的每種浮層開著時拉 140 px，都不重新載入。手機寬度和桌面寬度各測一次；桌面寬度也用觸控，模擬 iPad。同時確認 Base UI 在 `#root` 加了 `data-base-ui-inert`，下拉的判斷就是讀這個標記。手機的知識庫來源先在抽屜裡點頁面、讓抽屜收起，再點來源標記；MCP 頁沒有對話串，手指落在 `.workspace`，也不測上緣。
  - 下拉中來了核准卡：`role=alert` 的公告和指示列的 `role=status` 都在無障礙樹裡。
  - 上緣：對話串捲到最底時，量出頂列可抓的寬度，至少 44 px。
    - 從頂列拉 60 px：下移 30 px 後回彈，對話串的位置不變。
    - 從頂列拉 140 px：顯示「放開重新整理」，指示盒和在對話頂端拉的位置相同；放開後重新載入。
    - 從狀態鈕往下拖 140 px：沒有 click，面板沒有打開，不重新載入。點一下狀態鈕，面板照常打開。
    - 截圖：`edge-ready.png`。
  - 知識庫頁捲到下方後，從頂列拉 140 px，也重新載入。
  - 每種浮層開著時，從上緣拉也不重新載入。Popover 和選單會因第一次在別處的拖曳而關上，工具會先重新打開再拉。
- 桌面寬度：滑鼠拖曳與滾輪不出現指示列，也不重新載入。
- CSP 違規與頁面錯誤的判斷和 `csp.ts` 相同。截圖在 `.visual/pull/`。需要 Chromium，不在 `bun run check` 裡。
- iPhone Safari 的橡皮筋效果和 `preventDefault` 怎麼互動，Chromium 測不到，要在手機上試。

### 輸入框

改了 `Composer.tsx`、輸入框的樣式或 `slash.ts` 之後跑：

```
cd apps/web
node tools/visual/composer.ts
```

- 桌面寬度與手機寬度（觸控）各查：
  - 換行時長高：輸入框是 `field-sizing: content`，空白時一行，每多一行長一行高，12 行停在 180 px，之後在框內捲動。不支援的瀏覽器（目前包括 Safari）維持原高，在框內捲動。
  - 鍵盤：把視窗高度縮成 60% 模擬（Chromium 叫不出真的軟鍵盤）。輸入框與送出鈕要在畫面內，送出鈕中心點按到的是它自己。
  - 沒有回合在跑時，送出會送一則 `turn.submit` 並清空輸入框；自己的回合在跑時，送出的位置換成「停止」，而且按得到。
  - 自己的回合在跑時，模型選單仍可開：模型全部停用，有 D8 第 4 點的說明與推理強度滑桿，開關選單不送出任何東西。
  - Slash 選單開在這個對話或別的對話的 Dock 卡上時，選取的那列在最上層；按 Esc 關掉後焦點留在輸入框，卡的拒絕與允許回到最上層。
- 只記錄、不判定：Slash 選單蓋住 Dock 卡上的鈕。選單與 Dock 都在輸入框上方，選單開著時兩者重疊；設計稿 mobile-06 沒有畫 Dock 開著的情況。
- CSP 違規與頁面錯誤的判斷和 `csp.ts` 相同。截圖在 `.visual/composer/`。需要 Chromium，不在 `bun run check` 裡。

### 核准卡

改了 `ApprovalCard.tsx`、它的樣式，或 `ui/button.tsx` 之後跑：

```
cd apps/web
node tools/visual/approval.ts
```

核准卡決定腳本能不能執行。這支只數頁面真的送給假本機端的 `approval.decide`，不看畫面上寫什麼。卡在 Dock 裡（M5 D14 14.1 第 5、9 點，mobile-03、mobile-05、desktop-01），場景是「核准卡：等待中，寫外部加任意主機」。桌面寬度（滑鼠、鍵盤）與手機寬度（觸控）各查：

- 外觀（M5-D18）：桌面鈕高 36 px、靠右；手機 44 px、兩顆平分一列。拒絕在左，間距 8 px。
  - 按住拒絕鈕、按住停用的允許鈕時，位置不動。
  - 用鍵盤移到兩顆鈕時，焦點環都完整。
  - 停用時底色是 `--raised`、字色是 `--fg-3`，游標是 `not-allowed`。
- 新的卡進 Dock 時，焦點在「拒絕（預設）」。Tab 依序是拒絕、允許一次、展開更多允許選項，Shift+Tab 回到拒絕。
- 焦點在卡的文字上時按 y、n、a、d、Enter、Space，送出的決定是 0 個。
- 警示：寫外部的腳本與會刪改的 MCP 呼叫，「允許一次」是 warn 底色，「● 高風險」「寫外部」「任意主機（*）」是 warn 色。只是沒標唯讀的 MCP 呼叫是中風險，不是 warn 底色。腳本帶危險子指令時，有 warn 的「危險子指令」小標。
- 允許鈕停用時（決定送出中、離線），是原生 `disabled`，也拿不到焦點。試過滑鼠點、觸控點、Enter、Space、程式送的 click，這張卡送出的決定都不增加。
- 細節展開後最後一行是「無單鍵快捷鍵 · 預設焦點在拒絕」。手機上點一下拒絕，剛好送出一個 `denied`。
- 已核准（另一台裝置）、已拒絕、已過期、已取消：卡離開 Dock，不留按鈕，對話串留下和 mobile-05 逐字相同的紀錄行。自己按允許並收到結果後，紀錄行是「已核准並放行執行 · club-notify」。

CSP 違規與頁面錯誤的判斷和 `csp.ts` 相同。截圖在 `.visual/approval/`。需要 Chromium，不在 `bun run check` 裡。

### 對話串的捲動

改了對話串的捲動（`src/components/ui/message-scroller.tsx`、`App.tsx` 的 `MessageScroller*`）、對話串的列或 `tools/visual/fake.ts` 之後跑：

```
cd apps/web
node tools/visual/scroll.ts               # 長對話的計時和 main 比
node tools/visual/scroll.ts --base <ref>  # 換基準
node tools/visual/scroll.ts --no-timing   # 不計時
node tools/visual/scroll.ts --width desktop   # 只跑一種寬度
```

- 用 `scenes.ts` 裡四個標了 `measure` 的場景（`run.ts` 跳過它們，`zoom.ts` 只跑 M5 的畫面）：
  - 「串流」：24 組舊對話（快照最多 50 項）加一個提問。第一組只有回覆，沒有它的提問，像本機端按項目數切頁那樣切在群組中間；提問在更早的那一頁。打開後，`fake.ts` 每 50–100 ms 送一段 `delta`，共 400 段。
  - 「200 組」：只用來計時。
  - 「壓縮過」兩個：只用來量 (c)。
- 桌面寬度用滑鼠滾輪，手機寬度用 CDP 的 `Input.dispatchTouchEvent` 分段拖曳。每種寬度都查：
  - (a) 在底部時跟著串流：3 秒內在 `requestAnimationFrame` 上取樣，每一格記下 `performance.now()`、離底距離與 scrollHeight。判定見下面的「跟隨的判定」。
  - (b) 串流中往上捲 200 px（拖曳時串流仍在長，手機上手指剛動時還在底部 24 px 內，那一段會被跟隨吃掉，所以只要求放開時離底至少 50 px）：2 秒內位置不動；「捲到最新訊息」出現在對話串內、不壓到輸入列。按下後 1 秒內回到底部（時間從頁面內 click 事件的 `performance.now()` 算起），之後 1.5 秒照「跟隨的判定」。
  - (b) 不經滾輪、觸控、按鍵往上捲（腳本 `scrollTop -= 300`，等同拖捲軸、頁內搜尋、iOS 點狀態列）：之後 1.2 秒每一格量離底距離。回覆在下面繼續長，離底只會變大；只要有一格比前一格小 1 px 以上，就算被拉回。「捲到最新訊息」要出現，按下後的判定同上。
  - 串流中來了工具列：M5 把回合的步驟收在處理列（「正在處理：…」）底下。依序用 Enter 展開時間線、展開工具列、按「展開其餘」，三段各 1.2 秒，都照「跟隨的判定」。之後往上拖 200 px，2 秒內位置不動。
    - 按之前要在底部，也用時間判斷：150 ms 內有一格離底 ≤24 px。串流還在進來，只讀一次的話可能剛好落在「內容長高、還沒跟上」的那一格（離底 33）。
    - 三個按鍵都用 `focus({ preventScroll: true })` 加 Enter，不用 Playwright 的 `click()`。按鈕跟著串流往上移動時，`click()` 會等它停住而重試；重試時 Playwright 會自己把按鈕捲進畫面（往上 408 px），頁面把這次捲動當成使用者往上捲，就不再跟隨。手機寬度上大約每 5 次出現 1 次（M4 scroll flake）。
  - 鈕的狀態用輪詢等到 `data-active` 變成預期值，最多 3 秒。按鈕前先確認它 active、不是 inert，中心點按到的是它自己；不是的話，直接報出當時的狀態，不等 Playwright 的 click 逾時。
  - 往上捲時來了核准卡（`visualPush`）：卡出現在輸入列上方的 Dock，不在對話串裡（M5 的 Dock Rule）。要有公告「需要核准」；焦點在 Dock 的「拒絕（預設）」；拒絕鈕在畫面內，中心點按到的是它本身，沒被「捲到最新訊息」蓋住；對話串的 scrollTop 不變。
  - (c) 用腳本捲到頂，按「載入更早的訊息」：補上的那頁帶著第一組的提問。原本看的那一列（第一組）top 前後差要小於 2 px。另外兩個場景是壓縮過的對話，第一列是「模型已看不到以下的原文」提示行，第一頁分別切在群組邊界與群組中間，同樣量開著與關掉 anchoring。量兩次：一次開著瀏覽器的 scroll anchoring，一次設 `overflow-anchor: none`，只靠 Message Scroller。Safari 沒有 scroll anchoring，第二次是對 Safari 的推論，不是實測。
- 跟隨的判定（M4-P3b 起）：連續離底超過 24 px 的一段，從第一格到回到 24 px 內的那一格，用格的時間戳算，不能超過 150 ms；最後 150 ms 內要有一格在 24 px 內；捲動位置不能自己往上跳。失敗時，印出最長一段前後各 3 格的時間、格距、離底距離與高度，整段存到 `.visual/scroll/traces.json`。
  - 舊的判定：(a) 連續最多 2 格，工具列展開時最多 3 格；按「捲到最新訊息」等 800 ms 後只讀一次離底距離。
  - 為什麼改：量到的離底都來自同一個原因。串流每段 `delta` 讓內容長高約 33 px，Message Scroller 在 ResizeObserver 之後的下一格才捲，所以內容長高的那一格離底約 33 px，是函式庫結構上固定晚一格。兩段 `delta` 靠得近，或展開與 `delta` 落在相鄰的格，就會連續 3–4 格（50–67 ms）。機器忙時，格距從 16.7 ms 拉到 33 ms 以上，同樣的晚一格就變成更多格。按鈕那項只讀一次，剛好讀到長高的那一格就是 33 px。舊判定數的是格數與單次讀數，所以每輪靠運氣。
  - 為什麼 150 ms 不是放寬：正常版本連跑 10 次，最長一段是 67 ms（4 格），機器忙的一次是 50 ms（格距 33 ms）。真的不跟隨時，離底一直長、結束時不在底部，新判定照樣失敗。
  - 150 ms 抓不到的：高度動畫。M4 的 Trace 有 200 ms 的展開動畫，會讓畫面離底最多 126 px、持續 117–150 ms，剛好在門檻內。所以另外查對話串裡 `.steps` 與 `.tool-step-body` 的 `transition-duration` 是 `0s`、`animation` 是 `none`，直接守住「對話串裡不做高度動畫」這個決定。
- 200 組計時：從按下對話到 200 組畫出來，以及到頁面能再接受輸入（那一格之後的下一個 task）。和基準的樹比，基準用這個分支的 `fake.ts` 與 `scenes.ts` 建置。各量 5 次取中位數；手機寬度把 CPU 降到 1/4。
- CSP 違規與頁面錯誤的判斷和 `csp.ts` 相同。截圖（`*-follow.png`、`*-up.png`、`*-card.png`、`*-tool-open.png`）在 `.visual/scroll/`。需要 Chromium，不在 `bun run check` 裡。
- iPhone Safari 上的慣性捲動、網址列收合時 scrollHeight 的變化與橡皮筋效果，Chromium 都測不到。

### 字體的下載

改了字體、`--font-sans`／`--font-mono` 或 CSP 之後跑：

```
cd apps/web
node tools/visual/font.ts
```

- 契約是 M5-D19：網站只提供 JetBrains Mono 的兩個 woff2（latin、latin-ext），中文只用字型堆疊裡的系統字型（`"JetBrains Mono", "Noto Sans CJK TC", "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", ui-monospace, monospace`）。
- 建置的 `assets/` 只能有兩個 `jetbrains-mono-*.woff2`，有其他 woff2 就失敗。
- 空狀態、對話、知識庫、核准卡、Remote MCP（Plugin 的 CSS，從「設定」的 mcp 進入）在兩種寬度各開一個新的瀏覽器環境，沒有快取。
- 每頁量：
  - woff2 的請求數與位元組：最多 2 個，而且都是 JetBrains Mono。
  - 一行 Latin 與一行中文實際用的字體（CDP 的 platform fonts）：Latin 只用網站的 JetBrains Mono；中文由系統字型畫，不能用其他網站字型。
  - 這兩行與 `--font-sans` 的 computed font-family：必須等於上面的堆疊。
- 字體的回應先扣住，等頁面用備援字體畫好再放行。扣住期間的 layout shift 必須是 0；放行後的位移（swap）不能超過 0.25。
  - 這是最壞情況：沒有預載，字體晚於畫面到達。實測桌面與多數手機頁 0～0.03，手機知識庫頁 0.13（來源膠囊與路徑重新換行）。
- 有 CSP 違規（zod 探測除外）或頁面錯誤也失敗。
- 這台機器的中文是 Noto Sans CJK TC。蘋果裝置的蘋方、Windows 的微軟正黑在堆疊裡的位置相同，沒有實測。

### 輸入列的核准模式與模型選單

改了輸入列的工具列、`RunSetup.tsx`、`RunSetupMenus.tsx` 或 `Panel.tsx` 之後跑 `node tools/visual/mode.ts`。在手機、桌面、320 px、200% 縮放與矮手機五種尺寸，系統要求深色與淺色時各跑一次（M5 只有深色）：

- 工具列：
  - 由左到右是核准、模型、送出。
  - 桌面的核准鈕有盾牌、手機沒有。
  - 模型鈕桌面寫 `Sonnet 5.5 · med`、手機寫 `Sonnet · med`，aria-label 有全名。320 px 時名稱以刪節號截斷，只記錄。
  - 送出鈕是圓形，桌面 32 px、手機 44 px。
  - 頁面不比畫面寬。
- 核准模式選單：Manual、Auto、全面放行三個選項與它們的規則文字，目前使用中的那個勾選。
  - 選全面放行會先跳確認視窗，焦點在「取消（預設）」。取消與 Esc 都不送出。按「開啟全面放行」送出一次 `conv.access.set {full:true}`。
- 模型面板：
  - 桌面是 340 px 的 popover，往上展開。手機是 sheet，可捲到滑桿（軌 36 px、滑塊 32 px）。
  - 已有內容的對話，模型全部停用，並顯示換模型要分叉的提示。
  - 方向鍵移動滑桿，模型鈕跟著變。Esc 關閉，焦點回到模型鈕。
- Auto 放行的呼叫，紀錄行寫「已由自動核准（依 #…）執行」或「（唯讀子指令 …）」，按下展開那次呼叫。
- 鍵盤：Tab 依序是核准、模型、Context、語音、送出。按 Enter 開選單後焦點在「關閉」，再按 Tab 到目前的模式，用方向鍵與 Enter 選另一個，只送出一次。
- CSP 違規與頁面錯誤的判斷和 `csp.ts` 相同。截圖在 `.visual/mode/`。

### 選單的第一幀

`node tools/visual/flash.ts`：選單的 chunk 已下載之後，開啟模型面板、核准模式選單（桌面 popover、手機 sheet）與 `/effort` 面板。從第一幀起，位置、高度與列數就是最後的樣子，而且第一次開啟不比第二次慢超過 50 ms。每幀的記錄在 `.visual/flash/frames.txt`。

### 知識庫：鍵盤與手機的返回

改了知識庫的側欄、`src/wiki/history.ts` 或手機的標頭之後跑：

```
cd apps/web
node tools/visual/wiki.ts
```

- 從側欄的 Knowledge 進入（手機先按 ☰，清單在抽屜裡）。側欄的鍵盤操作：從「回到對話」按 Tab 到選中的分類，Shift+Tab 依序回到「回到對話」、設定、Plugin、Knowledge；方向鍵、Home、End 換分類；再按 Tab 到第一頁。焦點框四邊完整，包括桌面回到對話後「最近項目」的第一列。M5 的側欄按鈕用 box-shadow 的 `--ring`，工具量外層減內層的寬度。手機搜尋框至少 44 px、不存在的相關頁對比至少 4.5:1、來源面板開啟時焦點在面板內，Esc 後回到來源標記。
- 回到對話：開著一個對話時進 Knowledge，訊息不見；按「回到對話」，頂欄回到原對話、訊息重新出現、抽屜關上。
- 回到對話的捲動位置：桌面 1440×900 與手機 390×844 各開「長對話：200 組」，把 `.thread-scroll` 的 `scrollTop` 設成 2000、等兩個 animation frame 加 300 ms 後記下 `scrollHeight`；進 Knowledge 再按「回到對話」，同樣等待後 `scrollTop` 與 2000 相差不超過 2 px，`scrollHeight` 和進 Knowledge 前相差不超過 2 px。工具印出兩次的實測值。
- 手機的返回（`src/wiki/history.ts`）：
  - 手機寬度（767 px 以下）在知識庫時，從清單、搜尋結果或頁內連結換到另一頁，就推一筆 history。state 只放 `{ tars, path, base, from, depth }`，不放內容。
  - 瀏覽器的返回（iOS 邊緣滑動、Android 返回鍵）和左上的返回鍵是同一件事：回到前一頁。從清單進來的，再打開抽屜；從搜尋結果進來的，捲回結果。沒有自己推的紀錄時，返回鍵只打開抽屜。
  - 瀏覽器的前進：打開那筆紀錄的頁，收起抽屜，和當初打開時一樣。
  - 離開手機的知識庫（回到對話、換成桌面寬度、本機端沒有知識庫）時，用 `history.go(-depth)` 退掉自己推的紀錄，退的期間不把 popstate 當返回。退的期間又打開的頁面，等退完再推。之後在對話裡按返回，和以前一樣是離開 app。
  - 重新整理：history 的紀錄留著；如果 sessionStorage 記的頁面和目前的紀錄不同（返回到一半時重新整理），以紀錄為準。
  - 桌面不推 history，也沒有返回鍵。
  - 工具會檢查：手機上從清單開頁面推一筆；`page.goBack()` 後回到清單，仍在 app；`page.goForward()` 後回到那一頁、抽屜收起，depth 對得上；連結換頁後按返回鍵回到前一頁；返回鍵至少 44 px，鍵盤聚焦時焦點框四邊完整；桌面不推、沒有返回鍵。截圖是 `.visual/wiki/phone-back-*.png`。jsdom 的版本與壞版本在 `src/App.wikiback.test.tsx`。
- 未驗證：iOS 加到主畫面（standalone）時的 history 與邊緣滑動。要在 iPhone 上確認。

### 光環與設定

- 光環（`src/halo/`）只疊一層半透明的色環在畫面上，不截圖頁面，也不扭曲或分色。有 WebGL2 時用 shader，沒有時用 2D canvas。WebGL2 的 context 失效後，下一次播放改用 2D canvas。canvas 用 `hidden` 屬性顯示與隱藏，`pointer-events: none`、`aria-hidden`，平常不建 context，也不跑 rAF。繪圖在 `engine.ts`，是另外的 chunk，掛上時就先載入。
- 減少動態效果時，光環縮短到 600 ms、強度減半、半徑不動，邊框也不閃。
- 要讓某個邊框在光環經過時亮起，加 `data-halo-border`。邊框平常不是 `--line` 時，另外設 `--halo-base-border`。每一幀的亮度由 `engine.ts` 寫進 `--halo-glint`，這是 CSP 規則唯一的 CSSOM 例外，`ui.test.ts` 鎖住只有這個屬性、只在這個檔案。
- 「設定」是一個首頁加子頁，畫面在 `src/components/settings/`，目前開哪一頁是 `state.settings`（`src/settings/route.ts`）。mcp 那一列開的是 Plugin 的頁面，返回時回到設定首頁。
- 主題設定（配色、光環起點、預覽）與語音輸入（轉寫模式）存在瀏覽器的 localStorage，key 是 `tars.effects.v1`，不經過本機端。欄位壞掉或缺少時，那一欄回到預設（aurora、bottom-arc、SMART）。改了欄位的意思就換 key 的版本號。另一個分頁改了或清空 localStorage，這一頁的 `useEffectSettings()` 也會更新。
- 其他程式讀設定用 `src/settings/effects.ts` 的 `readEffects()` 或 `useEffectSettings()`。播放光環用 App 裡 `ShockwaveHalo` 的 ref：`trigger(point?)`，`point` 是視窗座標，mic-radial 從那裡擴散；沒給時從底部掃上來。

改了 `src/halo/`、`src/components/settings/` 或 App 掛光環的位置之後跑：

```
cd apps/web
node tools/visual/halo.ts
```

- 系統要求深色與淺色各跑一次（頁面固定是深色，`html.dark`）。從側欄進設定、開「主題設定」、按「預覽」：播放中只有一個 canvas 顯示，對讀屏隱藏、不接指標，點下面的選項照常有效；播完兩個 canvas 都隱藏，沒有殘留的閃光。選的配色與起點重新載入後還在。手機寬度不橫向溢位。平板寬度（900 px）的「← 設定」回到設定首頁，從抽屜選新對話回到對話。桌面收合側欄後，主題設定有「展開對話列表」，展開側欄後選新對話回到對話。減少動態效果時 600 ms 內播完。在 375、767、768、1023、1024、1440 px，「光環特效」標題兩側有分隔線，讀屏只看到一個 h1、一個 h2、兩個 h3（分隔線不念），不橫向溢位，從抽屜或展開對話列表能回到對話。Tab 依「配色 → 光環起點」經過各組，組內方向鍵換選項。CSP 違規或 page error 都算失敗。
- 截圖在 `.visual/halo/`：設定頁（含上面六種寬度），以及四種配色與兩種起點播放中的樣子。

### 供應商、金鑰與模型

- 本機端在 `status` 回報 `byok: true` 時，「設定」才列出供應商。舊版本機端沒有這一欄，那幾列就不出現。
- 金鑰只放在輸入框的 DOM 裡（`KeyField.tsx`），不進 React state、`localStorage` 或 `sessionStorage`。送出前向本機端要一次性的公鑰（`byok.seal`），用 `jose` 加密成 JWE（ECDH-ES、A256GCM）再送，見 `src/byok/seal.ts`。Worker 只轉送密文。
- `src/byok/useByok.ts` 送請求並等回應：每次寫入後重讀 `byok.get`，60 秒沒有回應或中途斷線時，畫面說「不確定」，不說成功或失敗。
- 本機端設金鑰後不會自己更新模型清單，所以網頁在金鑰通過後再送 `byok.models.refresh`。OpenRouter 只加入使用者指定的模型。
- 改了這些之後跑 `bun run e2e:web`（repo 根目錄）。它的假本機端（`tools/e2e/local-end.ts`）用真的 P-256 私鑰解開 JWE，並檢查金鑰沒有出現在送出的訊息、儲存區或畫面的 HTML。

## 手動驗收

這些項目自動測試涵蓋不到，由擁有者在自己的 Cloudflare 與手機上做。結果寫回 `research/cloudflare-tunnel-mtls.md`。行為和設計不同時，記下請求與回應的形狀（不含 JWT、cookie、email、憑證內容）。

**S3 的驗收六條：**

1. 用手機、真的 Access 與通知腳本，從頭到尾完成一次要核准的腳本執行。
2. 重啟 `tars serve`：網頁自己重連並拿到快照。
3. 兩台裝置都開網頁：一台核准，另一台顯示「在別處決定」。
4. 拒絕的路徑各做一次：
   - `curl` 不帶用戶端憑證連 `<LINK_HOST>`，預期 403。
   - 改了 `Origin` 標頭的升級請求打 `<APP_HOST>/ws`，預期 403。
   - 用另一個 email 登入 Access，預期連不上。
5. 照這份文件的首次設定做一遍，能通。
6. 照「憑證輪替」做一遍，網頁除了重啟的那幾秒都能用。

**另外要量與記下的：**

- Worker 用 team 的公鑰驗 JWT：正常登入連得上；把 Worker 的 `ACCESS_AUD` 設錯，升級請求被拒。
- 登入過期時連線怎麼樣：用專用的原則把登入期限設成 15 分鐘，開著網頁等到期。
  - 連線還在：本機端在到期時請轉送層關掉它，網頁顯示「登入已過期，請重新整理」。
  - 連線被 Cloudflare 切斷：網頁送一個同源的請求來判斷，顯示同樣的文字。記下 Access 對那個請求回的是轉址、401 還是 403。
- 專用的 Access 原則：日誌裡登入的期限和設的值相符。
- 關掉網路介面再打開：`tars serve` 多久重新連上。通過線 30 秒。
- 閒置一段時間之後送訊息，連線仍可用（Durable Object 休眠後連線還在）。
- 手機的 Safari 與 Chrome 各連一次，瀏覽器的主控台沒有 CSP 的違規訊息。
- 第二台機器用同一張憑證連 `<LINK_HOST>`：
  - 你的本機端在線時，它被關掉。
  - 你的本機端離線時，它連得上；之後你的本機端啟動會收到推播，網頁出現「重新連上」的警示。
  - 撤銷憑證後，你的本機端在下一次重試時連上。
- 把筆電闔上，多久之後網頁顯示本機端離線。
- Durable Object 喚醒後第一則訊息的延遲；開著網頁一小時，連線被切斷幾次；一天收到幾則新連線的推播。

## iPhone 的自動放大

iOS Safari 在小於 16px 的輸入欄位取得焦點時會放大頁面，放大後頁面比螢幕寬，送出鈕會被擠出畫面。`src/app.css` 末尾的規則讓觸控裝置上所有輸入欄位都是 16px。`node tools/visual/zoom.ts` 用手機寬度、觸控裝置開 `M5_SCENES` 的每個手機畫面（mobile-*），列出小於 16px 的欄位與比螢幕寬的頁面；新增輸入欄位或新階段合併前要跑，退出碼要是 0。
