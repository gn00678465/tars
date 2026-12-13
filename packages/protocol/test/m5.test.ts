import { describe, expect, test } from "bun:test";
import {
  MAX_CONVERSATION_ALLOWS,
  MESSAGE_BYTES,
  PENDING_IDS,
  VOICE_CHUNK_BYTES,
  VOICE_CHUNK_CHARS,
  VOICE_TEXT_CHARS,
  parseClient,
  parseServer,
  wireApproval,
  wireItem,
  wireStatus,
  type Parsed,
} from "../src/index.ts";
import { CLIENT, HASH, ID, ITEMS, msg, question, SERVER, status } from "./fixtures.ts";

const reason = (r: Parsed<unknown>) => (r.ok ? "ok" : r.reason);
const client = (m: object) => reason(parseClient(JSON.stringify(m)));
const server = (m: object) => reason(parseServer(JSON.stringify(m)));
const ids = (n: number) => Array.from({ length: n }, (_, i) => `id-${i}`);

const script = {
  approvalId: ID,
  conv: ID,
  hash: HASH,
  action: "run_script",
  script: "fava-ledger",
  version: "0123456789abcdef",
  summary: "帳本",
  effects: "external-write",
  domains: ["fava.example.com"],
  secret: null,
  argv: ["script", "run", "fava-ledger", "--", "delete", "--id", "x"],
  expiresAt: 1,
};
const mcp = {
  approvalId: ID,
  conv: ID,
  hash: HASH,
  action: "mcp_call",
  server: "notes",
  serverUrl: "https://mcp.example.com/mcp",
  tool: "post",
  description: "寫一則",
  arguments: "{}",
  reasons: ["not_read_only"],
  toolsSha256: HASH,
  pinnedSha256: HASH,
  expiresAt: 1,
};

