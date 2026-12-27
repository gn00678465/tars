import { PROTOCOL_VERSION } from "../src/index.ts";

export const ID = "01a1fd71-be41-71e7-809a-4bb1e568ad68";
export const CONN = "3f2b8c1e-9a4d-4e2f-8b6a-1c2d3e4f5a6b";
export const HASH = "a".repeat(64);
/** What crypto.randomUUID() gives: a page names each script decision with one. */
export const ACTION = "3b241101-e2bb-4255-8caf-4136c566a962";
export const REF = "0123abcd/89abcdef";

export const wikiEntry = {
  id: "i1",
  text: "搬到台中西屯。",
  assistant: false,
  verified: true,
  sources: [REF],
};

export const wikiOkPage = {
  state: "ok",
  path: "people/wang-xiaoming",
  title: "王小明",
  aliases: ["小明"],
  created: "2026-11-01",
  updated: "2026-11-19",
  summary: `大學同學。[[source:${REF}]]`,
  facts: [wikiEntry],
  open: [],
  related: ["projects/moving"],
  changeLog: [{ date: "2026-11-19", text: "建立。事實：新增 [i1]。" }],
  truncated: false,
};

export const msg = (kind: string, p: object, extra: object = {}) => ({
  v: PROTOCOL_VERSION,
  id: ID,
  kind,
  ...extra,
  p,
});

const approval = {
  approvalId: ID,
  conv: ID,
  hash: HASH,
  action: "run_script",
  script: "gcal-add",
  version: "3",
  summary: "加一筆行程",
  effects: "external-write",
  domains: ["www.googleapis.com"],
  secret: "gcal",
  argv: ["--title", "牙醫"],
  expiresAt: 1_800_000_000_000,
};

export const status = {
  now: 1_800_000_000_000,
  providers: [
    { name: "anthropic", spentUsd: 1, quotaUsd: 100, warnUsd: 80, stopUsd: 95, stopped: false },
  ],
  pricesWarn: false,
  pendingApprovals: 1,
  turnRunning: false,
  notify: "ok",
};

export const ITEMS = {
  user: { seq: 1, turn: ID, kind: "user", text: "hi", truncated: false },
  assistant: {
    seq: 2,
    turn: ID,
    kind: "assistant",
    text: "hello",
    truncated: false,
    state: "complete",
    entry: 7,
  },
  tool_call: {
    seq: 3,
    turn: ID,
    kind: "tool_call",
    callId: ID,
    name: "tars",
    input: "{}",
    truncated: false,
  },
  tool_result: {
    seq: 4,
    turn: ID,
    kind: "tool_result",
    callId: ID,
    status: "ok",
    exit: 0,
    text: "done",
    truncated: false,
  },
  usage: {
    seq: 5,
    turn: ID,
    kind: "usage",
    inputTokens: 10,
    outputTokens: 2,
    costUsd: 0.001,
    costSource: "table",
  },
  error: { seq: 6, turn: ID, kind: "error", code: "provider_error" },
  compaction: { seq: 7, turn: ID, kind: "compaction", text: "summary", truncated: false },
} as const;

