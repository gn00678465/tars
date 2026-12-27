import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useAnnounce } from "./components/announce.ts";
import { ArchiveToast } from "./components/ArchiveToast.tsx";
import { useArrivals } from "./arrivals.ts";
import { Composer } from "./components/Composer.tsx";
import { type DraftEvent, holdsReachable } from "./voice/drafts.ts";
import { PullIndicator } from "./components/PullIndicator.tsx";
import { ContextHint, ContinueHints } from "./components/ContinueHints.tsx";
import { ContextRing, ContextSheet } from "./components/ContextSheet.tsx";
import { COMPACT_FOCUS_CHARS, type QuestionAnswer } from "@tars/protocol";
import { ForkBanner, type ForkFrom, type ModelRef } from "./components/ModelSheet.tsx";
import { Sidebar, type Waiting } from "./components/ConversationList.tsx";
import { Dock, dockItems, type DockLayout } from "./components/Dock.tsx";
import { OfflineBanner } from "./components/OfflineBanner.tsx";
import { reach, StatusSheet, TopBar } from "./components/StatusBar.tsx";
import { timeText } from "./components/time.ts";
import {
  clampEffort,
  type EffortControl,
  type ModeControl,
  effortName,
  effortNote,
  effortShort,
  modelName,
  RunSetup,
  useMenus,
} from "./components/RunSetup.tsx";
import { forkTarget, HiddenLine, Older, Thread } from "./components/Thread.tsx";
import { SourceOverlay } from "./components/wiki/SourceOverlay.tsx";
import { WikiSideList } from "./components/wiki/WikiSidebar.tsx";
import { WikiWorkspace } from "./components/wiki/WikiWorkspace.tsx";
import type { Builtin } from "./components/slash.ts";
import type { Socket } from "./socket.ts";
import {
  composerBlocked,
  composerShown,
  initial,
  type State,
  localNow,
  NACK_TEXT,
  screenOf,
  voiceAt,
  waitingApprovals,
  runBusy,
} from "./state.ts";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
} from "./components/ui/message-scroller.tsx";
import { reducedMotion, usePullToRefresh } from "./usePullToRefresh.ts";
import { keep, readKept } from "./kept.ts";
import { entryNow, useWikiHistory } from "./wiki/history.ts";
import { useWikiRequests } from "./wiki/requests.ts";
import { categoryOf, wikiReduce, type WikiEvent } from "./wiki/state.ts";
import { usePluginRequests } from "./plugin/requests.ts";
import { useScriptsRequests } from "./scripts/requests.ts";
import type { ScriptsEvent } from "./scripts/state.ts";
import { useDrawnRequests } from "./drawn/requests.ts";
import type { DrawnEvent } from "./drawn/state.ts";
import { PLUGIN_KIT } from "./plugin/kit.ts";
import { pluginReduce, type McpCallback, type PluginEvent } from "./plugin/state.ts";
import { type HaloHandle, ShockwaveHalo } from "./halo/Halo.tsx";
import { useEffectSettings } from "./settings/effects.ts";
import type { SettingsRoute } from "./settings/route.ts";
import { asProvider } from "./byok/providers.ts";
import { useByok } from "./byok/useByok.ts";

/**
 * How long after the press the microphone is asked for (the AuraChat prototype's value): on iOS
 * Safari, opening the microphone stalls the page, so it waits until the halo has swept past.
 */
export const MIC_AFTER_HALO_MS = 560;

/** The Plugin page and everything on it come only when it is opened (M4 D10). */
const PluginPage = lazy(() => import("./components/plugin/PluginPage.tsx"));
const PluginsPage = lazy(() => import("./components/plugin/PluginsPage.tsx"));
const ScriptsPage = lazy(() => import("./components/scripts/ScriptsPage.tsx"));
const SettingsPage = lazy(() => import("./components/settings/SettingsPage.tsx"));
const assignLocation = (url: string) => window.location.assign(url);

/** Within this much of the end counts as at the bottom (rounding, a last line half shown). */
const BOTTOM_PX = 24;

/**
 * In the scroller: a conversation opened or started, and a message the owner sent, go to the end
 * and follow it again, wherever the owner had scrolled to. So does 捲到最新訊息 (`pressed`),
 * smoothly: run here, after following is on again, the scroller keeps to the end while the reply
 * grows under the smooth scroll; the button's own scroll ran with following still off.
 */
interface ChatSpot {
  readonly conv: string | undefined;
  readonly top: number;
  readonly freeAt: { conv: string | undefined; sent: number } | null;
}

function ToEnd(p: { conv: string | undefined; sent: number; pressed: number }) {
  const { scrollToEnd } = useMessageScroller();
  useLayoutEffect(() => {
    scrollToEnd();
  }, [p.conv, p.sent, scrollToEnd]);
  useLayoutEffect(() => {
    if (p.pressed > 0) scrollToEnd({ behavior: reducedMotion() ? "auto" : "smooth" });
  }, [p.pressed, scrollToEnd]);
  return null;
}

/**
 * 往返延遲 is measured all the time, for the top bar: on connecting, every PING_MS, and again when
 * the status sheet opens or closes. Not more often: each status.get makes the local end read its
 * files and keyring.
 */
const PING_MS = 30_000;
/** How long 已封存 · 復原 stays: longer than a toast, so a thumb on a phone is not too late. */
const ARCHIVE_TOAST_MS = 8_000;

/**
 * How long after one card's decision another card's is held back: past the longest double click
 * Windows allows (about 900 ms), and too soon to have read the other card.
 */
const OTHER_CARD_MS = 1_000;

