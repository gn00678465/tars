# 語音 session 與回合等待的狀態轉移

這份表列出每個狀態遇到每個事件時，程式怎麼做、TLA+ 的哪個動作、oracle 模型的哪個分支，以及哪個測試或 oracle 歷程涵蓋它（Router 裁定 #108 的修法 3）。行號對應這份表所在的 commit；程式改了行為，就改這張表。

所有事件都在到達時進 App 的 reducer（`arrivals.ts:31`}）。reducer 處理完一個事件，useVoice 立刻讀 reducer 的狀態（`useVoice.ts:325`}），不等 React render。同一次 React 更新裡的多個事件，也是一個接一個處理。

縮寫：

- 「oracle」指 `apps/web/src/verification/voice-drafts.oracle.test.tsx`，後面接固定歷程的名稱（定義在 `voice-drafts.histories.ts`），或「隨機」（fast-check 產生的歷程，覆蓋由 `reached` 的標記確認）。
- 「useVoice 測試」指 `apps/web/src/voice/useVoice.test.tsx`，「App 測試」指 `apps/web/src/App.arrival.test.tsx` 與 `App.reload.test.tsx`。
- 「不會發生」的格子寫出擋住它的程式，以及 TLA+ 動作的哪個前提排除它。

## 一、useVoice 的 session

狀態取自 useVoice 的 `current` 與 `shown`（`useVoice.ts:164`）：

| 狀態 | 程式裡的樣子 | TLA+（`VoiceDrafts.tla`） | 模型（`voice-drafts.model.ts`） |
|---|---|---|---|
| 閒置 | 沒有 `current`，畫面是 idle | `sess = NoSess` | `current() === undefined`，`phase` 是 idle |
| 連線中 | `current` 有值，`stopping` 為 false，還沒在聽（等 voice.ready 或麥克風） | `sess.phase = "run"`，`~sess.media` 或 `~sess.ready` | `phase` 是 connecting |
| 聆聽中 | worklet 在跑，`s.running` 有值 | `sess.phase = "run"`，`sess.media` | `phase` 是 listening |
| 收尾中（flush） | `stopping` 為 true，worklet 的 flush 還沒回來 | `sess.phase = "flushing"` | `phase` 是 stopping，`flushHeld` 或 `flushSoon` |
| 等定稿 | flush 回來了，voice.stop 已送，等 voice.end（`endWait` 計時） | `sess.phase = "waitEnd"` | `phase` 是 stopping，`stopped` 為 true |
| 已結束 | 沒有 `current`，畫面顯示 note 或 failed | `sess = NoSess`（上一個 session 的 `srv` 仍可能送訊息） | `current() === undefined`，`phase` 是 note 或 failed |

麥克風的答覆與伺服器的訊息可能在 session 結束後才到，所以「已結束」與「閒置」都要處理它們。

### 閒置

