import { describe, expect, test } from "bun:test";
import { TarsError } from "../../../src/core/exit.ts";
import type { DecideInput } from "../../../src/features/agent/core/engine.ts";
import { REASON_TEXT } from "../../../src/features/agent/request.ts";
import {
  approvalCard,
  argvText,
  noticeText,
  TtyFrontend,
  visible,
} from "../../../src/features/agent/tty-frontend.ts";
import {
  NOTICE_CODES,
  ZERO_USAGE,
  type ApprovalRecord,
  type Item,
  type ScriptApprovalFields,
  type UserItem,
} from "../../../src/features/agent/types.ts";
import { captureIo, scriptedTerminal } from "../../helpers.ts";

const noTerminal = () => {
  throw new TarsError("no terminal");
};

const noDecide = async () => {};

function frontend(
  openTerminal: () => ReturnType<typeof scriptedTerminal> = noTerminal as never,
  decide: (d: DecideInput) => Promise<unknown> = async () => ({ kind: "ok" }),
) {
  const io = captureIo();
  const decisions: DecideInput[] = [];
  const fe = new TtyFrontend(
    io,
    openTerminal,
    (id) => id / 100,
    (d) => {
      decisions.push(d);
      return decide(d);
    },
  );
  return { io, fe, decisions };
}

/** Lets the prompt that showApproval started answer and reach decide. */
const settle = () => new Promise((r) => setTimeout(r, 5));

const item = (i: Omit<Item, "turnId" | "seq">): Item => ({ seq: 1, turnId: "t", ...i }) as Item;

const APPROVAL: ApprovalRecord & { readonly fields: ScriptApprovalFields } = {
  id: "01a1f461-1658-7002-a9cf-f903d4f890a4",
  toolCallId: "call-1",
  convId: "conv-1",
  hash: "h",
  state: "pending",
  createdAt: 0,
  expiresAt: Date.parse("2026-11-19T12:10:00Z"),
  fields: {
    action: "run_script",
    script: "pusher",
    version: "v-123",
    summary: "push a note",
    effects: "external-write",
    domains: ["api.example.com"],
    secret: "bark",
    argv: ["script", "run", "pusher", "--expect-version", "v-123", "--", "hi"],
    expiresAt: Date.parse("2026-11-19T12:10:00Z"),
    approvalId: "01a1f461-1658-7002-a9cf-f903d4f890a4",
  },
};

