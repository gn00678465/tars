import type { WireContext, WireModel, WireStatus } from "@tars/protocol";
import { contextPct, overCompact } from "../state.ts";
import { reasonText } from "../reasons.ts";
import { NoticeItem } from "./NoticeItem.tsx";
import { periodName, providerName, providerSpend } from "./StatusBar.tsx";

interface Hint {
  readonly tone: "warn" | "error";
  readonly title: string;
  readonly desc: string;
  readonly action: string;
}

/**
 * Why this conversation's model cannot take the next message, said before the owner sends one
 * (9-02, 9-03). models.result lists only active models, so one missing from a non-empty list
 * was retired from the local end's catalog.
 */
function hints(
  conv: { readonly provider: string; readonly model: string },
  models: readonly WireModel[],
  status: WireStatus | undefined,
): Hint[] {
  const out: Hint[] = [];
  const m = models.find((x) => x.provider === conv.provider && x.id === conv.model);
  if (m === undefined && models.length > 0)
    out.push({
      tone: "warn",
      title: "這個模型已停用，請從回覆分叉，改用另一個模型",
      desc: `本機端的模型清單已沒有 ${conv.model}。`,
      action: "從回覆分叉",
    });
  else if (m?.unusable !== undefined)
    out.push({
      tone: "warn",
      title: "這個模型目前無法使用，請從回覆分叉，改用另一個模型",
      desc: `${reasonText(m.unusable)}。`,
      action: "從回覆分叉",
    });
  const p = status?.providers.find((x) => x.name === conv.provider);
  if (p !== undefined && providerSpend(status, conv.provider)?.stopped === true) {
    const others = (status?.providers ?? [])
      .filter((x) => x.name !== conv.provider && providerSpend(status, x.name)?.stopped === false)
      .map((x) => providerName(x.name));
    const period = periodName(p);
    out.push({
      tone: "error",
      title: `${providerName(conv.provider)} 已達${period}上限，可以改用其他 provider 接續`,
      desc: `${period}已用 ${p.spentUsd.toFixed(2)} / ${p.quotaUsd.toLocaleString("en-US")} USD${
        p.estimated === false ? "" : "（估）"
      }${others.length === 0 ? "。" : `，${others.join(" 與 ")} 仍可正常使用。`}`,
      action: "改用其他模型",
    });
  }
  return out;
}

/**
 * A conversation with content keeps its model: another one takes over only in a fork of one of
 * its replies (M5-D14), so each hint's button leads there.
 */
export function ContinueHints(props: {
  conv: { readonly provider: string; readonly model: string };
  models: readonly WireModel[];
  status: WireStatus | undefined;
  /** Scrolls to the last complete reply and opens its fork menu (App). */
  onFork: () => void;
}) {
  return hints(props.conv, props.models, props.status).map((h) => (
    <NoticeItem
      key={h.title}
      tone={h.tone}
      title={h.title}
      desc={h.desc}
      action={
        <button className="btn slim" type="button" onClick={props.onFork}>
          {h.action}
        </button>
      }
    />
  ));
}

/**
 * The conversation nears or passes the local end's compaction line (9-04, 9-05): said before the
 * next message, with the compaction that makes room. The send always goes: with auto compaction
 * on, the local end compacts before any request past the line.
 */
export function ContextHint(props: { context: WireContext; onCompact: () => void }) {
  const c = props.context;
  if (c.contextUsed / c.contextLimit < c.warnRatio) return null;
  const pct = contextPct(c);
  const line = Math.round(c.compactRatio * 100);
  const over = overCompact(c);
  const title =
    over && !c.autoCompact
      ? `這個對話太長（${pct}%），請先壓縮或開新對話接續`
      : `這個對話太長（${pct}%）`;
  const desc = c.autoCompact
    ? over
      ? `已超過 ${line}% 自動壓縮門檻。下一次送給模型前，本機端會先自動壓縮較早的部分；也可以先手動壓縮。`
      : `到 ${line}% 時，每次送給模型前本機端會先自動壓縮較早的部分；也可以先手動壓縮。`
    : over
      ? `自動壓縮沒有開啟，對話已超過 ${line}%。模型可能因為內容太長而拒絕，請先壓縮或開新對話接續。`
      : `自動壓縮沒有開啟。到 ${line}% 以上時，模型可能因為內容太長而拒絕，請先壓縮或開新對話接續。`;
  return (
    <NoticeItem
      tone="warn"
      title={title}
      desc={desc}
      action={
        <button className="btn slim" type="button" onClick={props.onCompact}>
          開啟壓縮
        </button>
      }
    />
  );
}