| 事件 | 程式 | TLA+ | 模型 | 涵蓋 |
|---|---|---|---|---|
| 按麥克風 | `start()` 送 voice.start、建 AudioContext、問麥克風，進連線中（`useVoice.ts:255`}）；Composer 隨即送 `voice_start`，帶按下時的畫面（`Composer.tsx:135`）。離線時不送，顯示 NOT_SENT_OFFLINE；`off` 有值時顯示原因 | `Press` | `case "press"`（`voice-drafts.model.ts:535`}） | useVoice 測試「a press: voice.start with the mode…」「the connection goes: … offline at the press, nothing starts」「no AudioWorklet: a note, nothing sent; off: its reason」；oracle 隨機 |
| 停止 | 沒有停止鈕；`stop()` 沒有 session 就返回（`useVoice.ts:299`） | 不會發生：`Stop` 要求 `Active` | `case "stop"` 的前提擋下（`voice-drafts.model.ts:565`） | oracle 隨機（停止在批次與單步都會產生） |
| 麥克風允許 | 上一個 session 的答覆：`current !== s`，關掉軌道（`useVoice.ts:243`） | 不會發生：`MicAllow` 要求 `Active`；結束時 `EndSession` 已把 `mic` 設為 FALSE | `case "mic"`：`!s.current` 的跳過（`voice-drafts.model.ts:584`） | useVoice 測試 end path「the microphone granted after the stop」；oracle 隨機 |
| 麥克風拒絕 | 上一個 session 的答覆：`abandon` 看到 `current !== s` 就返回（`useVoice.ts:194`） | 不會發生：`MicDeny` 要求 `Active` | `case "mic"` 同上 | oracle「review r8: the microphone refused after 停止, then pressed again」 |
| voice.ready | `message()` 只收 `current` 的訊息（`useVoice.ts:340`） | `SrvReady(s)` → `Take` 的最後一支（不改 sess） | `case "srv"`：`!s.current` 記為 stale（`voice-drafts.model.ts:600`） | useVoice 測試「a new session after leaving one: the old one's messages do not touch it」；oracle 隨機 |
| voice.text | 同上，不寫；reducer 也只讓持有寫入權的 session 寫（`drafts.ts:148`） | `SrvText(s)` → `Take` 的最後一支 | 同上 | useVoice 測試「another conversation mid-session … a later voice.text changes nothing」；oracle「review r7 ③」 |
| voice.end | 同上，不寫、不結束 | `SrvEnd(s, kind)` → `Take` 的最後一支 | 同上 | 同上（voice.end done、failed 兩列） |
| nack | 同上 | `SrvNack(s)` → `Take` 的最後一支 | 同上 | 同上（nack 一列） |
| 斷線 | 沒有 session，`sync()` 不動；麥克風鈕因 `live` 為 false 而停用（`Composer.tsx:116`） | `Disconnect` 的最後一支（`UNCHANGED sess`） | `case "live"`（`voice-drafts.model.ts:637`}），`sync` 沒有 session | oracle 隨機；App 測試「offline only」 |
| 上線 | 無事 | `Reconnect` | `case "live"` | oracle 隨機 |
| 離開（換對話、腳本頁、/new） | `sync()` 看到 visit 變了；畫面是 failed 才回到 idle，note 留著 | `Leave`／`PageAway`／`SlashNew`，`LeaveVoice` 在 `~Active` 時不動 | `move`（`voice-drafts.model.ts:305`}）後 `sync` 的最後一支（`voice-drafts.model.ts:392`） | useVoice 測試「leaving with no session: a failure said for the conversation left goes, a note stays」 |
| 卸載 | `dispose()` 沒有 session 就不動（`useVoice.ts:362`） | `PageAway`、`Reload` | `unmount`（`voice-drafts.model.ts:316`}） | App 測試「review r7 ②」（oracle 同名歷程） |
| 重新掛載 | 新的 controller，畫面 idle，`seenVisit` 取當下的 visit（`useVoice.ts:165`） | `PageBack`、`Reload` | `mount`（`voice-drafts.model.ts:326`}） | oracle「review r7 ②」；App 測試「offline → the scripts page」 |

### 連線中

