---
name: verify-tars-web
description: 執行 tars 網頁入口（apps/web）的行為驗收（VerifyE2E：Launch → Doctor → Drive → Evidence → Cleanup），涵蓋 bun run e2e:web 證據收集、使用瀏覽器工具（ego-browser / Playwright）逐項比對「實作 vs 設計稿」，以及真實瀏覽器互動驗證（含後續 BYOK 設定／提供者／對話流程）。改到 apps/web/、packages/protocol/ 或 src/features/serve/ 影響網頁行為時使用。本驗收不取代 G1 CI。
---

# tars 網頁入口行為驗收（VerifyE2E）

本 skill 對應 `REVIEW.md` 第一層的 **VerifyE2E**，用來在真實 Chromium 環境下驗證 `apps/web` 的端對端行為，並產出可稽核的證據（截圖與 `report.json`）。

> **重要邊界**：VerifyE2E 補充「真實瀏覽器互動與版面」的證據，**絕不取代 G1a／G1b CI**（`bun run check:fast`、`bun run check`、`bun run build`、`.github/workflows/ci.yml`）。送審前兩邊都要過。

## 安全與環境約束

- 測試過程**不得**連到真實外部服務（模型 API、遠端轉送層、雲端帳號），**不得**讀取真實 `HOME` 與系統 keyring。
- 網址、帳號、金鑰、本機路徑一律使用佔位符（例如 `http://127.0.0.1:<port>`、`sk-test-placeholder`、`<tmp-dir>`）。
- 產出的證據檔只供 PR 核對或 CI artifact 上傳，**不得** commit 進 repo。

## 五階段流程

### 1. Launch（啟動隔離環境）

優先使用內建的跨平台 E2E harness（同時支援 macOS 與 Linux，不依賴 `bwrap`/`unshare`/`dbus`）：

```sh
bun run e2e:web -- --evidence <evidence-dir>
```

或透過環境變數指定證據輸出目錄：

```sh
TARS_E2E_EVIDENCE_DIR=<evidence-dir> bun run e2e:web
```

- harness 會建置 `apps/web`、在 loopback 以真實 CSP 標頭（`apps/web/headers.ts`）提供靜態頁、啟動本機模擬轉送層（依 `@tars/protocol`），並以獨立臨時 `HOME` 啟動無頭 Chromium（透過 `apps/web/tools/chromium.ts` 解析瀏覽器路徑，可用 `CHROMIUM=<path>` 覆寫）。
- 若本次改動包含尚未收進 `test/e2e/web.ts` 的新互動（例如新的視覺狀態、設定面板、BYOK 流程），先跑完 `bun run e2e:web`，再以同等的隔離建置與模擬連線在瀏覽器手動或腳本驅動該新路徑。

### 2. Doctor（健康檢查）

開始操作業務流程前，確認以下五項全過：
- 網頁入口主畫面載入完成，連線狀態列顯示上線。
- `0 pageerror`（無未捕捉例外）。
- `0 console.error`（無主控台錯誤）。
- `0 CSP violation`（無內容安全政策違規）。
- 所有靜態資源與本機請求無異常 4xx／5xx。

任一項失敗即視為阻斷，先修問題再往下跑。

### 3. Drive（依 G0 契約驅動真實路徑）

同時驗證 **Desktop（`1280×800`）** 與 **Mobile（`390×844`）** 兩種視窗尺寸：

1. **既有核心路徑**（`bun run e2e:web` 預設涵蓋）：
   - 對話送出訊息 → 收到回覆與回合完成 → 對話串正確顯示。
   - 核准卡／側欄導覽（Plugin／MCP、腳本、設定／效果）互動正常。
   - 手機版抽屜開關正常，且水平無溢位（`document.documentElement.scrollWidth <= window.innerWidth`）。