describe("streams", () => {
  test("delta goes to stdout only, as written", () => {
    const { io, fe } = frontend();
    fe.emit({ type: "delta", text: "hel" });
    fe.emit({ type: "delta", text: "lo" });
    expect(io.stdout).toEqual(["hel", "lo"]);
    expect(io.stderr).toEqual([]);
  });

  test("on a terminal, an open reply line ends with a newline before a diagnostic", () => {
    const io = { ...captureIo(), stdoutIsTty: true };
    const fe = new TtyFrontend(io, noTerminal as never, () => 0, noDecide);
    fe.emit({ type: "delta", text: "partial" });
    fe.emit({ type: "notice", code: "effort_unsupported" });
    expect(io.stdout).toEqual(["partial", "\n"]);
    expect(io.stderr).toHaveLength(1);
  });

  test("redirected, a tool call between two deltas adds nothing to stdout until the turn ends", () => {
    const { io, fe } = frontend();
    fe.emit({ type: "delta", text: "one" });
    fe.emit({
      type: "item",
      item: item({
        kind: "tool_call",
        step: 1,
        body: { callId: "c", providerCallId: "p", name: "tars", input: { argv: ["memory"] } },
      }),
    });
    fe.emit({ type: "notice", code: "effort_unsupported" });
    fe.emit({ type: "delta", text: "two" });
    fe.emit({ type: "turn_end", state: "completed", costUsd: 0, usage: ZERO_USAGE, requests: 2 });
    expect(io.stdout.join("")).toBe("onetwo\n");
    expect(io.stderr).toHaveLength(3);
  });

  test("an empty delta after a newline does not reopen the line", () => {
    const { io, fe } = frontend();
    fe.emit({ type: "delta", text: "line\n" });
    fe.emit({ type: "delta", text: "" });
    fe.emit({ type: "turn_end", state: "completed", costUsd: 0, usage: ZERO_USAGE, requests: 1 });
    expect(io.stdout.join("")).toBe("line\n");
  });

  test("a reply already ending in a newline gets no extra one", () => {
    const { io, fe } = frontend();
    fe.emit({ type: "delta", text: "line\n" });
    fe.emit({ type: "notice", code: "effort_unsupported" });
    expect(io.stdout).toEqual(["line\n"]);
  });

  test("turn_end ends the reply line and prints usage on stderr", () => {
    const { io, fe } = frontend();
    fe.emit({ type: "delta", text: "done" });
    fe.emit({
      type: "turn_end",
      state: "completed",
      costUsd: 0.5,
      usage: { ...ZERO_USAGE, uncachedInputTokens: 10, cacheReadTokens: 5, outputTokens: 7 },
      requests: 2,
    });
    expect(io.stdout).toEqual(["done", "\n"]);
    expect(io.stderr).toEqual([
      "用量：輸入 15（快取讀 5、寫 0）、輸出 7（思考 0），2 個請求，0.50 USD",
    ]);
  });

  test("a failed turn_end prints the reason text and the detail", () => {
    const { io, fe } = frontend();
    fe.emit({
      type: "turn_end",
      state: "failed",
      reason: "bad_request",
      detail: "messages: invalid",
      costUsd: 0,
      usage: ZERO_USAGE,
      requests: 1,
    });
    expect(io.stderr[1]).toBe(`失敗：${REASON_TEXT.bad_request}\nmessages: invalid`);
    expect(io.stdout).toEqual([]);
  });

  test("an aborted turn_end says so", () => {
    const { io, fe } = frontend();
    fe.emit({ type: "turn_end", state: "aborted", costUsd: 0, usage: ZERO_USAGE, requests: 1 });
    expect(io.stderr.at(-1)).toBe("已中止");
  });
});

