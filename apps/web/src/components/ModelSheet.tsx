import { Icon } from "./Icon.tsx";
import "./composer.css";

export interface ModelRef {
  readonly provider: string;
  readonly id: string;
}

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