2. **設計稿 vs 實作瀏覽器比對（UI 改動強制關卡）**：
   - **禁止只靠單元測試或讀程式碼驗收 UI**。必須使用瀏覽器工具（`ego-browser` / egolite 或 Playwright）實際開啟建置後畫面，對照設計稿（`UI-Review/` 與 `DESIGN.md`）在 Desktop（`1280×800`）與 Mobile（`390×844`）逐項檢核：
     - **側欄／導覽項目**：項目清單、層級、選中態與收合行為與設計稿一致。
     - **排版與間距**：對齊、字級、留白、邊界與長文案換行無走版。
     - **互動覆蓋層裁切與 `z-index`**：逐一開啟 modal、drawer、dropdown、popover、展開態，確認不被父容器 `overflow` 裁切、層疊順序正確、背景遮罩與關閉手勢正常。
     - **文案與狀態**：預設態、空態、載入態、錯誤態與互動回饋文案完整且符合 `GLOSSARY.md`。
     - **Desktop／Mobile 斷點**：雙視窗下水平無溢位（`scrollWidth <= innerWidth`），斷點切換無重疊或失蹤控制項。
   - 記錄「實作 vs 設計稿」差異清單：非預期差異必須先修補再重測；刻意偏離設計稿者須在差異清單中寫明理由交人類審查確認。
3. **本次 PR 對應路徑**（對照 G0 Laws 逐條操作）：
   - 正常路徑（happy path）與關鍵錯誤／取消／離線路徑。
   - 語音草稿與回合狀態機改動另須依 `.agents/skills/verify-voice-drafts/SKILL.md` 執行形式驗證與 Oracles。
4. **BYOK 設定／提供者／對話流程**（實作或修改 BYOK 時必測）：
   - **設定頁提供者切換**：切換不同模型提供者與模型選項，確認儲存狀態與重載後回顯一致。
   - **金鑰輸入與遮罩**：輸入佔位符金鑰（如 `sk-test-placeholder`），確認畫面遮罩顯示、不把明文寫進 DOM 屬性或 `console`、重載後只顯示已設定狀態而非明文。
   - **異常狀態處理**：未設金鑰、無效金鑰（模擬 401／403）或提供者逾時時，畫面出現可理解的錯誤提示且不鎖死輸入框。
   - **對話回合往返**：在選定的 BYOK 提供者下送出訊息，透過模擬轉送層完成一次完整回合，確認訊息與狀態正確更新。

### 4. Evidence（留存真實產物佐證）

檢查 `<evidence-dir>` 是否具備可核對產物：
- `report.json`：包含每個檢查項目的名稱、視窗尺寸、通過狀態與錯誤計數（`pageerror`、`console.error`、`csp`）。
- 關鍵畫面 PNG 截圖：**至少涵蓋 Desktop 與 Mobile 的預設態，以及本次改動涉及的互動覆蓋層與狀態截圖**（modal、drawer、dropdown、展開態、空態、錯誤態）。
- **實作 vs 設計稿差異清單**：記錄對照 `UI-Review/` 與 `DESIGN.md` 的檢核結果（無差異亦須明載已比對項目與所採用的瀏覽器工具 `ego-browser` / Playwright）。
- 檢查所有截圖與摘要：確認沒有真實 API key、個人本機路徑、帳號或 PII。
- 在 PR 內文的「第一層驗證 → VerifyE2E」填寫證據路徑（或 CI `e2e-evidence` artifact 名稱）與實測重點。

### 5. Cleanup（清理環境）

- 確認 `bun run e2e:web` 或手動啟動的預覽伺服器與瀏覽器行程已完全結束。
- 刪除臨時目錄與工作區外產生的暫存檔；執行 `git status` 確認工作樹乾淨，沒有殘留截圖或 `report.json`。

## 失敗排查原則

- 先看 `report.json` 與對應截圖，區分是**程式行為退化**、**CSP／資源問題**，還是**測試夾具／模擬訊息未同步 `@tars/protocol`**。
- 改完程式後，重跑 `bun run check:fast` 與 `bun run e2e:web -- --evidence <evidence-dir>`，確認兩邊都綠才進第三層 G2 審查。
