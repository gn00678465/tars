# tars

一個人用的個人助理。使用者用自然語言提出要求，tars 負責記錄、查詢、提醒或呼叫外部服務；對話、知識庫、核准紀錄與金鑰都留在擁有者自己的電腦上。

本文件以 `dev/0.0.2` 分支現況編寫，專有名詞以 [`GLOSSARY.md`](GLOSSARY.md) 為準。

## Quick Start

需要 Bun 1.4.x。要跑腳本庫的腳本，另外需要 `uv` 與 Python 3.12 以上：Linux 用 `/usr/bin/python3`，macOS 用 Homebrew 的 `/opt/homebrew/bin/python3`。

### 新安裝

```sh
bun install --frozen-lockfile
bun run build
dist/tars install --soul ./SOUL.md --memory ./MEMORY.md
tars llm key set anthropic
tars models refresh
tars chat
```

要從手機或其他電腦用網頁入口，照 [`apps/web/README.md`](apps/web/README.md) 的「首次設定」做。

### 從另一台電腦搬過來

舊電腦：

```sh
tars export ~/tars-export.tar.gz
```

新電腦（先匯入再安裝：`install` 不覆蓋匯入的 `SOUL.md` 與 `MEMORY.md`，反過來做則 `import` 會因檔案已存在而拒絕）：

```sh
bun install --frozen-lockfile
bun run build
dist/tars import ~/tars-export.tar.gz
dist/tars install
```

匯出檔不含任何金鑰。`tars import` 結束時會列出要在新電腦重做的指令，逐一執行：

| 項目 | 指令 |
| --- | --- |
| LLM 金鑰 | `tars llm key set <provider>` |
| 腳本金鑰 | `tars secret set <名稱>`；Google 類的用 `tars secret login <名稱>` |
| MCP server | `tars mcp sign-in <名稱>`，或在網頁的 Plugin 頁重新授權 |
| 網頁入口的用戶端憑證 | 新電腦發一張新憑證，照 [`apps/web/README.md`](apps/web/README.md) 的「憑證輪替」做 |

注意：

- 同一張用戶端憑證同時只能有一台連上轉送層。新電腦的 `tars serve` 啟動前，先停掉舊電腦的。
- `bun run deploy:web` 不會更新 Worker 的 secret。憑證指紋 `LINK_CERT_FINGERPRINTS` 要另外用 `npx wrangler secret put` 或在 Cloudflare 控制台更新。
- `tars serve` 只在啟動時檢查通知腳本的金鑰。補設 `[notify]` 用的金鑰之後，重新啟動 `tars serve`。

## 系統架構

tars 由「本機端」、「轉送層」與「網頁入口」組成，並透過共用協定銜接：

```mermaid
flowchart LR
  User["擁有者（手機 / 桌機瀏覽器）"] -- "Cloudflare Access + WSS" --> Worker["轉送層（apps/web/worker）"]
  Local["本機端（tars serve）"] -- "用戶端憑證 mTLS + WSS" --> Worker
  Local --> Engine["對話引擎（src/features/agent）"]
  Engine --> Skills["內建技能與 playbook（tars-skills）"]
  Engine --> Scripts["沙盒腳本庫（src/features/script）"]
  Engine --> MCP["Remote MCP / 內建 Plugin"]
  Engine --> Data["本機資料（$TARS_DATA_DIR）"]
```

- **本機端（`src/features/serve/`）**：常駐於擁有者電腦的 `tars serve`，持有所有對話、設定、知識庫與 keyring 金鑰，並自行驗證每個瀏覽器的 Access JWT。
- **轉送層（`apps/web/worker/`）**：Cloudflare Worker 與 Durable Object，只負責驗證連線與轉送訊息，不儲存內容。
- **網頁入口（`apps/web/src/`）**：React + Vite+（Tailwind 4 / Base UI / shadcn 元件）前端，用於對話、回覆提問卡、動作核准與瀏覽知識庫。
- **共用協定（`packages/protocol/`）**：本機端、轉送層與網頁入口共用的訊息格式與版本驗證（目前協定版本為 v3）；修改訊息格式時三處需同步更新。

## 核心能力

- **雙入口使用**：可在終端直接執行 `tars chat`，或透過 `tars serve` 搭配手機／桌機網頁入口遠端對話（兩者共用鎖，不能同時執行）。
- **外部程式 harness**：以 `tars claude`、`tars agy` 等指令啟動外部程式的工作階段（session），自動掛載同一份資料目錄。
- **沙盒腳本庫與核准機制**：外部服務腳本不隨安裝內附，由擁有者在終端通過三道關「入庫核可」後進庫，於 `@anthropic-ai/sandbox-runtime` 沙盒內執行，並依影響等級（`read-only`、`local-write`、`external-write`）、核准模式（Manual / Auto / 全面放行）與危險清單控制是否出核准卡。
- **Plugin 與 Remote MCP**：支援隨 tars 安裝的內建 Pi extension（Plugin），以及經由 HTTPS + OAuth 2.1 連接並釘選 `tools/list` SHA-256 的 Remote MCP server。
- **記憶與知識庫**：管理長期記憶（`MEMORY.md`）與可由 Obsidian 開啟的本機知識庫（`wiki/`，對話僅開放唯讀查詢，`tars wiki sync` 限擁有者終端執行）。
- **資料移轉**：支援跨平台匯出與匯入（`src/features/transfer/`）。匯出檔不含金鑰，見上方「從另一台電腦搬過來」。

