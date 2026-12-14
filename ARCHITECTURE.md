# tars 系統架構

本文件提供 `gn00678465/tars`（以 `dev/0.0.2` 分支為準）的系統拓樸、核心模組地圖、資料流、持久化結構與變更驗證矩陣，協助接手者快速定位程式碼與修改邊界。專有名詞以 [`GLOSSARY.md`](GLOSSARY.md) 為準，開發規範見 [`AGENTS.md`](AGENTS.md)。

## 系統拓樸與信任邊界

tars 刻意將所有個人資料、對話紀錄、金鑰與執行環境留在擁有者的電腦上。雲端只負責轉送：Durable Object 保存連線狀態（每條 WebSocket 的角色標記、`lastSeenAt`、`localSince` 與已退役的連線 id），讓休眠喚醒後能重建，不保存對話內容。

```mermaid
flowchart TB
  subgraph Browser["網頁入口（apps/web/src）"]
    UI["React + Vite+ 前端"]
  end

  subgraph Edge["轉送層（apps/web/worker）"]
    W["Cloudflare Worker（index.ts + identity.ts：驗證後轉交）"]
    DO["Durable Object（relay.ts + route.ts：轉送訊框，只存連線狀態）"]
    W --> DO
  end

  subgraph Local["本機端（src/features/serve 與 agent）"]
    Link["mTLS 連線（serve/link.ts + access.ts）"]
    Dispatch["遠端分派（serve/dispatch.ts + remote-frontend.ts）"]
    Host["EngineHost（agent/host.ts）"]
    Core["對話引擎（agent/core/engine.ts）"]
    Sandbox["沙盒腳本執行（script/execute.ts + sandbox.ts）"]
    MCP["Remote MCP 與內建 Plugin（mcp/ + plugin/）"]
    DB["SQLite（agent.db / wiki.db）與 keyring"]
    Link --> Dispatch --> Host --> Core
    Core --> Sandbox
    Core --> MCP
    Core --> DB
  end

  UI -- "/ws：Cloudflare Access JWT + WSS" --> W
  Link -- "/link：用戶端憑證 mTLS + WSS" --> W
```

- **信任邊界 1（瀏覽器 → 轉送層）**：Worker 驗證 Cloudflare Access JWT 與 `Origin`；未通過直接拒絕。
- **信任邊界 2（本機端 → 轉送層）**：`<LINK_HOST>` 啟用 mTLS 與 WAF 規則，Worker 驗證用戶端憑證 SHA-256 指紋。
- **信任邊界 3（轉送層 → 本機端）**：本機端不信任轉送層，`src/features/serve/access.ts` 會再次獨立驗證每個瀏覽器連線的 Access JWT。
- **信任邊界 4（對話引擎 → 外部世界）**：模型沒有任意 shell 權限，只能呼叫 `skill_load`、`file_read`、白名單內的 `tars` 子指令（`tars-tool.ts`）、顯示工具 `ui_show`、提問卡 `ask_owner` 與經核准／釘選的 Remote MCP 工具；外部服務腳本一律在沙盒內執行。

## 啟動流程與單一實例鎖

`tars chat` 與 `tars serve` 共用同一套引擎啟動流程（`src/features/agent/host.ts` 的 `openEngine`），並透過 `<TARS_DATA_DIR>/agent/lock.db`（`PRAGMA locking_mode=EXCLUSIVE`）保證 `agent.db` 同時只有一個寫入行程。持有這把鎖的是 `tars chat`、`tars serve` 與封存、刪除指令，因此 `tars chat` 與 `tars serve` 不能同時執行；`tars cost adjust` 不拿鎖，靠 SQLite 的 `IMMEDIATE` 交易與 guard 的預約排隊。`tars wiki sync` 寫的是 `wiki/` 與 `wiki.db`，另用 `wiki-lock.db` 互斥，可以和 `tars serve` 同時執行。

1. **取得獨佔鎖**：鎖住 `lock.db` 並寫入行程資訊至 `lock.json`。
2. **開啟資料庫與遷移**：開啟 `agent.db`（WAL 模式、`foreign_keys=ON`、`secure_delete=ON`），依序執行 `src/features/agent/db.ts` 的 `MIGRATIONS` 並更新 `meta.schema_version`。
3. **檢查 Pi 資料表版本**：`openPiChecked()`（`pi-version.ts`）驗證 Pi Durable 資料表結構，若版本變更會先自動備份 `agent.db`。
4. **初始化 MCP 與引擎**：建立 `McpService`（從 keyring 載入 token）並呼叫 `engine.start()`。
5. **重啟對帳（Reconcile）**：`reconcile.ts` 掃描前次行程意外結束留下的狀態，將進行中的回合與呼叫標記為「中斷」、取消等待中的核准，並由 `removeStaleRuns()` 清理殘留的沙盒暫存目錄。