| 事件 | 程式 | TLA+ | 模型 | 涵蓋 |
|---|---|---|---|---|
| 按麥克風 | 麥克風的位置換成停止鈕（`Composer.tsx:346`）；`start()` 在有 session 時返回 | 不會發生：`Press` 要求 `~Active` | `case "press"` 的前提擋下（`voicing() || current() !== undefined`） | Composer 測試「T131(a)」；oracle 隨機（批次裡的 press） |
| 停止 | 進收尾中；沒有 worklet，flush 立即完成，送 voice.stop，開始等定稿（`useVoice.ts:297`}） | `Stop`，然後 `FlushDone` | `case "stop"`：`flushSoon`，步驟結束時 `flushed`（`voice-drafts.model.ts:713`}） | useVoice 測試「stopped while connecting: voice.stop, a grant after it is let go at once」 |
| 麥克風允許 | 存下 media，等 ready 後 `pipe`（`useVoice.ts:244`） | `MicAllow` | `case "mic"`：`s.granted = true` | useVoice 測試「a press…」「listening: the same-origin worklet…」 |
| 麥克風拒絕 | `abandon`：voice.stop 一次（連線在時），結束，顯示 failed 與原因（`useVoice.ts:247`） | `MicDeny` | `case "mic"`：`a.deny` 的分支（`voice-drafts.model.ts:587`） | useVoice 測試「the microphone refused: voice.stop so the local end closes Gemini…」 |
| voice.ready | `s.ready = true`，有麥克風就 `pipe`，進聆聽中（`useVoice.ts:345`） | `SrvReady(s)` | `case "ready"`（`voice-drafts.model.ts:608`） | useVoice 測試「micDelayMs holds the prompt that long; nothing flows before voice.ready」 |
| voice.text | 寫進持有寫入權的草稿（`useVoice.ts:348`） | `SrvText(s)` 要求 `srv = "ready"`，所以只在 ready 之後 | `case "text"` | useVoice 測試「text comes into the box as it is heard…」 |
| voice.end | 寫入（有文字時），結束：failed 說原因，done 回 idle，什麼都沒聽到說 note（`useVoice.ts:349`}） | `SrvEnd(s, "failed")`（`srv = "open"` 時只會是 failed） | `case "failed"`、`case "empty"` | useVoice 測試「a failure says why…」「nothing heard: a note, the box untouched」 |
| nack | 結束，failed，說拒絕的原因（`useVoice.ts:343`） | `SrvNack(s)` | `case "nack"`（`voice-drafts.model.ts:631`） | useVoice 測試「voice.start refused (busy)…」 |
| 斷線 | 斷線事件到達時 `sync()` 結束 session：不送 voice.stop，顯示 CONNECTION_LOST，文字留著（`useVoice.ts:330`） | `Disconnect`（design 結束；r2live 只設 `cut`，違反 `V8_DisconnectEnds`） | `sync` 的第一支（`voice-drafts.model.ts:387`） | useVoice 測試「the connection goes: failed, the microphone let go…」；App 測試「offline (late／back／only)」；oracle「review r8: offline (…) in one update with voice under way」 |
| 上線 | 不會發生：上線之前必有斷線，斷線已結束 session | 不會發生：`Reconnect` 要求 `~live`，此時 `Disconnect` 已讓 `sess = NoSess` | 同左（`sync` 在斷線那一步已結束） | App 測試「offline back」證明同一次更新的斷線再上線不會救回 session |
| 離開（換對話、/new） | reducer 在換畫面的事件裡收回寫入權（`state.ts:1018`），`sync()` 看到寫入者不是自己，`abandon`：voice.stop 一次，note DISCARDED | `Leave` → `LeaveVoice` → `Abandon` | `move` 收回寫入權，`sync` 的第二支（`voice-drafts.model.ts:389`） | useVoice 測試「another conversation mid-session…」；oracle「review r7 ③」「review r8: /new sent from 甲…」 |
| 離開（腳本頁） | 換頁事件讓草稿不在畫面上，同上 abandon；隨後 Composer 卸載，`dispose()` 已無 session | `PageAway` → `LeaveVoice` | `case "away"`（`voice-drafts.model.ts:493`）→ `unmount` | App 測試「scripts → offline」；oracle「review r7 ②」 |
| 卸載 | `dispose()` → `abandon(IDLE)`，voice.stop 依 reducer 當下的連線狀態（`useVoice.ts:191`） | `PageAway`、`Reload` | `unmount` | useVoice 測試「unmounted mid-session: voice.stop goes」 |
| 重新掛載 | 不會發生：掛載的是新的 controller，舊 session 在卸載時已結束 | `PageBack` 要求 `page = "away"`，那時 `sess = NoSess` | `mount` 只把 `phase` 設為 idle | oracle「review r7 ②」 |

### 聆聽中