## 目錄結構

| 路徑 | 職責 |
| --- | --- |
| `src/main.ts` | CLI 進入點，註冊所有 `tars` 子指令 |
| `src/core/` | 共用基礎設施：路徑解析（`paths.ts`）、keyring（`secrets.ts`）、終端 I/O、子程序與退出碼 |
| `src/features/agent/` | 對話引擎（整合 Pi Durable / Pi AI）、模型與成本管理、核准流程、去重鍵與對話壓縮 |
| `src/features/script/` | 腳本庫管理、三道關入庫核可、沙盒與 seccomp 執行、金鑰管理（`tars secret`） |
| `src/features/serve/` | 本機端常駐服務（`tars serve`）、遠端連線憑證設定（`tars link`）與推播通知 |
| `src/features/mcp/` | Remote MCP server 連線、OAuth 授權與工具定義釘選 |
| `src/features/plugin/` | 內建 Pi extension（Plugin）管理 |
| `src/features/memory/` | 長期記憶（`MEMORY.md`）讀寫指令 |
| `src/features/wiki/` | 知識庫查詢（`search`、`list`、`show`、`source`、`status`）與同步（`sync`） |
| `src/features/session/` | 外部程式（Claude Code、agy 等）的 harness 啟動器 |
| `src/features/transfer/` | 本機資料匯出與匯入 |
| `src/features/install/` | `tars install` 安裝流程與內嵌 `tars-skills/` 解包 |
| `packages/protocol/` | `@tars/protocol`：本機端與網頁入口共用的連線協定與 schema |
| `apps/web/` | 網頁入口（React + Vite+）、Cloudflare Worker 轉送層與瀏覽器視覺驗證工具 |
| `tars-skills/` | 隨 `tars install` 安裝進使用者資料目錄的 skill 與 `tars-mode` playbook（外部來源記於 `upstream.json`） |
| `examples/scripts/` | 腳本範本（例如通知腳本 `bark-push/`），不會自動入庫 |
| `scripts/` | 建置單一執行檔（`build.ts`）、網頁部署（`deploy-web.ts`）與用量統計 |
| `test/` | 單元測試、端對端測試（`test/e2e/`）與聊天評估集（`test/eval/`） |

## 開發環境需求

### 最低開發與單元測試環境

- **Bun** 1.4.x（CI 使用 `1.4.5`）
- **Node.js** 24+（執行 `apps/web` 的 Vite+ 與相關工具）

### 完整驗證、視覺測試與本機常駐

| 用途 | 需要的工具／環境 |
| --- | --- |
| `bun run check` 完整檢查 | `gitleaks`、`osv-scanner`（格式化 `oxfmt` 與 lint `oxlint` 由 devDependencies 提供） |
| `apps/web/tools/visual/*.ts` 視覺與無障礙檢查 | 本機 Chromium（預設 `/usr/bin/chromium`，可用 `CHROMIUM` 環境變數覆寫） |
| `tars serve` 本機常駐 | 已登入的桌面 session 與作業系統 keyring；Linux 為 D-Bus + 已解鎖的 gnome-keyring，macOS 為已解鎖的 login keychain |
| 腳本庫的腳本 | `uv`、Python 3.12 以上（Linux `/usr/bin/python3`，macOS `/opt/homebrew/bin/python3`） |
| 重新產生網頁圖示 | `rsvg-convert`、ImageMagick（`magick`） |

### 作業系統支援範圍

Linux 與 macOS 都可以日常使用。macOS（Apple Silicon）上 `bun test test/ packages/protocol/test/` 全部通過，記帳、腳本沙盒、`tars claude`、`tars agy`、`tars serve` 與網頁入口都實際用過；CI 只跑 Linux。Windows 上已驗證的只有資料移轉：`.github/workflows/transfer-xplat.yml` 在三個平台跑匯出匯入測試，並把 Linux 的匯出檔拿到 macOS 與 Windows 匯入。

金鑰存進作業系統 keyring（`src/core/secrets.ts`）：Linux 經 `Bun.secrets` 存進 Secret Service；macOS 經 `/usr/bin/security` 存進 login keychain（`src/core/keychain.ts`），keychain 信任的是 `security` 而不是每次建置都不同的 tars，所以更新 tars 不必重新允許。macOS 上腳本沙盒改用 sandbox-runtime 的 Seatbelt，並需要 Homebrew 的 `python3`（`/opt/homebrew/bin/python3`）；Windows 上能否執行腳本尚未驗證。

