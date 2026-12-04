import { VOICE_FAILURES } from "@tars/protocol";
import { expect, test } from "vite-plus/test";
import { failureText, micError, unavailable } from "./text.ts";

test("why the microphone is off", () => {
  expect(unavailable({ ready: true }, true, true)).toBeUndefined();
  expect(unavailable({ ready: true }, true, false)).toContain("未連線");
  expect(unavailable(undefined, true, true)).toContain("版本較舊");
  expect(unavailable(undefined, false, true)).toContain("等本機端");
  expect(unavailable({ ready: false, reason: "no_key" }, true, true)).toContain(
    "tars llm key set openrouter",
  );
  expect(unavailable({ ready: false, reason: "not_configured" }, true, true)).toContain(
    "enabled = true",
  );
});

test("every failure reason has its own text", () => {
  const texts = VOICE_FAILURES.map((r) => failureText(r, undefined, "webm"));
  expect(new Set(texts).size).toBe(VOICE_FAILURES.length);
  expect(texts).not.toContain(failureText(undefined, undefined, "webm"));
  expect(failureText("no_key", undefined, "webm")).toContain("金鑰");
  expect(failureText("not_configured", undefined, "webm")).toContain("沒有啟用 OpenRouter");
  expect(failureText("rejected", "unsupported format", "m4a")).toBe(
    "轉文字服務不接受這段錄音（m4a）：unsupported format",
  );
});

test("a refused microphone says where to allow it", () => {
  expect(micError("NotAllowedError")).toContain("網站設定");
  expect(micError("NotFoundError")).toBe("找不到麥克風。");
  expect(micError("NotSupportedError")).toBe("無法開始錄音（NotSupportedError）。");
});