describe("items and notices", () => {
  test("turn_start and approval_resolved print nothing: the owner typed and answered here", () => {
    const { io, fe } = frontend();
    expect(fe.via).toBe("tty");
    fe.emit({
      type: "turn_start",
      convId: "c",
      turnId: "t",
      items: [item({ step: 0, kind: "user", body: { text: "hi" } }) as UserItem],
    });
    fe.emit({
      type: "approval_resolved",
      approvalId: APPROVAL.id,
      state: "approved",
      via: "tty",
      at: 1,
    });
    expect(io.stdout).toEqual([]);
    expect(io.stderr).toEqual([]);
  });

  test("thinking is shown once per request; a usage item starts the next request", () => {
    const { io, fe } = frontend();
    fe.emit({ type: "thinking" });
    fe.emit({ type: "thinking" });
    fe.emit({ type: "item", item: item({ step: 1, kind: "usage", body: { usageId: 1 } }) });
    fe.emit({ type: "thinking" });
    expect(io.stderr).toEqual(["（思考中）", "（思考中）"]);
  });

  test("a tars tool call shows its argv; the read tools show their name or path", () => {
    const { io, fe } = frontend();
    const call = (name: string, input: unknown) =>
      fe.emit({
        type: "item",
        item: item({
          step: 1,
          kind: "tool_call",
          body: { callId: "c", providerCallId: "p", name, input },
        }),
      });
    call("tars", { argv: ["script", "run", "weather", "--", "Taipei"] });
    call("skill_load", { name: "demo" });
    call("file_read", { path: "tars-mode/playbooks/x.md" });
    expect(io.stderr).toEqual([
      "→ tars script run weather -- Taipei",
      "→ skill_load demo",
      "→ file_read tars-mode/playbooks/x.md",
    ]);
  });

  test("a tool result shows its status and the first 5 lines", () => {
    const { io, fe } = frontend();
    fe.emit({
      type: "item",
      item: item({
        step: 1,
        kind: "tool_result",
        body: { callId: "c", status: "done", text: "1\n2\n3\n4\n5\n6\n7", truncated: false },
      }),
    });
    expect(io.stderr).toEqual(["← done\n  1\n  2\n  3\n  4\n  5"]);
  });

  test("a compaction item shows its count, size and the cost of its usage row", () => {
    const { io, fe } = frontend();
    fe.emit({
      type: "item",
      item: item({
        step: 1,
        kind: "compaction",
        body: {
          firstKeptSeq: 5,
          summary: "s",
          tokensBefore: 152000,
          replacedCount: 12,
          trigger: "auto",
          usageId: 25,
        },
      }),
    });
    expect(io.stderr).toEqual(["已壓縮 12 個項目。壓縮前約 152000 tokens，花費 0.25 USD"]);
  });

  test("user, assistant, usage and error items print nothing", () => {
    const { io, fe } = frontend();
    fe.emit({ type: "item", item: item({ step: 0, kind: "user", body: { text: "hi" } }) });
    fe.emit({
      type: "item",
      item: item({
        step: 1,
        kind: "assistant",
        body: { text: "x", state: "complete", native: [] },
      }),
    });
    fe.emit({
      type: "item",
      item: item({ step: 1, kind: "error", body: { code: "auth", message: "m" } }),
    });
    expect(io.stderr).toEqual([]);
    expect(io.stdout).toEqual([]);
  });

  test("every notice code renders a non-empty line on stderr", () => {
    const data = {
      reason: "daily_cap",
      spentUsd: 81,
      quotaUsd: 100,
      days: 40,
      percent: 62,
      autoCompact: "on",
      attempt: 1,
      waitMs: 2000,
      maxTokens: 4000,
      effort: "high",
    };
    for (const code of NOTICE_CODES) {
      const { io, fe } = frontend();
      fe.emit({ type: "notice", code, data });
      expect(io.stderr).toHaveLength(1);
      expect(io.stderr[0]?.trim()).not.toBe("");
      expect(io.stderr[0]).not.toContain("undefined");
      expect(io.stdout).toEqual([]);
    }
  });

  test("compact_start: only an automatic compaction is said to come from the limit", () => {
    expect(noticeText("compact_start", { trigger: "manual" })).toBe("（正在壓縮較早的部分）");
    expect(noticeText("compact_start", { trigger: "auto" })).toBe(
      "（上下文接近上限，先壓縮較早的部分）",
    );
  });

  test("notices with data put the values in", () => {
    expect(noticeText("compact_failed", { reason: "compact_bad_summary" })).toContain(
      REASON_TEXT.compact_bad_summary,
    );
    expect(noticeText("retrying", { attempt: 2, waitMs: 8000 })).toContain("8 秒");
    expect(noticeText("blocked", { reason: "memory remember 不在白名單上" })).toContain(
      "memory remember",
    );
    expect(noticeText("effort_clamped", { effort: "high" })).toContain("high");
  });
});