## 核心模組地圖

### 1. 對話引擎（`src/features/agent/`）

`agent/` 拆成「外圍入口與資料層」以及「`core/` 核心迴圈」兩層：

| 模組／檔案 | 職責 |
| --- | --- |
| `host.ts`、`chat.ts`、`start.ts` | 組合 `EngineHost`、管理終端對話入口與啟動流程 |
| `frontend.ts`、`tty-frontend.ts` | 定義前端抽象介面與終端實作（網頁端對應 `serve/remote-frontend.ts`） |
| `core/engine.ts` | 回合主控迴圈，整合 `@earendil-works/pi-durable`、`pi-ai`、`chord`，單一對話一次只跑一個工具呼叫。對話壓縮交給 Pi：用量超過 `context_compact_ratio` 門檻，或 provider 回報溢位時由 Pi 壓縮；Pi 一次 run 只處理一次溢位，引擎再以 `continue` 重開一次 run（結束原因 `context_overflow`） |
| `core/guard.ts` | 每一次模型請求前（含重試與 Pi 的壓縮摘要請求）的預算預約（每日上限、回合上限、配額停止線）與 `max_requests_per_turn` 守門。provider 額度把 `wiki.db` 記下的 wiki sync 花費一併計入，讀不到時拒絕送出（`budget_unreadable`）；請求在送出前被拒時，回合以 guard 的原因結束 |
| `core/gate.ts`、`core/grants.ts` | 動作核准決策中心：實作核准模式（Manual / Auto / 全面放行）、此對話皆允許、六條免核准路徑與硬編碼危險清單 |
| `core/harness.ts`、`core/extension.ts`、`core/mcp-plugin.ts` | 銜接 Pi Durable runtime、載入內建 Plugin 與掛載 Remote MCP 工具 |
| `core/models.ts`、`core/cache-point.ts`、`core/project.ts` | 模型解析、prompt cache 切點與狀態投影 |
| `tars-tool.ts` | 內建 `tars` 工具的嚴格白名單分類器（`SUBCOMMANDS`），回傳 `allow`、`approve` 或 `refuse` |
| `tools.ts`、`ui-form.ts`、`ui-view.ts`、`question.ts`、`questions.ts` | 工具派發、唯一對模型公開的顯示類工具 `ui_show`、以及 `ask_owner` 提問卡管理 |
| `approvals.ts`、`idempotency.ts` | 核准卡生命週期與 `TARS_IDEMPOTENCY_KEY` 去重鍵管理（僅 `external-write` 沿用，擁有者拒絕後結束沿用） |
| `db.ts`、`store.ts`、`ledger.ts`、`reconcile.ts` | SQLite 遷移、對話讀寫、花費帳本與重啟對帳 |
| `compaction.ts` | 文字中段截斷（`clipMiddle`）與標籤跳脫（`escTags`），供 wiki 證據與頁面共用；檔名與對話壓縮無關 |
| `config.ts`、`catalog.ts`、`models-command.ts`、`cost-command.ts`、`setup-command.ts` | `config.toml` 解析與範本、`models.json` 價目與 CLI 管理指令 |

### 2. 一次回合與工具呼叫的資料流