| 事件 | 程式 | TLA+ | 模型 | 涵蓋 |
|---|---|---|---|---|
| 按麥克風 | 同連線中：只有停止鈕 | 不會發生：`Press` 要求 `~Active` | 同連線中 | Composer 測試「T131(a)」 |
| 停止 | 進收尾中；worklet flush 最後一段，送出 voice.audio 後才送 voice.stop | `Stop` | `case "stop"`：`a.held` 時 `flushHeld`，否則 `flushSoon` | useVoice 測試「stop: the worklet's last part-chunk goes as voice.audio before voice.stop」 |
| 麥克風允許 | 不會發生：聆聽中表示已拿到麥克風，問只問一次（`useVoice.ts:231`}） | 不會發生：`MicAllow` 要求 `~sess.media` | `s.asked` 在第一次答覆時清掉 | （無須測試：不可達） |
| 麥克風拒絕 | 同上，不會發生 | 不會發生：`MicDeny` 要求 `~sess.media` | 同上 | （無須測試：不可達） |
| voice.ready | `pipe` 看到 `s.piping` 就返回 | `SrvReady` 要求 `srv = "open"`，ready 只有一次 | `case "ready"` 重設為 listening，無其他效果 | oracle 隨機（`back` 指向同一 session 的重複 ready） |
| voice.text | 寫入 | `SrvText(s)` | `case "text"` | useVoice 測試「text comes into the box…」；oracle 隨機 |
| voice.end | 寫入，done 時給游標的位置，結束 | `SrvEnd(s, kind)` | `case "done"`、`case "empty"`、`case "failed"` | useVoice 測試「…voice.end done gives the final text…」；oracle 隨機（V7、V8） |
| nack | 結束，failed | `SrvNack(s)` 要求 `srv = "open"`；ready 之後不會有 | `case "nack"` | useVoice 測試「voice.start refused…」 |
| 斷線 | 同連線中：到達時結束，無 voice.stop | `Disconnect` | `sync` 的第一支 | useVoice 測試「the connection goes…」；oracle「review r8: offline (late)」 |
| 上線 | 不會發生（同連線中） | 不會發生 | 同左 | App 測試「offline back」 |
| 離開（換對話、/new） | 同連線中：abandon，voice.stop 一次 | `Leave` → `LeaveVoice` | `move` → `sync` | oracle「review r7 ③」；useVoice 測試「another conversation mid-session…」 |
| 離開（腳本頁） | 同連線中 | `PageAway` | `case "away"` | oracle「review r7 ②」 |
| 卸載 | 同連線中 | `PageAway`、`Reload` | `unmount` | useVoice 測試「unmounted mid-session」 |
| 重新掛載 | 不會發生（同連線中） | 不會發生 | 同左 | oracle「review r7 ②」 |

### 收尾中（flush）

| 事件 | 程式 | TLA+ | 模型 | 涵蓋 |
|---|---|---|---|---|
| 按麥克風 | 麥克風鈕停用（`Composer.tsx:361`}） | 不會發生：`Press` 要求 `~Active` | `case "press"` 的前提擋下 | oracle 隨機 |
| 停止 | `s.stopping` 為 true，返回；voice.stop 不會送第二次 | 不會發生：`Stop` 要求 `sess.phase = "run"` | `case "stop"` 的前提擋下 | useVoice 測試 end path；mutant `V5-stop-sent-again` |
| 麥克風允許 | 已在停止：關掉軌道（`useVoice.ts:243`） | 不會發生：`MicAllow` 要求 `sess.phase = "run"` | `case "mic"`：`!s.stopping` 才設 granted | useVoice 測試 end path「the microphone granted after the stop」 |
| 麥克風拒絕 | `abandon`：voice.stop 已送就不再送，結束，failed | `MicDeny`（任何 phase；flushing 時記下 `dangling`） | `case "mic"`：`mic-denied-while-stopping` | App 測試「the microphone refused after 停止」；oracle「review r8: the microphone refused after 停止…」；mutant `V5-deny-after-stop-ignored` |
| voice.ready | `pipe`：沒有 media 就返回；有的話 worklet 一開就停（`useVoice.ts:219`） | `SrvReady(s)` | `case "ready"`：`!s.stopping` 才進 listening | useVoice 測試「stopped while connecting…」 |
| voice.text | 寫入 | `SrvText(s)` | `case "text"` | oracle「review r7 ④: stopped, then the id, then the final text」 |
| voice.end | 寫入、結束；flush 晚回來時 `current !== s`，不送 voice.stop（`useVoice.ts:302`） | `SrvEnd`，之後 `DanglingFlush` | `case "done"` 等；flush 的 `if (s.current)`（`voice-drafts.model.ts:730`） | oracle 建構狀態 `stop-and-final-in-update`；mutant `V5-stop-sent-again` |
| nack | 結束，failed | `SrvNack(s)` | `case "nack"` | oracle 隨機 |
| 斷線 | 到達時結束，無 voice.stop；flush 晚回來時不送 | `Disconnect`，之後 `DanglingFlush` | `sync` 第一支；`flushed` 不會再跑 | useVoice 測試 end path「the connection lost after voice.stop」；oracle「review r8: 乙 opened, offline and a final text in one update」 |
| 上線 | 不會發生（同連線中） | 不會發生 | 同左 | App 測試「offline back」 |
| 離開 | `abandon`：voice.stop 一次（之前沒送才送），note DISCARDED；flush 晚回來不再送 | `LeaveVoice` → `Abandon`（`dangling`） | `move` → `sync`；`flushSoon` 的 session 已不是 current | oracle 標記 `leave-while-stopping`；useVoice 測試 end path |
| 卸載 | `dispose()` → `abandon(IDLE)` | `PageAway`、`Reload` | `unmount` | useVoice 測試「unmounted mid-session」 |
| 重新掛載 | 不會發生（同連線中） | 不會發生 | 同左 | oracle「review r7 ②」 |

