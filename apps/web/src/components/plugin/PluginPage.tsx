import type { McpToolPolicy, WireMcpServer, WireMcpTool } from "@tars/protocol";
import type { ReactNode } from "react";
import type { PluginKit } from "../../plugin/kit.ts";
import type { PluginAsk } from "../../plugin/requests.ts";
import type { PluginNotice, PluginState, ServerTools } from "../../plugin/state.ts";
import "./plugin.css";
import "../settings/settings.css";

/** The checkbox's words (M5-D16): the owner's trust, which mcp.add carries as trusted: true. */
export const TRUST_TITLE = "我已瞭解並希望繼續";
export const TRUST_TEXT =
  "請僅連線至你信任的伺服器；模型可能於查詢時傳出對話內容，且具寫入權限的工具仍受核准模式管制。";

export const NOT_HTTPS = "授權網址不是 HTTPS，已取消";
export const CHANGED_TEXT = (name: string) =>
  `${name} 的工具定義和釘選時不同，呼叫時都會出核准卡。確認新定義後，用「⋯」的「重新整理定義」`;

const TITLE = "Remote MCP";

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
  arrow: (
    <>
      <path d="m12 19-7-7 7-7" />
      <path d="M19 12H5" />
    </>
  ),
  menu: (
    <>
      <path d="M4 5h16" />
      <path d="M4 12h16" />
      <path d="M4 19h16" />
    </>
  ),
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
  forward: <path d="m9 18 6-6-6-6" />,
  copy: (
    <>
      <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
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
 * that need the owner and those in use; the built-in plugins have their own page (PluginsPage).
 * It takes the main area beside the sidebar. Out of the first load: everything here comes with
 * this chunk.
 */
export default function PluginPage(props: {
  plugin: PluginState;
  phone: boolean;
  ask: PluginAsk;
  kit: PluginKit;
  startAdding?: boolean;
  /** ☰, where the sidebar is not shown. */
  onMenu?: () => void;
  /** To 設定, which this page is under. */
  onBack: () => void;
  /** Opens one server's page, or goes back to the list. */
  onServer: (server: string | undefined) => void;
}) {
  const { plugin, phone, ask, kit } = props;
  // An operation is on its way: the page's buttons wait for it.
  const busy = Object.values(plugin.pending).some((w) => w !== "plugins" && w !== "list");
  const { useId, useState, Dialog, DialogContent, DialogTitle } = kit;
  const { Popover, PopoverClose, PopoverContent, PopoverTrigger } = kit;
  const id = useId();
  const [adding, setAdding] = useState(props.startAdding === true);
  const [confirm, setConfirm] = useState<Confirm | undefined>(undefined);
  // T87(c): needs_auth alone needs the owner; an active server with an error stays in use.
  const waiting = plugin.servers.filter((s) => s.status === "needs_auth");
  const open = plugin.servers.find((s) => s.name === plugin.server);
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

  const backBar = (
    <>
      {props.onMenu === undefined ? null : (
        <button
          className="mcp-icon-btn"
          type="button"
          aria-label="展開對話列表"
          onClick={props.onMenu}
        >
          <Glyph name="menu" size={20} />
        </button>
      )}
      <button className="set-back" type="button" aria-label="回到設定" onClick={props.onBack}>
        <Glyph name="arrow" />
        <span>設定</span>
      </button>
    </>
  );

  return (
    <main className={phone ? "mcp-page phone" : "mcp-page"} aria-labelledby={`${id}-title`}>
      {open !== undefined ? (
        <ServerPage
          kit={kit}
          server={open}
          tools={plugin.tools?.server === open.name ? plugin.tools : undefined}
          notice={plugin.notice}
          phone={phone}
          busy={busy}
          titleId={`${id}-title`}
          way={backBar}
          menu={menu(open)}
          onBack={() => props.onServer(undefined)}
          onSignIn={() => ask("signin", "mcp.signin.start", { server: open.name })}
          onRetry={() => ask("reconnect", "mcp.reconnect", { server: open.name })}
          onUnlink={() => setConfirm({ kind: "unlink", server: open.name })}
          onPolicy={(tools, policy) =>
            ask("policy", "mcp.tool.policy", { server: open.name, tools, policy })
          }
        />
      ) : (
        <>
          <header className="mcp-top">
            {backBar}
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
                      <li key={s.id} className="mcp-row link">
                        <span className="mcp-ic">
                          <Glyph name="alert" />
                        </span>
                        <div className="mcp-row-text">
                          <div className="mcp-row-head">
                            <button
                              className="mcp-name mcp-open"
                              type="button"
                              onClick={() => props.onServer(s.name)}
                            >
                              {s.name}
                            </button>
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
                          <span className="mcp-chev" aria-hidden="true">
                            <Glyph name="forward" size={14} />
                          </span>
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
                      <li key={s.id} className="mcp-row link">
                        <span className="mcp-ic">
                          <Glyph name="globe" />
                        </span>
                        <div className="mcp-row-text">
                          <div className="mcp-row-head">
                            <button
                              className="mcp-name mcp-open"
                              type="button"
                              onClick={() => props.onServer(s.name)}
                            >
                              {s.name}
                            </button>
                            {s.lastError === undefined ? (
                              <span className="mcp-tag ok">● 已連線</span>
                            ) : (
                              <span className="mcp-tag warn">● 連線錯誤</span>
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
                        <div className="mcp-row-acts">
                          {menu(s)}
                          <span className="mcp-chev" aria-hidden="true">
                            <Glyph name="forward" size={14} />
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          </div>
        </>
      )}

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
  onAdd: (p: {
    name: string;
    url: string;
    description?: string;
    clientId?: string;
    clientSecret?: string;
    trusted: true;
  }) => void;
}) {
  const { useId, useState, Dialog, DialogContent, DialogTitle } = props.kit;
  const id = useId();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [address, setAddress] = useState("");
  // https:// is drawn before the field, so one pasted with it loses it.
  const url = `https://${address.trim().replace(/^https:\/\//i, "")}`;
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [trusted, setTrusted] = useState(false);
  // A secret alone means nothing to the local end (mcp.add refuses it): the id is required then.
  const ownId = clientId.trim();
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
              url,
              ...(description.trim() === "" ? {} : { description: description.trim() }),
              ...(ownId === "" ? {} : { clientId: ownId }),
              ...(ownId === "" || clientSecret === "" ? {} : { clientSecret }),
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
            <div className="set-url">
              <span aria-hidden="true">https://</span>
              <input
                id={`${id}-url`}
                className="mcp-input"
                inputMode="url"
                required
                pattern="(https://)?((?!://).)+"
                title="只接受 https:// 的伺服器網址"
                maxLength={2040}
                placeholder="mcp.example.com/mcp"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                value={address}
                onChange={(e) => setAddress(e.target.value)}
              />
            </div>
          </div>
          <div className="mcp-field">
            <span className="mcp-field-label" id={`${id}-auth`}>
              身分驗證
            </span>
            {/* Not an input: the local end finds the flow; without a client below, it uses DCR. */}
            <div className="mcp-field-ro" role="group" aria-labelledby={`${id}-auth`}>
              <span>OAuth 2.1（PKCE 自動偵測）</span>
              <span className="mcp-dim">DCR</span>
            </div>
            {/* A client the owner registered, for servers without DCR (tokens.ts McpOwnClient). */}
            <details className="mcp-more">
              <summary>伺服器不支援 DCR？手動設定 client</summary>
              <div className="mcp-client">
                <div className="mcp-field">
                  <label className="mcp-field-label" htmlFor={`${id}-client-id`}>
                    Client ID
                  </label>
                  <input
                    id={`${id}-client-id`}
                    className="mcp-input"
                    maxLength={props.kit.MCP_CLIENT_ID_CHARS}
                    autoComplete="off"
                    spellCheck={false}
                    required={clientSecret !== ""}
                    value={clientId}
                    onChange={(e) => setClientId(e.target.value)}
                  />
                </div>
                <div className="mcp-field">
                  <div className="mcp-field-label">
                    <label htmlFor={`${id}-client-secret`}>Client secret（選填）</label>
                    <span className="mcp-dim">只存在本機 keyring</span>
                  </div>
                  <input
                    id={`${id}-client-secret`}
                    className="mcp-input"
                    type="password"
                    maxLength={props.kit.MCP_CLIENT_SECRET_CHARS}
                    autoComplete="off"
                    placeholder="public client 留空"
                    value={clientSecret}
                    onChange={(e) => setClientSecret(e.target.value)}
                  />
                </div>
                <div className="mcp-redirect">
                  <span className="mcp-dim">在 provider 登記這個 redirect URI</span>
                  <code className="mcp-code">{`${location.origin}/mcp/oauth/callback`}</code>
                </div>
              </div>
            </details>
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
            <button
              className="mcp-btn go pill"
              type="submit"
              disabled={!trusted || props.busy || name.trim() === "" || address.trim() === ""}
            >
              建立並前往授權
            </button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Each setting in words; default says what M4-D7 does for this tool. */
const POLICY_TEXT = (p: McpToolPolicy, readOnly: boolean) =>
  p === "ask" ? "每次詢問" : p === "allow" ? "自動放行" : readOnly ? "預設：不詢問" : "預設：詢問";

/** A native select dressed as a pill: the platform's own picker on a phone. */
function PolicySelect(props: {
  label: string;
  value: McpToolPolicy | "mixed";
  readOnly: boolean;
  /** A destructive tool takes no allow (M4-D7). */
  noAllow: boolean;
  disabled: boolean;
  onChange: (p: McpToolPolicy) => void;
}) {
  return (
    <span className="mcp-select">
      <select
        aria-label={props.label}
        value={props.value}
        disabled={props.disabled}
        onChange={(e) => props.onChange(e.target.value as McpToolPolicy)}
      >
        {props.value === "mixed" ? (
          <option value="mixed" disabled>
            自訂
          </option>
        ) : null}
        <option value="default">{POLICY_TEXT("default", props.readOnly)}</option>
        <option value="ask">每次詢問</option>
        {props.noAllow ? null : <option value="allow">自動放行</option>}
      </select>
    </span>
  );
}

/** One group of tools: a header with its count and one setting for all, then each tool. */
function ToolGroup(props: {
  name: string;
  readOnly: boolean;
  tools: readonly WireMcpTool[];
  busy: boolean;
  open: boolean;
  onToggle: () => void;
  onPolicy: (tools: string[], policy: McpToolPolicy) => void;
}) {
  const { tools } = props;
  const first = tools[0]?.policy ?? "default";
  const all = tools.every((t) => t.policy === first) ? first : "mixed";
  const listId = `mcp-group-${props.readOnly ? "read" : "write"}`;
  return (
    <div className="mcp-group">
      <div className="mcp-group-head">
        <button
          className="mcp-group-toggle"
          type="button"
          aria-expanded={props.open}
          aria-controls={listId}
          onClick={props.onToggle}
        >
          <span>{props.name}</span>
          <span className="mcp-count">{tools.length}</span>
          <Glyph name="forward" size={14} />
        </button>
        <PolicySelect
          label={`${props.name}全部`}
          value={all}
          readOnly={props.readOnly}
          noAllow={tools.every((t) => t.destructive)}
          disabled={props.busy}
          // A group's allow leaves its destructive tools as they are.
          onChange={(p) =>
            props.onPolicy(
              tools.filter((t) => p !== "allow" || !t.destructive).map((t) => t.name),
              p,
            )
          }
        />
      </div>
      <ul className="mcp-tools" id={listId} hidden={!props.open}>
        {tools.map((t) => (
          <li key={t.name} className="mcp-tool">
            <div className="mcp-row-text">
              <div className="mcp-row-head">
                <span className="mcp-name">{t.title ?? t.name}</span>
                {t.destructive ? <span className="mcp-tag warn">會刪改資料</span> : null}
              </div>
              {t.title === undefined ? null : <span className="mcp-sub">{t.name}</span>}
              {t.description === "" ? null : <p className="mcp-tool-text">{t.description}</p>}
            </div>
            <PolicySelect
              label={`${t.title ?? t.name} 的權限`}
              value={t.policy}
              readOnly={t.readOnly}
              noAllow={t.destructive}
              disabled={props.busy}
              onChange={(p) => props.onPolicy([t.name], p)}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** How many tools ask first, as M4-D7 decides it: by their setting, else by what they say they do. */
function toolsSummary(tools: readonly WireMcpTool[]): string {
  const asks = tools.filter(
    (t) => t.policy === "ask" || (t.policy === "default" && !t.readOnly),
  ).length;
  return `${tools.length} 項工具 · 會詢問 ${asks} · 不詢問 ${tools.length - asks}`;
}

const when = (ms: number) =>
  new Date(ms).toLocaleString("zh-TW", { dateStyle: "medium", timeStyle: "short" });

/**
 * One server's page (M4 D10): its actions at the top, as the list's ⋯ has them, its pinned tools
 * in two groups with the owner's setting for each, and what tars knows of it.
 */
function ServerPage(props: {
  kit: PluginKit;
  server: WireMcpServer;
  tools: ServerTools | undefined;
  notice: PluginNotice | undefined;
  phone: boolean;
  busy: boolean;
  titleId: string;
  way: ReactNode;
  menu: ReactNode;
  onBack: () => void;
  onSignIn: () => void;
  onRetry: () => void;
  onUnlink: () => void;
  onPolicy: (tools: string[], policy: McpToolPolicy) => void;
}) {
  const { server: s, tools, phone, busy } = props;
  const { useState } = props.kit;
  const [shut, setShut] = useState<Readonly<Record<string, boolean>>>({});
  const [copied, setCopied] = useState(false);
  const read = tools?.tools.filter((t) => t.readOnly) ?? [];
  const write = tools?.tools.filter((t) => !t.readOnly) ?? [];
  const primary =
    s.status === "needs_auth" ? (
      <button className="mcp-btn go pill" type="button" disabled={busy} onClick={props.onSignIn}>
        重新連線
      </button>
    ) : s.lastError !== undefined ? (
      <button className="mcp-btn pill" type="button" disabled={busy} onClick={props.onRetry}>
        重試連線
      </button>
    ) : (
      <button className="mcp-btn pill" type="button" disabled={busy} onClick={props.onUnlink}>
        取消連結
      </button>
    );
  const group = (name: string, readOnly: boolean, list: readonly WireMcpTool[]) =>
    list.length === 0 ? null : (
      <ToolGroup
        name={name}
        readOnly={readOnly}
        tools={list}
        busy={busy}
        open={shut[name] !== true}
        onToggle={() => setShut({ ...shut, [name]: shut[name] !== true })}
        onPolicy={props.onPolicy}
      />
    );
  return (
    <>
      <header className="mcp-top">
        {props.way}
        <div className="mcp-title">
          <h1 id={props.titleId}>{s.name}</h1>
          {phone ? null : <p>{s.url}</p>}
        </div>
        <div className="mcp-row-acts">
          {phone ? null : primary}
          {props.menu}
        </div>
      </header>
      <div className="mcp-scroll">
        <div className="mcp-col">
          <button className="mcp-to-list" type="button" onClick={props.onBack}>
            <Glyph name="arrow" size={14} />
            回到伺服器清單
          </button>
          {props.notice === undefined ? null : <Notice notice={props.notice} />}
          {/* On a phone the ⋯ holds 取消連結; only a state that needs the owner gets a button. */}
          {phone && (s.status === "needs_auth" || s.lastError !== undefined) ? (
            <div className="mcp-phone-acts">{primary}</div>
          ) : null}

          <section className="mcp-section" aria-labelledby={`${props.titleId}-info`}>
            <h2 className="mcp-sec" id={`${props.titleId}-info`}>
              資訊
            </h2>
            <dl className="mcp-info">
              <div>
                <dt>類別</dt>
                <dd>
                  {s.preset === "cloudflare-browser-run"
                    ? "預設：Cloudflare Browser Run"
                    : "自訂 Remote MCP"}
                </dd>
              </div>
              <div>
                <dt>狀態</dt>
                <dd>
                  {s.status === "needs_auth"
                    ? s.pinnedAt === undefined
                      ? "尚未授權"
                      : "授權已過期"
                    : s.lastError === undefined
                      ? "已連線"
                      : "連線錯誤"}
                </dd>
              </div>
              <div>
                <dt>身分驗證</dt>
                <dd>
                  {tools === undefined
                    ? "OAuth 2.1"
                    : tools.ownClient
                      ? "OAuth 2.1 · 手動設定的 client"
                      : "OAuth 2.1 · DCR"}
                </dd>
              </div>
              <div>
                <dt>MCP 網址</dt>
                <dd className="mcp-url">
                  <span>{s.url}</span>
                  <button
                    className="mcp-icon-btn"
                    type="button"
                    aria-label={copied ? "已複製網址" : "複製網址"}
                    title={copied ? "已複製" : "複製"}
                    onClick={() =>
                      void navigator.clipboard?.writeText(s.url).then(() => setCopied(true))
                    }
                  >
                    <Glyph name="copy" size={14} />
                  </button>
                </dd>
              </div>
              {s.pinnedAt === undefined ? null : (
                <div>
                  <dt>釘選時間</dt>
                  <dd>{when(s.pinnedAt)}</dd>
                </div>
              )}
              {s.toolsSha256 === undefined ? null : (
                <div>
                  <dt>tools/list SHA-256</dt>
                  <dd title={s.toolsSha256}>{s.toolsSha256.slice(0, 16)}…</dd>
                </div>
              )}
              {s.description === "" ? null : (
                <div>
                  <dt>說明</dt>
                  <dd>{s.description}</dd>
                </div>
              )}
              {s.lastError === undefined ? null : (
                <div>
                  <dt>上次錯誤</dt>
                  <dd className="error">{s.lastError}</dd>
                </div>
              )}
            </dl>
          </section>

          <section className="mcp-section" aria-labelledby={`${props.titleId}-tools`}>
            <div className="mcp-sec">
              <h2 id={`${props.titleId}-tools`}>工具權限</h2>
              {tools === undefined || tools.tools.length === 0 ? null : (
                <span>{toolsSummary(tools.tools)}</span>
              )}
            </div>
            <p className="mcp-text">
              tars
              呼叫這些工具前要不要先問你。唯讀依伺服器的標示；定義和釘選不同時一律詢問，標示會刪改資料的工具不能自動放行。
            </p>
            {s.pinnedAt === undefined ? (
              <p className="mcp-empty">授權並連線後才會列出工具</p>
            ) : tools === undefined ? (
              <p className="mcp-empty" role="status">
                載入工具中…
              </p>
            ) : tools.tools.length === 0 ? (
              <p className="mcp-empty">這個伺服器沒有提供工具</p>
            ) : (
              <div className="mcp-list mcp-groups">
                {group("唯讀", true, read)}
                {group("寫入／刪除", false, write)}
              </div>
            )}
          </section>
        </div>
      </div>
    </>
  );
}