describe("T112 M5 的協定", () => {
  test("T112 conv.access.set：full 是布林，必須有 conv", () => {
    expect(client(msg("conv.access.set", { full: false }, { conv: ID }))).toBe("ok");
    expect(client(msg("conv.access.set", { full: true }))).toBe("bad_message");
    expect(client(msg("conv.access.set", { full: "yes" }, { conv: ID }))).toBe("bad_message");
  });

  test("T112 conv.allow.revoke：一個 id 或 all", () => {
    expect(client(msg("conv.allow.revoke", { ruleId: ID }, { conv: ID }))).toBe("ok");
    expect(client(msg("conv.allow.revoke", { ruleId: "all" }, { conv: ID }))).toBe("ok");
    expect(client(msg("conv.allow.revoke", { ruleId: "" }, { conv: ID }))).toBe("bad_message");
    expect(client(msg("conv.allow.revoke", { ruleId: "all" }))).toBe("bad_message");
  });

  test("T112 turn.submit.fullAccess：只有新對話能帶，值只能是 true", () => {
    const p = { requestId: ID, text: "hi", fullAccess: true };
    expect(client(msg("turn.submit", p))).toBe("ok");
    expect(client(msg("turn.submit", p, { conv: ID }))).toBe("bad_message");
    expect(client(msg("turn.submit", { ...p, fullAccess: false }))).toBe("bad_message");
    const fork = {
      ...p,
      fork: { conv: ID, entry: 3 },
      model: { provider: "anthropic", id: "m" },
    };
    expect(client(msg("turn.submit", fork))).toBe("ok");
  });

  test("T112 approval.decide.scope：只能和 approved 一起", () => {
    const p = { approvalId: ID, decision: "approved", hash: HASH, scope: "conversation" };
    expect(client(msg("approval.decide", p))).toBe("ok");
    expect(client(msg("approval.decide", { ...p, decision: "denied" }))).toBe("bad_message");
    expect(client(msg("approval.decide", { ...p, scope: "session" }))).toBe("bad_message");
  });

  test("T112 question.answer：三種 kind、索引越界、長度", () => {
    expect(client(CLIENT["question.answer"] as object)).toBe("ok");
    const one = (a: object) => msg("question.answer", { questionId: ID, answers: [a] });
    expect(client(one({ kind: "choice", choices: [0, 1, 2, 3] }))).toBe("ok");
    expect(client(one({ kind: "choice", choices: [4] }))).toBe("bad_message");
    expect(client(one({ kind: "choice", choices: [-1] }))).toBe("bad_message");
    expect(client(one({ kind: "choice", choices: [] }))).toBe("bad_message");
    expect(client(one({ kind: "choice", choices: [0, 1, 2, 3, 0] }))).toBe("bad_message");
    expect(client(one({ kind: "text", text: "" }))).toBe("bad_message");
    expect(client(one({ kind: "text", text: "字".repeat(500) }))).toBe("ok");
    expect(client(one({ kind: "text", text: "字".repeat(501) }))).toBe("bad_message");
    expect(client(one({ kind: "skip", text: "x" }))).toBe("bad_message");
    expect(client(msg("question.answer", { questionId: ID, answers: [] }))).toBe("bad_message");
    const four = Array.from({ length: 4 }, () => ({ kind: "skip" }));
    expect(client(msg("question.answer", { questionId: ID, answers: four }))).toBe("bad_message");
  });

  test("T112 question.request 與 question.resolved", () => {
    expect(server(SERVER["question.request"] as object)).toBe("ok");
    const q = (patch: object) => msg("question.request", { question: { ...question, ...patch } });
    expect(server(q({ title: "字".repeat(25) }))).toBe("bad_message");
    expect(server(q({ questions: [] }))).toBe("bad_message");
    const opt = { label: "a" };
    expect(server(q({ questions: [{ question: "?", options: [opt] }] }))).toBe("bad_message");
    expect(server(q({ questions: [{ question: "?", options: [opt, opt, opt, opt, opt] }] }))).toBe(
      "bad_message",
    );
    for (const state of ["answered", "expired", "cancelled"])
      expect(server(msg("question.resolved", { questionId: ID, state }))).toBe("ok");
    expect(server(msg("question.resolved", { questionId: ID, state: "pending" }))).toBe(
      "bad_message",
    );
    // A second answer is told what the first one did.
    expect(
      server(msg("nack", { reason: "already_decided", state: "answered", source: "this" })),
    ).toBe("ok");
  });

  test("T112 conv.access：allows 64 筆合法、65 筆不合法，上限常數是 MAX_CONVERSATION_ALLOWS", () => {
    expect(MAX_CONVERSATION_ALLOWS).toBe(64);
    const allows = (n: number) => ids(n).map((id) => ({ id, label: "x" }));
    const m = (n: number) => msg("conv.access", { conv: ID, full: false, allows: allows(n) });
    expect(server(m(0))).toBe("ok");
    expect(server(m(MAX_CONVERSATION_ALLOWS))).toBe("ok");
    expect(server(m(MAX_CONVERSATION_ALLOWS + 1))).toBe("bad_message");
    expect(
      server(
        msg("conv.access", { conv: ID, full: false, allows: [{ id: ID, label: "x".repeat(121) }] }),
      ),
    ).toBe("bad_message");
  });

  test("voice.start、voice.audio、voice.stop 與 voice.end 的邊界", () => {
    expect(client(CLIENT["voice.start"] as object)).toBe("ok");
    expect(client(msg("voice.start", { mode: "VERBATIM" }))).toBe("ok");
    expect(client(msg("voice.start", { mode: "smart" }))).toBe("bad_message");
    expect(client(msg("voice.start", {}))).toBe("bad_message");
    const audio = (data: string) => msg("voice.audio", { session: ID, data });
    const pcm = (bytes: number) => audio(Buffer.alloc(bytes).toString("base64"));
    expect(client(pcm(VOICE_CHUNK_BYTES))).toBe("ok");
    expect(client(pcm(2))).toBe("ok");
    expect(client(pcm(VOICE_CHUNK_BYTES + 1))).toBe("bad_message");
    expect(client(pcm(VOICE_CHUNK_BYTES + 2))).toBe("bad_message");
    expect(client(pcm(VOICE_CHUNK_BYTES - 1))).toBe("bad_message");
    expect(client(pcm(1))).toBe("bad_message");
    expect(client(audio("A".repeat(VOICE_CHUNK_CHARS)))).toBe("bad_message");
    expect(client(audio("AAA"))).toBe("bad_message");
    expect(client(audio("not base64!!"))).toBe("bad_message");
    expect(JSON.stringify(audio("A".repeat(VOICE_CHUNK_CHARS))).length).toBeLessThan(
      MESSAGE_BYTES / 10,
    );
    expect(server(msg("voice.end", { state: "failed", reason: "no_key" }))).toBe("ok");
    expect(server(msg("voice.end", { state: "failed", reason: "credits" }))).toBe("bad_message");
    expect(server(msg("voice.text", { text: "x".repeat(VOICE_TEXT_CHARS + 1) }))).toBe(
      "bad_message",
    );
  });

  test("T112 wireApproval 的 dangerous 與 allowConversation 只接受 true", () => {
    expect(wireApproval.safeParse({ ...script, dangerous: true }).success).toBe(true);
    expect(wireApproval.safeParse({ ...script, dangerous: false }).success).toBe(false);
    expect(wireApproval.safeParse({ ...script, allowConversation: true }).success).toBe(true);
    expect(wireApproval.safeParse({ ...script, allowConversation: false }).success).toBe(false);
    expect(wireApproval.safeParse({ ...mcp, allowConversation: true }).success).toBe(true);
    expect(wireApproval.safeParse({ ...mcp, dangerous: true }).success).toBe(false);
  });

  test("T112 tool_result 的 autoAction 與 unknownWrite（只接受 true）", () => {
    const r = ITEMS.tool_result;
    expect(wireItem.safeParse({ ...r, autoBasis: ID, autoAction: "記一筆午餐" }).success).toBe(
      true,
    );
    expect(wireItem.safeParse({ ...r, autoAction: "字".repeat(201) }).success).toBe(false);
    expect(wireItem.safeParse({ ...r, status: "interrupted", unknownWrite: true }).success).toBe(
      true,
    );
    expect(wireItem.safeParse({ ...r, unknownWrite: false }).success).toBe(false);
  });

  test("T112 時間欄位：item 的 at、turn 的 at、snapshot 的 turns", () => {
    for (const item of Object.values(ITEMS))
      expect(wireItem.safeParse({ ...item, at: 1_800_000_000_000 }).success).toBe(true);
    expect(server(msg("turn", { turn: ID, state: "started", at: 1 }, { conv: ID }))).toBe("ok");
    const snap = SERVER["conv.snapshot"] as { p: object };
    const turns = [{ turn: ID, startedAt: 1, endedAt: 2, state: "completed" }];
    expect(server({ ...snap, p: { ...snap.p, turns } })).toBe("ok");
    expect(server({ ...snap, p: { ...snap.p, turns: [{ turn: ID, state: "x" }] } })).toBe(
      "bad_message",
    );
  });

  test("T112 status.timeZone 與 status.access", () => {
    expect(wireStatus.safeParse({ ...status, timeZone: "Asia/Taipei", access: true }).success).toBe(
      true,
    );
    expect(wireStatus.safeParse({ ...status, access: false }).success).toBe(false);
    expect(wireStatus.safeParse({ ...status, timeZone: "x".repeat(65) }).success).toBe(false);
    expect(
      wireStatus.safeParse({ ...status, voice: { ready: false, reason: "no_key" } }).success,
    ).toBe(true);
  });

  test("T112 pending.check：0 個、64 個、65 個 id", () => {
    expect(PENDING_IDS).toBe(64);
    expect(client(msg("pending.check", { ids: [] }))).toBe("bad_message");
    expect(client(msg("pending.check", { ids: ids(PENDING_IDS) }))).toBe("ok");
    expect(client(msg("pending.check", { ids: ids(PENDING_IDS + 1) }))).toBe("bad_message");
  });
});