/** One valid message of each kind, with conv where it is required. */
export const CLIENT: Record<string, object> = {
  hello: msg("hello", {}),
  "conv.list": msg("conv.list", {}),
  "conv.open": msg("conv.open", { before: 10 }, { conv: ID }),
  "turn.submit": msg("turn.submit", { requestId: ID, text: "hi" }),
  "turn.abort": msg("turn.abort", {}, { conv: ID }),
  "approval.decide": msg("approval.decide", { approvalId: ID, decision: "approved", hash: HASH }),
  "status.get": msg("status.get", {}),
  "models.get": msg("models.get", {}),
  "wiki.status": msg("wiki.status", {}),
  "wiki.list": msg("wiki.list", {}),
  "wiki.page": msg("wiki.page", { path: "people/wang-xiaoming" }),
  "wiki.search": msg("wiki.search", { query: "王小明", limit: 20 }),
  "wiki.source": msg("wiki.source", { ref: REF, page: "people/wang-xiaoming" }),
  "conv.compact": msg("conv.compact", { focus: "保留腳本輸出路徑" }, { conv: ID }),
  "conv.archive": msg("conv.archive", { archived: true }, { conv: ID }),
  "ui.submit": msg(
    "ui.submit",
    { requestId: ID, callId: ID, context: { amount: "120", account: ["Assets:Cash"] } },
    { conv: ID },
  ),
  "conv.access.set": msg("conv.access.set", { full: true }, { conv: ID }),
  "conv.allow.revoke": msg("conv.allow.revoke", { ruleId: "all" }, { conv: ID }),
  "question.answer": msg("question.answer", {
    questionId: ID,
    answers: [{ kind: "choice", choices: [0] }, { kind: "text", text: "室內" }, { kind: "skip" }],
  }),
  "pending.check": msg("pending.check", { ids: [ID] }),
  "voice.start": msg("voice.start", { mode: "SMART" }),
  "voice.audio": msg("voice.audio", { session: ID, data: "AAAAAA==" }),
  "voice.stop": msg("voice.stop", { session: ID }),
  "script.pending": msg("script.pending", {}),
  "script.review": msg("script.review", { name: "bark-push" }),
  "script.decide": msg("script.decide", {
    decision: "approve",
    name: "bark-push",
    action: ACTION,
    digest: HASH,
    typed: "bark-push",
  }),
  "script.state": msg("script.state", { name: "bark-push", action: ACTION }),
  "tool.input": msg("tool.input", { callId: "call-1" }, { conv: ID }),
  "byok.get": msg("byok.get", {}),
  "byok.seal": msg("byok.seal", {}),
  "byok.key.set": msg("byok.key.set", {
    provider: "openai",
    seal: ID,
    jwe: "a..b.c.d",
    revision: "r1",
  }),
  "byok.key.delete": msg("byok.key.delete", { provider: "openai", revision: "r1" }),
  "byok.models.refresh": msg("byok.models.refresh", { provider: "openrouter", add: ["v/m"] }),
  "byok.models.save": msg("byok.models.save", {
    revision: "r1",
    models: [{ provider: "openai", id: "gpt-x", active: true, label: "X", reasoning: true }],
    aliases: [{ name: "fast", provider: "openai", model: "gpt-x" }],
  }),
  "byok.provider.save": msg("byok.provider.save", {
    provider: "openai",
    revision: "r1",
    baseUrl: "https://llm.example.com/v1",
    key: { seal: ID, jwe: "a..b.c.d" },
  }),
};

export const question = {
  questionId: ID,
  conv: ID,
  callId: ID,
  title: "確認行程偏好",
  questions: [
    {
      question: "想要室內還是戶外？",
      options: [
        { label: "室內", recommended: true },
        { label: "戶外", description: "天氣好時" },
      ],
    },
  ],
  expiresAt: 1_800_000_000_000,
};

export const context = {
  contextUsed: 84_000,
  contextLimit: 200_000,
  cacheHitPct: 86,
  lastCompactedAt: 1_800_000_000_000,
  warnRatio: 0.6,
  compactRatio: 0.75,
  autoCompact: true,
};