```mermaid
sequenceDiagram
  participant User as 擁有者（終端 / 網頁入口）
  participant FE as Frontend（tty / remote）
  participant Engine as core/engine.ts
  participant Guard as core/guard.ts
  participant Gate as core/gate.ts + tars-tool.ts
  participant Exec as script/execute.ts 或 mcp/client.ts

  User->>FE: 送出訊息
  FE->>Engine: 開始回合（turn）
  loop 每一次模型請求（含重試與 Pi 的壓縮摘要）
    Engine->>Guard: 預約預算（含 wiki sync 花費）、檢查價目時效與請求上限
    Guard-->>Engine: 放行（拒絕時回合以 guard 的原因結束）
    Engine->>Engine: 呼叫模型提供者（串流 delta）；超過門檻或溢位時由 Pi 壓縮
    opt 模型要求工具呼叫（一次一個）
      Engine->>Gate: 分類工具呼叫（白名單 / 影響等級 / 危險清單）
      alt 免核准
        Gate-->>Engine: 直接放行
      else 需要動作核准
        Gate->>FE: 推送核准卡（含本次動作與影響）
        User->>FE: 核准（單次 / 此對話皆允許）或拒絕
        FE-->>Gate: 回傳決定（拒絕則不執行）
      end
      Gate->>Exec: 沙盒執行腳本（附去重鍵）或呼叫 MCP 工具
      Exec-->>Engine: 回傳經遮罩與截斷（tool_result_bytes）的結果
    end
  end
  Engine-->>FE: 推送最終回覆
```

### 3. 沙盒腳本庫（`src/features/script/`）

外部服務整合不寫死在主程式，也不進公開 repo，而是走「三道關入庫核可 → 沙盒受控執行」生命週期：

| 階段 | 核心檔案 | 職責 |
| --- | --- | --- |
| 入庫核可（三道關） | `approve.ts`、`gate1.ts`、`dossier.ts`、`osv.ts`、`supply.ts`、`pending.ts` | 僅能在擁有者自己的終端執行（偵測到 `TARS_IN_SESSION` 即拒絕）；檢查 metadata、依賴與漏洞後寫入腳本庫 |
| 腳本庫與中繼資料 | `library.ts`、`approved.ts`、`metadata.ts`、`cards.ts`、`playbooks.ts`、`lock.ts` | 索引已核可版本、解析句型產生核准卡「本次動作」、搜尋使用者自訂 playbook |
| 沙盒執行與隔離 | `execute.ts`、`sandbox.ts`、`seccomp.ts`、`out-dir.ts`、`redact.ts` | 透過 `@anthropic-ai/sandbox-runtime` 與 seccomp 隔離；禁止讀取 `agent/` 等敏感目錄、限制 `--out` 於 `workspace/out/`、輸出經敏感字串遮罩 |
| 主機與金鑰注入 | `hosts.ts`、`secret.ts`、`google.ts`、`google-login.ts` | 將 `[hosts]` 解析為 `TARS_URL_<名稱>`，並只注入腳本宣告所需的憑證（含 Google OAuth 只給 access token） |

### 4. 遠端本機端與協定（`src/features/serve/`、`packages/protocol/`、`apps/web/worker/`）

- **本機端（`src/features/serve/`）**：`command.ts` 啟動常駐與寫入 `serve.json`（`status-file.ts`）；`link.ts` 與 `link-command.ts` 管理 mTLS 連線與憑證設定；`access.ts` 驗證瀏覽器 JWT；`dispatch.ts` 與 `wire.ts` 處理協定訊息進出；`notify.ts` 呼叫通知腳本；`voice.ts` 把網頁送來的 16 kHz PCM 轉送到 Gemini Live 即時轉文字（`transcript.ts` 整理逐段文字，中文以 opencc 轉成台灣繁體）；`scripts.ts`、`wiki.ts`、`mcp.ts`、`prices.ts` 提供網頁各子頁資料。
- **共用協定（`packages/protocol/src/`）**：`envelope.ts`、`frame.ts`、`wire.ts`、`parse.ts` 定義連線封包與版本檢查（目前為 **v2**，版本不符時透過 `parseVersionNack` 明確提示需更新哪一端）；`client.ts`、`server.ts`、`part.ts`、`question.ts`、`script.ts`、`plugin.ts`、`wiki.ts`、`ui.ts`、`ui-view.ts`、`voice.ts` 定義各領域 payload。
- **轉送層（`apps/web/worker/`）**：`index.ts` 為入口，依網址把連線分給 `/ws`（瀏覽器）與 `/link`（本機端）；`route.ts` 依轉送狀態轉送訊框，並處理探測逾時、離線判定與關閉碼；`identity.ts` 驗證 Access JWT 與 mTLS 指紋、`relay.ts` 為 Durable Object 轉送實作。

### 5. Remote MCP、Plugin、Wiki 與資料移轉