describe("showApproval", () => {
  const decision = (d: DecideInput["decision"]): DecideInput => ({
    approvalId: APPROVAL.id,
    decision: d,
    hash: APPROVAL.hash,
    via: "tty",
  });

  test("without a terminal: the approval_no_tty notice and unanswered (recorded as denied)", async () => {
    const { io, fe, decisions } = frontend();
    await fe.showApproval(APPROVAL);
    expect(decisions).toEqual([decision("unanswered")]);
    expect(io.stderr).toEqual([noticeText("approval_no_tty")]);
  });

  test("the terminal is opened once, on the first approval", async () => {
    let opened = 0;
    const terminal = scriptedTerminal(["yes", "yes"]);
    const { fe, decisions } = frontend(() => {
      opened++;
      return terminal;
    });
    await fe.showApproval(APPROVAL);
    await settle();
    await fe.showApproval({ ...APPROVAL, id: "second" });
    await settle();
    expect(opened).toBe(1);
    expect(decisions).toHaveLength(2);
    fe.close();
    expect(terminal.closed).toBe(true);
  });

  test("yes approves through decide, via tty; the card is written to the terminal before the question", async () => {
    const terminal = scriptedTerminal([" yes "]);
    const { io, fe, decisions } = frontend(() => terminal);
    await fe.showApproval(APPROVAL);
    await settle();
    expect(decisions).toEqual([decision("approved")]);
    expect(terminal.transcript).toEqual([approvalCard(APPROVAL), "核准？輸入 yes 或 no："]);
    expect(io.stdout).toEqual([]);
  });

  test("showApproval only shows: it resolves before the owner answers", async () => {
    const { fe, decisions } = frontend(() => scriptedTerminal([() => new Promise(() => {})]));
    await fe.showApproval(APPROVAL);
    await settle();
    expect(decisions).toEqual([]);
  });

  test("any other answer, an empty line or end of input denies, via tty", async () => {
    for (const answer of ["no", "y", "", undefined]) {
      const { fe, decisions } = frontend(() => scriptedTerminal([answer]));
      await fe.showApproval(APPROVAL);
      await settle();
      expect(decisions).toEqual([decision("denied")]);
    }
  });

  // M5 E1: a read that failed is no answer, so it does not end a reused key as the owner's no.
  test("a read that failed is unanswered; a cancelled read sends nothing", async () => {
    const failing = (message: string) =>
      scriptedTerminal([
        () => {
          throw new TarsError(message);
        },
      ]);
    const failed = frontend(() => failing("cannot read from the terminal"));
    await failed.fe.showApproval(APPROVAL);
    await settle();
    expect(failed.decisions).toEqual([decision("unanswered")]);
    // Ctrl-C at the prompt aborts the turn, which settles the card as cancelled.
    const cancelled = frontend(() => failing("cancelled"));
    await cancelled.fe.showApproval(APPROVAL);
    await settle();
    expect(cancelled.decisions).toEqual([]);
  });

  test("a decide that throws is reported on stderr", async () => {
    const { io, fe } = frontend(
      () => scriptedTerminal(["yes"]),
      () => Promise.reject(new Error("database is locked")),
    );
    await fe.showApproval(APPROVAL);
    await settle();
    expect(io.stderr.join("\n")).toContain("核准提示失敗：Error: database is locked");
  });

  test("T10c the page decides first: the prompt is taken down, the result printed, decide not called", async () => {
    let asked: Promise<string | undefined> | undefined;
    // Never answered: only the abort ends this prompt.
    const terminal = scriptedTerminal([() => new Promise(() => {})]);
    const askAbortable = terminal.askAbortable;
    terminal.askAbortable = (prompt, signal) => {
      asked = askAbortable(prompt, signal);
      return asked;
    };
    const { io, fe, decisions } = frontend(() => terminal);
    await fe.showApproval(APPROVAL);
    expect(asked).toBeDefined();
    const resolved = {
      type: "approval_resolved",
      approvalId: APPROVAL.id,
      state: "approved",
      via: "remote",
      at: 1,
    } as const;
    fe.emit(resolved);
    await expect(asked).rejects.toThrow("cancelled");
    await settle();
    expect(decisions).toEqual([]);
    expect(io.stderr).toEqual(["這張卡已在其他裝置核准"]);
    // The same event again, as the bus may resend it, prints nothing more.
    fe.emit(resolved);
    expect(io.stderr).toHaveLength(1);
  });

  test("T10c each settled state taken down by another party prints its own line", async () => {
    const lines: Record<string, string> = {
      denied: "這張卡已在其他裝置拒絕",
      expired: "這張卡已過期，沒有執行",
      cancelled: "這張卡已取消，沒有執行",
    };
    for (const [state, line] of Object.entries(lines)) {
      const { io, fe, decisions } = frontend(() => scriptedTerminal([() => new Promise(() => {})]));
      await fe.showApproval(APPROVAL);
      fe.emit({
        type: "approval_resolved",
        approvalId: APPROVAL.id,
        state: state as "denied",
        via: state === "denied" ? "remote" : state === "expired" ? "timeout" : "abort",
        at: 1,
      });
      await settle();
      expect(decisions).toEqual([]);
      expect(io.stderr).toEqual([line]);
    }
  });

  test("after the owner answered here, the resolved event prints nothing", async () => {
    const { io, fe, decisions } = frontend(() => scriptedTerminal(["yes"]));
    await fe.showApproval(APPROVAL);
    await settle();
    fe.emit({
      type: "approval_resolved",
      approvalId: APPROVAL.id,
      state: "approved",
      via: "tty",
      at: 1,
    });
    expect(decisions).toEqual([decision("approved")]);
    expect(io.stderr).toEqual([]);
  });

  test("the card holds every field the owner approves", () => {
    const card = approvalCard(APPROVAL);
    for (const part of [
      "pusher",
      "v-123",
      "push a note",
      "external-write",
      "api.example.com",
      "bark",
      "tars script run pusher --expect-version v-123 -- hi",
      "2026-11-19T12:10:00.000Z",
      "f903d4f890a4".slice(-8),
    ])
      expect(card).toContain(part);
    expect(
      approvalCard({ ...APPROVAL, fields: { ...APPROVAL.fields, secret: null, domains: [] } }),
    ).toContain("金鑰：（無）");
  });
});

