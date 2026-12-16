import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";

const src = join(import.meta.dirname, "..");

/** Every .ts and .tsx under apps/web/src that ships: test files left out. */
const shipped = (readdirSync(src, { recursive: true }) as string[])
  .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
  .map((f) => ({ f, text: readFileSync(join(src, f), "utf8") }));

// C6 (D10): 中斷 is a turn the local end's restart ended; a call it stopped is 結果不明. The old
// tags, and the retry the uncertain box no longer offers in those words, are gone from the page.
test("T121 (b): no shipped file says 中斷（結果不明）, 中斷，結果不明 or 帶原識別鍵重試", () => {
  expect(shipped.length).toBeGreaterThan(20);
  const found = shipped.flatMap(({ f, text }) =>
    ["中斷（結果不明）", "中斷，結果不明", "帶原識別鍵重試"]
      .filter((s) => text.includes(s))
      .map((s) => `${f}: ${s}`),
  );
  expect(found).toEqual([]);
});