export const SERVER: Record<string, object> = {
  hello: msg("hello", { epoch: "ab".repeat(16), tars: "0.0.1" }, { re: ID }),
  ack: msg("ack", { turn: ID }, { re: ID }),
  nack: msg("nack", { reason: "version", need: "client" }, { re: ID }),
  "conv.list.result": msg("conv.list.result", {
    convs: [
      {
        id: ID,
        title: "t",
        provider: "anthropic",
        model: "m",
        updatedAt: 1,
        forkOf: ID,
        forkEntry: 7,
        effort: "high",
      },
    ],
  }),
  "conv.snapshot": msg(
    "conv.snapshot",
    {
      epoch: "ab".repeat(16),
      items: Object.values(ITEMS),
      more: false,
      running: { turn: ID, text: "par", truncated: false },
    },
    { conv: ID },
  ),
  turn: msg("turn", { turn: ID, requestId: ID, state: "started" }, { conv: ID }),
  item: msg("item", { item: ITEMS.user }, { conv: ID }),
  delta: msg("delta", { turn: ID, text: "x" }, { conv: ID }),
  notice: msg("notice", { code: "budget_warn", data: { provider: "anthropic", usd: 1 } }),
  "approval.request": msg("approval.request", { approval }),
  "approval.resolved": msg("approval.resolved", {
    approvalId: ID,
    state: "approved",
    via: "remote",
  }),
  status: msg("status", status),
  "models.result": msg(
    "models.result",
    {
      models: [
        {
          provider: "anthropic",
          id: "m",
          label: "M",
          window: 200_000,
          isDefault: true,
          effortLevels: ["low", "medium", "high"],
          defaultEffort: "medium",
        },
        { provider: "gemini", id: "g", label: "G", isDefault: false, unusable: "no_key" },
      ],
    },
    { re: ID },
  ),
  "relay.status": msg("relay.status", { online: true, lastSeenAt: 1, localSince: 2 }),
  "wiki.status.result": msg(
    "wiki.status.result",
    {
      synced: true,
      counts: { people: 1, projects: 0, topics: 0, life: 0, learning: 0, investment: 0 },
      total: 1,
      examples: ["小明"],
      lastSyncAt: 1,
      indexedAt: 2,
    },
    { re: ID },
  ),
  "wiki.list.result": msg(
    "wiki.list.result",
    {
      pages: [
        { path: "people/wang-xiaoming", title: "王小明", updated: "2026-11-19", blocked: false },
      ],
      more: false,
    },
    { re: ID },
  ),
  "wiki.page.result": msg("wiki.page.result", wikiOkPage, { re: ID }),
  "wiki.search.result": msg(
    "wiki.search.result",
    {
      query: "王小明",
      pages: {
        indexedAt: 1,
        results: [
          {
            path: "people/wang-xiaoming",
            title: "王小明",
            updated: "2026-11-19",
            section: "facts",
            item: "i1",
            snippet: "搬到台中西屯。",
          },
        ],
      },
      records: {
        indexedAt: 1,
        results: [
          {
            conv: ID,
            convTitle: "近況",
            turnNo: 2,
            at: 1,
            speaker: "owner",
            snippet: "王小明上個月搬到台中西屯了",
          },
        ],
      },
    },
    { re: ID },
  ),
  "wiki.source.result": msg(
    "wiki.source.result",
    {
      ref: REF,
      found: true,
      conv: ID,
      convTitle: "近況",
      turnNo: 2,
      at: 1,
      owner: "王小明上個月搬到台中西屯了",
      assistant: "記下了。",
      quotes: ["搬到台中西屯"],
    },
    { re: ID },
  ),
  "turn.phase": msg("turn.phase", { turn: ID, phase: "running_script" }, { conv: ID }),
  compact: msg("compact", { state: "failed", reason: "budget_stopped" }, { conv: ID }),
  "conv.context": msg("conv.context", context, { conv: ID }),
  "question.request": msg("question.request", { question }),
  "question.resolved": msg("question.resolved", {
    questionId: ID,
    state: "answered",
    source: "other_device",
    at: 1,
  }),
  "conv.access": msg("conv.access", {
    conv: ID,
    full: true,
    allows: [{ id: ID, label: "fava-ledger add（版本 0123abcd）" }],
  }),
  "voice.ready": msg("voice.ready", {}, { re: ID }),
  "voice.text": msg("voice.text", { text: "午餐 120" }, { re: ID }),
  "voice.end": msg("voice.end", { state: "done", text: "午餐 120", costUsd: 0.001 }, { re: ID }),
  "script.pending.result": msg(
    "script.pending.result",
    {
      scripts: [
        {
          name: "bark-push",
          summary: "推播",
          version: "0123456789abcdef",
          state: "awaiting-approve",
        },
      ],
      broken: 0,
    },
    { re: ID },
  ),
  "script.review.result": msg(
    "script.review.result",
    {
      name: "bark-push",
      review: { kind: "ready", version: "0123456789abcdef", digest: HASH, parts: 2 },
    },
    { re: ID },
  ),
  "script.decide.result": msg(
    "script.decide.result",
    { name: "bark-push", outcome: { kind: "changed" } },
    { re: ID },
  ),
  "text.part": msg("text.part", { index: 0, text: "== gate 1 ==\n" }, { re: ID }),
  "tool.input.result": msg(
    "tool.input.result",
    { callId: "call-1", input: { kind: "parts", parts: 1 } },
    { conv: ID, re: ID },
  ),
  "byok.result": msg(
    "byok.result",
    {
      providers: [
        {
          id: "openai",
          enabled: true,
          key: { state: "set", last4: "WXYZ" },
          baseUrl: null,
          revision: "r1",
        },
      ],
      models: [
        {
          provider: "openai",
          id: "gpt-x",
          label: "X",
          status: "active",
          isDefault: false,
          contextWindow: 1000,
          maxOutput: 100,
          reasoning: true,
        },
      ],
      modelsTotal: 1,
      aliases: [{ name: "fast", provider: "openai", model: "gpt-x" }],
      revision: "r1",
    },
    { re: ID },
  ),
  "byok.seal.result": msg(
    "byok.seal.result",
    { seal: ID, jwk: { kty: "EC", crv: "P-256", x: "x", y: "y" }, expiresAt: 1_800_000_000_000 },
    { re: ID },
  ),
  "byok.done": msg("byok.done", { outcome: { kind: "ok", keyCleared: true } }, { re: ID }),
  "script.state.result": msg(
    "script.state.result",
    {
      name: "bark-push",
      state: { kind: "approved", version: "0123456789abcdef", current: "fedcba9876543210" },
    },
    { re: ID },
  ),
};

