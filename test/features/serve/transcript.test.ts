import { describe, expect, test } from "bun:test";
import { VOICE_TEXT_CHARS, type VoiceMode } from "@tars/protocol";
import { hear, NOTHING_HEARD, shown, type Heard } from "../../../src/features/serve/transcript.ts";

const interim = (text: string): Heard => ({ kind: "interim", text });
const final = (text: string): Heard => ({ kind: "final", text });

function replay(mode: VoiceMode, hs: readonly Heard[]) {
  let t = NOTHING_HEARD;
  const screen: string[] = [];
  for (const h of hs) {
    t = hear(t, mode, h);
    const s = shown(t);
    if (s !== screen.at(-1)) screen.push(s);
  }
  return { screen, end: shown(t) };
}

describe("hear and shown", () => {
  test.each<{ name: string; mode: VoiceMode; hs: Heard[]; screen: string[]; end: string }>([
    {
      name: "SMART: a final shorter than the last replaces it",
      mode: "SMART",
      hs: [final("禮拜三，不對，是星期三開會。"), final("星期三開會。")],
      screen: ["禮拜三，不對，是星期三開會。", "星期三開會。"],
      end: "星期三開會。",
    },
    {
      name: "SMART: a final that rewrites the start replaces it, nothing kept twice",
      mode: "SMART",
      hs: [final("禮拜三下午開會"), final("星期三下午開會，請帶資料")],
      screen: ["禮拜三下午開會", "星期三下午開會，請帶資料"],
      end: "星期三下午開會，請帶資料",
    },
    {
      name: "SMART: an empty final keeps confirmed and clears the interim",
      mode: "SMART",
      hs: [final("留著"), interim("還在說"), final("  ")],
      screen: ["留著", "留著還在說", "留著"],
      end: "留著",
    },
    {
      name: "VERBATIM: an empty final keeps confirmed and clears the interim",
      mode: "VERBATIM",
      hs: [final("留著"), interim("還在說"), final("")],
      screen: ["留著", "留著還在說", "留著"],
      end: "留著",
    },
    {
      name: "SMART: only interims, then the end: the last interim is the text",
      mode: "SMART",
      hs: [interim("明天"), interim("明天下午")],
      screen: ["明天", "明天下午"],
      end: "明天下午",
    },
    {
      name: "VERBATIM: only interims, then the end: the last interim is the text",
      mode: "VERBATIM",
      hs: [interim("明天"), interim("明天下午")],
      screen: ["明天", "明天下午"],
      end: "明天下午",
    },
    {
      name: "SMART: sentences interleaved, each interim after the whole text so far",
      mode: "SMART",
      hs: [interim("一"), final("一。"), interim("二"), final("一。二。"), interim("三")],
      screen: ["一", "一。", "一。二", "一。二。", "一。二。三"],
      end: "一。二。三",
    },
    {
      name: "VERBATIM: sentences interleaved, each final added to the last",
      mode: "VERBATIM",
      hs: [interim("一"), final("一。"), interim("二"), final("二。"), interim("三")],
      screen: ["一", "一。", "一。二", "一。二。", "一。二。三"],
      end: "一。二。三",
    },
    {
      name: "VERBATIM: a space only where a Latin letter or digit meets another",
      mode: "VERBATIM",
      hs: [final("請打開"), final("README.md"), final("then run"), final("3 tests."), final("好")],
      screen: [
        "請打開",
        "請打開README.md",
        "請打開README.md then run",
        "請打開README.md then run 3 tests.",
        "請打開README.md then run 3 tests.好",
      ],
      end: "請打開README.md then run 3 tests.好",
    },
    {
      name: "VERBATIM: a sentence that ends in a full stop takes no space before the next",
      mode: "VERBATIM",
      hs: [final("Run it."), final("Then stop.")],
      screen: ["Run it.", "Run it.Then stop."],
      end: "Run it.Then stop.",
    },
  ])("$name", ({ mode, hs, screen, end }) => {
    expect(replay(mode, hs)).toEqual({ screen, end });
  });

  test("cut at VOICE_TEXT_CHARS", () => {
    expect(
      shown(hear(NOTHING_HEARD, "SMART", final("字".repeat(VOICE_TEXT_CHARS + 5)))),
    ).toHaveLength(VOICE_TEXT_CHARS);
  });

  test("shown masks with `clean` before cutting at VOICE_TEXT_CHARS", () => {
    const secret = "S".repeat(10);
    const t = hear(NOTHING_HEARD, "SMART", final("字".repeat(VOICE_TEXT_CHARS - 4) + secret));
    expect(shown(t, (s) => s.replaceAll(secret, "*"))).toBe(
      `${"字".repeat(VOICE_TEXT_CHARS - 4)}*`,
    );
  });
});
