# 記帳

## 目的

使用者說的每筆交易都寫進帳本並等待分錄核准，或使用者知道它沒有寫入的原因。

## 前提條件

- 進入：支出、收入、轉帳、代墊、帳戶餘額、查帳、修改或刪除待核准的交易。
- 不進入：帳本以外的理財或投資判斷，照一般請求處理。
- 不進入：持股、股票庫存、市值、未實現損益，用 `holdings.md`。
- 需要 `beancount-ledger` skill。API、回應碼與 key 的規則以它為準，這個 playbook 只放使用者自己的記帳慣例。

## 步驟

1. 載入 `beancount-ledger` skill。有 beancount 的 MCP tool 時用 MCP。
2. 確認每筆交易都有日期、金額、轉出帳戶與品項。缺少的資訊集中在一個問題裡問，全部補齊後才寫入。
3. 決定每筆的帳戶。
4. 照 `beancount-ledger` 的流程查重複，然後寫入。每筆都產生新的 key。
5. 回覆每筆的 `entry` 原文，並說明怎麼做分錄核准。
6. 使用者回覆做完分錄核准之後，用 `query` 查 `flag`，確認每筆都已改成 `*`。

## 判斷標準

- 日期由使用者給。「昨天」「上週五」這類說法換算成 `YYYY-MM-DD`。
- 使用者的用詞符合某個帳戶的 `name-zh` 最後一段時，直接送出。品項對不到帳戶時，用 `list_accounts` 找出兩到三個候選，標出建議的一個，讓使用者選。同一批交易的帳戶在同一個問題裡問完。
- `narration` 只寫品項，例如「手機」。
- 使用者提到「還代墊」「幫人代付」這類對帳說明時，寫入時一起送出。標籤送 `tags`，中文原文送 `meta` 的 `note`。已用的標籤見 `reference/bookkeeping-fava.md`。
- 待核准（`!`）的交易要改或刪時，照 `beancount-ledger` 的「更新待核准交易」「刪除待核准交易」兩節做：先用 `SELECT DISTINCT id, entry` 讀出 `id` 與完整內容，給使用者看並取得同意後才送出，請求一定帶 `id`。已核准（`*`）的交易請使用者在 fava 網頁修改或刪除。agent 不能做分錄核准。
- 使用者要合計時，用 `query` 的 `sum(position)` 算，並寫出算式。
- 分錄核准的做法、Fava 網頁上看不到新交易時的處理，讀 `reference/bookkeeping-fava.md`。

## 驗證

- 「9/24 晚餐 190（錢包）」 → 寫入回 201，回覆有那一筆的 `entry` 原文與分錄核准的做法。
- 「晚餐 190」，沒有日期與轉出帳戶 → 一個問題同時問這兩項，問之前沒有寫入。
- 品項對不到帳戶 → 回覆列出兩到三個候選帳戶並標出建議的一個。
- 寫入回 200，`created` 為 false → 回覆告訴使用者這筆已存在，帳本沒有變。
- 寫入回 409 `key_conflict` → 沒有換 key 重送，回覆先問使用者。
- 寫入回 422 `ambiguous_account`、`unknown_account` 或 `invalid_account_name` → 回覆列出候選或相近的帳戶，問使用者要哪一個，沒有猜。
- 寫入回其他 422 → 依 `message` 修正該欄位，沿用同一個 key 重送，沒有先問使用者。
- 使用者說「還代墊」 → 寫入的請求帶 `"tags": ["reimburse"]` 與 `"meta": {"note": "還代墊"}`，`entry` 原文有 `#reimburse`。
- 使用者說做完分錄核准了 → 執行了 `query`，回覆寫每筆的 `flag`。
- 使用者要改一筆 `!` 交易 → 先用 `SELECT DISTINCT id, entry` 讀出那一筆，送出的 `update` 帶 `id` 與完整欄位，回覆有 `previous` 與 `entry`。
- 使用者要刪一筆 `*` 交易 → 沒有呼叫 `delete`，回覆請使用者到 fava 網頁操作。
- `delete` 回 404 `not_found` 或 409 `stale` → 用 `SELECT DISTINCT id, entry` 查現況，沒有用 `spending` 推斷，沒有改刪別筆。
- 任何寫入回 409 `write_state_unknown` → 沒有重送，回覆依 `message` 轉達實際處置：有狀態檔時寫出它的路徑；沒有 `pending`，或阻擋只在 fava 的記憶體裡時，照 `message` 請使用者先檢查並修好帳本，再刪檔或重啟 fava。
- 使用者要 agent 做分錄核准 → 沒有呼叫 approve，回覆說明在 Fava 編輯器把 `!` 改成 `*` 的步驟。