describe("what reaches the screen", () => {
  const withArgv = (argv: string[]) =>
    approvalCard({ ...APPROVAL, fields: { ...APPROVAL.fields, argv } });
  const ESC = "\u001b";

  test("argument boundaries show: one argument with a space differs from two", () => {
    const one = withArgv(["script", "run", "pusher", "--", "a b"]);
    const two = withArgv(["script", "run", "pusher", "--", "a", "b"]);
    expect(one).not.toBe(two);
    expect(one).toContain('-- "a b"');
    expect(two).toContain("-- a b");
  });

  test("empty, blank, quoted and multi-line arguments are each visible", () => {
    expect(argvText(["", " ", 'say "hi"', "a\\b", "line1\nline2", "tab\there"])).toBe(
      '"" " " "say \\"hi\\"" "a\\\\b" "line1\\nline2" "tab\\there"',
    );
    expect(argvText(["Taipei", "台北", "--city=x/y.z"])).toBe("Taipei 台北 --city=x/y.z");
  });

  test("control characters in argv and in fields never reach the terminal raw", () => {
    const card = approvalCard({
      ...APPROVAL,
      fields: {
        ...APPROVAL.fields,
        summary: `ok${ESC}[2J\r\nfake line`,
        argv: ["script", "run", "pusher", "--", `x${ESC}[8m`, "\u202eevil", "\u0085", "\u007f"],
      },
    });
    // oxlint-disable-next-line no-control-regex -- the test looks for exactly these
    expect(card).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/);
    expect(card).toContain("用途：ok\\u{1b}[2J\\r\\nfake line");
    expect(card).toContain('"x\\u{1b}[8m" "\\u{202e}evil" "\\u{85}" "\\u{7f}"');
    expect(card.split("\n").filter((l) => l.startsWith("用途："))).toHaveLength(1);
  });

  test("tool lines and results on stderr escape controls but keep line breaks", () => {
    const { io, fe } = frontend();
    fe.emit({
      type: "item",
      item: item({
        kind: "tool_call",
        step: 1,
        body: {
          callId: "c",
          providerCallId: "p",
          name: "tars",
          input: { argv: ["script", `${ESC}[2J`] },
        },
      }),
    });
    fe.emit({
      type: "item",
      item: item({
        kind: "tool_result",
        step: 1,
        body: { callId: "c", status: "done", text: `one${ESC}[31m\ntwo\r` },
      }),
    });
    const err = io.stderr.join("\n");
    expect(err).not.toContain(ESC);
    expect(err).not.toContain("\r");
    expect(io.stderr[0]).toBe('→ tars script "\\u{1b}[2J"');
    expect(io.stderr[1]).toBe("← done\n  one\\u{1b}[31m\n  two\\r");
  });

  test("the reply is escaped on a terminal and byte for byte when redirected", () => {
    const text = `hi${ESC}[8m\tthere\n`;
    const piped = frontend();
    piped.fe.emit({ type: "delta", text });
    expect(piped.io.stdout).toEqual([text]);
    const io = { ...captureIo(), stdoutIsTty: true };
    new TtyFrontend(io, noTerminal as never, () => 0, noDecide).emit({ type: "delta", text });
    expect(io.stdout).toEqual(["hi\\u{1b}[8m\tthere\n"]);
    expect(visible("a\u2066b")).toBe("a\\u{2066}b");
  });
});
