import type { WireStatus } from "@tars/protocol";
import { Icon } from "./Icon.tsx";
import { periodName } from "./StatusBar.tsx";
import "./composer.css";

export interface ModelRef {
  readonly provider: string;
  readonly id: string;
}

/** A provider's spending beside its models in the model menu (mobile-08). */
export interface Spend {
  /** 本月, 累計 or 本期, as status counts it. */
  readonly period: string;
  readonly spentUsd: number;
  /** The stop line: past it the provider's models cannot be used. */
  readonly capUsd: number;
  readonly stopped: boolean;
}

export function spendOf(status: WireStatus | undefined, provider: string): Spend | undefined {
  const p = status?.providers.find((x) => x.name === provider);
  if (p === undefined) return undefined;
  return {
    period: periodName(p),
    spentUsd: p.spentUsd,
    capUsd: p.stopUsd,
    stopped: p.stopped || p.spentUsd >= p.stopUsd,
  };
}

export const usd = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

/** A reply to fork from (D8): picking a model in the menu opened from it starts the fork. */
export interface ForkFrom {
  readonly conv: string;
  /** The reply's Pi entry. */
  readonly entry: number;
  /** The conversation's name, for the banner. */
  readonly title: string;
}

/** Above the composer while the next message forks from a reply (D8 2), with a way back. */
export function ForkBanner(props: { title: string; onCancel: () => void }) {
  return (
    <div className="fork-bar" role="status">
      <Icon name="fork" size={14} />
      <span className="what">從「{props.title}」的這則回覆分叉</span>
      <button className="btn ghost slim" type="button" onClick={props.onCancel}>
        取消
      </button>
    </div>
  );
}
