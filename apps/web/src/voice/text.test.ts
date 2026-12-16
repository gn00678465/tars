import { VOICE_FAILURES } from "@tars/protocol";
import { expect, test } from "vite-plus/test";
import { failureText, micError, unavailable } from "./text.ts";

test("why the microphone is off", () => {
  expect(unavailable({ ready: true }, true, true)).toBeUndefined();
  expect(unavailable({ ready: true }, true, false)).toContain("未連線");
  expect(unavailable(undefined, true, true)).toContain("版本較舊");
  expect(unavailable(undefined, false, true)).toContain("等本機端");
  expect(unavailable({ ready: false, reason: "no_key" }, true, true)).toContain(
    "tars llm key set gemini",
  );
  expect(unavailable({ ready: false, reason: "not_configured" }, true, true)).toContain(
    "[providers.gemini] 設 enabled = true",
  );
});

test("every failure reason has its own text", () => {
  const texts = VOICE_FAILURES.map((r) => failureText(r, undefined));
  expect(new Set(texts).size).toBe(VOICE_FAILURES.length);
  expect(texts).not.toContain(failureText(undefined, undefined));
  expect(failureText("no_key", undefined)).toContain("Gemini 金鑰");
  expect(failureText("rejected", "invalid argument")).toBe(
    "Gemini 拒絕了這段語音：invalid argument",
  );
});

test("a refused microphone says where to allow it", () => {
  expect(micError("NotAllowedError")).toContain("網站設定");
  expect(micError("NotFoundError")).toBe("找不到麥克風。");
  expect(micError("NotSupportedError")).toBe("無法開始錄音（NotSupportedError）。");
});
