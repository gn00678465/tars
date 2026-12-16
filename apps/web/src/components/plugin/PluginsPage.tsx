import type { WirePlugin } from "@tars/protocol";
import { useId } from "react";
import "./plugin.css";

/**
 * The built-in plugins, apart from the MCP servers (M4 D2): tars lists them in plugin.list, they
 * are always on, and the page can neither add nor remove one. Out of the first load.
 */
export default function PluginsPage(props: {
  plugins: readonly WirePlugin[];
  phone: boolean;
  onBack: () => void;
}) {
  const { plugins, phone } = props;
  const id = useId();
  return (
    <main className={phone ? "mcp-page phone" : "mcp-page"} aria-labelledby={`${id}-title`}>
      <header className="mcp-top">
        {phone ? (
          <button className="mcp-icon-btn" type="button" aria-label="返回" onClick={props.onBack}>
            <svg
              className="mcp-glyph"
              width={18}
              height={18}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m15 18-6-6 6-6" />
            </svg>
          </button>
        ) : null}
        <div className="mcp-title">
          <h1 id={`${id}-title`}>Plugin</h1>
          {phone ? null : <p>隨 tars 安裝，一律啟用；網頁無法新增或移除</p>}
        </div>
      </header>
      <div className="mcp-scroll">
        <div className="mcp-col">
          <section className="mcp-section" aria-labelledby={`${id}-builtin`}>
            <h2 className="mcp-sec" id={`${id}-builtin`}>
              內建 Plugin
            </h2>
            <ul className="mcp-list">
              {plugins.map((p) => (
                <li key={p.id} className="mcp-row top">
                  <div className="mcp-row-text">
                    <div className="mcp-row-head">
                      <span className="mcp-name">{p.name}</span>
                      <span className="mcp-tag ok">已啟用</span>
                    </div>
                    <span className="mcp-sub">{`${p.package}@${p.version}`}</span>
                    <p className="mcp-text">{p.description}</p>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        </div>
      </div>
    </main>
  );
}
