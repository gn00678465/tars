import type { WireMcpServer } from "@tars/protocol";
import type { PluginKit } from "../../plugin/kit.ts";
import type { PluginAsk } from "../../plugin/requests.ts";
import type { PluginNotice, PluginState } from "../../plugin/state.ts";
import "./plugin.css";

/** The checkbox's words, as tars mcp add --trust prints them (M4 D10). */
export const TRUST_TEXT =
  "我信任這個 MCP server：它的工具說明與結果會送給模型；標示唯讀的工具，呼叫時不會出核准卡。";

type Confirm = { readonly kind: "refresh" | "unlink" | "remove"; readonly server: string };

const CONFIRM: Record<Confirm["kind"], { title: string; text: (n: string) => string; ok: string }> =
  {
    refresh: {
      title: "重新整理定義",
      text: (n) => `改用 ${n} 目前的工具定義。之後標示唯讀的工具不再出核准卡。`,
      ok: "重新整理定義",
    },
    unlink: {
      title: "取消連結",
      text: (n) => `刪除 ${n} 的授權。之後要用，請重新連線。`,
      ok: "取消連結",
    },
    remove: {
      title: "刪除",
      text: (n) => `刪除 ${n} 與它的授權。`,
      ok: "刪除",
    },
  };

const KIND: Record<Confirm["kind"], "mcp.refresh" | "mcp.unlink" | "mcp.remove"> = {
  refresh: "mcp.refresh",
  unlink: "mcp.unlink",
  remove: "mcp.remove",
};

/** The page's top line, in its words (M4 D10). */
function Notice({ notice: n }: { notice: PluginNotice }) {
  const error = n.kind === "error" || n.kind === "not_https";
  return (
    <p
      className={error ? "plugin-notice error" : "plugin-notice"}
      role={error ? "alert" : "status"}
    >
      {n.kind === "error"
        ? n.text
        : n.kind === "not_https"
          ? NOT_HTTPS
          : n.kind === "connected"
            ? `已連線 ${n.server}`
            : CHANGED_TEXT(n.server)}
    </p>
  );
}

export const NOT_HTTPS = "授權網址不是 HTTPS，已取消";
export const CHANGED_TEXT = (name: string) =>
  `${name} 的工具定義和釘選時不同，呼叫時都會出核准卡。確認新定義後，用「⋯」的「重新整理定義」`;

const hostOf = (url: string) => (URL.canParse(url) ? new URL(url).host : url);

/**
 * The Plugin page (M4 D10, M5-D16): the built-in plugins, and the owner's MCP servers in two
 * groups, those that need the owner and those in use. Out of the first load: everything here
 * comes with this chunk.
 */
