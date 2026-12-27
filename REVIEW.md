# 審查與驗證架構（Review & Verification）

本文件定義 `tars` 的三層審查與驗證架構：依影響半徑分流（Triage），先鎖定行為契約（G0），再以常駐自動閘門（第一層）、高危核心深挖（第二層）與受控獨立審查（第三層）收斂風險，最後由人類核對證據合併並做合併後驗證。

用語以 [GLOSSARY.md](GLOSSARY.md) 為準（本機端、轉送層、網頁入口、對話、回合、動作核准、入庫核可、套件核可、危險清單等）。

## 總覽流程

```mermaid
flowchart TD
    Triage["Triage 風險分流 (T0 / T1 / T2)"] --> G0["G0 契約 (Laws + Limits + T2 呼叫端)"]
    G0 --> G1a["L1 G1a 秒級內迴圈 (bun run check:fast)"]
    G1a --> G1b["L1 G1b PR 完整閘門 (check + build + e2e:web + ci.yml)"]
    G1b --> VerifyE2E["L1 VerifyE2E 行為驗收 (Launch → Doctor → Drive → Evidence → Cleanup)"]

    G0 -. "T2 併發／狀態機／高危核心按需觸發" .-> L2
    subgraph L2["第二層：T2 按需深挖（不進日常 PR）"]
        G1c["G1c 變異閘門 (mutants.sh / t2-deep-verify.yml)"]
        Formal["Formal 特種挖蟲機 (TLA+ / statechart / Oracles / sync commit)"]
    end

    VerifyE2E --> G2["L3 G2 獨立審查 R1 (只讀 diff + 呼叫端, P0-P2 權威依據+見證)"]
    L2 -. "附證據報告" .-> G2

    G2 -- "全數通過" --> Human["Human 人類審查與合併"]
    G2 -- "有 P0-P2 發現" --> R1Fix["R1Fix 處置帳本 + 修補 + 回歸測試 + 重跑 G1a/G1b"]
    R1Fix --> G2R2["G2R2 補丁限定複審 (僅審修補 diff, 禁開新 P2, 2 輪封頂)"]
    G2R2 -- "收斂通過" --> Human
    G2R2 -- "未收斂或設計爭議" --> Escalate["ESCALATE_TO_HUMAN 立即升級人類裁決"]
    G2 -- "設計／規則爭議" --> Escalate
    Escalate --> Human
    Human --> PostMerge["PostMerge 合併後驗證 (ci.yml on push to main)"]
```

---

## Triage：風險分流（依影響半徑）

變更以**受影響檔案的最高風險等級**判定分級；同時改到多層時取較高者。

| 分級 | 定義 | `tars` 對應路徑 | 必跑閘門 |
|---|---|---|---|
| **T0 低風險** | 文件、註解、範本、不影響執行期行為的純排版或測試重構 | `README.md`、`ARCHITECTURE.md`、`GLOSSARY.md`、`REVIEW.md`、`.github/ISSUE_TEMPLATE/`、`.github/pull_request_template.md` | G0（精簡）、G1a、`ci.yml`；G2 可免 |
| **T1 一般改動** | 一般 CLI 功能、既有網頁入口頁面、非高危 skill／playbook、建置腳本 | `src/features/{install,memory,plugin,session,transfer,wiki}/`、`apps/web/src/`（語音草稿與回合狀態機以外）、`scripts/`、`tars-skills/` | G0、G1a、G1b；涉 UI 互動加跑 VerifyE2E；G2 R1（必要時 R2） |
| **T2 高危核心** | 跨端協定、本機端連線與派發、工具白名單、金鑰／模型提供者（BYOK）、語音草稿與回合狀態機、腳本沙盒與核准鏈、MCP 授權與釘選、CSP 標頭 | `packages/protocol/`、`src/features/serve/`（含 `dispatch.ts`、`wire.ts`、`access.ts`、`link.ts`、`remote-frontend.ts`）、`src/features/agent/{tars-tool.ts,approvals.ts,idempotency.ts,reconcile.ts,store.ts,provider.ts,anthropic.ts,openai-compat.ts,openrouter-key.ts,config.ts}`、`src/core/{secrets.ts,keychain.ts}`、`src/features/script/{sandbox.ts,seccomp.ts,approve.ts,gate1.ts,execute.ts,supply.ts,hosts.ts,secret.ts}`、`src/features/mcp/`、`apps/web/headers.ts`、`apps/web/src/{App.tsx,state.ts,arrivals.ts,mcp-callback.ts}`、`apps/web/src/components/Composer.tsx`、`apps/web/src/voice/{useVoice.ts,drafts.ts}` | G0（含呼叫端上下文）、G1a、G1b、VerifyE2E（涉網頁入口時必跑）、G2（嚴格 R1/R2 封頂）；觸及狀態機／併發／核准鏈時按需啟用 L2（G1c / Formal） |

