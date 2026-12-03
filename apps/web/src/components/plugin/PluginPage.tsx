import type { WireMcpServer } from "@tars/protocol";
import type { ReactNode } from "react";
import type { PluginKit } from "../../plugin/kit.ts";
import type { PluginAsk } from "../../plugin/requests.ts";
import type { PluginNotice, PluginState } from "../../plugin/state.ts";
import "./plugin.css";

/** The checkbox's words (M5-D16): the owner's trust, which mcp.add carries as trusted: true. */
export const TRUST_TITLE = "我已瞭解並希望繼續";
export const TRUST_TEXT =
  "請僅連線至你信任的伺服器；模型可能於查詢時傳出對話內容，且具寫入權限的工具仍受核准模式管制。";

export const NOT_HTTPS = "授權網址不是 HTTPS，已取消";
export const CHANGED_TEXT = (name: string) =>
  `${name} 的工具定義和釘選時不同，呼叫時都會出核准卡。確認新定義後，用「⋯」的「重新整理定義」`;

const TITLE = "Remote MCP 設定";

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

/**
 * Lucide's shapes, drawn here: Icon.tsx is in the first load, and lucide-react imported here would
 * give this chunk a module of its own beside the kit (see kit.ts).
 */
const GLYPHS = {
  back: <path d="m15 18-6-6 6-6" />,
  plus: (
    <>
      <path d="M5 12h14" />
      <path d="M12 5v14" />
    </>
  ),
  shield: (
    <>
      <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
      <path d="m9 12 2 2 4-4" />
    </>
  ),
  globe: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" />
      <path d="M2 12h20" />
    </>
  ),
  alert: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 8v4" />
      <path d="M12 16h.01" />
    </>
  ),
  more: (
    <>
      <circle cx="12" cy="12" r="1" />
      <circle cx="19" cy="12" r="1" />
      <circle cx="5" cy="12" r="1" />
    </>
  ),
  refresh: (
    <>
      <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
      <path d="M12 7v5l4 2" />
    </>
  ),
  retry: (
    <>
      <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
    </>
  ),
  ban: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="M4.929 4.929 19.07 19.071" />
    </>
  ),
  trash: (
    <>
      <path d="M3 6h18" />
      <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
      <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
    </>
  ),
  close: (
    <>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </>
  ),
} satisfies Record<string, ReactNode>;

function Glyph({ name, size = 16 }: { name: keyof typeof GLYPHS; size?: number }) {
  return (
    <svg
      className="mcp-glyph"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {GLYPHS[name]}
    </svg>
  );
}