### 等定稿

| 事件 | 程式 | TLA+ | 模型 | 涵蓋 |
|---|---|---|---|---|
| 按麥克風 | 麥克風鈕停用（phase 仍是 stopping） | 不會發生：`Press` 要求 `~Active` | `case "press"` 的前提擋下 | oracle 隨機 |
| 停止 | 返回，voice.stop 不會再送 | 不會發生：`Stop` 要求 `sess.phase = "run"` | `case "stop"` 的前提擋下 | mutant `V5-stop-sent-again` |
| 麥克風允許 | 關掉軌道 | 不會發生：`MicAllow` 要求 `sess.phase = "run"` | `case "mic"` | useVoice 測試 end path「the microphone granted after the stop」 |
| 麥克風拒絕 | `abandon`：voice.stop 已送，不再送；結束，failed | `MicDeny`（`stopSent` 時不加 stops） | `case "mic"`：`stopOnce` 看到 `stopped` | useVoice 測試 end path「the microphone refused after the stop」；App 測試「the microphone refused after 停止」 |
| voice.ready | `pipe` 沒有 media 就返回 | `SrvReady(s)` | `case "ready"` | oracle 隨機 |
| voice.text | 寫入 | `SrvText(s)` | `case "text"` | oracle「review r7 ④」 |
| voice.end | 寫入、結束（done 給游標） | `SrvEnd(s, kind)` | `case "done"` 等 | useVoice 測試「…voice.end done…」；oracle 隨機 |
| nack | 結束，failed | `SrvNack(s)` | `case "nack"` | oracle 隨機 |
| 斷線 | 到達時結束，failed CONNECTION_LOST，文字留著 | `Disconnect` | `sync` 第一支 | useVoice 測試 end path「the connection lost after voice.stop」 |
| 上線 | 不會發生（同連線中） | 不會發生 | 同左 | App 測試「offline back」 |
| 離開 | `abandon`：voice.stop 已送，不再送；note DISCARDED | `LeaveVoice` → `Abandon`（`stopSent` 時不加 stops） | `move` → `sync` | oracle 隨機（V5） |
| 卸載 | `dispose()` → `abandon(IDLE)`，不再送 | `PageAway`、`Reload` | `unmount` | useVoice 測試 end path |
| 計時到（END_WAIT_MS） | 結束，failed NO_END，文字留著（`useVoice.ts:307`） | `EndTimeout` | `case "wait"`（`voice-drafts.model.ts:648`） | useVoice 測試「no voice.end in time after the stop…」 |
| 重新掛載 | 不會發生（同連線中） | 不會發生 | 同左 | oracle「review r7 ②」 |