> 改動 `packages/protocol/` 時，依 `AGENTS.md` 必須同步檢視本機端（`src/features/serve/`）與網頁入口（`apps/web/`）三處。

---

## G0 契約：先寫規則，再動程式

在進入實作與審查前，每個 T1／T2 PR 都必須在 PR 內文寫明 G0 契約（T0 寫一句摘要與 Limits 即可）：

```markdown
### G0 契約
- **Laws（不變量）**：
  1. <本次改動必須永遠成立的行為規則，例如：核准卡在危險清單命中時不得跳過>
  2. <狀態轉換或錯誤處理邊界，例如：未設定金鑰時不得送出外部 API 請求>
- **Limits（明確不做）**：
  - <本次明確不處理的範圍，避免審查與實作發散>
- **T2 呼叫端上下文（僅 T2 必填）**：
  - `<path/to/caller.ts#symbol>`：<此呼叫端如何依賴本次變更的介面或狀態>
```

G0 是 G1 測試斷言與 G2 審查見證的共同基準：審查意見若超出 Limits 或未引用 Law／既有規格，不構成阻斷。

---

## 第一層：常駐鎖（每個 PR 必過）

### G1a：秒級內迴圈

開發與修補期間高頻執行，只跑無外部相依的快速靜態與單元檢查：

```sh
bun run check:fast
```

涵蓋項目：
- 格式化檢查：`oxfmt --check`（`src`、`test`、`scripts`、`packages/protocol`）
- Lint：`oxlint --deny-warnings`
- 型別檢查：`tsc --noEmit` 與 `tsc -p packages/protocol/tsconfig.json --noEmit`
- 單元測試與純邏輯性質測試：`bun test test/ packages/protocol/test/`
- 網頁入口靜態檢查與單元測試：`bun run --cwd apps/web check`、`bun run --cwd apps/web test`

### G1b：分鐘級 PR 完整閘門

交出審查與合併前必過，本機與 `.github/workflows/ci.yml` 對齊：

```sh
bun run check
bun run build
bun run --cwd apps/web build
bun run e2e:web -- --evidence <evidence-dir>
```

涵蓋項目：
- `bun run check`：G1a 全部項目 + `gitleaks dir .`（機密掃描）+ `osv-scanner scan source -L bun.lock`（相依漏洞掃描）
- 雙端建置：`bun run build`（CLI／本機端打包）+ `bun run --cwd apps/web build`（網頁入口打包）
- 跨平台網頁端對端驗證：`bun run e2e:web`（啟動本機靜態伺服器＋真實 CSP 標頭＋本機模擬轉送層，在無頭 Chromium 驗證桌機 `1280×800` 與手機 `390×844` 核心流程，零 `bwrap`/`unshare`/`dbus` 相依）
- CI 自動執行：`.github/workflows/ci.yml` 在 `pull_request`（目標 `main`）分派 `g1a-check`、`g1b-security`、`g1b-e2e-web` 三個 job；失敗時保留 `e2e-evidence` 產物供排查。

### VerifyE2E：行為驗收手冊

適用情境：網頁入口（`apps/web/`）視覺、互動、導覽、設定、表單或本機端↔網頁入口互動改動。操作細節見 `.agents/skills/verify-tars-web/SKILL.md`。

固定五階段：
1. **Launch**：建置並啟動隔離環境（臨時 `HOME`、本機 loopback、真實 CSP 標頭），不碰真實使用者資料目錄、keyring 或外部付費服務。
2. **Doctor**：確認連線狀態列上線、`0 pageerror`、`0 console.error`、`0 CSP violation`、資源載入無 4xx/5xx。
3. **Drive**：依 G0 Laws 操作真實使用者路徑（桌機 `1280×800` 與手機 `390×844`，並確認水平無溢位 `scrollWidth <= innerWidth`）。**凡涉及 UI 改動，禁止只靠單元測試或讀程式碼驗收**：必須使用瀏覽器工具（`ego-browser` / egolite 或 Playwright）實際開啟建置後畫面，在 Desktop 與 Mobile 下逐一操作並涵蓋所有互動狀態（modal、drawer、dropdown、展開態、空態、錯誤態），對照設計稿（`UI-Review/` 與 `DESIGN.md`）逐項比對「實作 vs 設計稿」並列出差異清單。
4. **Evidence**：輸出可核對的真實產物（`report.json`、關鍵畫面 PNG 截圖——含預設態與覆蓋層／互動狀態截圖、實作 vs 設計稿差異清單、console/CSP 摘要），把**證據路徑或 CI artifact 名稱**填入 PR 內文；不把暫存截圖 commit 進 repo。
5. **Cleanup**：關閉背景伺服器與瀏覽器行程，清除臨時目錄。

> **邊界**：VerifyE2E 驗證「真實瀏覽器下的端對端行為與設計稿一致性」，**不取代 G1a／G1b CI**。

---

## 第二層：T2 按需深挖（不進日常 PR）

高成本驗證不拖慢日常 PR，改以排程（`.github/workflows/t2-deep-verify.yml`）或改到指定高危模組時手動觸發。

### G1c：變異閘門

- 用已知缺陷／變異補丁檢驗測試與 oracle 是否真的抓得住回歸。
- 既有機制：`verification/voice-drafts/mutants.sh`（每個 mutant 必須被對應 law 拒絕，出現 `SURVIVED` 即表示測試有缺口）。
- 自動化排程：`.github/workflows/t2-deep-verify.yml` 透過定期排程與 `workflow_dispatch` 執行 `vp test run src/verification`、`verification/voice-drafts/mutants.sh` 及 Linux 沙盒 E2E（`e2e:providers`、`e2e:serve`、`e2e:chat`）。

### Formal：特種挖蟲機（併發／狀態機）

- 適用對象：多來源事件交錯、離線重連、草稿凍結、回合鎖定、核准競態等單靠範例測試難以窮舉的狀態機。
- 既有機制銜接 `.agents/skills/verify-voice-drafts/SKILL.md`：
  - **模型檢查**：TLA+（`VoiceDrafts.tla`、`Turns.tla`）搭配 `/statechart` 產出人類可讀的反例步驟。
  - **真實碼重播**：TanStack Oracles（`apps/web/src/verification/voice-drafts.oracle.test.tsx`）直接驅動真實 `App`，搭配 **coverage record**（事件實際送達 App 才算覆蓋）。
  - **防漂移**：在 `verify-voice-drafts/SKILL.md` 與 `verification/voice-drafts/TRANSITIONS.md` 記錄同步的 **sync commit**；改到表列檔案時必須重跑並更新 sync commit。

---

## 第三層：總控煞車器（G2 獨立審查）

操作規範見 `.agents/skills/tars-code-review/SKILL.md`。核心原則：**與 G1 嚴格互斥，2 輪封頂**。

| 規則 | 內容 |
|---|---|
| **G1／G2 嚴格互斥** | G2 只審已通過 G1a／G1b 的改動；不把排版、lint、型別或單元測試能抓的機械問題拿來佔用審查回合。 |
| **UI 實測比對強制門檻** | 凡涉及 UI 改動的 PR，必須附有以瀏覽器工具（`ego-browser` / egolite 或 Playwright）實際開啟建置後畫面所做的「實作 vs 設計稿（`UI-Review/`、`DESIGN.md`）」比對證據（涵蓋 Desktop + Mobile 與預設／覆蓋層等互動狀態截圖及差異清單）；缺件直接阻擋、不放行。 |
| **只讀 diff 與呼叫端** | 審查者只讀 PR diff、G0 契約與相關呼叫端，不直接改寫分支程式碼。 |
| **權威依據＋見證** | 每條 P0（阻斷／資安／資料遺失／狀態損壞）、P1（正確性／契約違反／顯著回歸）、P2（局部設計／邊界缺漏）皆須附：**權威依據**（G0 Law、`GLOSSARY.md`、`AGENTS.md`、protocol 契約或測試規格）＋**見證**（`檔案:行號` 與最小觸發路徑／反例）。無見證者不構成阻斷。 |
| **R1Fix 處置帳本** | 作者針對 R1 每條 finding 逐一記錄狀態（`FIXED` / `DISPUTED` / `DEFERRED`）、修補 commit 與回歸測試，並重跑 G1a／G1b 通過後才進 R2。 |
| **G2R2 補丁限定複審** | 僅審 R1→R2 的修補 diff 與回歸測試；**禁止開新 P2**；確認 R1 的 P0／P1 收斂；**絕不開第 3 輪**。 |
| **`ESCALATE_TO_HUMAN`** | R2 後仍有未收斂 P0／P1、出現規格／設計爭議，或觸及需擁有者裁決的規則／套件變更，立即升級人類決定，禁止無限來回。 |

---

## Human 與 PostMerge

### Human：人類審查與合併

合併前由人類（擁有者）核對三件事：
1. **證據路徑**：確認 G1a／G1b CI 全綠、VerifyE2E 產物（若有 UI 改動）與 G2 結果（R1 / R2 / Escalate）齊備。
2. **可靠性項目**：T2 改動核對 G0 呼叫端影響、危險清單與核准邊界、無真實機密或個人路徑外洩。
3. **規則與邊界裁決**：處理 `ESCALATE_TO_HUMAN`、新套件核可（`bun.lock` 變更）、`AGENTS.md` 或 `GLOSSARY.md` 規則修改。

### PostMerge：合併後基底分支驗證

- `.github/workflows/ci.yml` 同時監聽 `push` 到 `main`（不啟用 cancel-in-progress），確保合併結果在基底分支上同樣通過 `g1a-check`、`g1b-security` 與 `g1b-e2e-web`。
- 若基底分支驗證失敗，優先回退或開緊急修復 PR，不在壞掉的 `main` 上疊加新改動。

---

## 後續功能接軌：BYOK（Bring Your Own Key）

BYOK 涉及金鑰儲存、模型提供者切換、設定介面與對話回合派發，歸類為 **T2 高危核心**（主要檔案涵蓋 `src/core/secrets.ts`、`src/core/keychain.ts`、`src/features/agent/{provider.ts,config.ts,anthropic.ts,openai-compat.ts,openrouter-key.ts}`、`packages/protocol/`、`src/features/serve/`、`apps/web/src/settings/`）。

接軌方式：
1. **G0 契約**：明確寫出金鑰永不回傳明文到網頁入口或日誌、未設金鑰或無效金鑰時的降級行為、呼叫端清單（CLI `tars chat` 與 `tars serve` 遠端入口）。
2. **G1b 自動化**：
   - `test/e2e/web.ts` 採模組化情境設計，BYOK 直接新增情境模組驗證設定頁提供者切換、金鑰輸入遮罩／儲存狀態、以假轉送層模擬錯誤與成功對話回合。
   - 嚴守 `AGENTS.md` 約束：自動化測試**不連真實外部模型服務、不讀真實 HOME 與 keyring**，全部使用佔位符金鑰（如 `sk-test-placeholder`）與本機模擬端點；`gitleaks` 持續把關不外洩真實金鑰。
   - 本機端與提供者層的整合案例併入 `e2e:providers` 與 `t2-deep-verify.yml`。
3. **VerifyE2E 行為驗收**：依 `.agents/skills/verify-tars-web/SKILL.md` 執行設定頁 → 提供者切換 → 對話送出／錯誤提示的桌機與手機實測，產出 `report.json` 與截圖作為 PR 證據（確認截圖中無明文金鑰或個人資訊）。
