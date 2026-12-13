---
name: verify-voice-drafts
description: 重跑 tars 網頁語音輸入與各對話草稿的形式驗證（TLA+ 模型與 TanStack Oracles），並判斷失敗是程式的 bug 還是模型寫錯。改到 Composer.tsx、voice/useVoice.ts、voice/drafts.ts，或 App.tsx 傳給 Composer 的 place、listed、voice 時使用；也用在審查這些檔案的改動。
---

# 語音草稿的驗證

規則是 V1–V8：轉寫只進發起對話的草稿、離開就凍結、改名不中斷、草稿只因送出或清空而消失且只有可回到的草稿擋下拉、voice.stop 最多一次、不自動送出、游標只動畫面上的對話、done／failed／斷線各自的結果。每條的原文在 `apps/web/src/verification/voice-drafts.oracle.test.tsx` 各 law 的 `statement`，TLA+ 不變量同名。

## 涵蓋的檔案

| 驗證 | 檔案 | 檢查的程式 |
|---|---|---|
| TLA+ 模型 | `verification/voice-drafts/VoiceDrafts.tla`、`VoiceDrafts.cfg`、`variants/*.cfg` | 設計：App 的換對話與改名、drafts.ts、useVoice.ts、Composer 的游標 |
| Oracles | `apps/web/src/verification/voice-drafts.{oracle.test.tsx,model.ts,driver.tsx}` | 真的 `Composer`，經它跑 `useVoice` 與 `drafts.ts` |
| 校準 | `verification/voice-drafts/mutants/*.patch`、`mutants.sh`、`against.sh` | 每個 mutant、archive 版與 aa3e8c1 都要被拒絕 |

驗證與程式同步於 commit `f49cb68`。之後改到上表的程式，就重跑一次。

## 重跑

在 repo 根目錄執行。需要 Java 與 tla2tools.jar，路徑用環境變數給：

```sh
TLA_JAVA=<java> TLA2TOOLS_JAR=<tla2tools.jar> verification/voice-drafts/check.sh && (cd apps/web && ./node_modules/.bin/vp test run src/verification) && verification/voice-drafts/mutants.sh
```

- `check.sh`：設計版必須通過，每個 `variants/*.cfg` 必須違反它 `INVARIANTS` 列的第一條。設計版約 4,180 萬個狀態，三分鐘左右。
- Oracles：八條 law，每條各跑固定種子、隨機種子與每個建構歷程。
- `mutants.sh`：每個 mutant 都要被名稱開頭的那條 law 拒絕；archive（cc8c698）要被 V3 拒絕，第 3 次嘗試第 1 輪（aa3e8c1）要被 V4 拒絕。有 `SURVIVED` 就是 oracle 有缺口。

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

- Oracle 不跑 App：busy、blocked 不出現；新對話的 id 只在送出的那次造訪改名；清單的 CONV_LIST 截斷以「一次擠出一個對話」表示，另有一個對話（c3）一開始就不在清單裡；封存的對話不會再被打開。
- 假音訊立即回應；伺服器訊息只送給最新或前一個 session。
- TLA+ 的界線寫在 `VoiceDrafts.cfg` 開頭的註解。
