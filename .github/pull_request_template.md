<!--
標題請遵循 Conventional Commits：<type>(<scope>): <summary>
小型 PR（T0，或 commits ≤ 2 且變更檔案 ≤ 10 的低風險改動）只需填寫：摘要、Triage 分級、修改內容、變更類型；標示「選填」的段落可整段刪除。
流程規範見 REVIEW.md。
請勿填入客戶／組織名稱、email、support ticket 原文、真實 API key 等個人或機密資料。repo 公開：網址、帳號、本機路徑寫成佔位符。
-->

### 摘要
<!-- 一句話說明此 PR 的核心目的 -->

### Triage 分級
<!-- 依受影響檔案的最高風險等級擇一勾選（路徑對照見 REVIEW.md） -->
- [ ] `T0` 低風險（文件、註解、範本、無行為變更重構）
- [ ] `T1` 一般改動（一般功能、非高危 UI／skill／腳本）
- [ ] `T2` 高危核心（protocol、serve、tars-tool 白名單、secrets/keychain/BYOK、語音草稿／回合狀態機、腳本沙盒與核准鏈、MCP、CSP）

### G0 契約
<!-- T0 可精簡或刪除；T1/T2 必填 -->
- **Laws（不變量）**：
  -
- **Limits（明確不做）**：
  -
- **T2 呼叫端上下文（僅 T2 必填）**：
  - `<path/to/caller.ts#symbol>`：

### 修改內容
<!-- 條列具體的修改內容；行為變更請寫明「以前／現在」 -->
-

### Why
<!-- 選填：變更動機不明顯時填寫。大型 PR 請分別說明商業背景與技術理由 -->

### 第一層驗證（G1a / G1b / VerifyE2E）
<!-- 選填段落於純 T0 文件改動可精簡；有執行的項目請附證據路徑或 CI artifact 名稱，不要把暫存截圖 commit 進 repo -->
- [ ] G1a：`bun run check:fast` 通過
- [ ] G1b：`bun run check`、`bun run build`、`bun run --cwd apps/web build`、`bun run e2e:web` 通過
- [ ] VerifyE2E（網頁入口互動／視覺改動必填）：已完成 `Launch → Doctor → Drive → Evidence → Cleanup`
  - [ ] UI 變更已用瀏覽器（`ego-browser` / Playwright）對照設計稿（`UI-Review/`、`DESIGN.md`）驗證 Desktop + Mobile 與互動狀態（modal、drawer、dropdown、展開態、空態、錯誤態），並附差異清單與截圖證據路徑
  - 證據路徑 / Artifact：`<placeholder-path-or-ci-artifact>`
- [ ] L2 按需深挖（僅 T2 觸及狀態機／併發／核准鏈時勾選，例如 `verify-voice-drafts` 或 `t2-deep-verify.yml`）：不適用 / 已完成

### 第三層獨立審查（G2）
<!-- 與 G1 嚴格互斥，最多 2 輪封頂；T0 可勾選「不適用」 -->
- [ ] `T0` 免獨立審查
- [ ] `R1` 通過（無阻斷 P0–P2）
- [ ] `R2` 補丁複審通過（R1 處置帳本已結案並重跑 G1a／G1b）
- [ ] `ESCALATE_TO_HUMAN`（已附上未收斂項目或設計爭議，待人類裁決）

### ⚠️ 風險評估與破壞性變更
<!-- 選填：小型 PR 可刪除。沒有破壞性變更時寫「無破壞性變更」 -->

### 相關連結
<!-- 選填：Fixes #123（合併時關閉 issue）或 Refs #123（僅連結） -->

### 變更類型
- [ ] 新增功能 (feat)
- [ ] 修復錯誤 (fix)
- [ ] 重構 (refactor)
- [ ] 文件 (docs)
- [ ] 測試 (tests)
- [ ] 其他 (chore / ci / perf)

### 備註
<!-- 選填：部署提示、規則／套件核可確認等 -->
