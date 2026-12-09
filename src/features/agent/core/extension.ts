import type { Context } from "@earendil-works/chord/context";
import {
  CompactionTask,
  defineExtension,
  defineTool,
  GenerationTask,
  hook,
  section,
  ToolTask,
  type CompactionHooks,
  type HookApi,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolHookCall,
} from "@earendil-works/pi-durable";
import type { Message } from "@earendil-works/pi-ai";
import * as approvals from "../approvals.ts";
import { answerText } from "../question.ts";
import * as questions from "../questions.ts";
import { estimateTokens, utf8Bytes } from "../bytes.ts";
import { TOOL_RESULT_BYTES_MAX } from "../config.ts";
import { clipForModel, toolTime } from "../layers.ts";
import { TOOL_SPECS } from "../prompt.ts";
import { escapeTarsTags } from "../../session/boot.ts";
import { INTERRUPTED } from "../reconcile.ts";
import { errorText } from "../request.ts";
import * as store from "../store.ts";
import { classify, REFUSAL_TEXT, toolText } from "../tars-tool.ts";
import type { ToolOutcome } from "../tools.ts";
import type { Refusal, SystemBlock, ToolCallEndState } from "../types.ts";
import { uiShow } from "../ui-form.ts";
import { chartShow } from "../chart.ts";
import { dashboardShow, dashboardSources, fetchesData, keepsWhole } from "../dashboard.ts";
import { withContextBreakpoint } from "./cache-point.ts";
import {
  approvalGate,
  CALL_MEMO,
  classifyContext,
  EXIT_MEMO,
  freshHosts,
  OUTCOME_MEMO,
  placeCall,
  TEXT,
  type CallPlace,
  type GateHost,
  type LiveTurn,
  type Outcome,
} from "./gate.ts";

export interface ExtensionHost extends GateHost {
  /** The system blocks of the turn being prepared: buildSystem's, in its order (contract 11). */
  system(): readonly SystemBlock[];
}

/** tars's own summary (compaction.ts); only used with summary: "tars". */
export type Summarizer = (
  messages: readonly Message[],
  instructions: string | undefined,
) => Promise<string>;

export interface ExtensionOptions {
  /** Contract 12: Pi's model summary, or tars's. */
  readonly summary: "pi" | "tars";
  readonly summarize?: Summarizer;
}

export const EXTENSION = "tars";
const SECTION_KEYS = ["preamble", "soul"] as const;

/** Contract 6's text for a call Pi could not finish, by what the tars row says. */
const LOST = {
  notRun: "程式中斷，這個動作沒有執行",
  waiting: "等待核准時程式中斷，沒有執行",
  approved: "核准後程式中斷，沒有執行",
  done: (exit: number | undefined) =>
    `這個動作已執行完畢（結束碼 ${exit ?? "不明"}），但結果在程式中斷時遺失，沒有自動重跑`,
};
/**
 * afterTool cuts a result to tool_result_bytes once, and adds the time block; Pi's own bound has
 * to sit above that, or it cuts again at its 50 KiB / 2000 lines.
 */
export const OUTPUT_LIMITS = {
  maxBytes: TOOL_RESULT_BYTES_MAX + 4096,
  maxLines: Number.MAX_SAFE_INTEGER,
} as const;

const CUT_OFF = new Set(["interrupted", "aborted", "abandoned", "restart_limit"]);
const ABORTED = new Set(["aborted", "abandoned"]);

interface Details {
  readonly truncated: boolean;
  readonly exit?: number;
  readonly refusal?: Refusal;
  /** The run's output met the capture limit (ToolOutcome.captured). */
  readonly captured?: true;
  /** afterTool made this result: its output's last block is the time block (project.ts). */
  readonly toolDone?: true;
  /** The text for items when escaping changed the model's copy; never sent to the model. */
  readonly viewText?: string;
}

export const TOOL_DONE_MEMO = "tars.toolDoneAt";

