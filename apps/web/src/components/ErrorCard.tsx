import { asProvider, type ByokProvider } from "../byok/providers.ts";
import { REASONS, type Data } from "../reasons.ts";
import { CopyCommand } from "./CopyCommand.tsx";
import { NoticeItem } from "./NoticeItem.tsx";
import { providerName } from "./StatusBar.tsx";

/**
 * ui_spec 5.6: what happened, what it means, and what fixes it: the provider's settings page when
 * the local end has one, with the terminal's command behind it, else the command.
 */
export function ErrorCard(props: {
  code: string;
  provider: string | undefined;
  data?: Data;
  /** Opens a provider's settings page; absent from a local end whose keys are set only there. */
  onProvider?: ((provider: ByokProvider) => void) | undefined;
}) {
  const reason = REASONS[props.code];
  const d = props.data ?? {};
  // The provider the local end names, else the conversation's when the page knows it; otherwise
  // words, or a placeholder to fill in for the command.
  const provider = typeof d.provider === "string" ? d.provider : props.provider;
  const fix = reason?.fix?.(provider ?? "<provider>");
  const named = provider === undefined ? "這家 provider" : providerName(provider);
  const title = reason?.title?.(named, d);
  const known = asProvider(provider);
  const { onProvider } = props;
  const inSettings = known === undefined || onProvider === undefined ? undefined : reason?.settings;
  const desc = inSettings?.(named) ?? reason?.desc?.(named, d);
  const command = fix === undefined ? null : <CopyCommand command={fix} />;
  return (
    <NoticeItem
      tone={reason?.tone ?? "error"}
      role="status"
      title={title ?? reason?.text ?? `錯誤：${props.code}`}
      {...(desc === undefined ? {} : { desc })}
    >
      {inSettings === undefined || known === undefined ? (
        command
      ) : (
        <div className="notice-fix">
          <button className="btn go" type="button" onClick={() => onProvider?.(known)}>
            前往 {named} 設定
          </button>
          <details>
            <summary>改用終端指令</summary>
            {command}
          </details>
        </div>
      )}
    </NoticeItem>
  );
}