- **Remote MCP（`src/features/mcp/`）**：`service.ts` 管理連線清單、`oauth.ts` 與 `tokens.ts` 處理 OAuth 2.1 與 keyring 存取、`pin.ts` 釘選 `tools/list` SHA-256、`policy.ts` 依工具標註（`readOnlyHint`、`destructiveHint`）與釘選比對判定是否落入危險清單、`net.ts` 與 `url.ts` 驗證目標網址。
- **內建 Plugin（`src/features/plugin/`）**：`registry.ts` 與 `command.ts` 註冊並列出隨 tars 安裝的內建 Pi extension。
- **知識庫（`src/features/wiki/`）**：對話僅透過 `tars-tool.ts` 開放 `search`、`list`、`show`、`source`、`status` 五個唯讀子指令；`wiki sync` 會寫入檔案與消耗額度，限擁有者終端執行。索引庫 `wiki.db` 放在 `agent/` 下，與 `wiki/` 分離以防 `file_read` 誤讀。
- **資料移轉（`src/features/transfer/`）**：`export.ts`、`import.ts`、`archive.ts`、`source.ts` 處理跨平台（Linux / macOS / Windows）打包與還原，並由 `.github/workflows/transfer-xplat.yml` 驗證跨作業系統匯出匯入。

## 資料持久化與設定結構

### SQLite 資料表（`agent.db`）

`src/features/agent/db.ts` 以線性 `MIGRATIONS` 陣列管理 schema 演進（讀取工具如 `tars cost adjust` 遇舊版不自動遷移，須先執行 `tars chat` 或 `tars serve` 完成升級）：

| 資料表 | 用途 |
| --- | --- |
| `meta` | 紀錄 `schema_version` 等資料庫中繼值 |
| `conversations`、`turns`、`items` | 對話清單、回合狀態（進行中／結束／中止／中斷）與訊息項目 |
| `tool_calls`、`tool_texts` | 工具呼叫紀錄、執行結果、去重鍵沿用狀態（`key_reuse`）與大型工具文字 |
| `approvals`、`approval_modes` | 核准卡紀錄、動作決定與核准模式（Manual / Auto） |
| `questions` | 提問卡（`ask_owner`）狀態與擁有者回覆 |
| `usage`、`adjustments`、`deletions` | 模型用量與花費帳本、手動校正與封存刪除紀錄（刪除對話內容後仍保留花費） |
| `mcp_servers`、`mcp_tool_policies` | Remote MCP server 設定、釘選雜湊與工具層級核准策略 |

### `wiki.db` 與兩庫之間的依賴

`wiki.db`（`src/features/wiki/db.ts`）存放 sync 進度、wiki 自己的用量與兩套搜尋索引。它的 `turns`、`usage` 沿用 `agent.db` 的表名與欄位，讓 `ledger.ts` 不改就能用；這裡的一個 turn 是一批 sync 工作。兩庫各有一個寫入者，互相只讀：

- `tars wiki sync` 讀 `agent.db` 的對話回合當作來源，只寫 `wiki.db` 與 `wiki/`。
- 對話引擎的 guard 讀 `wiki.db` 的用量，把 wiki sync 的花費計入同一個 provider 額度，只寫 `agent.db`。

### `config.toml` 區段總覽

完整範本定義於 `src/features/agent/config.ts`（`CONFIG_TEMPLATE`），檔案位於 `~/.config/tars/config.toml`：

| 區段 | 核心設定項目 |
| --- | --- |
| `[providers.<name>]` | `anthropic`、`gemini`、`openrouter` 各自的 `enabled`、`quota_usd`、`period`（`utc-month` / `total`）、`stop_ratio`、`warn_ratio`、`daily_cap_usd`、`prior_spend_usd` |
| `[limits]` | `turn_cap_usd`、`max_requests_per_turn`、`max_output_tokens`、`max_input_tokens`、`tool_result_bytes`、`approval_timeout_s`、`price_warn_days`、`price_refuse_days`、自動壓縮參數與 `cache_ttl`（`5m` / `1h`） |
| `[chat]` | 預設 `effort`、`provider`、`delete_archived_after_days` |
| `[chat.auto_subcommands]` | 唯讀子指令名單：`腳本名 = ["子指令"]`（不論腳本整體影響為何，命中時可免核准） |
| `[wiki]` | 知識庫同步獨立額度 `daily_cap_usd`、`monthly_cap_usd` 與 `model` |
| `[voice]` | 網頁語音即時轉文字使用的 Gemini Live `model`（預設 `gemini-3.5-transcribe-live`）與 `language`（預設 `zh-TW`）；金鑰用 `llm:gemini` |
| `[link]` | `tars serve` 連線設定：`url`、`access_team_domain`、`access_aud`、`owner_email`、`app_url`（MCP 網頁授權回呼） |
| `[notify]` | 推播通知腳本 `script`、`args`（支援 `{title}`、`{body}`）與 `on_connect` |
| `[hosts]` | 具名外部服務主機對應表，供腳本 `domains = ["host:<名稱>"]` 解析為 `TARS_URL_<名稱>` |