### 已結束

和閒置相同，只差畫面：note 或 failed 還在。

| 事件 | 程式 | TLA+ | 模型 | 涵蓋 |
|---|---|---|---|---|
| 按麥克風 | `start()` 開新的 session，畫面換成 connecting | `Press` | `case "press"` | App 測試「the microphone refused after 停止…」（第二次按下） |
| 停止 | 沒有停止鈕；`stop()` 返回 | 不會發生：`Stop` 要求 `Active` | 前提擋下 | oracle 隨機 |
| 麥克風允許 | 舊 session 的答覆，關掉軌道 | 不會發生（`EndSession` 清掉 `mic`） | `!s.current` 跳過 | useVoice 測試 end path |
| 麥克風拒絕 | 舊 session 的答覆，`abandon` 返回 | 不會發生 | `!s.current` 跳過 | oracle「review r8: the microphone refused after 停止, then pressed again」 |
| voice.ready、voice.text、voice.end、nack | 舊 session 的訊息，`message()` 不收；reducer 不讓它寫 | `Take` 的最後一支 | `step.stale` | useVoice 測試「another conversation mid-session … a later %s changes nothing」；oracle 標記 `message-after-offline`、`stale-after-leave` |
| 斷線 | 畫面不動 | `Disconnect` 的最後一支 | `case "live"` | oracle 隨機 |
| 上線 | 畫面不動；斷線結束的 session 不會回來 | `Reconnect` | `case "live"` | App 測試「offline back」 |
| 離開 | failed 回 idle，note 留著 | `Leave` 等（`~Active`） | `sync` 最後一支 | useVoice 測試「leaving with no session…」 |
| 卸載 | 無事 | `PageAway` | `unmount` | oracle 隨機 |
| 重新掛載 | 新的 controller，idle | `PageBack` | `mount` | oracle「review r7 ②」 |
| 關掉提示 | `dismiss()` 回 idle（`useVoice.ts:334`}） | 不建模（只改提示） | 不建模 | useVoice 測試「dismissed: a failure or a note goes back to idle…」 |

## 二、App 每個對話的回合等待

App 一次只有一個請求在等（`submitting`），請求記得從哪個畫面送出（`sentFrom`，含新對話的造訪次數）。送出鈕依 `runBusy` 停用（`state.ts:1206`}）。TLA+ 是 `Turns.tla`，三條規則：畫面上的回合只屬於正在跑它的對話（`TurnOnItsConversation`）、拒絕只顯示在它的對話（`RefusalOnItsConversation`）、status 說沒有回合而且沒有等待時能送出（`NotStuck`）。

狀態：

| 狀態 | 程式裡的樣子 | TLA+ | 模型 |
|---|---|---|---|
| 可送出 | 沒有 `submitting`，畫面的 `turn` 不是 started | `pend = NoPend`，`shown = "none"` | `pending === undefined`，`busy` 為 false |
| 等回覆（來源在畫面上） | `submitting`，`sentFrom` 是這個畫面（`state.ts:999`） | `pend # NoPend`，`OnScreen(pend)` | `pending.from === slot`（新對話時還要同一次造訪） |
| 等回覆（來源已離開） | `submitting`，`sentFrom` 是別的對話或新對話的前一次造訪 | `pend # NoPend`，`~OnScreen(pend)` | `pending.from !== slot` 或 `pending.visit !== visit` |
| 已 ack，等回合 | `sentFrom.acked` | `pend.acked` | `pending.acked` |
| 畫面上的回合進行中 | `turn.state === "started"` | `shown = "started"` | `busy` 為 true |
| 畫面上顯示拒絕 | `error` | `err = view` | 拒絕的文字由 Composer 顯示（模型不比對文字，只比對能否送出） |

