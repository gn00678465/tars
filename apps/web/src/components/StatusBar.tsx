import type { WireStatus } from "@tars/protocol";
import { useId } from "react";
import { about, contextPct, type State, versionText } from "../state.ts";
import { PriceNotices, PriceTable, priceButtonText } from "./Prices.tsx";
import { Icon } from "./Icon.tsx";
import { Panel } from "./Panel.tsx";
import { timeText } from "./time.ts";
import "./shell.css";

type Provider = WireStatus["providers"][number];

const LABEL: Record<string, string> = {
  anthropic: "Anthropic",
  gemini: "Gemini",
  openai: "OpenAI",
  openrouter: "OpenRouter",
};
export const providerName = (name: string) => LABEL[name] ?? name;
const label = (p: Provider) => providerName(p.name);
const level = (p: Provider) =>
  p.stopped || p.spentUsd >= p.stopUsd ? "error" : p.spentUsd >= p.warnUsd ? "warn" : "ok";

/**
 * How a provider counts its spending, as status says: per UTC month or since the start. A local
 * end older than period says neither, and the page says 本期.
 */
export const periodName = (p: Pick<Provider, "period">) =>
  p.period === "month" ? "本月" : p.period === "cumulative" ? "累計" : "本期";

/** The figure with its period; 估 unless status says it is the bill's alone (tars cost adjust). */
export const spendFigure = (p: Provider) =>
  `${periodName(p)} ${p.spentUsd.toFixed(2)} / ${p.quotaUsd.toLocaleString("en-US")} USD${
    p.estimated === false ? "" : " 估"
  }`;

/**
 * A provider's spending beside its models in the model menus: the figure, or, past its stop
 * threshold, that threshold as a share of the quota, since its models cannot be used then.
 */
export function providerSpend(
  status: WireStatus | undefined,
  name: string,
): { readonly text: string; readonly stopped: boolean } | undefined {
  const p = status?.providers.find((x) => x.name === name);
  if (p === undefined) return undefined;
  if (level(p) === "error")
    return {
      text: `已達停用門檻（${Math.round((p.stopUsd / p.quotaUsd) * 100)}%）`,
      stopped: true,
    };
  return { text: spendFigure(p), stopped: false };
}

const usd = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

/**
 * The sidebar's 本月花費 ／ 預算 (mobile-10): the providers status counts per month, summed. A
 * provider counted since the start, or by a local end that does not say, is not this month's, so
 * with no monthly one there is no line.
 */
export function monthSpendText(status: WireStatus | undefined): string | undefined {
  const month = status?.providers.filter((p) => p.period === "month") ?? [];
  if (month.length === 0) return undefined;
  const spent = month.reduce((n, p) => n + p.spentUsd, 0);
  const budget = month.reduce((n, p) => n + p.quotaUsd, 0);
  return `本月花費 $${spent.toFixed(2)} ／ 預算 ${usd(budget)}`;
}

/** Whether the local end can be reached, for the status dot and the sidebar's foot. */
export type Reach = "online" | "connecting" | "offline";

/**
 * Online only once the local end is there. The first connect is not yet offline: a grey dot, not
 * a warning on every load. Anything else, a reconnect included, is offline.
 */
export function reach(state: Pick<State, "connection" | "reconnect" | "relay">): Reach {
  if (state.connection === "open" && state.relay.online) return "online";
  if (state.connection === "connecting" && state.reconnect === undefined) return "connecting";
  return "offline";
}

export const REACH_TEXT: Record<Reach, string> = {
  online: "本機在線",
  connecting: "連線中",
  offline: "本機離線",
};
export const reachDot = (r: Reach) =>
  r === "online" ? "dot" : r === "connecting" ? "dot idle" : "dot off";

/**
 * ui_spec 5.2's connection pill, as the prototype's scene 5: the dot's tone, the pill's class
 * ("" plain, warn, error) and the text. Reconnecting is a warn pill with an active dot.
 */
export function connection(state: State): { tone: string; pill: string; text: string } {
  if (state.connection === "auth_expired")
    return { tone: "error", pill: "error", text: "登入已過期" };
  if (state.connection === "version")
    return { tone: "warn", pill: "warn", text: versionText(state.need) };
  if (state.connection === "keys_unavailable")
    return { tone: "warn", pill: "warn", text: "本機端暫時無法驗證登入，稍後自動重試" };
  if (state.reconnect !== undefined)
    return { tone: "active", pill: "warn", text: `重連中，第 ${state.reconnect} 次` };
  if (state.connection !== "open") return { tone: "active", pill: "", text: "連線中" };
  if (!state.relay.online)
    return {
      tone: "error",
      pill: "error",
      text:
        state.relay.lastSeenAt === undefined
          ? "本機端離線"
          : `本機端離線，最後在線 ${timeText(state.relay.lastSeenAt)}`,
    };
  return { tone: "ok", pill: "", text: "在線" };
}

