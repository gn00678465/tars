import type { WireStatus } from "@tars/protocol";
import { useEffect, useState } from "react";
import type { Point } from "../../halo/Halo.tsx";
import {
  asProvider,
  type ByokProvider,
  type ByokProviderState,
  PROVIDERS,
} from "../../byok/providers.ts";
import { loadText } from "../../byok/text.ts";
import type { Byok } from "../../byok/useByok.ts";
import type { SettingsRoute } from "../../settings/route.ts";
import { AddItem } from "./AddItem.tsx";
import { ThemePage, VoicePage } from "./EffectPages.tsx";
import { Page, RowButton, Section, type Shell } from "./parts.tsx";
import { ProviderPage } from "./ProviderPage.tsx";
import { SkillsPage } from "./SkillsPage.tsx";

const TOAST_MS = 6_000;

interface Mcp {
  readonly count: number;
  readonly onOpen: () => void;
  readonly onAdd: () => void;
}

/** 設定 and the pages under it but mcp's, which is the Plugin state's (plugin/state.ts). */
export default function SettingsPage(props: {
  route: SettingsRoute;
  phone: boolean;
  onMenu?: () => void;
  /** Absent from a local end that takes no byok.*. */
  byok: Byok | undefined;
  modelsAt: string | undefined;
  skills: WireStatus["skills"];
  mcp?: Mcp;
  onRoute: (to: SettingsRoute) => void;
  onPreview: (point: Point | null) => void;
}) {
  const { route, byok, onRoute } = props;
  const [added, setAdded] = useState<ByokProvider | undefined>(undefined);
  const [toast, setToast] = useState<{ readonly text: string } | undefined>(undefined);
  useEffect(() => {
    if (toast === undefined) return;
    const t = setTimeout(() => setToast(undefined), TOAST_MS);
    return () => clearTimeout(t);
  }, [toast]);
  const shell: Shell = {
    phone: props.phone,
    ...(props.onMenu === undefined ? {} : { onMenu: props.onMenu }),
  };
  const home = () => {
    setAdded(undefined);
    onRoute("home");
  };
  const provider = asProvider(route);
  const page = () => {
    if (route === "theme")
      return <ThemePage shell={shell} onBack={home} onPreview={props.onPreview} />;
    if (route === "voice") return <VoicePage shell={shell} onBack={home} />;
    if (route === "skills") return <SkillsPage shell={shell} skills={props.skills} onBack={home} />;
    if (provider !== undefined && byok !== undefined)
      return (
        <ProviderPage
          key={provider}
          shell={shell}
          provider={provider}
          byok={byok}
          modelsAt={props.modelsAt}
          added={added === provider}
          onToast={(text) => setToast({ text })}
          onBack={home}
        />
      );
    return (
      <Home
        shell={shell}
        byok={byok}
        skills={props.skills}
        {...(props.mcp === undefined ? {} : { mcp: props.mcp })}
        onRoute={onRoute}
        onAdded={(p) => {
          setAdded(p);
          onRoute(p);
        }}
      />
    );
  };
  return (
    <>
      {page()}
      <div className="set-toasts" role="status" aria-live="polite">
        {toast === undefined ? null : <p className="set-toast">{toast.text}</p>}
      </div>
    </>
  );
}

/** A locked keyring answers for all four alike: then the ones turned on are the owner's. */
const isSetUp = (p: ByokProviderState) =>
  p.key.state === "set" || (p.key.state === "unavailable" && p.enabled);

function ProviderTag({ state: p }: { state: ByokProviderState }) {
  if (p.key.state === "unavailable") return <span className="mcp-tag warn">● 金鑰庫鎖住</span>;
  return p.enabled ? (
    <span className="mcp-tag ok">可用</span>
  ) : (
    <span className="mcp-tag">未啟用</span>
  );
}

function Home(props: {
  shell: Shell;
  byok: Byok | undefined;
  skills: WireStatus["skills"];
  mcp?: Mcp;
  onRoute: (to: SettingsRoute) => void;
  onAdded: (provider: ByokProvider) => void;
}) {
  const { byok, mcp, onRoute } = props;
  const [adding, setAdding] = useState(false);
  const known = byok?.data?.providers.filter(isSetUp) ?? [];
  return (
    <Page shell={props.shell} title="設定">
      <Section title="偏好設定">
        <div className="set-card">
          <RowButton icon="zap" name="主題設定" value="光環特效" onClick={() => onRoute("theme")} />
          <RowButton icon="mic" name="語音輸入" value="轉寫模式" onClick={() => onRoute("voice")} />
        </div>
        <p className="set-note">這兩項只存在這個瀏覽器，換裝置要重新設定。</p>
      </Section>
      <Section title="項目">
        <div className="set-card">
          {PROVIDERS.flatMap((info) => {
            const p = known.find((x) => x.id === info.id);
            return p === undefined
              ? []
              : [
                  <RowButton
                    key={info.id}
                    badge={info.badge}
                    name={info.name}
                    value={<ProviderTag state={p} />}
                    onClick={() => onRoute(info.id)}
                  />,
                ];
          })}
          {byok === undefined || byok.data !== undefined ? null : (
            <div className="set-row static" role="status">
              <span className="set-name dim">{loadText(byok)}</span>
              {byok.live && byok.failed !== undefined ? (
                <button className="mcp-btn" type="button" onClick={() => void byok.reload()}>
                  重新載入
                </button>
              ) : null}
            </div>
          )}
          {mcp === undefined ? null : (
            <RowButton icon="globe" name="MCP" value={mcp.count} onClick={mcp.onOpen} />
          )}
          <RowButton
            icon="puzzle"
            name="Skills"
            {...(props.skills === undefined ? {} : { value: props.skills.length })}
            onClick={() => onRoute("skills")}
          />
          {byok === undefined && mcp === undefined ? null : (
            <RowButton icon="plus" name="在此新增" plain onClick={() => setAdding(true)} />
          )}
        </div>
      </Section>
      {adding ? (
        <AddItem
          phone={props.shell.phone}
          byok={byok}
          {...(mcp === undefined ? {} : { onMcp: mcp.onAdd })}
          onExisting={onRoute}
          onAdded={props.onAdded}
          onClose={() => setAdding(false)}
        />
      ) : null}
    </Page>
  );
}
