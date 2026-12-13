import type { VoiceFailure, WireStatus } from "@tars/protocol";

export const ASKING = "語音會經你的電腦送到 Gemini 即時轉文字；接下來會要求使用麥克風。";
export const LISTENING = "聆聽中 · 按停止鈕結束收音，內容留框編修";
export const STOPPING = "整理最後的文字…";
export const UNSUPPORTED = "這個瀏覽器無法擷取麥克風的聲音，無法使用語音輸入。";
export const NOT_LOADED = "語音輸入沒有載入，請檢查網路後再按一次。";
export const NOT_SENT_OFFLINE = "本機端未連線，語音沒有開始。";
export const CONNECTION_LOST = "連線中斷，語音已停止；已轉出的文字留在輸入框。";
export const NO_END = "沒有收到語音的結束訊息；已轉出的文字留在輸入框。";
export const INTERRUPTED = "麥克風中斷，語音已停止。";
export const HEARD_NOTHING = "沒有聽到內容，輸入框沒有變動。";
export const DISCARDED = "切換了對話，語音已停止；已轉寫的文字留在原對話。";

/** Why getUserMedia or the capture refused, and what to do about it. */
export function micError(name: string | undefined): string {
  if (name === "NotAllowedError" || name === "SecurityError")
    return "沒有取得麥克風權限。iPhone 主畫面：再按一次麥克風，在提示中選「允許」；如果不再跳出提示，從多工畫面把 TARS 滑掉再打開。電腦：點網址列左側的網站設定，把麥克風改成允許。";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "找不到麥克風。";
  if (name === "NotReadableError" || name === "AbortError")
    return "麥克風無法使用，可能正被其他程式占用。";
  return `無法開始錄音${name === undefined ? "" : `（${name}）`}。`;
}

/** Why the microphone is off, from status; undefined when it can be used. */
export function unavailable(
  voice: WireStatus["voice"] | undefined,
  statusKnown: boolean,
  live: boolean,
): string | undefined {
  if (!live) return "本機端未連線，現在無法使用語音輸入。";
  if (!statusKnown) return "還在等本機端的狀態。";
  if (voice === undefined)
    return "本機端的 tars 版本較舊，不支援語音輸入；更新後重新啟動 tars serve。";
  if (voice.ready) return undefined;
  return voice.reason === "no_key"
    ? "本機端沒有 Gemini 金鑰：在電腦執行 tars llm key set gemini。"
    : "本機端沒有啟用 Gemini：在 config.toml 的 [providers.gemini] 設 enabled = true。";
}

/** A nack to voice.start: the session never began. */
export function refusedText(reason: string): string {
  if (reason === "busy") return "這個頁面已有一段語音在進行。";
  if (reason === "auth_expired") return "登入已過期，請重新整理後再按麥克風。";
  if (reason === "bad_message")
    return "本機端的 tars 版本較舊，不支援即時語音；更新後重新啟動 tars serve。";
  return `語音沒有開始（${reason}）。`;
}

export function failureText(reason: VoiceFailure | undefined, detail: string | undefined): string {
  switch (reason) {
    case "not_configured":
      return "本機端沒有啟用 Gemini，語音沒有開始。";
    case "no_key":
      return "本機端沒有 Gemini 金鑰，語音沒有開始。";
    case "budget_stopped":
      return "Gemini 的花費已到停止線，語音沒有開始。";
    case "daily_cap":
      return "Gemini 今天的花費已到每日上限，語音沒有開始。";
    case "budget_unreadable":
      return "本機端讀不到花費紀錄，語音沒有開始。";
    case "auth":
      return "Gemini 不接受這把金鑰，請在電腦檢查 Gemini 金鑰。";
    case "rate_limit":
      return "Gemini 的額度或請求頻率已到上限，請稍後再試。";
    case "upstream":
      return "Gemini 即時轉文字暫時出錯，請再試一次。";
    case "timeout":
      return "Gemini 沒有及時回應，請再試一次。";
    case "connection":
      return "本機端連不上 Gemini，請再試一次。";
    case "rejected":
      return `Gemini 拒絕了這段語音${detail === undefined ? "" : `：${detail}`}`;
    case "bad_response":
      return "Gemini 回了無法讀取的內容。";
    case "local_error":
      return "本機端讀寫設定、金鑰或花費紀錄時出錯，語音已停止。";
    case undefined:
      return "語音轉文字失敗。";
  }
}

/** m:ss */
export const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
