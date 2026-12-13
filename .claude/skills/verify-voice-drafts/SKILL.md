---
name: verify-voice-drafts
description: 重跑 tars 網頁語音輸入、各對話草稿與回合等待的形式驗證（TLA+ 模型與 TanStack Oracles），並判斷失敗是程式的 bug 還是模型寫錯。改到 Composer.tsx、voice/useVoice.ts、voice/drafts.ts、arrivals.ts，或 App.tsx、state.ts 裡的草稿、換頁、送出、回覆（ack、turn、nack）與 status 時使用；也用在審查這些檔案的改動。
---

# 語音草稿的驗證

規則是 V1–V8：轉寫只進發起對話的草稿、離開就凍結、改名不中斷、草稿只因送出或清空而消失且只有可回到的草稿擋下拉、voice.stop 最多一次、不自動送出、游標只動畫面上的對話、done／failed／斷線各自的結果。每條的原文在 `apps/web/src/verification/voice-drafts.oracle.test.tsx` 各 law 的 `statement`，TLA+ 不變量同名。

所有輸入在到達時就進 App 的 reducer（`arrivals.ts`），useVoice 在每個事件之後讀 reducer 的狀態（`sync()`）；使用者的編輯帶著觸發時的畫面；回合的等待依來源對話結束（Router 裁定 #108）。

每個狀態遇到每個事件時，程式、TLA+、oracle 模型各做什麼，由哪個測試涵蓋，列在 `verification/voice-drafts/TRANSITIONS.md`。改了行為就改那張表；表裡出現空白格，就是驗證有缺口。

## 涵蓋的檔案

| 驗證 | 檔案 | 檢查的程式 |
|---|---|---|
| TLA+ 模型 | `verification/voice-drafts/VoiceDrafts.tla`、`VoiceDrafts.cfg`、`variants/*.cfg` | 設計：App 的 reducer 持有草稿、畫面、寫入權與請求來源；換對話、換頁、/new、回覆改名、斷線、drafts.ts、useVoice.ts、Composer 的游標 |
| TLA+ 模型 | `verification/voice-drafts/Turns.tla`、`Turns.cfg`、`variants/turns-*.cfg` | 每個對話的回合等待：送出、ack、turn started／completed、nack、status；本機端 `src/features/serve/dispatch.ts` 的 `status()` 送出時讀回合 |
| Oracles | `apps/web/src/verification/voice-drafts.{oracle.test.tsx,histories.ts,model.ts,driver.tsx}` | 真的 `App`，經它跑 `arrivals.ts`、`state.ts`、`drafts.ts`、`Composer` 與 `useVoice` |
| 狀態 × 事件表 | `verification/voice-drafts/TRANSITIONS.md` | 每一格對到程式行號、TLA+ 動作、oracle 模型分支與測試 |
| 校準 | `verification/voice-drafts/mutants/*.patch`、`mutants.sh`、`against.sh` | 每個 mutant、archive 版、aa3e8c1、2b98f6a 與 c937fa5 都要被拒絕 |

驗證與程式同步於 commit `bad0fd0`。之後改到上表的程式，就重跑一次。

## 重跑

在 repo 根目錄執行。需要 Java 與 tla2tools.jar，路徑用環境變數給：

```sh
TLA_JAVA=<java> TLA2TOOLS_JAR=<tla2tools.jar> verification/voice-drafts/check.sh && (cd apps/web && ./node_modules/.bin/vp test run src/verification) && verification/voice-drafts/mutants.sh
```

- `check.sh`（`check.sh turns` 只跑 Turns.tla）：兩個模組的設計版都必須通過，每個 `variants/*.cfg` 必須違反它 `INVARIANTS` 列的第一條（`turns-*` 跑 Turns.tla）。TLC 用 4 個 worker、8 GB heap，同一時間只跑一個重負載。VoiceDrafts 設計版約 1.2 億個狀態，四個 worker 約半小時。
- Oracles：八條 law，每條各跑固定種子、隨機種子與每個建構歷程。vitest 加 `--maxWorkers=4`。覆蓋只算 driver 回報送進 App 的事件：模型的標記列出它需要的事件，driver 每一步回報送達了哪些，全部送達才算數。
- `mutants.sh`：每個 mutant 都要被名稱開頭的那條 law 拒絕；archive（cc8c698）要被 V3 拒絕，aa3e8c1、2b98f6a 與 c937fa5 要被 V4 拒絕。`V2-driver-drops-offline-messages` 改的是 driver，由覆蓋檢查拒絕。有 `SURVIVED` 就是 oracle 有缺口。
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
- 回覆只帶本機端給的對話 id，要不要改名由 App 決定。本機端不會說有回合在跑，重新打開的對話也拿不到 snapshot，所以畫面上開始的回合，要等 completed、status 說沒有回合，或換對話，才不再擋送出。
- 收到 turnRunning false 的 status 時，頁面會結束畫面上的回合與已 ack 的等待，所以本機端的 `status()` 必須在送出的同一步讀回合，不能跨 await（`Turns.tla` 的 `StatusTrue`，伺服器測試「a turn that starts while status waits on its parts」）。改 `dispatch.ts` 的 status 時重跑 `check.sh turns`。
- 清單的 CONV_LIST 截斷以「一次擠出一個對話」表示；封存的對話不會再被打開。重新載入回到原本的對話，在不在清單裡都一樣，清單照本機端的。
- 一個 batch 是同一次 React 更新：本機端的訊息、連線變化，加上最多一次點擊（開對話、腳本頁、返回、按麥克風、停止）。點擊落在更新之前畫出的畫面：session 在同一次更新裡結束時，麥克風的位置還是停止鈕，按麥克風不會開新的 session；返回點的是更新前側欄標示的對話。每個事件在到達時生效，所以同一次更新裡的斷線再上線，session 在斷線那一刻就結束；先離開再斷線送 voice.stop，先斷線再離開不送。
- 麥克風與 worklet 是假的（`voice/fake-audio.ts`）；伺服器訊息只送給最新或前一個 session，而且只走同一次載入的連線。session 被放掉之後（離線、離開）還是會收到晚到的訊息，由 App 決定怎麼處理。
- TLA+ 的界線寫在 `VoiceDrafts.cfg` 與 `Turns.cfg` 開頭的註解。
