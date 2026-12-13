---
name: verify-voice-drafts
description: 重跑 tars 網頁語音輸入與各對話草稿的形式驗證（TLA+ 模型與 TanStack Oracles），並判斷失敗是程式的 bug 還是模型寫錯。改到 Composer.tsx、voice/useVoice.ts、voice/drafts.ts，或 App.tsx、state.ts 裡的草稿、換頁、送出與回覆（ack、turn.started）時使用；也用在審查這些檔案的改動。
---

# 語音草稿的驗證

規則是 V1–V8：轉寫只進發起對話的草稿、離開就凍結、改名不中斷、草稿只因送出或清空而消失且只有可回到的草稿擋下拉、voice.stop 最多一次、不自動送出、游標只動畫面上的對話、done／failed／斷線各自的結果。每條的原文在 `apps/web/src/verification/voice-drafts.oracle.test.tsx` 各 law 的 `statement`，TLA+ 不變量同名。

## 涵蓋的檔案

| 驗證 | 檔案 | 檢查的程式 |
|---|---|---|
| TLA+ 模型 | `verification/voice-drafts/VoiceDrafts.tla`、`VoiceDrafts.cfg`、`variants/*.cfg` | 設計：App 的 reducer 持有草稿、畫面、寫入權與請求來源；換對話、換頁、回覆改名、drafts.ts、useVoice.ts、Composer 的游標 |
| Oracles | `apps/web/src/verification/voice-drafts.{oracle.test.tsx,model.ts,driver.tsx}` | 真的 `App`，經它跑 `state.ts`、`drafts.ts`、`Composer` 與 `useVoice` |
| 校準 | `verification/voice-drafts/mutants/*.patch`、`mutants.sh`、`against.sh` | 每個 mutant、archive 版、aa3e8c1 與 2b98f6a 都要被拒絕 |

驗證與程式同步於 commit `49e666a`。之後改到上表的程式，就重跑一次。

## 重跑

在 repo 根目錄執行。需要 Java 與 tla2tools.jar，路徑用環境變數給：

```sh
TLA_JAVA=<java> TLA2TOOLS_JAR=<tla2tools.jar> verification/voice-drafts/check.sh && (cd apps/web && ./node_modules/.bin/vp test run src/verification) && verification/voice-drafts/mutants.sh
```

- `check.sh`：設計版必須通過，每個 `variants/*.cfg` 必須違反它 `INVARIANTS` 列的第一條。設計版約 1.17 億個狀態，十分鐘左右。
- Oracles：八條 law，每條各跑固定種子、隨機種子與每個建構歷程。
- `mutants.sh`：每個 mutant 都要被名稱開頭的那條 law 拒絕；archive（cc8c698）要被 V3 拒絕，第 3 次嘗試第 1 輪（aa3e8c1）與它的審查 r7 版（2b98f6a）要被 V4 拒絕。有 `SURVIVED` 就是 oracle 有缺口。
- `against.sh REV 測試檔`：拿另一版的 App.tsx、state.ts、Composer.tsx、useVoice.ts、drafts.ts 跑測試，用來確認一個回歸測試在修之前會失敗。

## 失敗時：程式的 bug，還是模型錯

1. 先讀反例。TLC 的反例用 `/statechart` 轉成「你做了什麼、畫面怎麼變」的步驟，`view.mjs` 提供中文標籤。Oracle 的反例是一串動作，`Difference` 指出第幾步、哪條 law。
2. 拿步驟去對 law 的 `statement` 和 brief 的 V1–V8 原文，問：照規則，這一步之後畫面該是什麼？
3. 依答案分類：
   - 程式的結果違反規則：程式的 bug。修程式，把反例加進 oracle 的 `fixed` 歷程。
   - 模型預測的結果規則裡沒有寫，或寫的不一樣：模型錯。修 `voice-drafts.model.ts` 或 `.tla`，不改程式來配合模型。
   - 規則本身沒有決定這種情況：產品決定，交給擁有者，不要自己選一邊。
4. 改程式之前，先確認三件事：契約（law 與 brief）、模型怎麼表示這個狀態、比對時取的是哪些欄位（各 law 的 projection）。
5. 修完重跑全部三項。設計改變時，TLA+ 與 oracle 模型要一起改，並各自加一個會違反新規則的變體或 mutant。

## 已知的界線

- Oracle 用桌面版的版面：腳本頁沒有返回鍵，回來的路是側欄（目前的對話，沒有就按新對話）。外掛頁同樣卸載輸入框，只跑腳本頁。
- 回覆只帶本機端給的對話 id，要不要改名由 App 決定。turn.started 之後 turn 不會結束，所以之後的送出會被擋到換對話。
- 清單的 CONV_LIST 截斷以「一次擠出一個對話」表示；封存的對話不會再被打開。
- 一個 batch 是同一次 React 更新：本機端的訊息加上最多一次點擊。同一次更新裡的斷線與離開，session 以離開結束（顯示「已捨棄」）。
- 麥克風與 worklet 是假的（`voice/fake-audio.ts`）；伺服器訊息只送給最新或前一個 session，而且只走同一次載入的連線。
- TLA+ 的界線寫在 `VoiceDrafts.cfg` 開頭的註解。
