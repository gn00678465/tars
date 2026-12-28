import type { Byok, ByokReply } from "./useByok.ts";

export type Failed = Extract<ByokReply, { kind: "failed" }>;

/** What a refused or lost write means. The key form says more about its key (keyFailure). */
export function failureText(f: Failed): string {
  switch (f.code) {
    case "conflict":
      return "設定剛在別處改過，已載入最新內容，請再試一次。";
    case "seal_invalid":
      return "加密用的一次性公鑰已失效，請再試一次。";
    case "key_malformed":
      return "這不是可用的金鑰格式，請確認沒有空白、換行或少貼。";
    case "key_rejected":
      return `金鑰遭拒絕（${f.status ?? 401}），請確認金鑰是否正確或已停用。`;
    case "unreachable":
      return "連不上供應商，請檢查網路與端點後再試一次。";
    case "keyring_unavailable":
      return "本機金鑰庫已鎖住，解鎖後可再試一次。";
    case "no_key":
      return "還沒有設定金鑰，請先新增金鑰。";
    case "invalid_url":
      return "端點格式不符：僅支援外部 HTTPS 網域，不支援明文或區網位址。";
    case "not_found":
      return `找不到模型${f.subject === undefined ? "" : `「${f.subject}」`}，清單已重新載入。`;
    case "model_retired":
      return "供應商已下架這個模型，不能啟用。";
    case "alias_in_use":
      return `別名「${f.subject ?? ""}」正指向此模型，停用前請先變更別名。`;
    case "alias_invalid":
      return "別名無法儲存：名稱只能用小寫英數與連字號，不能重複，而且要指向已啟用的模型。";
    case "local_error":
      return "本機端讀寫設定時出錯，沒有完成。請查看本機端紀錄。";
    case "lost":
      return "沒有收到本機端的回覆，不確定是否已完成。請確認目前的設定後再試。";
    case "unsent":
      return "沒有收到本機端的回覆，金鑰沒有送出，請再試一次。";
    case "busy":
      return "本機端還在處理上一個請求，請稍候再試一次。";
    case "refused":
      return "本機端沒有接受這個請求，登入可能已過期。請重新整理頁面後再試。";
    case "aborted":
      return "已取消，沒有送出金鑰。";
    case "unsealed":
      return "瀏覽器無法加密金鑰，沒有送出。請檢查網路並重新整理頁面後再試。";
  }
}

/** Why there is no list of providers to show. */
export function loadText(byok: Byok): string {
  if (!byok.live) return "本機端離線，連上後才會載入供應商";
  if (byok.failed === "local_error") return "本機端讀不到供應商設定，請查看本機端紀錄";
  return byok.failed === "lost" ? "沒有收到供應商清單" : "載入供應商中…";
}

export interface KeyFailure {
  readonly text: string;
  /** The key stays in the field for another try. */
  readonly keeps: boolean;
}

export function keyFailure(f: Failed): KeyFailure {
  switch (f.code) {
    case "unreachable":
      return { text: "連不上供應商，已清空金鑰，請檢查網路後重新貼上。", keeps: false };
    case "keyring_unavailable":
      return { text: "本機金鑰庫已鎖住，已保留輸入的金鑰，解鎖後可再試一次。", keeps: true };
    case "lost":
      return {
        text: "沒有收到本機端的回覆，不確定金鑰是否已儲存。已清空金鑰，請確認供應商狀態後再決定。",
        keeps: false,
      };
    case "refused":
    case "aborted":
    case "local_error":
      return { text: `${failureText(f)}已清空金鑰。`, keeps: false };
    default:
      return { text: failureText(f), keeps: true };
  }
}