## 建置與常用指令

### 1. 安裝依賴與執行檢查

```sh
bun install --frozen-lockfile
bun run check
```

> 專案鎖定 `minimumReleaseAge` 且禁止未經擁有者核可自行新增套件；請一律使用 `--frozen-lockfile`。

### 2. 編譯與本機安裝

```sh
# 將 src/main.ts、tars-skills/ 與 seccomp 打包為 dist/tars
bun run build

# 安裝到 ~/.local/bin 並初始化資料目錄
dist/tars install --soul ./SOUL.md --memory ./MEMORY.md
```

### 3. 常用指令

```sh
# 設定模型提供者金鑰、更新模型清單並進入終端對話
tars llm key set <provider>
tars models refresh
tars chat

# 啟動外部程式 harness
tars claude
tars agy

# 記憶與腳本庫操作
tars memory remember --id pref-tone --section 偏好 --text "回覆先講結論。" --source user
tars script search <關鍵字>

# 啟動本機端遠端服務與查看狀態（需先完成遠端設定）
tars serve
tars serve status
tars link status
```

完整遠端入口設定（Cloudflare Access、mTLS、WAF 規則、Worker 部署、憑證輪替與 `systemd --user` 常駐）請見 [`apps/web/README.md`](apps/web/README.md)。

## 測試與驗證指令

| 指令 | 涵蓋範圍 | 備註 |
| --- | --- | --- |
| `bun run check` | `oxfmt`、`oxlint`、`tsc`、Bun 單元測試、`apps/web` 檢查與測試、`gitleaks`、`osv-scanner` | 交出任何改動前必跑 |
| `bun test test/ packages/protocol/test/` | 僅跑 CLI / 核心 / 協定單元測試 | 不含 `apps/web`（由 `bunfig.toml` 排除） |
| `bun run --cwd apps/web test` | 僅跑網頁入口 Vitest（jsdom）測試 | 需 Node 24+ |
| `bun run e2e` | 建置並執行端對端測試 | 另有 `e2e:script`、`e2e:pilots`、`e2e:chat`、`e2e:wiki`、`e2e:providers`、`e2e:serve` |
| `bun run eval` | 執行聊天基準評估集（`test/eval/run.ts`） | 檢驗對話與路由行為 |
| `node tools/visual/<script>.ts` | 畫面像素比對、CSP、浮層焦點、核准卡防連按、翻頁、捲動、字體與知識庫返回 | 在 `apps/web/` 執行，需本機 Chromium，詳見 [`apps/web/README.md`](apps/web/README.md) |

## 本機資料與設定位置

路徑解析統一由 `src/core/paths.ts` 控制，遵循 XDG 規範並支援以 `TARS_DATA_DIR` 覆寫資料目錄：

| 路徑 | 說明 |
| --- | --- |
| `<TARS_DATA_DIR>`（預設 `~/.local/share/tars`） | 本機資料根目錄：`SOUL.md`、`MEMORY.md`、`skills/`、`playbooks/`、`scripts/`、`workspace/` |
| `<TARS_DATA_DIR>/agent/` | 對話資料庫（`agent.db`）、單一實例鎖（`lock.db`）、日誌（`log.jsonl`）、`serve.json` 與知識庫索引（`wiki.db`） |
| `<TARS_DATA_DIR>/wiki/` | 個人知識庫（可用 Obsidian 開啟），僅 `tars wiki sync` 會寫入 |
| `~/.config/tars/config.toml` | 手動維護的使用者設定（含 `[link]`、`[notify]` 等區段） |
| `~/.config/tars/models.json` | 由 `tars models` 維護的模型與價目設定 |
| `~/.local/bin/tars` | `tars install` 複製執行檔的目標位置 |

## 安全與公開庫約束

- 本 repo 為公開儲存庫，所有網域、email、`aud`、憑證指紋與本機路徑一律使用佔位符，實際值僅透過環境變數、`config.toml` 或系統 keyring 注入。
- 自動化測試不得連線真實外部服務，也不得讀取真實的 `$HOME` 與系統 keyring。
- 新增外部套件須先經擁有者「套件核可」。

## 延伸文件

- [`ARCHITECTURE.md`](ARCHITECTURE.md)：系統拓樸與信任邊界、核心模組地圖、資料流、SQLite 資料表、`config.toml` 區段與變更驗證對照表
- [`GLOSSARY.md`](GLOSSARY.md)：專案專有名詞與用字禁區（本機端、轉送層、各類核准與中止／中斷定義）
- [`AGENTS.md`](AGENTS.md)：給協作 agent 的開發規則、請求路由、新增 playbook／skill／腳本邊界與瀏覽器 Baseline 限制
- [`apps/web/README.md`](apps/web/README.md)：Cloudflare Access + mTLS 首次部署、憑證輪替、常駐服務、樣式與 Chromium 視覺測試說明
- [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)：第三方授權與複製進 repo 的外部元件版本紀錄