const result = (
  text: string,
  status: ToolCallEndState,
  extra: { truncated?: boolean; exit?: number; refusal?: Refusal; captured?: true } = {},
): ToolExecutionResult<Details & Record<string, never>> =>
  ({
    output: [{ type: "text", text }],
    isError: status !== "done",
    details: {
      truncated: extra.truncated ?? false,
      ...(extra.exit === undefined ? {} : { exit: extra.exit }),
      ...(extra.refusal === undefined ? {} : { refusal: extra.refusal }),
      ...(extra.captured === undefined ? {} : { captured: extra.captured }),
    },
  }) as ToolExecutionResult<Details & Record<string, never>>;

const fromOutcome = (o: ToolOutcome) =>
  result(o.text, o.status, {
    truncated: o.truncated,
    ...(o.exit === undefined ? {} : { exit: o.exit }),
    ...(o.captured === undefined ? {} : { captured: o.captured }),
  });

/** What a tool of tars's or of the MCP extension needs to find its turn and settle its row. */
export function toolKit(host: GateHost) {
  const { deps } = host;
  const now = () => deps.now().getTime();
  return {
    now,
    liveOf: (api: { conversationId: unknown }) => host.liveTurn(Number(api.conversationId)),
    placeOf: (api: Pick<ToolExecutionApi, "memo">, ctx: Context) =>
      api.memo<{ key: string; step: number }>(CALL_MEMO, ctx) as Promise<CallPlace | undefined>,
    settle: (id: string, o: ToolOutcome | { status: ToolCallEndState }) => {
      store.settleToolCall(deps.db, id, o.status, now());
      deps.log.log("tool", { state: o.status });
    },
    result,
    fromOutcome,
  };
}
export type ToolKit = ReturnType<typeof toolKit>;