const DAY_MS = 86_400_000;
/** ui_spec 5.2: the local end's certificate is warned of 30 days before it expires. */
const CERT_WARN_DAYS = 30;

/** Whole days left on the local end's certificate, by the local end's clock; undefined unknown. */
function certDays(status: WireStatus | undefined): number | undefined {
  if (status?.certExpiresAt === undefined) return undefined;
  return Math.floor((status.certExpiresAt - status.now) / DAY_MS);
}

/**
 * The certificate as a tag: plain while more than 30 days are left, then warned, then an error
 * once expired; undefined while the local end has not said when it expires.
 */
export function certTag(
  status: WireStatus | undefined,
): { readonly tone: "" | "warn" | "error"; readonly text: string } | undefined {
  const days = certDays(status);
  if (days === undefined) return undefined;
  if (days < 0) return { tone: "error", text: "憑證已過期" };
  if (days < CERT_WARN_DAYS) return { tone: "warn", text: `憑證剩 ${days} 天` };
  return { tone: "", text: "連線憑證正常" };
}

/**
 * What in the status sheet needs the owner's eye: a provider past a threshold, a price to
 * confirm, the certificate. Stopping wins over warning. ⋯ carries it as a warn dot.
 */
function sheetWarning(state: State): string | undefined {
  const { status, catalog } = state;
  const providers = status?.providers ?? [];
  const stopped = providers.find((p) => level(p) === "error");
  if (stopped !== undefined) return `${label(stopped)} 已達停用門檻`;
  const warned = providers.find((p) => level(p) === "warn");
  if (warned !== undefined)
    return `${label(warned)} 已用 ${Math.round((warned.spentUsd / warned.quotaUsd) * 100)}%`;
  if (status?.pricesWarn === true) return priceButtonText(status, catalog) ?? "價目表過期";
  const cert = certTag(status);
  return cert === undefined || cert.tone === "" ? undefined : cert.text;
}

/**
 * The top bar (mobile-01, desktop-01): ☰ while the sidebar is not shown, the conversation's name
 * (from 768px up over its model and effort), and ⋯ for the status and spending sheet. The dot goes
 * with ☰: where the sidebar shows, its foot says the same.
 */
export function TopBar(props: {
  state: State;
  /** The conversation's name, or the screen's. */
  title: string;
  /** `<model> · <effort>`, under the name from 768px up; absent, one line. */
  sub?: string;
  /** Shown while the sidebar is not (its drawer, or the folded column): opens it. */
  onMenu?: () => void;
  /** A phone reading a page of the knowledge base: back to where it was opened from. */
  onBack?: () => void;
  /** ⋯: opens the status and spending sheet. */
  onMore: () => void;
  /** Whether that sheet is open. */
  moreOpen: boolean;
}) {
  const r = reach(props.state);
  const warning = sheetWarning(props.state);
  const warningId = useId();
  const { connection, need } = props.state;
  return (
    <header className="top-bar" data-pull-edge="">
      {props.onBack === undefined ? null : (
        <button className="icon-btn" type="button" aria-label="返回" onClick={props.onBack}>
          <Icon name="back" size={20} />
        </button>
      )}
      {props.onMenu === undefined ? null : (
        <button className="icon-btn" type="button" aria-label="展開對話列表" onClick={props.onMenu}>
          <Icon name="menu" size={20} />
        </button>
      )}
      <div className="title">
        <span className="line">
          {props.onMenu === undefined ? null : (
            <span className={reachDot(r)} role="img" aria-label={REACH_TEXT[r]} />
          )}
          <b>{props.title}</b>
        </span>
        {props.sub === undefined ? null : <span className="sub">{props.sub}</span>}
      </div>
      {connection === "auth_expired" || (connection === "version" && need !== "local") ? (
        <button className="btn slim" type="button" onClick={() => location.reload()}>
          {connection === "auth_expired" ? "重新登入" : "重新載入"}
        </button>
      ) : null}
      <button
        className="icon-btn more"
        type="button"
        aria-label="開啟系統狀態與花費面板"
        aria-haspopup="dialog"
        aria-expanded={props.moreOpen}
        {...(warning === undefined ? {} : { "aria-describedby": warningId })}
        onClick={props.onMore}
      >
        <Icon name="more" size={20} />
        {warning === undefined ? null : (
          <>
            <span className="dot off" aria-hidden="true" />
            <span className="sr-only" id={warningId}>
              {warning}
            </span>
          </>
        )}
      </button>
    </header>
  );
}

