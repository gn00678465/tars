import type { VoiceFailure, VoiceFormat, WireStatus } from "@tars/protocol";

export const ASKING = "接下來會要求使用麥克風。語音會經你的電腦送到 OpenRouter 轉文字。";
export const UNSUPPORTED = "這個瀏覽器不支援錄音，無法使用語音輸入。";
export const NOT_LOADED = "語音輸入沒有載入，請檢查網路後再按一次。";
export const NOT_SENT_OFFLINE = "本機端未連線，錄音沒有送出。";
export const NO_ANSWER = "沒有收到轉文字結果，可以重試（可能已計費）。";
export const CONNECTION_LOST = "連線中斷，沒有收到轉文字結果，可以重試（可能已計費）。";
export const INTERRUPTED = "錄音中斷，沒有送出。";
export const EMPTY = "沒有錄到聲音（0 位元組）。再試一次；仍是這樣時，把 TARS 關掉重開。";
export const TOO_SHORT = "錄音太短，沒有送出。";
export const HEARD_NOTHING = "沒有聽到內容，輸入框沒有變動。";
export const DISCARDED = "切換了對話，錄音已捨棄。";
export const DROPPED = "離開了錄音時的對話，這段轉文字結果已捨棄（已計費）。";

/** Why getUserMedia or MediaRecorder refused, and what to do about it. */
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
    ? "本機端沒有 OpenRouter 金鑰：在電腦執行 tars llm key set openrouter。"
    : "本機端沒有啟用 OpenRouter：在 config.toml 的 [providers.openrouter] 設 enabled = true。";
}

export function failureText(
  reason: VoiceFailure | undefined,
  detail: string | undefined,
  format: VoiceFormat,
): string {
  switch (reason) {
    case "not_configured":
      return "本機端沒有啟用 OpenRouter，語音沒有送出。";
    case "no_key":
      return "本機端沒有 OpenRouter 金鑰，語音沒有送出。";
    case "budget_stopped":
      return "OpenRouter 的花費已到停止線，語音沒有送出。";
    case "daily_cap":
      return "OpenRouter 今天的花費已到每日上限，語音沒有送出。";
    case "budget_unreadable":
      return "本機端讀不到花費紀錄，語音沒有送出。";
    case "no_audio":
      return "沒有錄到聲音，請再錄一次。";
    case "auth":
      return "OpenRouter 不接受這把金鑰，請在電腦檢查 OpenRouter 金鑰。";
    case "credits":
      return "OpenRouter 的額度不足。";
    case "too_large":
      return "錄音太大，轉文字服務不收。";
    case "rate_limit":
      return "OpenRouter 請求太頻繁，請稍後重試。";
    case "upstream":
      return "轉文字服務暫時出錯，請稍後重試。";
    case "timeout":
      return "轉文字逾時，請重試。";
    case "connection":
      return "本機端連不上 OpenRouter，請重試。";
    case "data_policy":
      return detail ?? "OpenRouter 沒有符合資料政策的轉文字服務。";
    case "rejected":
      return `轉文字服務不接受這段錄音（${format}）${detail === undefined ? "" : `：${detail}`}`;
    case "bad_response":
      return "轉文字服務回了無法讀取的內容。";
    case "local_error":
      return "本機端讀不到設定或金鑰，語音沒有送出。";
    case undefined:
      return "轉文字失敗。";
  }
}

/** m:ss */
export const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