### 關鍵環境變數

| 環境變數 | 作用 |
| --- | --- |
| `TARS_DATA_DIR` | 覆寫資料目錄（預設 `~/.local/share/tars`）；harness 啟動外部程式時會自動注入 |
| `TARS_LAUNCH_DIR` | 紀錄啟動目錄供 harness 內使用 |
| `TARS_IN_SESSION` | 標記目前位於外部程式 session 內；設值時 `tars script approve` 會拒絕執行 |
| `TARS_IDEMPOTENCY_KEY` | 32 字元十六進位去重鍵，由引擎於每次腳本執行時注入 |
| `TARS_E2E_FAULT` | 僅供 e2e 測試注入崩潰點，驗證中斷與重啟對帳 |

## 變更驗證對照表

修改不同模組時，除了交出改動前一律必跑 `bun run check` 外，對應加跑的驗證如下：

| 修改範圍 | 建議／必跑驗證指令 |
| --- | --- |
| 任何程式碼或設定改動 | `bun run check`（格式化、lint、型別、單元測試、網頁測試、`gitleaks`、`osv-scanner`） |
| `packages/protocol/`、`serve/wire.ts`、`apps/web/` 訊息格式 | `bun run check` + `bun run e2e:serve`（三處必須同步更新） |
| `src/features/agent/`（引擎、核准、去重、壓縮、模型） | `bun run e2e:chat`、`bun run e2e:providers`、`bun run eval` |
| `src/features/script/`（三道關、沙盒、金鑰、主機） | `bun run e2e:script`、`bun run e2e:pilots` |
| `src/features/wiki/` | `bun run e2e:wiki` |
| `src/features/transfer/` | `bun test test/features/transfer/`（跨平台匯出匯入見 `.github/workflows/transfer-xplat.yml`） |
| `apps/web/` 樣式、浮層、記帳表單（CSP） | 在 `apps/web/` 執行 `node tools/visual/run.ts`、`node tools/visual/csp.ts`、`node tools/visual/zoom.ts` |
| `apps/web/` 核准卡（`ApprovalCard.tsx`）、卡片停靠區（`Dock.tsx`）、核准決定（`approval.decide`） | 在 `apps/web/` 執行 `node tools/visual/approval.ts`、`node tools/visual/decide.ts`、`node tools/visual/pager.ts` |
| `apps/web/` 對話串捲動、下拉整理、輸入框、字體、知識庫返回 | 在 `apps/web/` 依改動對應執行 `scroll.ts`、`pull.ts`、`composer.ts`、`font.ts`、`wiki.ts` |

## 已知邊界與限制

- **單一實例互斥**：`tars serve` 與 `tars chat` 共用 `lock.db`，在終端啟動 `tars chat` 前需先停止常駐服務。
- **CLI 白名單不自動放行**：在 `src/main.ts` 新增子指令或選項不會自動暴露給對話模型，必須在 `src/features/agent/tars-tool.ts` 明確登記分類規則。
- **顯示類工具唯一入口**：對模型公開的遠端畫面顯示工具鎖定為 `ui_show`（由測試強制檢查），不另開專用 `*_show` 工具。
- **作業系統支援**：日常使用只在 Linux 驗證；macOS 與 Windows 目前只驗證資料移轉，腳本沙盒依賴 Linux seccomp，其他平台未驗證。詳見 [`README.md`](README.md)「作業系統支援範圍」。
- **瀏覽器實機限制**：`apps/web/tools/visual/` 使用本機 Chromium 驗證；iPhone Safari 的橡皮筋捲動、主畫面模式（standalone）手勢返回與軟鍵盤互動需於實機手動確認。
- **外部歷史開發紀錄**：部分 commit 或 `apps/web/README.md` 提及的 `M4/`、`research/`、`*_review.md` 與決策編號（如 `D33`、`S3`）屬於開發期間的私人紀錄，不隨公開 repo 附帶。