/** The page's top line, in its words (M4 D10). */
function Notice({ notice: n }: { notice: PluginNotice }) {
  const error = n.kind === "error" || n.kind === "not_https";
  return (
    <p className={error ? "mcp-notice warn" : "mcp-notice"} role={error ? "alert" : "status"}>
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

const Code = ({ children }: { children: string }) => <code className="mcp-code">{children}</code>;

/**
 * The Remote MCP settings page (M4 D10, M5-D16): the owner's MCP servers in two groups, those
 * that need the owner and those in use, then the built-in plugins. It takes the main area beside
 * the sidebar. Out of the first load: everything here comes with this chunk.
 */
export default function PluginPage(props: {
  plugin: PluginState;
  phone: boolean;
  ask: PluginAsk;
  kit: PluginKit;
  onBack: () => void;
}) {
  const { plugin, phone, ask, kit } = props;
  // An operation is on its way: the page's buttons wait for it.
  const busy = Object.values(plugin.pending).some((w) => w !== "plugins" && w !== "list");
  const { useId, useState, Dialog, DialogContent, DialogTitle } = kit;
  const { Popover, PopoverClose, PopoverContent, PopoverTrigger } = kit;
  const id = useId();
  const [adding, setAdding] = useState(false);
  const [confirm, setConfirm] = useState<Confirm | undefined>(undefined);
  // T87(c): needs_auth alone needs the owner; an active server with an error stays in use.
  const waiting = plugin.servers.filter((s) => s.status === "needs_auth");
  const active = plugin.servers.filter((s) => s.status === "active");

  // The ⋯ menu: a popover of buttons. The page already loads Popover; a Menu here would pull
  // Base UI's menu, shared with the composer's lazy menus, into the first load.
  const item = (glyph: keyof typeof GLYPHS, label: string, act: () => void, warn = false) => (
    <PopoverClose className={warn ? "mcp-menu-item warn" : "mcp-menu-item"} onClick={act}>
      <Glyph name={glyph} size={14} />
      <span>{label}</span>
    </PopoverClose>
  );
  const menu = (s: WireMcpServer) => (
    <Popover>
      <PopoverTrigger
        className="mcp-icon-btn more"
        aria-label={`${s.name} 的更多動作`}
        disabled={busy}
      >
        <Glyph name="more" size={14} />
      </PopoverTrigger>
      <PopoverContent className="mcp-menu" align="end" sideOffset={6}>
        {s.status === "active" && s.lastError !== undefined
          ? item("retry", "重試連線", () => ask("reconnect", "mcp.reconnect", { server: s.name }))
          : null}
        {s.status === "active" ? (
          <>
            {item("refresh", "重新整理定義", () => setConfirm({ kind: "refresh", server: s.name }))}
            {item("ban", "取消連結", () => setConfirm({ kind: "unlink", server: s.name }))}
          </>
        ) : null}
        {item("trash", "刪除", () => setConfirm({ kind: "remove", server: s.name }), true)}
      </PopoverContent>
    </Popover>
  );

  const authTag = (s: WireMcpServer) => (
    <span className="mcp-tag warn">{s.pinnedAt === undefined ? "尚未授權" : "授權已過期"}</span>
  );
  const sha = (s: WireMcpServer) =>
    s.toolsSha256 === undefined ? "" : `· sha256: ${s.toolsSha256.slice(0, 8)}`;

  return (
    <main className={phone ? "mcp-page phone" : "mcp-page"} aria-labelledby={`${id}-title`}>
      <header className="mcp-top">
        {phone ? (
          <button className="mcp-icon-btn" type="button" aria-label="返回" onClick={props.onBack}>
            <Glyph name="back" size={18} />
          </button>
        ) : null}
        <div className="mcp-title">
          <h1 id={`${id}-title`}>{TITLE}</h1>
          {phone ? null : <p>僅支援遠端 HTTPS 搭配 OAuth 2.1（PKCE）</p>}
        </div>
        {phone ? (
          <button
            className="mcp-icon-btn"
            type="button"
            aria-label="新增伺服器"
            disabled={busy}
            onClick={() => setAdding(true)}
          >
            <Glyph name="plus" size={18} />
          </button>
        ) : (
          <button
            className="mcp-btn go pill"
            type="button"
            disabled={busy}
            onClick={() => setAdding(true)}
          >
            <Glyph name="plus" size={14} />
            新增伺服器
          </button>
        )}
      </header>
      <div className="mcp-scroll">
        <div className="mcp-col">
          {plugin.notice === undefined ? null : <Notice notice={plugin.notice} />}
          <p className="mcp-footnote">
            <Glyph name="shield" size={14} />
            {phone ? (
              <span>
                僅支援遠端 HTTPS MCP 搭配 OAuth 2.1（PKCE），連線時釘選 <Code>tools/list</Code>{" "}
                SHA-256。
              </span>
            ) : (
              <span>
                全系統僅支援遠端 HTTPS MCP（Streamable HTTP）搭配 OAuth 2.1（PKCE），連線時釘選{" "}
                <Code>tools/list</Code> SHA-256，模型透過 <Code>mcp_list</Code> /{" "}
                <Code>mcp_describe</Code> / <Code>mcp_call</Code> 呼叫。
              </span>
            )}
          </p>

          {waiting.length === 0 ? null : (
            <section className="mcp-section" aria-labelledby={`${id}-waiting`}>
              <h2 className="mcp-sec" id={`${id}-waiting`}>
                需處理
              </h2>
              <ul className="mcp-list warn">
                {waiting.map((s) => (
                  <li key={s.id} className="mcp-row">
                    <span className="mcp-ic">
                      <Glyph name="alert" />
                    </span>
                    <div className="mcp-row-text">
                      <div className="mcp-row-head">
                        <span className="mcp-name">{s.name}</span>
                        {phone ? authTag(s) : null}
                      </div>
                      <span className="mcp-sub">
                        {phone ? "Remote MCP · OAuth 2.1" : `${s.url} · OAuth 2.1`}
                      </span>
                    </div>
                    <div className="mcp-row-acts">
                      {phone ? null : authTag(s)}
                      <button
                        className="mcp-btn reconnect"
                        type="button"
                        disabled={busy}
                        onClick={() => ask("signin", "mcp.signin.start", { server: s.name })}
                      >
                        重新連線
                      </button>
                      {menu(s)}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className="mcp-section" aria-labelledby={`${id}-active`}>
            <div className="mcp-sec">
              <h2 id={`${id}-active`}>已啟用</h2>
              <span>{phone ? active.length : `${active.length} 個遠端伺服器`}</span>
            </div>
            {active.length === 0 ? (
              <p className="mcp-empty">還沒有啟用的遠端伺服器</p>
            ) : (
              <ul className="mcp-list">
                {active.map((s) => (
                  <li key={s.id} className="mcp-row">
                    <span className="mcp-ic">
                      <Glyph name="globe" />
                    </span>
                    <div className="mcp-row-text">
                      <div className="mcp-row-head">
                        <span className="mcp-name">{s.name}</span>
                        {s.lastError === undefined ? null : (
                          <span className="mcp-tag warn">連線錯誤</span>
                        )}
                      </div>
                      <span className="mcp-sub">
                        {phone ? "" : `${s.url} · OAuth 2.1 · `}
                        {`${s.tools ?? 0} 項工具（唯讀 ${s.readOnlyTools ?? 0}）${sha(s)}`}
                      </span>
                      {s.lastError === undefined ? null : (
                        <span className="mcp-sub error">{s.lastError}</span>
                      )}
                    </div>
                    <div className="mcp-row-acts">{menu(s)}</div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="mcp-section" aria-labelledby={`${id}-builtin`}>
            <h2 className="mcp-sec" id={`${id}-builtin`}>
              內建 Plugin
            </h2>
            <ul className="mcp-list">
              {plugin.plugins.map((p) => (
                <li key={p.id} className="mcp-row top">
                  <div className="mcp-row-text">
                    <div className="mcp-row-head">
                      <span className="mcp-name">{p.name}</span>
                      <span className="mcp-tag ok">已啟用</span>
                    </div>
                    <span className="mcp-sub">{`${p.package}@${p.version}`}</span>
                    <p className="mcp-text">{p.description}</p>
                    <span className="mcp-sub wrap">工具：{p.tools.join("、")}</span>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        </div>
      </div>

      {adding ? (
        <AddDialog
          kit={kit}
          phone={phone}
          error={plugin.addError}
          busy={busy}
          onClose={() => setAdding(false)}
          onAdd={(p) => ask("add", "mcp.add", p)}
        />
      ) : null}
      {confirm === undefined ? null : (
        <Dialog open onOpenChange={(o) => (o ? undefined : setConfirm(undefined))}>
          <DialogContent showCloseButton={false} className="mcp-modal confirm">
            <DialogTitle className="mcp-modal-title">{CONFIRM[confirm.kind].title}</DialogTitle>
            <p className="mcp-text">{CONFIRM[confirm.kind].text(confirm.server)}</p>
            <div className="mcp-modal-foot">
              <button className="mcp-btn pill" type="button" onClick={() => setConfirm(undefined)}>
                取消
              </button>
              <button
                className={confirm.kind === "refresh" ? "mcp-btn go pill" : "mcp-btn warn pill"}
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
    </main>
  );
}

function AddDialog(props: {
  kit: PluginKit;
  phone: boolean;
  error: string | undefined;
  busy: boolean;
  onClose: () => void;
  onAdd: (p: { name: string; url: string; description?: string; trusted: true }) => void;
}) {
  const { useId, useState, Dialog, DialogContent, DialogTitle } = props.kit;
  const id = useId();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [url, setUrl] = useState("");
  const [trusted, setTrusted] = useState(false);
  return (
    <Dialog open onOpenChange={(o) => (o ? undefined : props.onClose())}>
      <DialogContent
        showCloseButton={false}
        className={props.phone ? "mcp-modal add phone" : "mcp-modal add"}
      >
        <div className="mcp-modal-head">
          <DialogTitle className="mcp-modal-title">新增 Remote MCP 伺服器</DialogTitle>
          <button className="mcp-icon-btn" type="button" aria-label="關閉" onClick={props.onClose}>
            <Glyph name="close" size={14} />
          </button>
        </div>
        <form
          className="mcp-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!trusted) return;
            props.onAdd({
              name: name.trim(),
              url: url.trim(),
              ...(description.trim() === "" ? {} : { description: description.trim() }),
              trusted: true,
            });
          }}
        >
          <div className="mcp-field">
            <label className="mcp-field-label" htmlFor={`${id}-name`}>
              名稱
            </label>
            <input
              id={`${id}-name`}
              className="mcp-input"
              required
              pattern="[A-Za-z0-9_\-]{1,64}"
              maxLength={64}
              autoComplete="off"
              spellCheck={false}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="mcp-field">
            <label className="mcp-field-label" htmlFor={`${id}-desc`}>
              說明（選填）
            </label>
            <input
              id={`${id}-desc`}
              className="mcp-input"
              maxLength={500}
              placeholder="簡短說明此伺服器的用途"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <div className="mcp-field">
            <div className="mcp-field-label">
              <label htmlFor={`${id}-url`}>MCP 伺服器 URL</label>
              <span className="mcp-dim">僅限 HTTPS（Streamable HTTP）</span>
            </div>
            <input
              id={`${id}-url`}
              className="mcp-input"
              type="url"
              required
              maxLength={2048}
              placeholder="https://"
              autoComplete="off"
              spellCheck={false}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
          </div>
          <div className="mcp-field">
            <span className="mcp-field-label" id={`${id}-auth`}>
              身分驗證
            </span>
            {/* Not an input: the local end finds the flow; DCR is the only registration M4 has. */}
            <div className="mcp-field-ro" role="group" aria-labelledby={`${id}-auth`}>
              <span>OAuth 2.1（PKCE 自動偵測）</span>
              <span className="mcp-dim">DCR</span>
            </div>
          </div>
          <p className="mcp-risk">
            <Glyph name="alert" size={14} />
            <span>自訂 Remote MCP 伺服器會帶來風險，請確認端點可信。</span>
          </p>
          <label className="mcp-ack">
            <input
              type="checkbox"
              checked={trusted}
              onChange={(e) => setTrusted(e.target.checked)}
            />
            <span>
              <b>{TRUST_TITLE}</b>
              <span>{TRUST_TEXT}</span>
            </span>
          </label>
          {props.error === undefined ? null : (
            <p className="mcp-error" role="alert">
              {props.error}
            </p>
          )}
          <div className="mcp-modal-foot">
            <button className="mcp-btn pill" type="button" onClick={props.onClose}>
              取消
            </button>
            <button className="mcp-btn go pill" type="submit" disabled={!trusted || props.busy}>
              建立並前往授權
            </button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