| 狀態 | 事件 | 程式 | TLA+ | 模型 | 涵蓋 |
|---|---|---|---|---|---|
| 可送出 | 送出 | `submitted` 記下 `submitting` 與 `sentFrom`（`state.ts:1095`}） | `Send` | `case "send"`（`voice-drafts.model.ts:427`}） | state.test；oracle 隨機 |
| 可送出 | 換對話 | `open_conv` 清掉畫面的 `turn` 與 `error`（`state.ts:1075`}） | `Open(c)` | `move`（`busy = false`） | oracle 隨機 |
| 可送出 | turn started／completed（別的對話，例如另一個分頁送的） | 不是我們的請求，也不是這個畫面：不動（`state.ts:695`） | 不建模（`Turns.tla` 只有這個頁面送的請求） | 不建模 | App 測試「甲's turn started and completed…」 |
| 可送出 | status turnRunning true | `status` 存下，`runBusy` 因此停用送出（另一個分頁的回合） | 不建模 | 不建模 | state.test「…runBusy(s)…回合進行中」（approval 與 status 一列） |
| 可送出 | status turnRunning false | `idle` 不動（`state.ts:1004`}） | `Idle`（只在 `running = None` 時，見文末） | `case "idle"`（`voice-drafts.model.ts:486`） | oracle 隨機 |
| 等回覆（來源在畫面上） | ack 不帶 turn | `sentFrom.acked = true`，繼續等（`state.ts:1135`） | `Plain` | `answer`：`plain`（`voice-drafts.model.ts:343`}） | oracle 隨機（reply plain） |
| 等回覆（來源在畫面上） | ack 帶 turn | 結束等待；新對話的這次造訪改名，載入那個對話。同一次更新裡在改名前的畫面打字或按麥克風，算改名後那個對話的（`state.ts` `sourced`） | `Started` 前的回覆（`Turns.tla` 合併進 `Started`） | `answer`：`ack` | state.test「the reply to a message sent from this visit of the new conversation renames it…」；App 測試「the new conversation renamed by its ack in the same update as a %s…」 |
| 等回覆（來源在畫面上） | turn started | 結束等待，畫面顯示回合進行中（`state.ts:747`） | `Started`（`OnScreen`） | `answer`：`started`，`busy = true` | oracle 隨機 |
| 等回覆（來源在畫面上） | nack | 結束等待，顯示原因（`state.ts:1131`） | `Nack`（`OnScreen`，`err' = pend.from`） | `answer`：`nack` | state.test；oracle 隨機 |
| 等回覆（來源在畫面上） | status turnRunning false | 繼續等，ack 過的也一樣（本機端在 ack 前就設好 current，ack 前的 status 可能是送出前組的；ack 過的見「已 ack，等回合」） | `Idle`：`pend` 不動 | `case "idle"`：`pending` 不動 | `Turns.cfg` 的 `NotStuck` |
| 等回覆（來源在畫面上） | 換對話 | 等待留著，變成「來源已離開」 | `Open(c)`：`pend.here = FALSE` | `move` | oracle「review r8: 甲's turn started and completed after 新對話 was opened…」 |
| 等回覆（來源已離開） | turn started | 結束等待；回合不放到畫面上（`state.ts:698`}） | `Started`（`~OnScreen`，`shown` 不變；r2turn 違反 `TurnOnItsConversation`） | `answer`：`started-elsewhere` | App 測試「甲's turn started and completed after 新對話 was opened…」；oracle 同名歷程；mutant `V6-old-turn-on-screen` |
| 等回覆（來源已離開） | nack | 結束等待，畫面不顯示拒絕 | `Nack`（`~OnScreen`；r2turn 違反 `RefusalOnItsConversation`） | `answer`：`refused-elsewhere` | App 測試「甲's message refused after 新對話 was opened…」 |
| 等回覆（來源已離開） | ack 帶 turn | 結束等待；不改名、不跟過去 | 同 `Started` | `answer`：`!here` | state.test「%s of a message sent from elsewhere…」；mutant `V4-any-reply-renames` |
| 等回覆（來源已離開） | ack 不帶 turn | `acked`，繼續等 | `Plain` | `answer`：`plain` | oracle 隨機 |
| 等回覆（來源已離開） | status turnRunning false | 同「來源在畫面上」 | `Idle` | `case "idle"` | oracle 隨機 |
| 等回覆（來源已離開） | 回到來源 | 變回「來源在畫面上」（新對話除外：新的造訪不是送出的那次） | `Open(c)`：`here` 只在 `Send` 設定 | `move`；`here` 比對 `visit` | oracle「review r7 ①」 |
| 已 ack，等回合 | turn started | 同上兩列，依來源 | `Started` | `answer`：`started` | oracle 隨機 |
| 已 ack，等回合 | status turnRunning false | 繼續等。連線中，回合訊息一定比這個 status 先到；會走到這裡只有斷線漏掉回合訊息，這時 socket 會重送，等具名 ack（`socket.ts` transmit，`dispatch.ts` 從資料庫回） | `Idle`：`pend` 不動 | `case "idle"`：`pending` 不動；driver 之後的 reply 代表重送拿到的回覆 | App 測試「a plain ack, a drop, and on the way back the idle status first…」；oracle 隨機；`NotStuck` |
| 畫面上的回合進行中 | turn completed、failed 等 | 回合結束，送出恢復 | `Completed`（`running = view`） | `case "completed"`（`voice-drafts.model.ts:480`） | oracle 隨機 |
| 畫面上的回合進行中 | status turnRunning false | 回合結束（漏掉的 completed） | `Idle` | `case "idle"`：`idle-ends-turn` | App 測試「a started turn here and then a status with no turn running…」 |
| 畫面上的回合進行中 | 換對話 | `open_conv` 清掉畫面的 `turn`；回合仍在本機端跑，completed 之後只結束它自己的對話 | `Open(c)`：`shown' = "none"` | `move`：`busy = false` | oracle「review r8: 甲's turn started and completed after 新對話…」 |
| 畫面上的回合進行中 | 送出 | 送出鈕停用（`runBusy` 回「回合進行中」） | 不會發生：`Send` 要求 `~Busy` | `case "send"`：`busy` 擋下 | Composer 測試「a turn running: typing goes on; our own turn's button is 停止, another's says why」 |
| 別的對話的回合進行中 | turn completed | 不動畫面（`state.ts:695`） | `Completed`（`running # view`） | `case "completed"`：`completed-elsewhere` | App 測試「甲's turn started and completed…」 |
| 別的對話的回合進行中 | 送出 | 可以送出；本機端排隊或拒絕，由 nack 說 | `Send`（`running # None` 也可） | `case "send"`：`send-after-turn-elsewhere` | oracle 同名標記 |
| 畫面上顯示拒絕 | 換對話 | `open_conv` 清掉 `error` | `Open(c)`：`err' = None` | `move` | oracle 隨機 |
| 畫面上顯示拒絕 | 送出 | `submitted` 清掉 `error` | `Send`：`err' = None` | `case "send"` | state.test |
| 任何狀態 | 斷線 | 等待留著；重新連上後的 status 會說回合狀態 | 不建模（`Turns.tla` 的訊息照順序到） | `answer`：`!live` 時不收回覆 | oracle 隨機 |
| 任何狀態 | 重新載入 | 狀態從頭開始；回到原本的對話，在不在清單都一樣 | 不在 `Turns.tla`；`VoiceDrafts.tla` 的 `Reload` | `case "reload"`（`voice-drafts.model.ts:512`}） | oracle「review r8: back on a conversation off the list after a reload…」 |

## status 的順序

`Turns.tla` 假設回覆與 status 照本機端狀態的順序到：說沒有回合的 status，只會在沒有回合時送出（不變量 `StatusTrue`，`Turns.tla:125`）。本機端的 `status()` 先做完所有 await，再在送出的同一步讀目前的回合、待核准卡片與帳本（`dispatch.ts:1273`），所以這個假設成立。伺服器測試「a turn that starts while status waits on its parts」讓 status 等待時開始一個回合，送出的 status 必須是 turnRunning true。變體 `turns-stale-StatusTrue` 是 f04b4b0 的 status（await 之前就讀回合），違反 `StatusTrue`。
