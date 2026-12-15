import { shownUserText, type WireItem } from "@tars/protocol";
import {
  Fragment,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { drawnText } from "../drawn/state.ts";
import type { State, Thought } from "../state.ts";
import { useCopy } from "./copy.ts";
import { CompactEndCard } from "./CompactEndCard.tsx";
import { ErrorCard } from "./ErrorCard.tsx";
import { Icon } from "./Icon.tsx";
import { Markdown, type Sort, TableSorts } from "./Markdown.tsx";
import { NoticeCard } from "./Notices.tsx";
import {
  basisText,
  CONTINUE_TEXT,
  countText,
  callName,
  type RecordLine,
  recordsBySeq,
  type ToolCall,
  type ToolResult,
  toolIcon,
  toolTarget,
  toolVerb,
  TURN_TEXT,
  turnElapsed,
  turnStatus,
  type TurnStatus,
  UNCERTAIN,
  type Uncertain,
  uncertainCalls,
  waitingText,
} from "./records.ts";
import { effortName } from "./RunSetup.tsx";
import { TarsMark } from "./TarsMark.tsx";
import { clock, duration, hhmm } from "./time.ts";
import { LEGACY_DRAWN, Screen } from "./view/Screen.tsx";
import { type FormHooks, UI_SHOW, UiForm } from "./UiForm.tsx";
import { Marker } from "./ui/marker.tsx";
import { MessageScrollerItem } from "./ui/message-scroller.tsx";
import "./thread.css";

const cut = (truncated: boolean) => (truncated ? "（已截斷）" : "");
const n = (v: number) => v.toLocaleString("en-US");

const ASSISTANT_STATE: Record<string, string> = {
  truncated: "（輸出被截斷）",
  aborted: "（已中止）",
  incomplete: "（不完整）",
};

/** A started turn's phase, while it has no step to count yet; an older local end sends none. */
const PHASE: Record<string, string> = {
  thinking: "思考中…",
  replying: "回覆中",
  running_script: "執行腳本",
  waiting_approval: "等待核准",
};

/**
 * ui_spec 5.3: a tool step's results, keyed by the local end's ToolCallEndState, in words and a
 * tone; the words always show, colour is never the only sign. 結果不明 is a call the local end
 * stopped in the middle of (C6): it may have run. A refused one says why when the local end does
 * (REFUSAL).
 */
const RESULT: Record<string, { text: string; tone: "ok" | "error" | "warn" | "" }> = {
  done: { text: "完成", tone: "ok" },
  failed: { text: "失敗", tone: "error" },
  denied: { text: "已拒絕", tone: "" },
  expired: { text: "已過期", tone: "" },
  cancelled: { text: "已取消", tone: "" },
  skipped: { text: "已略過", tone: "" },
  refused: { text: "沒有執行", tone: "warn" },
  interrupted: { text: "結果不明", tone: "warn" },
};

const REFUSAL: Record<string, string> = {
  not_offered: "這個入口不提供",
  changed: "腳本已變更，沒有執行",
  budget: "預算已到上限，沒有執行",
};

/** A tool's time as the prototype writes it: seconds, two decimals. */
const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`;

const OUTPUT_LINES = 20;

/** The thread's view of the page: what each part below reads, passed down once. */
interface Ctx {
  readonly results: ReadonlyMap<string, ToolResult>;
  readonly records: ReadonlyMap<number, readonly RecordLine[]>;
  readonly state: State;
  readonly timeZone: string | undefined;
  readonly localNow: () => number;
  readonly provider: string | undefined;
  readonly forms: Forms;
  readonly onFork: ((entry: number, anchor: HTMLElement) => void) | undefined;
}

/** The forms in the thread: what the page can do with them, and those already sent. */
interface Forms {
  readonly hooks: FormHooks | undefined;
  readonly sent: ReadonlySet<string>;
}

/** What a call sent and what came back, as plain text: never Markdown or HTML (T11). */
function StepBody({ call, result }: { call: ToolCall; result: ToolResult | undefined }) {
  const [full, setFull] = useState(false);
  const lines = result === undefined ? [] : result.text.split("\n");
  const shown = full ? lines : lines.slice(0, OUTPUT_LINES);
  const timed = result?.durationMs !== undefined;
  return (
    <div className="detail tool-step-body">
      <div className="tool-kv-label">指令參數{cut(call.truncated)}</div>
      <pre className="step-pre">{call.input}</pre>
      {result === undefined ? null : (
        <>
          <div className="tool-kv-label">
            執行輸出（純文字，共 {lines.length} 行）{cut(result.truncated)}
            {timed && result.exit !== undefined ? ` · 結束碼 ${result.exit}` : ""}
          </div>
          <pre className="step-pre">{shown.join("\n")}</pre>
          {lines.length > OUTPUT_LINES ? (
            <button className="btn slim" type="button" onClick={() => setFull(!full)}>
              {full ? `收合至前 ${OUTPUT_LINES} 行` : `展開其餘 ${lines.length - OUTPUT_LINES} 行`}
            </button>
          ) : null}
        </>
      )}
    </div>
  );
}

/**
 * One step of the timeline: what ran, on what, its time and its result; opened, what it sent and
 * what came back. Running, its icon is the loader. A call Auto let run says the action and what
 * allowed it (D9), outside the part that opens.
 */
function ToolStep({ call, result }: { call: ToolCall; result: ToolResult | undefined }) {
  const [open, setOpen] = useState(false);
  const body = useId();
  const outcome = result === undefined ? undefined : RESULT[result.status];
  const plain = result === undefined ? "執行中" : (outcome?.text ?? result.status);
  const label =
    result?.status === "refused" && result.refusal !== undefined
      ? (REFUSAL[result.refusal] ?? plain)
      : plain;
  const verb = toolVerb(call.name);
  const name =
    result === undefined
      ? `正在${verb}`
      : result.status === "refused"
        ? "已擋下"
        : result.status === "done"
          ? `已${verb}`
          : verb;
  return (
    <div className="tool-step" data-result={result?.status ?? "running"}>
      <button
        type="button"
        className="proc step tool-step-summary"
        aria-expanded={open}
        {...(open ? { "aria-controls": body } : {})}
        onClick={() => setOpen(!open)}
      >
        {result === undefined ? <TarsMark pose="rolling" /> : <Icon name={toolIcon(call.name)} />}
        <span className="what">
          <span className="tool-step-name">{name}</span>{" "}
          <span className="tool-step-target">{toolTarget(call)}</span>
        </span>
        {result?.durationMs !== undefined ? (
          <span className="num tool-step-time">{seconds(result.durationMs)}</span>
        ) : result?.exit === undefined ? null : (
          <span className="num tool-step-time">結束碼 {result.exit}</span>
        )}
        {result?.status === "done" ? (
          <span className="tool-step-result ok">
            <Icon name="check" />
            <span className="sr-only">{label}</span>
          </span>
        ) : result === undefined ? (
          <span className="tool-step-result sr-only">{label}</span>
        ) : (
          <span className={`tool-step-result ${outcome?.tone ?? ""}`.trim()}>{label}</span>
        )}
        <Icon name={open ? "chevron" : "chevron-right"} />
      </button>
      {result?.autoBasis === undefined ? null : (
        <p className="detail tool-step-auto">
          <Icon name="shield" size={12} />
          <span>
            {result.autoAction === undefined ? "" : `本次動作：${result.autoAction} · `}
            {basisText(result.autoBasis)}
          </span>
        </p>
      )}
      {open ? (
        <div id={body}>
          <StepBody call={call} result={result} />
        </div>
      ) : null}
    </div>
  );
}

/** Where a running turn thought (M5-D7): a line of its own, nothing to open. */
function ThoughtLine() {
  return (
    <div className="proc thought">
      <Icon name="bulb" />
      <span className="what">思考</span>
    </div>
  );
}

/** A decision's one line (mobile-05); opened, the call it was for. */
function Record({ line, ctx }: { line: RecordLine; ctx: Ctx }) {
  const [open, setOpen] = useState(false);
  const body = useId();
  const cls = line.off ? "record off" : "record";
  const what = (
    <>
      <Icon name={line.icon} />
      <span className="what">{line.text}</span>
      {line.at === undefined ? null : <span className="num">{hhmm(line.at, ctx.timeZone)}</span>}
    </>
  );
  if (line.call === undefined) return <div className={cls}>{what}</div>;
  return (
    <div className="record-wrap">
      <button
        type="button"
        className={cls}
        aria-expanded={open}
        {...(open ? { "aria-controls": body } : {})}
        onClick={() => setOpen(!open)}
      >
        {what}
        <Icon name={open ? "chevron" : "chevron-right"} />
      </button>
      {open ? (
        <div id={body}>
          <StepBody call={line.call} result={ctx.results.get(line.call.callId)} />
        </div>
      ) : null}
    </div>
  );
}

/** The owner's message, cut to three lines with 顯示更多 when it is longer. */
function UserMessage({ item }: { item: Extract<WireItem, { kind: "user" }> }) {
  const text = useRef<HTMLParagraphElement>(null);
  const [long, setLong] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const el = text.current;
    if (el === null || open) return;
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 1);
    measure();
    // The width changes the line count: a turned phone, a wider window.
    if (typeof ResizeObserver === "undefined") return;
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    return () => seen.disconnect();
  }, [item.text, open]);
  return (
    <div className={open ? "me" : "me clamp"}>
      <p ref={text} className="msg-user">
        {shownUserText(item.text)}
        {cut(item.truncated)}
      </p>
      {long && !open ? (
        <button type="button" className="more" aria-expanded={false} onClick={() => setOpen(true)}>
          顯示更多 <Icon name="chevron" />
        </button>
      ) : null}
    </div>
  );
}

/**
 * A reply with something to read: a step that only called tools writes no text, and copy and
 * fork under it would act on nothing the owner saw.
 */
const readable = (item: Extract<WireItem, { kind: "assistant" }>) =>
  item.text.trim() !== "" || item.truncated || item.state in ASSISTANT_STATE;

/** A reply, and under it its copy, its fork (D8) and its time (D7). */
function Reply({
  item,
  reply,
  usage,
  ctx,
}: {
  item: Extract<WireItem, { kind: "assistant" }>;
  reply: string;
  /** Its turn's usage, drawn above the buttons so it closes the turn's last reply. */
  usage: TurnUsage | undefined;
  ctx: Ctx;
}) {
  const { copied, copy } = useCopy();
  const fork = item.state === "complete" && item.entry !== undefined ? item.entry : undefined;
  const onFork = ctx.onFork;
  return (
    <>
      <div className="reply msg-assistant-text">
        <Markdown text={item.text} id={reply} />
        {item.truncated || item.state in ASSISTANT_STATE ? (
          <p className="t-dim">{`${cut(item.truncated)}${ASSISTANT_STATE[item.state] ?? ""}`}</p>
        ) : null}
      </div>
      {usage === undefined ? null : <Usage item={usage} />}
      <div className="acts">
        <button
          type="button"
          className="icon-btn"
          aria-label="複製回覆"
          onClick={() => copy(item.text)}
        >
          <Icon name={copied ? "check" : "copy"} />
        </button>
        {fork === undefined || onFork === undefined ? null : (
          <button
            type="button"
            className="icon-btn"
            aria-label="從此處分叉"
            data-fork-entry={fork}
            onClick={(e) => onFork(fork, e.currentTarget)}
          >
            <Icon name="fork" />
          </button>
        )}
        {item.at === undefined ? null : (
          <span className="t num">{hhmm(item.at, ctx.timeZone)}</span>
        )}
      </div>
    </>
  );
}

/** The last reply that can be forked from: where ContinueHints' 從回覆分叉 leads (D8). */
export function forkTarget(items: readonly WireItem[]): number | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (
      item?.kind === "assistant" &&
      item.state === "complete" &&
      item.entry !== undefined &&
      readable(item)
    )
      return item.entry;
  }
  return undefined;
}

/** 3.2k, 410: a token count as the usage line writes it. */
function tokens(v: number): string {
  if (v < 1000) return String(v);
  const [d, unit] = v < 1_000_000 ? [1000, "k"] : [1_000_000, "M"];
  return `${(v / d).toFixed(1).replace(/\.0$/, "")}${unit}`;
}

type UsageItem = Extract<WireItem, { kind: "usage" }>;

/** A turn's usage items added up: `steps` is how many model calls wrote them. */
type TurnUsage = Omit<UsageItem, "seq" | "kind"> & { steps: number };

/** A field an older local end does not send stays absent in the sum, never a made-up 0. */
const sumOf = (us: readonly UsageItem[], pick: (u: UsageItem) => number | undefined) =>
  us.some((u) => pick(u) !== undefined) ? us.reduce((a, u) => a + (pick(u) ?? 0), 0) : undefined;

function addUp(us: readonly UsageItem[]): TurnUsage {
  const last = us[us.length - 1] as UsageItem;
  const cacheReadTokens = sumOf(us, (u) => u.cacheReadTokens);
  const thinkingTokens = sumOf(us, (u) => u.thinkingTokens);
  return {
    turn: last.turn,
    inputTokens: us.reduce((a, u) => a + u.inputTokens, 0),
    outputTokens: us.reduce((a, u) => a + u.outputTokens, 0),
    costUsd: us.reduce((a, u) => a + u.costUsd, 0),
    // Exact only when the provider reported every step's cost.
    costSource: us.find((u) => u.costSource !== "provider")?.costSource ?? "provider",
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(thinkingTokens === undefined ? {} : { thinkingTokens }),
    ...(last.effort === undefined ? {} : { effort: last.effort }),
    steps: us.length,
  };
}

/**
 * The usage line (mobile-01), opening to the figures as A1 wrote them: inputTokens counts cache
 * reads too, so there they are taken out of 輸入 and said apart. Fields an older local end does
 * not send are left out, never shown as 0. Only a cost the provider reported is exact.
 */
function Usage({ item }: { item: TurnUsage }) {
  const [open, setOpen] = useState(false);
  const body = useId();
  const read = item.cacheReadTokens;
  const est = item.costSource === "provider" ? "" : " 估";
  return (
    <div className="usage-wrap">
      <button
        type="button"
        className="usage"
        aria-expanded={open}
        {...(open ? { "aria-controls": body } : {})}
        onClick={() => setOpen(!open)}
      >
        <Icon name="database" />
        <span className="num">
          {`in ${tokens(item.inputTokens)} · out ${tokens(item.outputTokens)} · $${item.costUsd.toFixed(3)}${est}`}
        </span>
        <Icon name={open ? "chevron" : "chevron-right"} />
      </button>
      {open ? (
        <div id={body} className="usage-detail msg-usage-line num">
          <span>輸入 {n(item.inputTokens - (read ?? 0))}</span>
          {read === undefined ? null : <span>快取讀 {n(read)}</span>}
          <span>
            輸出 {n(item.outputTokens)}
            {item.thinkingTokens === undefined ? "" : `（含思考 ${n(item.thinkingTokens)}）`}
          </span>
          {item.effort === undefined ? null : <span>推理：{effortName(item.effort)}</span>}
          {item.steps > 1 ? <span>模型呼叫 {item.steps} 次</span> : null}
          <span>
            {item.costUsd.toFixed(3)} USD{est}
          </span>
        </div>
      ) : null}
    </div>
  );
}

/**
 * A reply's id for its tables' order: its turn and how many replies that turn wrote before it,
 * which the streaming text (no seq: before = Infinity) and the item it becomes share. A turn's
 * items all follow its user item, so they are in one group.
 */
const replyId = (items: readonly WireItem[], turn: string, before = Infinity) =>
  `${turn}:${items.filter((x) => x.kind === "assistant" && x.turn === turn && x.seq < before).length}`;

/** Each turn's usage line, by the seq of the item it is drawn at. */
type Usages = ReadonlyMap<number, TurnUsage>;

/**
 * One usage line a turn: a line for each model call told the owner nothing, as it could not be
 * matched to the tool calls the timeline draws apart. It closes the turn's last reply, unless the turn
 * went on calling tools after it; then it is drawn where the turn's last usage came.
 */
function turnUsages(rest: readonly WireItem[]): Usages {
  const out = new Map<number, TurnUsage>();
  for (const turn of new Set(rest.map((i) => i.turn))) {
    const own = rest.filter((i) => i.turn === turn);
    const us = own.filter((i): i is UsageItem => i.kind === "usage");
    if (us.length === 0) continue;
    const at = own.findLast(
      (i) => i.kind === "tool_call" || (i.kind === "assistant" && readable(i)),
    );
    out.set(at?.kind === "assistant" ? at.seq : (us[us.length - 1] as UsageItem).seq, addUp(us));
  }
  return out;
}

/** A screen draws from tool.input once done; a form shows while its call runs too. */
const drawn = (call: { name: string; truncated: boolean }) =>
  LEGACY_DRAWN.includes(call.name) || (call.name === UI_SHOW && call.truncated);

const drawNow = (call: { name: string; truncated: boolean }, result: ToolResult | undefined) =>
  drawn(call) ? result?.status === "done" : result === undefined || result.status === "done";

/** One item where it came in the turn; tool calls are drawn as the timeline's steps instead. */
function One({
  item,
  rest,
  usages,
  ctx,
}: {
  item: WireItem;
  rest: readonly WireItem[];
  usages: Usages;
  ctx: Ctx;
}) {
  switch (item.kind) {
    case "user":
    case "tool_result":
      return null;
    case "assistant":
      return readable(item) ? (
        <Reply
          item={item}
          reply={replyId(rest, item.turn, item.seq)}
          usage={usages.get(item.seq)}
          ctx={ctx}
        />
      ) : null;
    case "tool_call": {
      const result = ctx.results.get(item.callId);
      if (!drawNow(item, result)) return null;
      const step = <ToolStep call={item} result={result} />;
      if (drawn(item))
        return <Screen call={item} input={drawnText(item, ctx.state.drawn)} step={step} />;
      if (item.name !== UI_SHOW) return null;
      return (
        <UiForm
          call={item}
          sent={ctx.forms.sent.has(item.callId)}
          hooks={ctx.forms.hooks}
          step={<ToolStep call={item} result={result} />}
        />
      );
    }
    case "usage": {
      const sum = usages.get(item.seq);
      return sum === undefined ? null : <Usage item={sum} />;
    }
    case "error":
      return (
        <ErrorCard
          code={item.code}
          provider={ctx.provider}
          {...(item.data === undefined ? {} : { data: item.data })}
        />
      );
    case "compaction":
      // One that says where its summary ends is drawn there, by Thread; an older local end's
      // where it came.
      return item.firstKeptSeq === undefined ? <Compaction item={item} merged={false} /> : null;
  }
}

/** The local end's clock, read every second while `on` (a running turn's length). */
function useTicking(on: boolean, localNow: () => number): number {
  const read = useRef(localNow);
  read.current = localNow;
  const [now, setNow] = useState(localNow);
  useEffect(() => {
    if (!on) return;
    setNow(read.current());
    const timer = setInterval(() => setNow(read.current()), 1000);
    return () => clearInterval(timer);
  }, [on]);
  return on ? now : localNow();
}

/** The turn row (D7): T, how the turn stands and how long it took; it opens the timeline. */
function TurnRow({
  status,
  waiting,
  time,
  localNow,
  open,
  controls,
  onToggle,
}: {
  status: TurnStatus;
  waiting: boolean;
  time: State["turnTimes"][string] | undefined;
  localNow: () => number;
  open: boolean;
  controls: string | undefined;
  onToggle: (() => void) | undefined;
}) {
  const now = useTicking(status === "started", localNow);
  const took = turnElapsed(status, time, now);
  const inner = (
    <>
      {/* TARS rolls while the turn runs, stands while it waits on an approval, is still once it ends. */}
      <TarsMark pose={status !== "started" ? "still" : waiting ? "standing" : "rolling"} />
      <span className="turn-text">
        {TURN_TEXT[status]}
        {took === undefined ? null : (
          <>
            {" · "}
            <span className="num">{duration(took)}</span>
          </>
        )}
      </span>
    </>
  );
  if (onToggle === undefined) return <div className="turn">{inner}</div>;
  return (
    <button
      type="button"
      className="turn"
      aria-expanded={open}
      {...(open && controls !== undefined ? { "aria-controls": controls } : {})}
      onClick={onToggle}
    >
      {inner}
      <Icon name={open ? "chevron-up" : "chevron"} />
    </button>
  );
}

/** Each message the owner sent starts a group; what the turn wrote follows it. */
function groups(items: readonly WireItem[]) {
  const out: { user?: Extract<WireItem, { kind: "user" }>; rest: WireItem[] }[] = [];
  for (const item of items) {
    if (item.kind === "user") out.push({ user: item, rest: [] });
    else if (out.length === 0) out.push({ rest: [item] });
    else out[out.length - 1]?.rest.push(item);
  }
  return out;
}

type Group = ReturnType<typeof groups>[number];

/** The turn a group is: its message's, or (a page cut before it) its first item's. */
const groupTurn = (g: Group) => g.user?.turn ?? g.rest.find((i) => i.kind !== "compaction")?.turn;

/**
 * A turn under the owner's message: its row and process line (one open state between them), the
 * timeline they open, then what it wrote, with a record where each decision was made.
 */
function TurnView({
  id,
  group,
  streaming,
  ctx,
}: {
  id: string | undefined;
  group: Group;
  streaming: ReactNode;
  ctx: Ctx;
}) {
  const [open, setOpen] = useState(false);
  const steps = useId();
  const { state } = ctx;
  const rest = group.rest;
  const own = id === undefined ? [] : rest.filter((i) => i.turn === id);
  const time = id === undefined ? undefined : state.turnTimes[id];
  const status = id === undefined ? undefined : turnStatus(id, own, time, state.turn);
  const live = status === "started";
  const calls = rest.filter((i): i is ToolCall => i.kind === "tool_call");
  // Not kept anywhere, and drawn only while the turn runs (M5-D7).
  const thoughts: readonly Thought[] = live ? state.thoughts.filter((t) => t.turn === id) : [];
  const wait = waitingText(calls, state.cards, state.questions, state.conv, live);
  const counted = countText(calls);
  const phase = state.turn?.turn === id ? state.turn?.phase : undefined;
  const proc =
    wait?.text ??
    (live
      ? `正在處理：${counted || (phase === undefined ? undefined : PHASE[phase]) || "回覆中…"}`
      : counted);
  const openable = calls.length > 0 || thoughts.length > 0;
  const toggle = openable ? () => setOpen(!open) : undefined;
  // Each thought sits after the step it followed (after: that item's seq, -1 before any).
  const timeline = [
    ...calls.map((c) => ({
      at: c.seq,
      node: <ToolStep key={c.seq} call={c} result={ctx.results.get(c.callId)} />,
    })),
    ...thoughts.map((t, k) => ({ at: t.after + 0.5, node: <ThoughtLine key={`t${k}`} /> })),
  ].sort((a, b) => a.at - b.at);
  const lines = (seq: number) =>
    ctx.records.get(seq)?.map((line) => <Record key={line.key} line={line} ctx={ctx} />);
  const unsure = status === "interrupted" ? uncertainCalls(rest) : [];
  const usages = turnUsages(rest);
  return (
    <>
      {status === undefined ? null : (
        <TurnRow
          status={status}
          // The local end says waiting_approval for a question too; the owner asked TARS to stand
          // for an approval only.
          waiting={phase === "waiting_approval" && wait?.kind !== "question"}
          time={time}
          localNow={ctx.localNow}
          open={open}
          controls={steps}
          onToggle={toggle}
        />
      )}
      {proc === "" ? null : (
        <ProcLine
          text={proc}
          icon={wait?.icon ?? "terminal"}
          done={status === "completed" && wait === undefined}
          live={live}
          open={open}
          controls={steps}
          onToggle={toggle}
        />
      )}
      {open && openable ? (
        <div className="steps" id={steps}>
          {timeline.map((e) => e.node)}
        </div>
      ) : null}
      {group.user === undefined ? null : lines(group.user.seq)}
      {rest.map((item) => (
        <Fragment key={item.seq}>
          <One item={item} rest={rest} usages={usages} ctx={ctx} />
          {lines(item.seq)}
        </Fragment>
      ))}
      {streaming}
      {unsure.map((u) => (
        <UncertainLine key={u.call.callId} u={u} timeZone={ctx.timeZone} />
      ))}
    </>
  );
}

/** The process line: what the turn did, counted; what it is doing; what it waits for. */
function ProcLine({
  text,
  icon,
  done,
  live,
  open,
  controls,
  onToggle,
}: {
  text: string;
  icon: Parameters<typeof Icon>[0]["name"];
  done: boolean;
  live: boolean;
  open: boolean;
  controls: string;
  onToggle: (() => void) | undefined;
}) {
  // A running turn's line is spoken as it changes: a step, a card waiting. Its time is not.
  const inner = (
    <>
      <Icon name={icon} />
      <span className="what" {...(live ? { "aria-live": "polite" as const } : {})}>
        {text}
      </span>
      {done ? <Icon name="check" className="t-ok" /> : null}
    </>
  );
  if (onToggle === undefined) return <div className="proc summary">{inner}</div>;
  return (
    <button
      type="button"
      className="proc summary"
      aria-expanded={open}
      {...(open ? { "aria-controls": controls } : {})}
      onClick={onToggle}
    >
      {inner}
      <Icon name={open ? "chevron-up" : "chevron-right"} />
    </button>
  );
}

function UncertainLine({ u, timeZone }: { u: Uncertain; timeZone: string | undefined }) {
  return (
    <div className="record uncertain">
      <Icon name="alert" />
      <span className="what">{`結果不明 · ${callName(u.call)}`}</span>
      {u.at === undefined ? null : <span className="num">{hhmm(u.at, timeZone)}</span>}
    </div>
  );
}

/**
 * The end of an interrupted or aborted last turn (D7.5): a call that may have written gets the
 * box for it, by its kind (any MCP call: no key to retry with); anything else gets Continue. Each
 * button only sends a message, so the words promise only what tars itself keeps.
 */
function Ending({
  unsure,
  onSend,
  blocked,
}: {
  unsure: readonly Uncertain[];
  onSend: (text: string) => void;
  blocked: string | undefined;
}) {
  if (unsure.length === 0)
    return (
      <div className="turn-continue">
        <button
          type="button"
          className="btn slim"
          onClick={() => onSend(CONTINUE_TEXT)}
          disabled={blocked !== undefined}
          title={blocked}
        >
          Continue
        </button>
      </div>
    );
  const kind = unsure.some((u) => u.mcp) ? UNCERTAIN.mcp : UNCERTAIN.script;
  return (
    <section className="uncertain-box" aria-label={kind.title}>
      <div className="uhead">
        <Icon name="alert" />
        <span>{kind.title}</span>
      </div>
      <p>{kind.body}</p>
      <div className="uacts">
        <button
          type="button"
          className="btn slim"
          onClick={() => onSend(kind.send)}
          disabled={blocked !== undefined}
          title={blocked}
        >
          {kind.action}
        </button>
        <button
          type="button"
          className="btn slim ghost"
          onClick={() => onSend(UNCERTAIN.skip.send)}
          disabled={blocked !== undefined}
          title={blocked}
        >
          {UNCERTAIN.skip.action}
        </button>
      </div>
    </section>
  );
}

type CompactionItem = Extract<WireItem, { kind: "compaction" }>;

/** The summary's headings (src/features/agent/compaction.ts SUMMARY_HEADINGS) in Chinese. */
const HEADINGS: Record<string, string> = {
  Goal: "目標",
  "Constraints & Preferences": "限制與偏好",
  Progress: "進度",
  "Key Decisions": "關鍵決定",
  "Scripts, Outputs & Facts": "腳本、輸出與事實",
  "Next Steps": "下一步",
  "Critical Context": "關鍵背景",
};
const SUBHEADINGS: Record<string, string> = {
  Done: "已完成",
  "In Progress": "進行中",
  Blocked: "受阻",
};

/**
 * The summary as its sections, each heading in Chinese and its body as Markdown (only ever
 * text). A summary without the headings (cut short) is shown whole as it is.
 */
function Summary({ text }: { text: string }) {
  const parts = text.split(/^## +(.+?)\s*$/m);
  if (parts.length < 3) return <Markdown text={text} />;
  const sections: ReactNode[] = [];
  if (parts[0]?.trim() !== "") sections.push(<Markdown key="pre" text={parts[0] as string} />);
  for (let i = 1; i < parts.length; i += 2) {
    const head = parts[i] as string;
    // Progress's subsections as bold labels and its checkboxes as plain items, as the prototype;
    // the prompt's "(none)" in the page's words.
    const body = (parts[i + 1] ?? "")
      .replace(/^### +(.+?)\s*$/gm, (_, sub: string) => `**${SUBHEADINGS[sub] ?? sub}**`)
      .replace(/^(\s*[-*+]\s+)\[[ xX]\]\s+/gm, "$1")
      .replace(/^(\s*[-*+]\s+)\(none\)\s*$/gm, "$1（無）");
    sections.push(
      <Fragment key={i}>
        <h2>{HEADINGS[head] ?? head}</h2>
        <Markdown text={body} />
      </Fragment>,
    );
  }
  return sections;
}

const by = (c: CompactionItem) =>
  c.trigger === undefined ? "" : c.trigger === "auto" ? "自動" : "手動";

/**
 * A compaction as the prototype's divider (13-07 to 13-11). The latest opens to its summary; an
 * earlier one was taken into the latest's summary and says so.
 */
function Compaction({ item, merged }: { item: CompactionItem; merged: boolean }) {
  const [open, setOpen] = useState(false);
  const when = item.at === undefined ? "" : `${clock(item.at)} `;
  if (merged)
    return (
      <Marker className="compaction-divider">
        <div className="compaction-trigger">
          <span className="compaction-trigger-left">
            <Icon name="layers" />
            <span>
              {when}
              {by(item)}壓縮{item.count === undefined ? "" : `（早期 ${n(item.count)} 則）`}
            </span>
          </span>
          <span className="tag">已併入後面的摘要</span>
        </div>
      </Marker>
    );
  const figures =
    item.count !== undefined && item.beforeTokens !== undefined && item.keptTokens !== undefined
      ? `已壓縮早期 ${n(item.count)} 則訊息（原 ${n(item.beforeTokens)} tokens · 保留近期 ${n(item.keptTokens)} tokens）`
      : "這之前的內容已壓縮成摘要";
  const tag = `${when}${by(item)}`.trim();
  return (
    <Marker className="compaction-divider">
      <button
        className="compaction-trigger"
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span className="compaction-trigger-left">
          <Icon name="layers" />
          <span>{figures}</span>
          {tag === "" ? null : <span className="tag">{tag}</span>}
        </span>
        <span className="tag">{open ? "收合摘要" : "展開摘要"}</span>
      </button>
      {open ? (
        <div className="compaction-body">
          <div className="compaction-meta">
            {item.costUsd === undefined
              ? ""
              : `本次摘要花費 ${item.costUsd.toFixed(3)} USD（估）· `}
            {item.count === undefined
              ? "原始紀錄仍完整保存於本機資料庫。"
              : `原始 ${n(item.count)} 則紀錄仍完整保存於本機資料庫。`}
          </div>
          <Summary text={item.text} />
          {item.truncated ? <p>{cut(true)}</p> : null}
        </div>
      ) : null}
    </Marker>
  );
}

/**
 * The card a turn that ended badly gets under the thread when no error item of its own carries
 * one: one that did not start, or ended without the item the local end writes for a failure.
 */
function endCard(turn: State["turn"], items: readonly WireItem[]): string | undefined {
  if (turn === undefined) return undefined;
  const failed = turn.state === "failed" || turn.state === "interrupted";
  if (turn.state !== "rejected" && !failed) return undefined;
  if (failed && items.some((i) => i.kind === "error" && i.turn === turn.turn)) return undefined;
  return (
    turn.reason ??
    (turn.state === "interrupted" ? "interrupted" : turn.state === "failed" ? "turn_failed" : "")
  );
}

/** A compaction running: its line, spoken as it starts (the turn row says a turn's). */
function CompactingLine() {
  return (
    <MessageScrollerItem className="turn-status" role="status">
      <div className="proc">
        <TarsMark pose="rolling" />
        <span className="what">壓縮中…</span>
      </div>
    </MessageScrollerItem>
  );
}

/**
 * Where the compactions are drawn: before the group the latest one's first kept item is in, so
 * what it summarized is above it (all.length: after every group). Earlier ones were taken into
 * its summary and are drawn with it, as the prototype (13-09). The groups above are what the
 * model no longer sees, drawn faded (13-10).
 */
function placed(all: readonly Group[], items: readonly WireItem[]) {
  const compactions = items.filter(
    (i): i is CompactionItem => i.kind === "compaction" && i.firstKeptSeq !== undefined,
  );
  const latest = compactions.at(-1);
  if (latest === undefined) return { compactions, latest, faded: 0 };
  const last = (g: Group) =>
    Math.max(
      g.user?.seq ?? -Infinity,
      ...g.rest.filter((i) => i.kind !== "compaction").map((i) => i.seq),
    );
  const found = all.findIndex((g) => last(g) >= (latest.firstKeptSeq as number));
  return { compactions, latest, faded: found === -1 ? all.length : found };
}

/**
 * Each group's row id, for its key and the scroller's. A page of older items is cut by count, not
 * at a group's start, so the first group can lack its message and gain it on the next page; a new
 * id there would draw the row anew, and the scroller keeps the place only while the row that was
 * first stays. So a group keeps the id any of its items had: new groups take the seq of their
 * first item. `ids` maps item seqs to row ids, for one conversation.
 */
function rowIds(all: readonly Group[], ids: Map<number, string>): string[] {
  const used = new Set<string>();
  return all.map((g, i) => {
    const seqs = [...(g.user === undefined ? [] : [g.user.seq]), ...g.rest.map((r) => r.seq)];
    const had = seqs.map((q) => ids.get(q)).find((id) => id !== undefined && !used.has(id));
    const id = had ?? `g${seqs[0] ?? `-${i}`}`;
    used.add(id);
    for (const q of seqs) ids.set(q, id);
    return id;
  });
}

/**
 * The line over a compacted conversation's first rows, which the model no longer sees. Above the
 * rows with Older, not a row: older ones come in before the first row, and the scroller keeps its
 * place only while the row that was first stays (a line there was drawn anew with the group it
 * opened, and the place jumped by the whole page).
 */
export function HiddenLine({ items }: { items: readonly WireItem[] }) {
  const all = groups(items);
  return all.length > 0 && placed(all, items).faded > 0 ? (
    <div className="compacted-notice-line">模型已看不到以下的原文，只看得到摘要</div>
  ) : null;
}

/** Above the rows, so older ones come in before the first row (the scroller keeps its place). */
export function Older({ onOlder }: { onOlder: () => void }) {
  return (
    <div className="older-row">
      <button className="older" type="button" onClick={onOlder}>
        載入更早的訊息
      </button>
    </div>
  );
}

export interface ThreadProps {
  state: State;
  /**
   * The new conversation's model label; "" when the local end lists none; absent from a local
   * end older than models.list.
   */
  model?: string;
  /** No conversation was opened or started yet: the page says it is connected. */
  welcome?: boolean;
  /** Opens the effort control; absent when the page offers none. */
  onEffort?: () => void;
  /** What a form in the thread can do; absent where forms cannot be sent. */
  forms?: FormHooks;
  /**
   * The local end's clock now (status.now counted on, M5-D7), for a running turn's length; the
   * browser's when absent.
   */
  localNow?: () => number;
  /** Opens the fork menu (D8) for the reply at this Pi entry, by its button; absent: no fork. */
  onFork?: (entry: number, anchor: HTMLElement) => void;
  /** Sends a message as typed (turn.submit): Continue and the uncertain box's buttons. */
  onSend?: (text: string) => void;
  /** Why a message cannot go now: those buttons are off and say why. */
  sendBlocked?: string;
}

export function Thread(props: ThreadProps) {
  const { items, running, turn, notices, conv } = props.state;
  const sorts = useRef(new Map<string, Sort>()).current;
  const known = useRef<{ conv: string | undefined; ids: Map<number, string> }>({
    conv,
    ids: new Map(),
  });
  if (known.current.conv !== conv) known.current = { conv, ids: new Map() };
  if (conv === undefined && items.length === 0)
    return (
      <MessageScrollerItem className="empty-state">
        <TarsMark pose="standing" />
        {props.welcome === true ? (
          <>
            <h2>已連線至本機 TARS</h2>
            <p>
              可進行日常對話，或透過白名單查詢與執行已入庫的安全腳本。輸入 / 可查看指令與可用
              skills。
            </p>
          </>
        ) : (
          <>
            <h2>新對話</h2>
            <p>
              {props.model === ""
                ? "還沒有可用的模型。請先在本機終端更新模型清單。"
                : `${props.model === undefined ? "模型用本機端設定的預設。" : `目前用 ${props.model}。要換模型或推理強度，在輸入框左下角選。`}送出第一則訊息後，模型就綁在這個對話上。`}
            </p>
          </>
        )}
      </MessageScrollerItem>
    );
  const all = groups(items);
  const ids = rowIds(all, known.current.ids);
  const here = props.state.convs.find((c) => c.id === conv);
  const ctx: Ctx = {
    results: new Map(
      items.filter((i): i is ToolResult => i.kind === "tool_result").map((i) => [i.callId, i]),
    ),
    records: recordsBySeq(items, props.state.cards, props.state.questions, conv),
    state: props.state,
    timeZone: props.state.status?.timeZone,
    localNow: props.localNow ?? Date.now,
    provider: here?.provider,
    // A message a form sent names it: that form is drawn as sent, after a reload too.
    forms: {
      hooks: props.forms,
      sent: new Set(
        items.flatMap((i) => (i.kind === "user" && i.uiCall !== undefined ? [i.uiCall] : [])),
      ),
    },
    onFork: props.onFork,
  };
  const { compactions, latest, faded } = placed(all, items);
  const dividers = compactions.map((c) => (
    <MessageScrollerItem key={`c${c.seq}`} messageId={`c${c.seq}`}>
      <Compaction item={c} merged={c !== latest} />
    </MessageScrollerItem>
  ));
  const streaming =
    running === undefined ? undefined : (
      <div className="reply msg-assistant-text streaming">
        <Markdown text={running.text} id={replyId(items, running.turn)} />
      </div>
    );
  // The last turn, ended interrupted or aborted with nothing running since: its ending.
  const lastGroup = all.at(-1);
  const lastId = lastGroup === undefined ? undefined : groupTurn(lastGroup);
  const lastStatus =
    lastId === undefined
      ? turn?.turn === undefined
        ? turn?.state
        : undefined
      : turnStatus(
          lastId,
          (lastGroup?.rest ?? []).filter((i) => i.turn === lastId),
          props.state.turnTimes[lastId],
          turn,
        );
  const idle =
    turn?.state !== "started" && props.state.submitting === undefined && running === undefined;
  const ending =
    props.onSend !== undefined &&
    idle &&
    (lastStatus === "interrupted" || lastStatus === "aborted") ? (
      <Ending
        unsure={lastStatus === "interrupted" ? uncertainCalls(lastGroup?.rest ?? []) : []}
        onSend={props.onSend}
        blocked={props.sendBlocked}
      />
    ) : null;
  // While a compaction runs its line stands for the turn's end, as before the redesign.
  const card = props.state.compacting === true ? undefined : endCard(turn, items);
  return (
    <TableSorts.Provider value={sorts}>
      {all.map((g, i) => {
        const id = ids[i] as string;
        const last = i === all.length - 1;
        return (
          <Fragment key={id}>
            {latest !== undefined && i === faded ? dividers : null}
            <MessageScrollerItem
              messageId={id}
              className={i < faded ? "msg-group compacted-old" : "msg-group"}
            >
              {g.user === undefined ? null : <UserMessage item={g.user} />}
              <TurnView id={groupTurn(g)} group={g} streaming={last ? streaming : null} ctx={ctx} />
              {last && card === undefined ? ending : null}
            </MessageScrollerItem>
          </Fragment>
        );
      })}
      {latest !== undefined && faded === all.length ? dividers : null}
      {all.length === 0 && streaming !== undefined ? (
        <MessageScrollerItem messageId="streaming">{streaming}</MessageScrollerItem>
      ) : null}
      {props.state.compacting === true ? <CompactingLine /> : null}
      {card === undefined ? null : (
        <MessageScrollerItem className="turn-end">
          <ErrorCard
            code={card}
            provider={ctx.provider}
            {...(turn?.data === undefined ? {} : { data: turn.data })}
          />
          {ending}
        </MessageScrollerItem>
      )}
      {props.state.compactEnd === undefined ? null : (
        <MessageScrollerItem>
          <CompactEndCard end={props.state.compactEnd} provider={ctx.provider} />
        </MessageScrollerItem>
      )}
      {notices.map((n, i) => (
        <MessageScrollerItem key={i}>
          <NoticeCard
            notice={n}
            context={{ provider: ctx.provider, effort: here?.effort }}
            {...(props.onEffort === undefined ? {} : { onEffort: props.onEffort })}
          />
        </MessageScrollerItem>
      ))}
    </TableSorts.Provider>
  );
}