export function App({
  socket,
  now,
  mcpCallback,
  assign = assignLocation,
  micDelayMs = MIC_AFTER_HALO_MS,
}: {
  socket: Socket;
  now: () => number;
  /** An authorization response this page was opened with (mcp-callback.ts). */
  mcpCallback?: McpCallback;
  /** Sends the browser to an authorization server; tests watch it. */
  assign?: (url: string) => void;
  /** 0 where a test answers the microphone on the press itself. */
  micDelayMs?: number;
}) {
  // A reload comes back where the tab was (kept.ts): the conversation is opened after the hello,
  // the knowledge base once the local end says it has one.
  const [state, arrivals] = useArrivals((): State => {
    const s = initial;
    const kept = readKept();
    // A reload in the middle of going back: the browser is on an entry the storage had not caught
    // up with. The browser's place wins, so the next back goes on from it.
    const e = entryNow();
    const wiki =
      kept.wiki !== undefined && e !== undefined
        ? {
            ...kept.wiki,
            selected: e.path,
            ...(kept.wiki.category === "all" ? {} : { category: categoryOf(e.path) }),
          }
        : kept.wiki;
    return {
      ...s,
      ...(kept.conv === undefined ? {} : { conv: kept.conv }),
      ...(wiki === undefined ? {} : { wiki: { ...s.wiki, ...wiki } }),
      ...(mcpCallback === undefined
        ? {}
        : { plugin: pluginReduce(s.plugin, { type: "callback", callback: mcpCallback }) }),
    };
  });
  const [tick, setTick] = useState(now);

  const { dispatch } = arrivals;

  const waitingIds = useRef<readonly string[]>([]);
  useEffect(() => {
    waitingIds.current = waitingApprovals(state);
  }, [state]);

  useEffect(() => {
    socket.listener = dispatch;
    socket.pending = () => waitingIds.current;
    socket.start();
    return () => socket.stop();
  }, [socket, dispatch]);

  // The countdown on approval cards.
  useEffect(() => {
    const t = setInterval(() => setTick(now()), 1000);
    return () => clearInterval(t);
  }, [now]);

  /** conv.open, remembering its id: a refusal for an archived conversation is told apart by it. */
  const openSent = (c: string) => {
    const id = socket.send("conv.open", {}, c);
    dispatch({ type: "open_sent", conv: c, ...(id === undefined ? {} : { id }) });
  };

  // After every hello (a reload, a reconnect, another epoch): the list and the open conversation.
  const { connection, conv } = state;
  useEffect(() => {
    if (connection !== "open") return;
    socket.send("conv.list");
    if (conv !== undefined) openSent(conv);
    // conv is read, not watched: opening another conversation asks for it itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection, socket]);

  // A new conversation followed from an ack: its start and first items were missed.
  const { load } = state;
  useEffect(() => {
    if (load !== undefined) openSent(load);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, socket]);

  // A turn that ended may have made or renamed a conversation.
  const ended = state.turn !== undefined && state.turn.state !== "started";
  useEffect(() => {
    if (ended) socket.send("conv.list");
  }, [ended, socket]);

  // The sidebar: a column that folds on desktop, a drawer below 1024px (ui_spec 5.1).
  const compact = useMedia(COMPACT);
  const phone = useMedia(PHONE);
  const [collapsed, setCollapsed] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [sheet, setSheet] = useState(false);
  // In App's state, not React's: leaving for it ends voice when it happens, as the scripts page.
  const { settings } = state;
  const toSettings = (to: SettingsRoute | undefined) => dispatch({ type: "settings", to });
  const halo = useRef<HaloHandle>(null);
  const [effectSettings] = useEffectSettings();
  // What the desktop's context and model sheets drop from.
  const ring = useRef<HTMLButtonElement>(null);
  /** The last decision sent, or press held back: which card was decided, and when on `now`. */
  const lastDecided = useRef<{ approvalId: string; at: number }>(undefined);
  /** A card the dock changed to (an arrow, or the one shown went), and when it was shown. */
  const shownBy = useRef<{ approvalId: string; at: number }>(undefined);
  /** What the dock shows, for decide: whether it pages, and which card. */
  const dock = useRef<DockLayout>({ paged: false, order: [] });
  /** The context sheet, with what to keep already typed after /compact when it was too long. */
  const [contextSheet, setContextSheet] = useState<{ focus: string } | undefined>(undefined);
  const live = state.connection === "open";
  useEffect(() => {
    if (!live) return;
    const ping = () => {
      const id = socket.send("status.get");
      if (id !== undefined) dispatch({ type: "pinged", id, at: now() });
    };
    ping();
    const t = setInterval(ping, PING_MS);
    return () => clearInterval(t);
  }, [sheet, live, socket, now]);
  // Each time the local end is reached: one that answers lists its models, and only then does
  // the page offer them. An older one answers bad_message, which no request waits on.
  useEffect(() => {
    if (live) socket.send("models.get");
  }, [live, socket]);
  // The knowledge base, read only; shown once the local end answers for it (scene 15).
  const wikiBack = useWikiHistory({
    // The view, not wikiOn: after a reload the view is the knowledge base before wiki.status
    // answers, and its entries are kept meanwhile. A local end without one sets it to chat.
    active: phone && state.wiki.view === "wiki",
    selected: state.wiki.selected,
    select: (path) => dispatch({ type: "wiki", e: { type: "select", path } }),
    toPage: () => setDrawer(false),
    toList: () => setDrawer(true),
    toResults: () =>
      document.querySelector(".dual-track-grid")?.scrollIntoView?.({ block: "start" }),
  });
  /**
   * The conversation's place when the knowledge base took its scroller (both live in
   * thread-scroll): read before the event that opens the knowledge base is dispatched, while the
   * rows are still there. Memory only; a reload does not keep it.
   */
  const chatSpot = useRef<ChatSpot | null>(null);
  const spotNow = useRef<() => ChatSpot | null>(() => null);
  const toWiki = useCallback((e: WikiEvent) => {
    const before = wikiNow.current;
    if (before.available && before.view !== "wiki" && wikiReduce(before, e).view === "wiki")
      chatSpot.current = spotNow.current();
    // Pushed before the page changes: the entry keeps the one it came from.
    if (e.type === "select" && e.from !== undefined) wikiBack.push(e.path, e.from);
    dispatch({ type: "wiki", e });
  }, []);
  const reachable = live && state.relay.online;
  useWikiRequests(socket, state.wiki, toWiki, reachable);
  const toPlugin = useCallback((e: PluginEvent) => dispatch({ type: "plugin", e }), []);
  const askPlugin = usePluginRequests(
    socket,
    state.plugin,
    toPlugin,
    reachable,
    settings === "home",
    assign,
  );
  const toScripts = useCallback((e: ScriptsEvent) => dispatch({ type: "scripts", e }), []);
  const [mcpAdding, setMcpAdding] = useState(false);
  const byokOn = state.status?.byok === true;
  const byok = useByok({
    socket,
    take: arrivals.take,
    isLive: () => voiceAt(arrivals.get()).live,
    live: reachable && byokOn,
    wanted: settings === "home" || asProvider(settings) !== undefined,
  });
  const decideScript = useScriptsRequests(socket, state.scripts, toScripts, reachable);
  const toDrawn = useCallback((e: DrawnEvent) => dispatch({ type: "drawn", e }), []);
  useDrawnRequests(socket, state.conv, state.items, state.drawn, toDrawn, reachable);
  const { wiki } = state;
  const wikiNow = useRef(wiki);
  wikiNow.current = wiki;
  const wikiOn = wiki.available && wiki.view === "wiki";
  useEffect(() => keep(state.conv, wiki), [state.conv, wiki]);
  // 今天 and 昨天 for the list and the knowledge base: a wall clock, not `now`, which is monotonic.
  const today = localNow(state, tick) ?? Date.now();
  /**
   * The next message's model, and the reply it forks: for the new conversation the page is on.
   * Opening any conversation forgets it.
   */
  const [next, setNext] = useState<{ model: ModelRef; fork?: ForkFrom } | undefined>(undefined);
  /** The new conversation's full access, confirmed before its first message (M5-D2). */
  const [nextFull, setNextFull] = useState(false);
  /** The model menu a reply's fork button opened, and that button. */
  const [forking, setForking] = useState<{ entry: number; at: HTMLElement } | undefined>(undefined);
  const forkAt = useRef<HTMLElement | null>(null);
  // The level picked for the next message here, kept until another conversation opens; the
  // menu; and the note that it applies from the next message, a new one each pick.
  const [effortPick, setEffortPick] = useState<string | undefined>(undefined);
  const [modelOpen, setModelOpen] = useState(false);
  const [effortOpen, setEffortOpen] = useState(false);
  const menus = useMenus();
  const [modeOpen, setModeOpen] = useState(false);
  // The archive toast goes by itself; each one has its own seq, so an old timer leaves a new one.
  const archiveNote = state.archiveNote;
  useEffect(() => {
    if (archiveNote === undefined) return;
    const hide = setTimeout(
      () => dispatch({ type: "archive_toast_done", seq: archiveNote.seq }),
      ARCHIVE_TOAST_MS,
    );
    return () => clearTimeout(hide);
  }, [archiveNote]);
  // An archive was answered, here or elsewhere: the list is asked for again (the local end also
  // sends it), since what the page has may be one conversation short or long.
  useEffect(() => {
    if (state.archiveNote !== undefined) socket.send("conv.list");
  }, [state.archiveNote, socket]);
  // The page was taken out of a conversation that was archived: it starts a new one, forgetting
  // the model and the level picked for the old one. A conversation opened in the same update is
  // on screen by now, and its thread keeps the focus (V7).
  const { left } = state;
  const onNew = state.conv === undefined;
  useEffect(() => {
    if (left === undefined) return;
    setNext(undefined);
    setNextFull(false);
    setEffortPick(undefined);
    setEffortOpen(false);
    setModelOpen(false);
    setDrawer(false);
    if (onNew) setStarted((n) => n + 1);
    // Only a new `left` acts: where the page is now is read, not watched.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [left]);
  // A message to an archived conversation was refused: the list is asked for again.
  useEffect(() => {
    if (state.error === NACK_TEXT.conv_archived) socket.send("conv.list");
  }, [state.error, socket]);
  /** The reconnection the owner closed; a later one shows again. */
  const [seenReconnect, setSeenReconnect] = useState<number | undefined>(undefined);

  // A conversation opened from the list: the page goes to its thread.
  const thread = useRef<HTMLDivElement>(null);
  const [sent, setSent] = useState(0);
  // Where the owner scrolled up off the end, by any means (a wheel, the scrollbar, find in page, a
  // tap on the status bar): what comes is not followed there. The scroller lets go only on a wheel,
  // a touch or a key, and ignores scrolls for 180 ms after each of its own, which a stream keeps
  // open. Another conversation or a message sent follows again.
  const [freeAt, setFreeAt] = useState<{ conv: string | undefined; sent: number } | null>(null);
  const lastTop = useRef(0);
  const [pressed, setPressed] = useState(0);
  const follow =
    !wikiOn && !(freeAt !== null && freeAt.conv === state.conv && freeAt.sent === sent);
  spotNow.current = () =>
    thread.current === null ? null : { conv: state.conv, top: thread.current.scrollTop, freeAt };
  // Back from the knowledge base to the conversation it left: its place and whether it followed,
  // once its rows are drawn again; a frame later too, for rows whose height comes then.
  const wasWiki = useRef(wikiOn);
  useLayoutEffect(() => {
    const left = wasWiki.current && !wikiOn;
    wasWiki.current = wikiOn;
    if (!left) return;
    const spot = chatSpot.current;
    chatSpot.current = null;
    if (spot === null || spot.conv !== state.conv) return;
    const place = () => {
      if (thread.current === null) return;
      thread.current.scrollTop = spot.top;
      lastTop.current = spot.top;
    };
    place();
    setFreeAt(spot.freeAt);
    const frame = requestAnimationFrame(place);
    return () => cancelAnimationFrame(frame);
  }, [wikiOn, state.conv]);
  const screen = screenOf(state);
  const draftHeld = useRef(false);
  draftHeld.current = holdsReachable(
    state.drafts,
    screen.slot,
    state.listed === true ? state.convs.map((c) => c.id) : undefined,
  );
  const voicing = useRef(false);
  const onVoicing = useCallback((v: boolean) => {
    voicing.current = v;
  }, []);
  const editDraft = useCallback((e: DraftEvent) => dispatch({ type: "draft", e }), []);
  const workspace = useRef<HTMLDivElement>(null);
  const pull = usePullToRefresh(thread, {
    page: workspace,
    draft: () => draftHeld.current || voicing.current,
  });
  const [opened, setOpened] = useState(0);
  useEffect(() => {
    if (opened > 0) thread.current?.focus();
  }, [opened]);

  // How many times a new conversation was started: until then the empty page greets; each one
  // gives the composer the focus (7-19).
  const [started, setStarted] = useState(0);
  const open = (c: string | undefined) => {
    setNext(undefined);
    setNextFull(false);
    setForking(undefined);
    setEffortPick(undefined);
    setEffortOpen(false);
    setModelOpen(false);
    dispatch({ type: "open_conv", conv: c });
    setDrawer(false);
    if (c === undefined) return setStarted((n) => n + 1);
    openSent(c);
    setOpened((n) => n + 1);
  };
  // Only a local end that sent conv.context takes conv.compact.
  const canCompact = state.context !== undefined && state.conv !== undefined;
  const compactBlocked = composerBlocked(state) ?? runBusy(state);
  const compactNow = (focus: string | undefined) => {
    setContextSheet(undefined);
    const id = socket.send("conv.compact", focus === undefined ? {} : { focus }, state.conv);
    dispatch({ type: "compact_sent", ...(id === undefined ? {} : { id }) });
  };
  // Only a local end that says archive takes conv.archive; a conversation waiting on an approval
  // or the one running now cannot be archived, and the action says so.
  const archiveWhy = (id: string) =>
    waitingOn[id] === "approval"
      ? "有待核准項目，不能封存"
      : id === state.conv && (running || runBusy(state) !== undefined)
        ? "回合進行中，不能封存"
        : undefined;
  const archive = (conv: string, undo: boolean) => {
    const id = socket.send("conv.archive", { archived: !undo }, conv);
    dispatch({ type: "archive_sent", conv, undo, ...(id === undefined ? {} : { id }) });
  };
  const decide = (
    card: (typeof state.cards)[number],
    decision: "approved" | "denied",
    scope?: "conversation",
  ) => {
    // A decision sent moves the focus on: a second click, a second Enter or a held one would
    // decide a card not yet read (p4_review.md 5, 6; double_decide_review.md 4). So another
    // card's decision is sent only once the presses have stopped for OTHER_CARD_MS: one held back
    // is not sent, changes no card, and starts the wait again. The same card's goes at once: a
    // decision refused may go again.
    const at = now();
    const { approvalId } = card.approval;
    // Behind the pager only the card shown is in the page; a press for another one (a script's
    // click) is not sent. The second line: the time window below stays.
    const d = dock.current;
    if (d.paged && d.order.includes(approvalId) && d.shown !== approvalId) return;
    // A card put in the place of one that went, or changed to by the pager, was not read yet:
    // it is held as another card's decision is, the wait starting again on each press.
    const put = shownBy.current;
    if (put?.approvalId === approvalId && at - put.at < OTHER_CARD_MS) {
      shownBy.current = { ...put, at };
      return;
    }
    const last = lastDecided.current;
    if (last !== undefined && last.approvalId !== approvalId && at - last.at < OTHER_CARD_MS) {
      lastDecided.current = { ...last, at };
      return;
    }
    const id = socket.send("approval.decide", {
      approvalId,
      decision,
      hash: card.approval.hash,
      ...(scope === undefined ? {} : { scope }),
    });
    if (id !== undefined) lastDecided.current = { approvalId, at };
    dispatch(
      id === undefined
        ? { type: "decide_failed", approvalId }
        : { type: "deciding", approvalId, id, choice: decision, ...(scope ? { scope } : {}) },
    );
  };
  const answer = (q: (typeof state.questions)[number], answers: QuestionAnswer[]) => {
    const { questionId } = q.question;
    const id = socket.send("question.answer", { questionId, answers });
    dispatch({ type: "answering", questionId, ...(id === undefined ? {} : { id }) });
  };
  const oldest = state.items[0]?.seq;
  // A compaction is stopped as a turn is, by turn.abort.
  const running =
    (state.turn?.state === "started" || state.compacting === true) && state.conv !== undefined;
  const pending = state.cards.filter((c) => c.resolved === undefined);
  // Everything that waits for the owner is in the dock above the composer (The Dock Rule).
  const items = dockItems(state.cards, state.questions, state.conv);
  const announce = useAnnounce(items, () => dock.current);
  const toDecide = (c: (typeof state.cards)[number]) =>
    c.resolved === undefined && c.deciding === undefined && c.acked !== true;
  // One card in the dock takes the focus: the oldest still to be decided. Behind the pager none
  // does: the arrows change cards, and the focus going into one shown by an arrow would let
  // Enter held on the arrow deny it unread.
  // Nor does the one left once the pager has been up: it was put there, not chosen, and the
  // focus stays on the dock's frame (Dock) until the dock empties.
  const [paging, setPaging] = useState(false);
  useEffect(() => {
    if (items.length > 1) setPaging(true);
    else if (items.length === 0) setPaging(false);
  }, [items.length]);
  const first =
    items.length > 1 || paging ? undefined : pending.find(toDecide)?.approval.approvalId;
  const blocked =
    state.connection !== "open" || !state.relay.online ? "離線，無法送出決定" : undefined;
  // What each conversation in the list waits on: an approval first, else a question.
  const waitingOn: Record<string, Waiting> = {};
  for (const q of state.questions)
    if (q.resolved === undefined) waitingOn[q.question.conv] = "question";
  for (const c of pending) waitingOn[c.approval.conv] = "approval";
  const titleOf = (id: string) => {
    const c = state.convs.find((x) => x.id === id);
    return c === undefined ? "另一個對話" : c.title === "" ? "（沒有標題）" : c.title;
  };
  const current = state.convs.find((c) => c.id === state.conv);
  const { models } = state;
  const modelOf = (r: ModelRef | undefined) =>
    r === undefined ? undefined : models?.find((m) => m.provider === r.provider && m.id === r.id);
  // A new conversation starts on the model of the one updated last, while the local end still
  // takes it; else on the local end's default (7-16). The list is the memory: no browser storage.
  const last = state.convs[0];
  const lastModel =
    last === undefined ? undefined : modelOf({ provider: last.provider, id: last.model });
  const preset =
    lastModel === undefined || lastModel.unusable !== undefined
      ? undefined
      : { model: { provider: lastModel.provider, id: lastModel.id } };
  const chosen: typeof next = state.conv === undefined ? (next ?? preset) : undefined;
  const currentRef =
    current === undefined ? undefined : { provider: current.provider, id: current.model };
  // The conversation a fork comes from: this one, or the one the next message forks.
  const source = state.conv ?? chosen?.fork?.conv;
  const sourceConv = state.convs.find((c) => c.id === source);
  const nextLabel =
    current !== undefined
      ? (modelOf(currentRef)?.label ?? current.model)
      : (modelOf(chosen?.model)?.label ?? models?.find((m) => m.isDefault)?.label ?? "預設");
  // The model the next message goes to, and the level it goes with: the one picked, else this
  // conversation's, else the one continued, else the model's own default; moved to the nearest
  // the model takes, as the local end would move it, and then sent, so the page says what runs.
  const target =
    current !== undefined
      ? modelOf(currentRef)
      : (modelOf(chosen?.model) ?? models?.find((m) => m.isDefault));
  const targetRef =
    currentRef ??
    chosen?.model ??
    (target === undefined ? undefined : { provider: target.provider, id: target.id });
  // With messages, another model is a fork from a reply (M5-D14): the menu opens over that reply.
  const forkFrom = (entry: number, at: HTMLElement) => {
    forkAt.current = at;
    setForking({ entry, at });
  };
  const levels = target?.effortLevels ?? [];
  const wanted =
    effortPick ??
    (current !== undefined
      ? current.effort
      : chosen?.fork !== undefined
        ? sourceConv?.effort
        : target?.defaultEffort);
  const effortNow = clampEffort(levels, wanted);
  const movedFrom =
    wanted !== undefined && effortNow !== undefined && effortNow !== wanted ? wanted : undefined;
  // Neither changes while the local end cannot be reached. While a turn runs the effort still
  // does, for the next message (D8 4); the model does not: the menu lists it as off, as in a
  // conversation with content.
  const locked = composerBlocked(state);
  const busy = running || runBusy(state) !== undefined;
  // Only a local end that lists levels takes turn.submit's effort.
  const effort: EffortControl | undefined =
    models?.some((m) => m.effortLevels !== undefined) === true
      ? {
          levels,
          current: effortNow,
          ...(movedFrom === undefined ? {} : { movedFrom }),
          ...(locked === undefined ? {} : { disabled: locked }),
          open: effortOpen,
          onOpen: setEffortOpen,
          onPick: (level) => {
            setEffortPick(level);
            dispatch({ type: "notices_done", code: "effort_clamped" });
          },
        }
      : undefined;
  // M5 story 3: the approval mode, as status says it; only a local end that says it takes
  // approval.mode. It may be switched while a turn runs: it applies to the next approval.
  const approvalMode = state.status?.approvalMode;
  const mode: ModeControl | undefined =
    approvalMode === undefined
      ? undefined
      : {
          current: approvalMode,
          // As an approval's decision: what is sent while the local end is away goes nowhere.
          ...(state.connection === "open" && state.relay.online
            ? {}
            : { disabled: "本機端離線，暫時無法切換" }),
          open: modeOpen,
          onOpen: setModeOpen,
          onPick: (m) => {
            socket.send("approval.mode", { mode: m });
            setModeOpen(false);
          },
          // Full access and the allow-for-this-conversation rules: a local end that takes them.
          ...(state.status?.access === true
            ? {
                access: {
                  full:
                    state.conv === undefined ? nextFull : state.access[state.conv]?.full === true,
                  allows: state.conv === undefined ? [] : (state.access[state.conv]?.allows ?? []),
                  title: state.conv === undefined ? undefined : titleOf(state.conv),
                  onFull: (full: boolean) => {
                    if (state.conv === undefined) setNextFull(full);
                    else socket.send("conv.access.set", { full }, state.conv);
                  },
                  onRevoke: (ruleId: string) => {
                    if (state.conv !== undefined)
                      socket.send("conv.allow.revoke", { ruleId }, state.conv);
                  },
                },
              }
            : {}),
        };
  /** /effort [level]: a level is picked as the control picks it; none opens the control. */
  const effortCommand = (arg: string): string | undefined => {
    if (effort === undefined) return undefined;
    if (levels.length === 0) return "這個模型不支援推理強度";
    if (effort.disabled !== undefined) return effort.disabled;
    if (arg === "") {
      effort.onOpen(true);
      return undefined;
    }
    // The prototype's short form for medium.
    const level = arg === "med" ? "medium" : arg;
    if (!levels.includes(level))
      return `不支援的推理強度「${arg}」，此模型可選：${levels.join("、")}`;
    effort.onPick(level);
    return undefined;
  };
  const sendEffort =
    effort !== undefined && (effortPick !== undefined || movedFrom !== undefined)
      ? effortNow
      : undefined;
  // When the local end went out of reach, for the banner (mobile-12): the relay's last word on
  // it, else the moment the page saw it.
  const reached = reach(state);
  const [offlineAt, setOfflineAt] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (reached !== "offline") return setOfflineAt(undefined);
    setOfflineAt((t) =>
      t !== undefined
        ? t
        : state.connection === "open" && state.relay.lastSeenAt !== undefined
          ? state.relay.lastSeenAt
          : Date.now(),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reached]);
  const pluginPage = state.plugin.available ? state.plugin.page : undefined;
  /** The local end takes script.* when its status counts what waits for 入庫核可. */
  const awaiting = state.status?.scriptsAwaiting;
  const scriptsOn = awaiting !== undefined && state.scripts.open;
  const view =
    settings !== undefined
      ? "settings"
      : scriptsOn
        ? "scripts"
        : pluginPage === "mcp"
          ? "settings"
          : (pluginPage ?? (wikiOn ? "wiki" : "chat"));
  const toChat = () => {
    toSettings(undefined);
    if (wikiOn) toWiki({ type: "view", view: "chat" });
    if (pluginPage !== undefined) toPlugin({ type: "open", page: undefined });
    if (state.scripts.open) toScripts({ type: "open", open: false });
  };
  const toPluginPage = (page: "mcp" | "plugins", adding = false) => {
    setDrawer(false);
    setMcpAdding(adding);
    toSettings(undefined);
    if (wikiOn) toWiki({ type: "view", view: "chat" });
    if (state.scripts.open) toScripts({ type: "open", open: false });
    toPlugin({ type: "open", page });
  };
  const toSettingsPage = (to: SettingsRoute) => {
    setDrawer(false);
    if (pluginPage !== undefined) toPlugin({ type: "open", page: undefined });
    if (state.scripts.open) toScripts({ type: "open", open: false });
    toSettings(to);
  };
  const menuButton =
    compact || collapsed ? { onMenu: () => (compact ? setDrawer(true) : setCollapsed(false)) } : {};
  const toScriptsPage = () => {
    setDrawer(false);
    toSettings(undefined);
    if (wikiOn) toWiki({ type: "view", view: "chat" });
    if (pluginPage !== undefined) toPlugin({ type: "open", page: undefined });
    toScripts({ type: "open", open: true });
  };
  const sub =
    targetRef === undefined
      ? undefined
      : effortNow === undefined
        ? modelName(target?.label ?? nextLabel, false)
        : `${modelName(target?.label ?? nextLabel, false)} · ${effortShort(effortNow)}`;
  const fork = chosen?.fork;

  return (
    <div className="app-viewport" data-reach={reached}>
      <h1 className="sr-only">TARS 本機 Agent 遠端介面</h1>
      {/* Live regions are there before what they say, or a screen reader may miss it. */}
      <div className="sr-only" role="alert" aria-live="assertive">
        {announce}
      </div>
      <div className="sr-only" aria-live="polite">
        {state.spoken ?? ""}
      </div>
      <div className="app-shell">
        <Sidebar
          convs={state.convs}
          listed={state.listed === true}
          offline={state.connection === "open" && !state.relay.online}
          current={state.conv}
          waiting={waitingOn}
          view={view}
          collapsed={collapsed && !compact}
          compact={compact}
          drawerOpen={drawer && compact}
          onOpen={(c) => {
            toChat();
            open(c);
          }}
          onNew={() => {
            toChat();
            open(undefined);
          }}
          {...(wiki.available
            ? {
                onWiki: () => {
                  toSettings(undefined);
                  if (pluginPage !== undefined) toPlugin({ type: "open", page: undefined });
                  if (state.scripts.open) toScripts({ type: "open", open: false });
                  toWiki({ type: "view", view: "wiki" });
                },
              }
            : {})}
          {...(state.plugin.available
            ? {
                plugins: {
                  count: state.plugin.plugins.length,
                  onOpen: () => toPluginPage("plugins"),
                },
              }
            : {})}
          {...(awaiting === undefined
            ? {}
            : { scripts: { count: awaiting, onOpen: toScriptsPage } })}
          onSettings={() => toSettingsPage("home")}
          onCollapse={() => (compact ? setDrawer(false) : setCollapsed(true))}
          reach={reached}
          {...(state.rtt === undefined ? {} : { rtt: state.rtt })}
          {...(state.status?.archive === true && state.connection === "open"
            ? { archive: { blocked: archiveWhy, onArchive: (c: string) => archive(c, false) } }
            : {})}
          {...(wikiOn
            ? {
                wiki: (
                  <WikiSideList
                    wiki={wiki}
                    now={today}
                    dispatch={toWiki}
                    onPicked={() => {
                      setDrawer(false);
                      toSettings(undefined);
                    }}
                  />
                ),
                onBack: () => {
                  setDrawer(false);
                  toSettings(undefined);
                  toWiki({ type: "view", view: "chat" });
                },
              }
            : {})}
        />
        {/* aria-live="off" is the default and announces nothing; it is here for Base UI. A modal
            overlay marks the page outside it aria-hidden, keeping only live regions and what
            holds them, when it opens. A card that comes while one is open lands in the dock and
            takes the focus; hidden, iPhone's VoiceOver would not read it. So the workspace stays
            exposed. */}
        <div className="workspace" ref={workspace} aria-live="off">
          {settings !== undefined ? (
            <Suspense fallback={null}>
              <SettingsPage
                route={settings}
                phone={phone}
                byok={byokOn ? byok : undefined}
                modelsAt={state.modelsAt}
                skills={state.status?.skills}
                {...(state.plugin.available
                  ? {
                      mcp: {
                        count: state.plugin.servers.length,
                        onOpen: () => toPluginPage("mcp"),
                        onAdd: () => toPluginPage("mcp", true),
                      },
                    }
                  : {})}
                {...menuButton}
                onRoute={toSettings}
                onPreview={(point) => halo.current?.trigger(point)}
              />
            </Suspense>
          ) : scriptsOn ? (
            <Suspense fallback={null}>
              <ScriptsPage
                scripts={state.scripts}
                phone={phone}
                decide={decideScript}
                dispatch={toScripts}
                onBack={() => toScripts({ type: "open", open: false })}
              />
            </Suspense>
          ) : pluginPage === "mcp" ? (
            <Suspense fallback={null}>
              <PluginPage
                plugin={state.plugin}
                kit={PLUGIN_KIT}
                phone={phone}
                ask={askPlugin}
                startAdding={mcpAdding}
                {...menuButton}
                onBack={() => toSettingsPage("home")}
                onServer={(server) => toPlugin({ type: "server", server })}
              />
            </Suspense>
          ) : pluginPage === "plugins" ? (
            <Suspense fallback={null}>
              <PluginsPage
                plugins={state.plugin.plugins}
                phone={phone}
                onBack={() => toPlugin({ type: "open", page: undefined })}
              />
            </Suspense>
          ) : (
            <>
              <TopBar
                state={state}
                title={
                  wikiOn ? "Knowledge" : state.conv === undefined ? "新對話" : titleOf(state.conv)
                }
                {...(wikiOn || sub === undefined ? {} : { sub })}
                {...menuButton}
                {...(phone && wikiOn && wiki.selected !== undefined && reachable
                  ? { onBack: wikiBack.back }
                  : {})}
                onMore={() => setSheet(true)}
                moreOpen={sheet}
              />
              {offlineAt === undefined ||
              state.connection === "auth_expired" ||
              state.connection === "version" ? null : (
                <OfflineBanner
                  since={offlineAt}
                  {...(state.status?.timeZone === undefined
                    ? {}
                    : { timeZone: state.status.timeZone })}
                  onReconnect={() => socket.reconnect()}
                />
              )}
              {/* Outside the scrolling thread: it may mean another machine took the certificate. */}
              {state.reconnectedAt === undefined || state.reconnectedAt === seenReconnect ? null : (
                <div className="task-notice warn reconnect-alert" role="alert">
                  <div className="task-notice-body">
                    <div className="task-notice-title">
                      本機端在 {timeText(state.reconnectedAt)} 重新連上
                    </div>
                    <div className="task-notice-desc">
                      如果不是你重啟的，請到 Cloudflare 檢查憑證。
                    </div>
                  </div>
                  <button
                    className="btn slim"
                    type="button"
                    onClick={() => setSeenReconnect(state.reconnectedAt)}
                  >
                    知道了
                  </button>
                </div>
              )}
              <PullIndicator state={pull} />
              {/* At the bottom what comes is followed; one who scrolled up to read is left
                  there. The knowledge base is read from the top: nothing is followed under it. */}
              <MessageScrollerProvider autoScroll={follow} scrollEdgeThreshold={BOTTOM_PX}>
                <MessageScroller className="thread-frame">
                  <ToEnd conv={state.conv} sent={sent} pressed={pressed} />
                  <MessageScrollerViewport
                    className="thread-scroll"
                    ref={thread}
                    role="main"
                    tabIndex={-1}
                    aria-label={wikiOn ? "個人知識庫" : "訊息"}
                    onScroll={(e) => {
                      // The knowledge base's scrolling is not the conversation's place.
                      if (wikiOn) return;
                      const el = e.currentTarget;
                      const up = el.scrollTop < lastTop.current - 0.5;
                      lastTop.current = el.scrollTop;
                      const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
                      if (gap <= BOTTOM_PX) setFreeAt(null);
                      else if (up) {
                        setFreeAt({ conv: state.conv, sent });
                        // Tells the scroller now, as a wheel would: it shows 捲到最新訊息 only
                        // once it stops following, and has no other way to be told.
                        el.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
                      }
                    }}
                  >
                    {/* Outside the rows: older rows come in before the first one, which is how
                        the scroller knows to keep the place. */}
                    {wikiOn ? null : (
                      <div className="thread-inner thread-head">
                        {current === undefined || models === undefined ? null : (
                          <ContinueHints
                            conv={current}
                            models={models}
                            onFork={() => {
                              const entry = forkTarget(state.items);
                              if (entry === undefined) return;
                              const el = document.querySelector<HTMLElement>(
                                `[data-fork-entry="${entry}"]`,
                              );
                              if (el === null) return;
                              el.scrollIntoView?.({ block: "center" });
                              forkFrom(entry, el);
                            }}
                          />
                        )}
                        {state.context === undefined || state.conv === undefined ? null : (
                          <ContextHint
                            context={state.context}
                            onCompact={() => setContextSheet({ focus: "" })}
                          />
                        )}
                        {state.more ? (
                          <Older
                            onOlder={() => {
                              if (state.conv !== undefined && oldest !== undefined)
                                socket.send("conv.open", { before: oldest }, state.conv);
                            }}
                          />
                        ) : null}
                        <HiddenLine items={state.items} />
                      </div>
                    )}
                    {/* The finished reply is spoken once by the polite region above
                        (state.spoken): as a log, every row added would be read again. */}
                    <MessageScrollerContent className="thread-inner thread" role="presentation">
                      {wikiOn ? (
                        <MessageScrollerItem>
                          <WikiWorkspace
                            wiki={wiki}
                            offline={!reachable}
                            now={today}
                            dispatch={toWiki}
                            onJump={open}
                          />
                        </MessageScrollerItem>
                      ) : (
                        <Thread
                          state={state}
                          {...(models === undefined
                            ? {}
                            : { model: models.length === 0 ? "" : nextLabel })}
                          welcome={
                            started === 0 &&
                            next === undefined &&
                            state.connection === "open" &&
                            state.relay.online
                          }
                          {...(effort === undefined || levels.length === 0
                            ? {}
                            : { onEffort: () => setEffortOpen(true) })}
                          localNow={() => localNow(state, now()) ?? Date.now()}
                          {...(models === undefined ? {} : { onFork: forkFrom })}
                          {...(byokOn ? { onProvider: toSettingsPage } : {})}
                          onSend={(text) => {
                            if (state.conv === undefined) return;
                            setSent((n) => n + 1);
                            socket.submit(text, state.conv);
                          }}
                          {...((composerBlocked(state) ?? runBusy(state)) === undefined
                            ? {}
                            : { sendBlocked: composerBlocked(state) ?? runBusy(state) })}
                          forms={{
                            // A form sends as a message does: nothing while a turn runs or
                            // offline.
                            submit: (callId, context) => {
                              if (state.conv !== undefined)
                                socket.submitForm(state.conv, callId, context);
                            },
                            blocked: composerBlocked(state) ?? runBusy(state),
                            sending: state.form?.callId,
                            error: state.formError,
                          }}
                        />
                      )}
                    </MessageScrollerContent>
                  </MessageScrollerViewport>
                  {/* The button goes inert once pressed: the focus stays in the thread. */}
                  <MessageScrollerButton
                    className="thread-to-end"
                    aria-label="捲到最新訊息"
                    behavior={reducedMotion() ? "auto" : "smooth"}
                    onClick={() => {
                      setFreeAt(null);
                      setPressed((n) => n + 1);
                      thread.current?.focus({ preventScroll: true });
                    }}
                  />
                </MessageScroller>
              </MessageScrollerProvider>
            </>
          )}
          <footer className="composer-dock">
            <div className="composer-wrap">
              <Dock
                items={items}
                conv={state.conv}
                phone={phone}
                titleOf={titleOf}
                localNow={localNow(state, tick)}
                pageNow={tick}
                {...(blocked === undefined ? {} : { blocked })}
                {...(first === undefined ? {} : { focus: first })}
                onDecide={decide}
                onAnswer={answer}
                onJump={(c) => {
                  toChat();
                  open(c);
                }}
                onShow={(id) => {
                  shownBy.current = { approvalId: id, at: now() };
                }}
                onLayout={(l) => {
                  dock.current = l;
                }}
              />
              {!composerShown(state) ? null : (
                <>
                  {fork === undefined ? null : (
                    <ForkBanner title={fork.title} onCancel={() => open(fork.conv)} />
                  )}
                  <Composer
                    focus={started}
                    draft={{
                      text: state.drafts.texts.get(screen.slot) ?? "",
                      slot: screen.slot,
                      visit: screen.visit,
                      caret:
                        state.drafts.caret === undefined
                          ? undefined
                          : {
                              ...state.drafts.caret,
                              here: state.drafts.caret.slot === screen.slot,
                            },
                      edit: editDraft,
                    }}
                    onVoicing={onVoicing}
                    blocked={composerBlocked(state)}
                    busy={runBusy(state)}
                    canAbort={running && state.connection === "open"}
                    error={state.error}
                    skills={state.status?.skills}
                    onSend={(text) => {
                      // The reply comes in the thread: the page goes back to it.
                      toWiki({ type: "view", view: "chat" });
                      setSent((n) => n + 1);
                      const options = {
                        ...(chosen === undefined ? {} : { model: chosen.model }),
                        ...(fork === undefined
                          ? {}
                          : { fork: { conv: fork.conv, entry: fork.entry } }),
                        ...(sendEffort === undefined ? {} : { effort: sendEffort }),
                        ...(state.conv === undefined && nextFull
                          ? { fullAccess: true as const }
                          : {}),
                      };
                      socket.submit(
                        text,
                        state.conv,
                        Object.keys(options).length === 0 ? undefined : options,
                      );
                    }}
                    // /model needs the local end's model list (14-04); /wiki, a local end that
                    // answered for its knowledge base.
                    builtins={
                      [
                        ...(canCompact ? (["compact"] as const) : []),
                        ...(wiki.available ? (["wiki"] as const) : []),
                        ...(models === undefined ? [] : (["model"] as const)),
                        ...(effort === undefined ? [] : (["effort"] as const)),
                        ...(["new", "help"] as const),
                      ] satisfies Builtin[]
                    }
                    {...(effort === undefined
                      ? {}
                      : {
                          effort: {
                            model: target?.label ?? nextLabel,
                            levels,
                            current: effortNow,
                            ...(locked === undefined ? {} : { disabled: locked }),
                            name: effortName,
                            note: effortNote,
                          },
                        })}
                    onCommand={(name, arg) => {
                      if (name === "wiki") toWiki({ type: "slash", query: arg });
                      // Straight away, as the terminal's; the sheet says why when it cannot
                      // go, or holds what to keep when it is too long to send.
                      else if (name === "compact")
                        if (arg.length > COMPACT_FOCUS_CHARS || compactBlocked !== undefined)
                          setContextSheet({ focus: arg });
                        else compactNow(arg === "" ? undefined : arg);
                      else if (name === "new") open(undefined);
                      // The effort control's own pick and menu (14-16, 14-21).
                      else if (name === "effort") return effortCommand(arg);
                      // As the model control: not while the local end is away.
                      else if (locked === undefined) setModelOpen(true);
                      return undefined;
                    }}
                    {...(state.context === undefined || state.conv === undefined
                      ? {}
                      : {
                          ring: (
                            <ContextRing
                              ref={ring}
                              context={state.context}
                              open={contextSheet !== undefined}
                              onOpen={() => setContextSheet({ focus: "" })}
                            />
                          ),
                        })}
                    voice={{
                      status: state.status?.voice,
                      live: voiceAt(state).live,
                      state: () => voiceAt(arrivals.get()),
                      send: (kind, p) =>
                        socket.send(kind, p, kind === "voice.start" ? state.conv : undefined),
                      subscribe: arrivals.take,
                      mode: effectSettings.transcription,
                      micDelayMs,
                      onPress: (point) => halo.current?.trigger(point),
                    }}
                    {...(models === undefined
                      ? {}
                      : {
                          setup: (
                            <RunSetup
                              compact={phone}
                              model={{
                                label: target?.label ?? nextLabel,
                                models,
                                current: targetRef,
                                bound: state.conv !== undefined || busy,
                                open: modelOpen,
                                onOpen: setModelOpen,
                                ...(locked === undefined ? {} : { disabled: locked }),
                                onChoose: (model) => {
                                  setModelOpen(false);
                                  if (
                                    targetRef !== undefined &&
                                    model.provider === targetRef.provider &&
                                    model.id === targetRef.id
                                  )
                                    return;
                                  if (state.conv === undefined) setNext({ model });
                                },
                              }}
                              effort={effort}
                              {...(mode === undefined ? {} : { mode })}
                            />
                          ),
                        })}
                    onAbort={() => {
                      if (state.conv !== undefined) socket.send("turn.abort", {}, state.conv);
                    }}
                  />
                </>
              )}
            </div>
          </footer>
        </div>
        {sheet ? (
          <StatusSheet
            state={state}
            phone={phone}
            onClose={() => setSheet(false)}
            {...(canCompact
              ? {
                  onCompact: () => {
                    setSheet(false);
                    setContextSheet({ focus: "" });
                  },
                }
              : {})}
          />
        ) : null}
        {contextSheet === undefined ||
        state.context === undefined ||
        state.conv === undefined ? null : (
          <ContextSheet
            context={state.context}
            focus={contextSheet.focus}
            phone={phone}
            at={ring}
            blocked={compactBlocked}
            onCompact={compactNow}
            onClose={() => setContextSheet(undefined)}
          />
        )}
        {wikiOn && wiki.source !== undefined ? (
          <SourceOverlay
            source={wiki.source}
            now={today}
            phone={phone}
            onClose={() => toWiki({ type: "source", ref: undefined })}
            onJump={(c) => {
              toWiki({ type: "source", ref: undefined });
              open(c);
            }}
          />
        ) : null}
        {/* Fetched once the page is up (useMenus): out of the first load, there when opened. */}
        {forking === undefined ||
        menus === undefined ||
        models === undefined ||
        state.conv === undefined ? null : (
          <menus.ModelMenu
            models={models}
            current={currentRef}
            fork={{ conv: state.conv, entry: forking.entry, title: titleOf(state.conv) }}
            phone={phone}
            at={forkAt}
            onChoose={(model, from) => {
              // The page goes to the new conversation; the first message there makes it.
              open(undefined);
              setNext({ model, ...(from === undefined ? {} : { fork: from }) });
            }}
            onClose={() => setForking(undefined)}
          />
        )}
        {archiveNote === undefined ? null : (
          <ArchiveToast
            note={archiveNote}
            onUndo={() => {
              if (archiveNote.conv !== undefined && state.archiveReq === undefined)
                archive(archiveNote.conv, true);
            }}
            onClose={() => dispatch({ type: "archive_toast_done", seq: archiveNote.seq })}
          />
        )}
        <ShockwaveHalo ref={halo} />
      </div>
    </div>
  );
}

/** Below 1024px the sidebar is a drawer. */
const COMPACT = "(max-width: 1023px)";
/** Below 768px the model and effort menus are sheets, as the prototype's isCompactViewport. */
const PHONE = "(max-width: 767px)";

/** Whether `query` matches now. jsdom has no matchMedia: there it is a desktop. */
function useMedia(query: string): boolean {
  const media = () =>
    typeof window.matchMedia === "function" ? window.matchMedia(query) : undefined;
  const [matches, setMatches] = useState(() => media()?.matches === true);
  // The queries are constants: one listener for the page's life.
  useEffect(() => {
    const list = media();
    if (list === undefined) return;
    const change = () => setMatches(list.matches);
    list.addEventListener("change", change);
    return () => list.removeEventListener("change", change);
  }, []);
  return matches;
}