/** The status sheet: a dialog on desktop, a drawer from the bottom on a phone. */
export function StatusSheet(props: {
  state: State;
  phone: boolean;
  onClose: () => void;
  /** Opens the context sheet (13-12); absent when the page has no context to show. */
  onCompact?: () => void;
}) {
  const { status, context } = props.state;
  const c = connection(props.state);
  return (
    <Panel
      phone={props.phone}
      title="花費、模型清單與價目表（唯讀）"
      titleId="sheet-title"
      wide
      onClose={props.onClose}
      foot={
        <>
          <span>模型啟用、單價與額度只能在本機終端修改</span>
          <div className="sheet-foot-actions">
            {context === undefined || props.onCompact === undefined ? null : (
              <button className="sg-btn" type="button" onClick={props.onCompact}>
                開啟壓縮
              </button>
            )}
            <button className="sg-btn" type="button" onClick={props.onClose}>
              關閉
            </button>
          </div>
        </>
      }
    >
      <div className="provider-group">
        <div className="provider-group-head">
          <span>連線</span>
        </div>
        <div className="model-option">
          <span>
            <span className={`status-dot ${c.tone}`} /> {c.text}
          </span>
          {props.state.localSince === undefined ? null : (
            <span className="mono">這一次連上 {timeText(props.state.localSince)}</span>
          )}
        </div>
        <div className="model-option">
          <span>往返延遲</span>
          <span className="mono">
            {props.state.rtt === undefined ? "量測中" : `${Math.round(props.state.rtt)} ms`}
          </span>
        </div>
      </div>
      <div className="provider-group">
        <div className="provider-group-head">
          <span>三家 Provider 花費</span>
        </div>
        {status === undefined ? (
          <div className="model-option">
            <span>還沒有收到本機端的狀態</span>
          </div>
        ) : (
          status.providers.map((p) => {
            const l = level(p);
            return (
              <div className="model-option" key={p.name}>
                <span>
                  {label(p)}
                  {l === "error" ? <span className="sg-tag error">已達停用門檻</span> : null}
                  {l === "warn" ? <span className="sg-tag warn">已過提醒門檻</span> : null}
                </span>
                <span className="mono">{spendFigure(p)}</span>
              </div>
            );
          })
        )}
      </div>
      {status === undefined ? null : <PriceNotices status={status} catalog={props.state.catalog} />}
      {props.state.catalog === undefined || props.state.catalog.entries.length === 0 ? null : (
        <PriceTable catalog={props.state.catalog} warns={status?.prices ?? []} />
      )}
      {context === undefined ? null : (
        <div className="provider-group">
          <div className="provider-group-head">
            <span>目前對話</span>
          </div>
          <div className="model-option">
            <span>上下文用量</span>
            <span className="mono">
              {about(context)}
              {contextPct(context)}%
              {context.cacheHitPct === undefined ? "" : `（快取 ${context.cacheHitPct}%）`}
            </span>
          </div>
        </div>
      )}
      {status === undefined ? null : (
        <div className="provider-group">
          <div className="provider-group-head">
            <span>其他</span>
          </div>
          <div className="model-option">
            <span>通知</span>
            <span>{status.notify === "ok" ? "已設定" : "未設定"}</span>
          </div>
          <div className="model-option">
            <span>待核准</span>
            <span className="num">{status.pendingApprovals}</span>
          </div>
          {status.certExpiresAt === undefined ? null : (
            <div className="model-option">
              <span>
                本機端憑證
                {(certDays(status) ?? 0) < CERT_WARN_DAYS ? (
                  <span className="sg-tag warn">{CERT_WARN_DAYS} 天內到期</span>
                ) : null}
              </span>
              <span className="mono">
                到期 {timeText(status.certExpiresAt)}（剩 {certDays(status)} 天）
              </span>
            </div>
          )}
          {/* A local end older than prices says only that some are old. */}
          {status.pricesWarn && status.prices === undefined ? (
            <div className="task-notice warn">
              <div className="task-notice-body">
                <div className="task-notice-title">價目表過期</div>
                <div className="task-notice-desc">請在本機終端更新模型清單與價目。</div>
              </div>
            </div>
          ) : null}
        </div>
      )}
    </Panel>
  );
}
