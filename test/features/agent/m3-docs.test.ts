// T57 and T58: the skills tars installs read material and dates the way M3's loop allows.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { REPO } from "./pi-fixture.ts";

const SKILLS = join(REPO, "tars-skills");
const read = (path: string) => readFileSync(join(SKILLS, path), "utf8");
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
  );
const upstream = Object.keys(JSON.parse(read("upstream.json")) as Record<string, unknown>);
/** tars-skills/ files this repo writes: the upstream copies and their list left out. */
const own = () =>
  files(SKILLS)
    .map((f) => relative(SKILLS, f))
    .filter((f) => f !== "upstream.json" && !upstream.includes(f.split("/")[0] ?? ""));

describe("T57 reading material in both loops", () => {
  test("T57 no file under tars-skills/ names tars ingest", () => {
    for (const f of files(SKILLS)) expect(readFileSync(f, "utf8")).not.toContain("tars ingest");
  });

  test("T57 learn.md step 1: search, approved, the reported path, and how each loop reads it", () => {
    const learn = read("tars-mode/playbooks/learn.md");
    const step1 = learn.slice(learn.indexOf("\n1. "), learn.indexOf("\n2. "));
    for (const part of [
      "tars script search pdf markdown --json",
      "approved",
      "回報存檔的路徑",
      "腳本回報的絕對路徑",
      "`tars claude`",
      "自建入口（網頁、`tars chat`）",
    ])
      expect(step1).toContain(part);
    expect(learn).not.toMatch(/`file_read`\s*(讀|開啟|打開)\s*`out\//);
    expect(learn).not.toMatch(/"path":\s*"out\//);
  });

  test("T57 learning-how-to-learn points to learn.md step 1 and says absolute path", () => {
    const skill = read("learning-how-to-learn/SKILL.md");
    expect(skill).toContain("`playbooks/learn.md` 步驟 1");
    expect(skill).toContain("絕對路徑");
  });

  test("T57 tars-skills/'s own files name no script", () => {
    expect(own().filter((f) => read(f).includes("pdf-md"))).toEqual([]);
  });
});

describe("T58 dates come from the last <tars-time>", () => {
  test("T58 ledger-chat.md: the new rule, not today() in this query", () => {
    const chat = read("tars-mode/reference/ledger-chat.md");
    expect(chat).toContain(
      "擁有者沒給日期、只說今天或只給時刻時，日期用最後一個 `<tars-time>` 的日期，不要另外查今天的日期，也不要在查詢裡用 `today()`。",
    );
    expect(chat).not.toContain("在這一次查詢裡用 `today()`");
  });

  test("T58 ledger-form.md defaults the date to <tars-time>", () => {
    expect(read("tars-mode/reference/ledger-form.md")).toContain("<tars-time>");
  });
});