export default function PluginPage(props: {
  plugin: PluginState;
  phone: boolean;
  ask: PluginAsk;
  onClose: () => void;
  kit: PluginKit;
}) {
  const { plugin, ask, kit } = props;
  // An operation is on its way: the page's buttons wait for it.
  const busy = Object.values(plugin.pending).some((w) => w !== "plugins" && w !== "list");
  const { useId, useState, Panel, Dialog, DialogContent } = kit;
  const { DialogTitle, Popover, PopoverClose, PopoverContent, PopoverTrigger, clock } = kit;
  const titleId = useId();
  const [adding, setAdding] = useState(false);
  const [confirm, setConfirm] = useState<Confirm | undefined>(undefined);
  const waiting = plugin.servers.filter((s) => s.status === "needs_auth");
  const active = plugin.servers.filter((s) => s.status === "active");
  // The ⋯ menu: a popover of buttons. The page already loads Popover; a Menu here would pull
  // Base UI's menu, shared with the composer's lazy menus, into the first load.
  const item = (label: string, act: () => void) => (
    <PopoverClose className="plugin-menu-item" onClick={act}>
      {label}
    </PopoverClose>
  );
  const menu = (s: WireMcpServer) => (
    <Popover>
      <PopoverTrigger className="sg-icon-btn" aria-label={`${s.name} 的更多動作`} disabled={busy}>
        <span aria-hidden="true">⋯</span>
      </PopoverTrigger>
      <PopoverContent className="sg-popover plugin-menu" align="end">
        {s.status === "active" && s.lastError !== undefined
          ? item("重試連線", () => ask("reconnect", "mcp.reconnect", { server: s.name }))
          : null}
        {s.status === "active" ? (
          <>
            {item("重新整理定義", () => setConfirm({ kind: "refresh", server: s.name }))}
            {item("取消連結", () => setConfirm({ kind: "unlink", server: s.name }))}
          </>
        ) : null}
        {item("刪除", () => setConfirm({ kind: "remove", server: s.name }))}
      </PopoverContent>
    </Popover>
  );
  return (
    <Panel
      phone={props.phone}
      title="Plugin"
      titleId={titleId}
      wide
      onClose={props.onClose}
      foot={
        <button
          className="sg-btn sg-btn-primary"
          type="button"
          disabled={busy}
          onClick={() => setAdding(true)}
        >
          新增 MCP server
        </button>
      }
    >
      {plugin.notice === undefined ? null : <Notice notice={plugin.notice} />}
      <section className="plugin-section" aria-labelledby={`${titleId}-builtin`}>
        <h3 id={`${titleId}-builtin`}>內建 Plugin</h3>
        {plugin.plugins.map((p) => (
          <article key={p.id} className="plugin-card">
            <div className="plugin-card-head">
              <span className="plugin-name">{p.name}</span>
              <span className="sg-tag ok">已啟用</span>
            </div>
            <span className="plugin-meta mono">{`${p.package}@${p.version}`}</span>
            <p className="plugin-text">{p.description}</p>
            <span className="plugin-meta">工具：{p.tools.join("、")}</span>
          </article>
        ))}
      </section>
      <section className="plugin-section" aria-labelledby={`${titleId}-mcp`}>
        <h3 id={`${titleId}-mcp`}>MCP server</h3>
        {plugin.servers.length === 0 ? <p className="plugin-meta">還沒有接上 MCP server</p> : null}
        {waiting.length === 0 ? null : (
          <div className="plugin-group">
            <h4>需處理</h4>
            {waiting.map((s) => (
              <article key={s.id} className="plugin-card">
                <div className="plugin-card-head">
                  <span className="plugin-name">{s.name}</span>
                  <span className="sg-tag warn">
                    {s.pinnedAt === undefined ? "尚未授權" : "授權已過期"}
                  </span>
                  <span className="plugin-actions">
                    <button
                      className="sg-btn sg-btn-sm"
                      type="button"
                      disabled={busy}
                      onClick={() => ask("signin", "mcp.signin.start", { server: s.name })}
                    >
                      重新連線
                    </button>
                    {menu(s)}
                  </span>
                </div>
                <span className="plugin-meta mono">{hostOf(s.url)}</span>
                {s.description === "" ? null : <p className="plugin-text">{s.description}</p>}
              </article>
            ))}
          </div>
        )}
        {active.length === 0 ? null : (
          <div className="plugin-group">
            <h4>已啟用</h4>
            {active.map((s) => (
              <article key={s.id} className="plugin-card">
                <div className="plugin-card-head">
                  <span className="plugin-name">{s.name}</span>
                  {s.lastError === undefined ? null : (
                    <span className="sg-tag error">連線錯誤</span>
                  )}
                  <span className="plugin-actions">{menu(s)}</span>
                </div>
                <span className="plugin-meta mono">{hostOf(s.url)}</span>
                <span className="plugin-meta">
                  {`${s.tools ?? 0} 個工具，${s.readOnlyTools ?? 0} 個唯讀`}
                  {s.pinnedAt === undefined ? "" : ` · 釘選於 ${clock(s.pinnedAt)}`}
                </span>
                {s.description === "" ? null : <p className="plugin-text">{s.description}</p>}
                {s.lastError === undefined ? null : <p className="plugin-error">{s.lastError}</p>}
              </article>
            ))}
          </div>
        )}
      </section>
      {adding ? (
        <AddDialog
          kit={kit}
          error={plugin.addError}
          busy={busy}
          onClose={() => setAdding(false)}
          onAdd={(p) => ask("add", "mcp.add", p)}
        />
      ) : null}
      {confirm === undefined ? null : (
        <Dialog open onOpenChange={(o) => (o ? undefined : setConfirm(undefined))}>
          <DialogContent showCloseButton={false} className="plugin-dialog">
            <DialogTitle>{CONFIRM[confirm.kind].title}</DialogTitle>
            <p className="plugin-text">{CONFIRM[confirm.kind].text(confirm.server)}</p>
            <div className="plugin-dialog-foot">
              <button className="sg-btn" type="button" onClick={() => setConfirm(undefined)}>
                取消
              </button>
              <button
                className={
                  confirm.kind === "refresh" ? "sg-btn sg-btn-primary" : "sg-btn sg-btn-danger"
                }
                type="button"
                onClick={() => {
                  ask(confirm.kind, KIND[confirm.kind], { server: confirm.server });
                  setConfirm(undefined);
                }}
              >
                {CONFIRM[confirm.kind].ok}
              </button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </Panel>
  );
}

function AddDialog(props: {
  kit: PluginKit;
  error: string | undefined;
  busy: boolean;
  onClose: () => void;
  onAdd: (p: {
    name: string;
    url?: string;
    preset?: "cloudflare-browser-run";
    description?: string;
    trusted: true;
  }) => void;
}) {
  const { useId, useState, Dialog, DialogContent, DialogTitle } = props.kit;
  const id = useId();
  const [source, setSource] = useState<"preset" | "url">("preset");
  const [name, setName] = useState("cloudflare-browser");
  const [description, setDescription] = useState("");
  const [url, setUrl] = useState("");
  const [trusted, setTrusted] = useState(false);
  return (
    <Dialog open onOpenChange={(o) => (o ? undefined : props.onClose())}>
      <DialogContent showCloseButton={false} className="plugin-dialog">
        <DialogTitle>新增 MCP server</DialogTitle>
        <form
          className="plugin-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!trusted) return;
            props.onAdd({
              name: name.trim(),
              ...(source === "url"
                ? { url: url.trim() }
                : { preset: "cloudflare-browser-run" as const }),
              ...(description.trim() === "" ? {} : { description: description.trim() }),
              trusted: true,
            });
          }}
        >
          <fieldset>
            <legend>來源</legend>
            <label>
              <input
                type="radio"
                name={`${id}-source`}
                checked={source === "preset"}
                onChange={() => setSource("preset")}
              />
              Cloudflare Browser Run
            </label>
            <label>
              <input
                type="radio"
                name={`${id}-source`}
                checked={source === "url"}
                onChange={() => setSource("url")}
              />
              自訂 HTTPS 網址
            </label>
          </fieldset>
          <label>
            名稱
            <input
              className="plugin-input"
              required
              pattern="[A-Za-z0-9_\-]{1,64}"
              maxLength={64}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label>
            說明（選填）
            <input
              className="plugin-input"
              maxLength={500}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>
          {source === "url" ? (
            <label>
              HTTPS URL
              <input
                className="plugin-input"
                type="url"
                required
                maxLength={2048}
                placeholder="https://"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
            </label>
          ) : null}
          <p className="plugin-meta">用 OAuth 2.1（PKCE）授權，tars 不保存你的密碼。</p>
          <label className="plugin-trust">
            <input
              type="checkbox"
              checked={trusted}
              onChange={(e) => setTrusted(e.target.checked)}
            />
            {TRUST_TEXT}
          </label>
          {props.error === undefined ? null : (
            <p className="plugin-error" role="alert">
              {props.error}
            </p>
          )}
          <div className="plugin-dialog-foot">
            <button className="sg-btn" type="button" onClick={props.onClose}>
              取消
            </button>
            <button
              className="sg-btn sg-btn-primary"
              type="submit"
              disabled={!trusted || props.busy}
            >
              建立並前往授權
            </button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