/** A required key of each kind's p, when it has one. */
export const REQUIRED_P: Record<string, string> = {
  "turn.submit": "text",
  "ui.submit": "callId",
  "approval.decide": "hash",
  hello: "epoch",
  nack: "reason",
  "conv.list.result": "convs",
  "conv.snapshot": "items",
  turn: "state",
  item: "item",
  delta: "text",
  notice: "code",
  "approval.request": "approval",
  "approval.resolved": "via",
  status: "now",
  "models.result": "models",
  "relay.status": "online",
  "wiki.page": "path",
  "wiki.search": "query",
  "wiki.source": "ref",
  "wiki.status.result": "counts",
  "wiki.list.result": "pages",
  "wiki.page.result": "state",
  "wiki.search.result": "records",
  "wiki.source.result": "found",
  "turn.phase": "phase",
  compact: "state",
  "conv.context": "contextLimit",
  "conv.access.set": "full",
  "conv.allow.revoke": "ruleId",
  "question.answer": "answers",
  "pending.check": "ids",
  "voice.start": "mode",
  "voice.audio": "data",
  "voice.stop": "session",
  "question.request": "question",
  "question.resolved": "state",
  "conv.access": "allows",
  "voice.text": "text",
  "voice.end": "state",
  "script.review": "name",
  "script.decide": "name",
  "script.pending.result": "scripts",
  "script.review.result": "review",
  "script.decide.result": "outcome",
  "script.state": "name",
  "script.state.result": "state",
  "text.part": "text",
  "tool.input": "callId",
  "tool.input.result": "input",
  "byok.key.set": "jwe",
  "byok.key.delete": "revision",
  "byok.models.refresh": "provider",
  "byok.models.save": "revision",
  "byok.provider.save": "baseUrl",
  "byok.result": "revision",
  "byok.seal.result": "jwk",
  "byok.done": "outcome",
};

export const TO_LOCAL: Record<string, object> = {
  open: { t: "open", conn: CONN, jwt: "a.b.c", country: "TW", ua: "Mozilla/5.0" },
  close: { t: "close", conn: CONN },
  msg: { t: "msg", conn: CONN, m: CLIENT.hello },
  probe: { t: "probe" },
};

export const TO_RELAY: Record<string, object> = {
  msg: { t: "msg", to: CONN, m: SERVER.ack },
  drop: { t: "drop", conn: CONN, code: 4003 },
  "probe.ok": { t: "probe.ok" },
};