export function createTarsExtension(host: ExtensionHost, opts: ExtensionOptions) {
  const { deps } = host;
  const { db } = deps;
  const { now, liveOf, placeOf, settle } = toolKit(host);

  async function local(
    name: "skill_load" | "file_read",
    args: unknown,
    api: ToolExecutionApi,
    ctx: Context,
  ) {
    const t = liveOf(api);
    const place = await placeOf(api, ctx);
    if (t === undefined || place === undefined) return result(TEXT.noTurn, "failed");
    const o = await deps.readLocal(name, args, {
      paths: deps.paths,
      skills: t.skills,
      toolResultBytes: t.setup.limits.tool_result_bytes,
    });
    // The model gets a page; a dashboard's prices reference reads the file the page came from.
    if (name === "file_read" && o.whole !== undefined && keepsWhole(o.whole))
      store.keepToolText(db, {
        callId: place.key,
        convId: t.convId,
        kind: "result",
        text: o.whole,
      });
    settle(place.key, o);
    return fromOutcome(o);
  }

  async function runTars(args: { argv?: unknown }, api: ToolExecutionApi, ctx: Context) {
    const t = liveOf(api);
    const place = await placeOf(api, ctx);
    if (t === undefined || place === undefined) return result(TEXT.noTurn, "failed");
    const id = place.key;
    const record = approvals.byToolCall(db, id);
    const cctx = classifyContext(deps, t);
    // The script, the --out target or, for a host: name, config.toml may have changed while the
    // owner was deciding; this turn's [hosts] are fixed, so the last is checked on a fresh read.
    const again = await classify(args.argv, {
      ...cctx,
      hosts: record === undefined ? cctx.hosts : await freshHosts(deps),
    });
    const same =
      record === undefined
        ? again.kind === "allow"
        : again.kind === "approve" &&
          record.fields.action === "run_script" &&
          JSON.stringify(again.canonicalArgv) === JSON.stringify(record.fields.argv) &&
          JSON.stringify(again.fields.domains) === JSON.stringify(record.fields.domains);
    if (!same || again.kind === "refuse") {
      settle(id, { status: "refused" });
      return result(`${REFUSAL_TEXT}\n原因：${TEXT.changed}`, "refused", { refusal: "changed" });
    }
    const listed =
      again.kind === "approve" && approvals.listedNoOut(again.fields, t.setup.autoSubcommands);
    const argv = approvals.listedRun(db, id)
      ? approvals.outReadOnly(again.canonicalArgv)
      : again.canonicalArgv;
    const key = store.toolCallKey(db, id)?.key;
    const signal = ctx.abortSignal ?? new AbortController().signal;
    await host.faults?.("execute");
    store.setToolCallState(db, id, "running", { now: now() });
    let ran;
    try {
      ran = await deps.runTars(argv, again.timeoutMs, {
        signal,
        ...(key === undefined ? {} : { key }),
        onSpawn: (pid, start) =>
          store.setToolCallState(db, id, "running", { childPid: pid, childStart: start }),
      });
    } catch (err) {
      settle(id, { status: "failed" });
      return result(`無法啟動 tars：${errorText(err)}`, "failed");
    }
    await api.memo(EXIT_MEMO, ran.exit, ctx);
    if (signal.aborted) {
      settle(id, { status: "interrupted" });
      return result(TEXT.interrupted, "interrupted");
    }
    // M5 D4: only a script that writes outside may have done its write before it stopped.
    const writesOutside =
      again.kind === "approve" && again.fields.effects === "external-write" && !listed;
    const o = toolText(ran, writesOutside);
    settle(id, o);
    await host.faults?.("ran");
    return fromOutcome(o);
  }

  const spec = (name: string) => {
    const s = TOOL_SPECS.find((x) => x.name === name);
    if (s === undefined) throw new Error(`no tool spec ${name}`);
    return {
      name: s.name,
      description: s.description,
      parameters: s.inputSchema as object,
      outputLimits: OUTPUT_LIMITS,
    };
  };
  const tools = [
    defineTool({
      ...spec("skill_load"),
      executionMode: "sequential",
      replay: "safe",
      execute: (args, api, ctx) => local("skill_load", args, api, ctx),
    }),
    defineTool({
      ...spec("file_read"),
      executionMode: "sequential",
      replay: "safe",
      execute: (args, api, ctx) => local("file_read", args, api, ctx),
    }),
    // Not replay-safe: a run cut off mid-way is never run again (invariant 4).
    defineTool({
      ...spec("tars"),
      executionMode: "sequential",
      execute: (args, api, ctx) => runTars(args as { argv?: unknown }, api, ctx),
    }),
    defineTool({
      ...spec("ui_show"),
      executionMode: "sequential",
      execute: async (args, api, ctx) => {
        const t = liveOf(api);
        const place = await placeOf(api, ctx);
        if (t === undefined || place === undefined) return result(TEXT.noTurn, "failed");
        const o = uiShow(args, t.frontend.via);
        settle(place.key, o);
        return fromOutcome(o);
      },
    }),
    // Runs only once the gate found the card answered; the answer is read from the row.
    defineTool({
      ...spec("ask_owner"),
      executionMode: "sequential",
      execute: async (_args, api, ctx) => {
        const place = await placeOf(api, ctx);
        const q = place === undefined ? undefined : questions.byToolCall(db, place.key);
        if (place === undefined || q?.answer == null) return result(TEXT.noTurn, "failed");
        settle(place.key, { status: "done" });
        return result(answerText(q.body, q.answer), "done");
      },
    }),
    defineTool({
      ...spec("chart_show"),
      executionMode: "sequential",
      execute: async (args, api, ctx) => {
        const t = liveOf(api);
        const place = await placeOf(api, ctx);
        if (t === undefined || place === undefined) return result(TEXT.noTurn, "failed");
        const o = chartShow(args, t.frontend.via);
        settle(place.key, o);
        return fromOutcome(o);
      },
    }),
    defineTool({
      ...spec("dashboard_show"),
      executionMode: "sequential",
      execute: async (args, api, ctx) => {
        const t = liveOf(api);
        const place = await placeOf(api, ctx);
        if (t === undefined || place === undefined) return result(TEXT.noTurn, "failed");
        const sources = dashboardSources(store.readItems(db, t.convId), (callId) =>
          store.readToolText(db, callId, "result"),
        );
        const { drawn, ...o } = dashboardShow(args, t.frontend.via, sources);
        // The page draws what tool.input gives (serve/dispatch.ts), so it is kept before done.
        if (drawn !== undefined)
          store.keepToolText(db, {
            callId: place.key,
            convId: t.convId,
            kind: "drawn",
            text: JSON.stringify(drawn),
          });
        settle(place.key, o);
        return fromOutcome(o);
      },
    }),
  ];

  /** Contract 6's table: the tars row owns the state, Pi's text follows it. */
  async function lost(
    call: ToolHookCall,
    codes: readonly string[],
    api: HookApi,
    ctx: Context,
  ): Promise<{ text: string; status: ToolCallEndState }> {
    await host.faults?.("lost");
    const place =
      (await api.memo<{ key: string; step: number }>(CALL_MEMO, ctx)) ??
      (await placeCall(api, call.id, ctx));
    const row = place === undefined ? undefined : store.toolCallRow(db, place.key);
    const aborted = codes.some((c) => ABORTED.has(c));
    const at = now();
    if (row === undefined || place === undefined) return { text: LOST.notRun, status: "skipped" };
    switch (row.state) {
      case "received":
        // ask_owner waits in received: its card goes as an approval's would.
        questions.settleLost(
          db,
          place.key,
          aborted ? "cancelled" : "expired",
          aborted ? "abort" : "restart",
          at,
        );
        store.settleToolCallFrom(db, place.key, "received", "skipped", at);
        return { text: LOST.notRun, status: "skipped" };
      case "pending_approval": {
        const state = aborted ? "cancelled" : "expired";
        approvals.settleLost(db, place.key, state, aborted ? "abort" : "restart", at);
        store.settleToolCallFrom(db, place.key, "pending_approval", state, at);
        return { text: aborted ? TEXT.cancelled : LOST.waiting, status: state };
      }
      case "approved":
        store.settleToolCallFrom(db, place.key, "approved", "skipped", at);
        return { text: LOST.approved, status: "skipped" };
      case "running":
        store.settleToolCallFrom(db, place.key, "running", "interrupted", at);
        return { text: INTERRUPTED, status: "interrupted" };
      case "skipped":
        return {
          text:
            approvals.byToolCall(db, place.key)?.state === "approved" ? LOST.approved : LOST.notRun,
          status: "skipped",
        };
      case "expired":
        return { text: LOST.waiting, status: "expired" };
      case "cancelled":
        return { text: TEXT.cancelled, status: "cancelled" };
      case "interrupted":
        return { text: INTERRUPTED, status: "interrupted" };
      case "done":
      case "failed":
        return {
          text: LOST.done(await api.memo<number>(EXIT_MEMO, ctx)),
          status: row.state,
        };
      default:
        return { text: LOST.notRun, status: row.state as ToolCallEndState };
    }
  }

  /** The original text a result goes on from, and its details before afterTool's. */
  async function source(
    call: ToolHookCall,
    r: ToolExecutionResult,
    api: HookApi,
    ctx: Context,
  ): Promise<{ raw: string; details: Partial<Details> }> {
    const codes = (r.diagnostics ?? []).map((d) => d.code ?? "");
    const own = (r.output ?? []).flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
    if (codes.some((c) => CUT_OFF.has(c))) {
      const l = await lost(call, codes, api, ctx);
      return { raw: l.text, details: { truncated: false } };
    }
    if (codes.includes("blocked")) {
      const o = await api.memo<Outcome>(OUTCOME_MEMO, ctx);
      return {
        raw: o?.text ?? own,
        details: { truncated: false, ...(o?.refusal === undefined ? {} : { refusal: o.refusal }) },
      };
    }
    // Pi's own results (an unknown tool, bad arguments) carry no details.
    return { raw: own, details: (r.details ?? {}) as Partial<Details> };
  }

  /**
   * Layer 3: every result, run or written by Pi, is escaped, cut to tool_result_bytes and stamped
   * once here; what Pi stores is what every later request sends.
   */
  const afterTool = async (
    call: ToolHookCall,
    r: ToolExecutionResult,
    api: HookApi,
    ctx: Context,
  ): Promise<ToolExecutionResult> => {
    const { raw, details } = await source(call, r, api, ctx);
    const sent = escapeTarsTags(raw);
    const live = liveOf(api);
    const limit = live?.setup.limits.tool_result_bytes;
    const captured = details.captured === true;
    // A dashboard's prices reference reads the result as it ran, not as the model's copy is cut;
    // one cut at the capture limit is not whole. file_read's whole file is kept by local().
    const place = await api.memo<{ key: string; step: number }>(CALL_MEMO, ctx);
    if (
      live !== undefined &&
      place !== undefined &&
      call.name !== "file_read" &&
      !captured &&
      fetchesData({ name: call.name, input: call.arguments }) &&
      store.toolCallRow(db, place.key)?.state === "done" &&
      keepsWhole(raw)
    )
      store.keepToolText(db, { callId: place.key, convId: live.convId, kind: "result", text: raw });
    const clip =
      limit === undefined ? { text: sent, truncated: false } : clipForModel(sent, limit, captured);
    // The owner sees the original: clipped the same way, never unescaped from the model's copy.
    const view =
      sent === raw
        ? undefined
        : limit === undefined
          ? raw
          : clipForModel(raw, limit, captured).text;
    const at = await api.memo<number>(TOOL_DONE_MEMO, now(), ctx);
    return {
      ...r,
      output: [
        { type: "text", text: clip.text },
        { type: "text", text: toolTime(new Date(at), deps.timeZone) },
      ],
      details: {
        ...details,
        truncated: details.truncated === true || clip.truncated,
        toolDone: true,
        ...(view === undefined ? {} : { viewText: view }),
      },
    };
  };

  /**
   * Contract 12: the turn and Pi's task are bound before Pi writes the summary. Never throws: Pi
   * would take a throw as no decision and summarize anyway, for no turn.
   */
  const beforeCompact: CompactionHooks["beforeCompact"] = async (compaction, api) => {
    try {
      const replaced = compaction.entries.length;
      const replacedTokens = estimateTokens(utf8Bytes(JSON.stringify(compaction.messages)));
      const bound = store.bindCompaction(db, Number(api.conversationId), Number(api.taskId), {
        replacedCount: replaced,
        replacedTokens,
      });
      if (!bound) {
        deps.log.log("compaction_unattributed", { piConv: Number(api.conversationId) });
        return { kind: "decline" };
      }
      await host.faults?.("bound");
      if (opts.summary === "pi" || opts.summarize === undefined) return undefined;
      return {
        kind: "summary",
        summary: await opts.summarize(compaction.messages, compaction.instructions),
      };
    } catch (err) {
      deps.log.log("compaction_unattributed", {
        errorName: err instanceof Error ? err.name : "unknown",
      });
      return { kind: "decline" };
    }
  };

  return defineExtension({
    name: EXTENSION,
    tools,
    // Nothing that changes per turn: the same files give the same bytes (invariant 9).
    sections: SECTION_KEYS.map((key, i) =>
      section(key, () => host.system()[i]?.text, { tag: false }),
    ),
    hooks: [
      hook(ToolTask, { beforeTool: approvalGate(host), afterTool }),
      // Not by model.api: the rule holds for both body formats, and a body without marks is left alone.
      hook(GenerationTask, {
        beforeProviderRequest: (req) => {
          const p = withContextBreakpoint(req.payload);
          return p === undefined ? undefined : { payload: p };
        },
      }),
      hook(CompactionTask, { beforeCompact }),
    ],
  });
}

export type { LiveTurn };
