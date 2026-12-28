/** The local end's figures behind a code (an error's or a turn's data). */
export type Data = Readonly<Record<string, string | number>>;

/**
 * What the local end's reason codes mean (src/features/agent/request.ts REASON_TEXT, worded for
 * this page) and, where the owner fixes it at the terminal, the command to run there. The text
 * lives here; a code not listed shows as itself. desc is the error card's second line (ui_spec
 * 5.6, the prototype's scene 10), title its first when the figures make a better one; both are
 * given the data, which a local end older than it does not send ({}). tone is warn for a stop
 * the owner expected or can undo here, error otherwise.
 */
export interface Reason {
  readonly text: string;
  readonly title?: (provider: string, d: Data) => string | undefined;
  readonly desc?: (provider: string, d: Data) => string;
  readonly tone?: "warn";
  readonly fix?: (provider: string) => string;
  /** The provider's settings page fixes it: said there, in place of desc, with a button to it. */
  readonly settings?: (provider: string) => string;
}

const has = (d: Data, ...keys: string[]) => keys.every((k) => d[k] !== undefined);
const LIMITED: Reason = { text: "舊版本機端的用量限制停止了這個回合，可以再送一次", tone: "warn" };

/** Only an older local end, or a conversation it wrote, has these. */
const RETIRED: Record<string, Reason> = {
  price_incomplete: { text: "模型的資料不完整" },
  prices_stale: { text: "舊版本機端暫停了這個模型，可以再送一次", tone: "warn" },
  budget_stopped: LIMITED,
  daily_cap: LIMITED,
  turn_cap: LIMITED,
};

export const REASONS: Record<string, Reason> = {
  ...RETIRED,
  aborted: { text: "已取消" },
  config_invalid: { text: "本機的 config.toml 有問題，請在終端檢查" },
  catalog_invalid: { text: "本機的 models.json 有問題，請在終端檢查" },
  boot_failed: { text: "本機端讀不到 SOUL.md 或 MEMORY.md" },
  provider_disabled: { text: "這家 provider 沒有啟用" },
  no_key: {
    text: "這家 provider 沒有 API 金鑰",
    desc: (p) => `本機的系統金鑰庫沒有 ${p} 的金鑰。請在本機終端設定。`,
    fix: (p) => `tars llm key set ${p}`,
    settings: (p) => `本機的系統金鑰庫沒有 ${p} 的金鑰。到供應商設定新增金鑰後，再送一次。`,
  },
  unknown_model: {
    text: "模型不在清單上，或沒有啟用",
    fix: (p) => `tars models refresh --provider ${p}`,
  },
  fork_point_invalid: {
    text: "這個對話還沒有可以分叉的完整回覆，例如最後的回合都失敗或中斷。回原對話再送一次，有完整的回覆後再換模型",
    tone: "warn",
  },
  budget_unreadable: { text: "本機端讀不到用量帳，請更新 tars" },
  request_limit: {
    text: "這個回合的模型請求次數已到上限",
    title: (_, d) => (has(d, "max") ? `達到單回合請求次數上限（${d.max} 次）` : undefined),
    desc: (_, d) =>
      has(d, "max")
        ? `這個回合已執行 ${d.max} 次模型請求後自動停止。請檢視進度，再決定是否繼續。`
        : "這個回合已自動停止。請檢視進度，再決定是否繼續。",
    tone: "warn",
  },
  provider_spend_limit: {
    text: "provider 帳號的用量上限已到",
    title: (p, d) => (has(d, "provider") ? `${p} 帳號的用量上限已到` : undefined),
    desc: (p) => `這個回合已停止。請到 ${p} 的帳號頁調整上限，或改用其他 provider。`,
  },
  rate_limited: {
    text: "流量限制（HTTP 429）",
    desc: (_, d) =>
      has(d, "attempts")
        ? `已退避重試 ${Number(d.attempts) - 1} 次仍被限流，請稍後再試。`
        : "重試用完仍被限流，請稍後再試。",
    tone: "warn",
  },
  keyring_unavailable: {
    text: "讀不到本機系統金鑰庫",
    desc: () => "本機需要登入桌面環境才能解鎖金鑰庫。解鎖後再送一次。",
  },
  // reconcile, when the local end starts again after it stopped mid-turn.
  interrupted: {
    text: "回合中斷（本機端重啟）",
    title: (_, d) => (d.turnKind === "compaction" ? "壓縮中斷（本機端重啟）" : undefined),
    desc: (_, d) =>
      d.script !== undefined
        ? `腳本 ${d.script} 的結果不明，系統沒有自動重跑。請先確認狀態再繼續。`
        : d.turnKind === "compaction"
          ? "對話內容沒有改變，可以再壓縮一次。"
          : "這則回覆不完整，系統沒有自動重跑。可以再送一次。",
    tone: "warn",
  },
  auth: {
    text: "供應商拒絕了 API 金鑰（401）",
    desc: (p) => `${p} 回絕這個金鑰。請在本機終端重新設定金鑰。`,
    fix: (p) => `tars llm key set ${p}`,
    settings: (p) => `${p} 回絕這個金鑰。到供應商設定更新金鑰後，再送一次。`,
  },
  bad_request: { text: "provider 拒絕了這個請求" },
  // A turn that failed with no reason the local end named (it threw before ending the turn).
  turn_failed: {
    text: "回合失敗",
    desc: () => "本機端沒有說明原因。可以再送一次，或在本機終端查看紀錄。",
  },
  provider_error: { text: "provider 暫時無法回應，重試用完了，請稍後再試" },
  stream_interrupted: {
    text: "回應中途斷線",
    desc: () => "已收到的文字保留在上面。可以再送一次。",
  },
  context_overflow: {
    text: "對話內容超過模型能讀的長度",
    desc: () =>
      "provider 回報輸入超過模型的上下文視窗，自動壓縮後仍放不進，例如單一則訊息就超過視窗。請開新對話。",
  },
  compact_too_large: { text: "要壓縮的內容太大" },
  compact_truncated: { text: "摘要超過輸出上限" },
  compact_bad_summary: { text: "摘要的格式不對" },
};

export const reasonText = (code: string) => REASONS[code]?.text ?? code;
