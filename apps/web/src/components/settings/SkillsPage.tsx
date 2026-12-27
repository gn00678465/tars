import type { WireStatus } from "@tars/protocol";
import { useState } from "react";
import { Icon } from "../Icon.tsx";
import { includes, Page, SearchField, Section, type Shell } from "./parts.tsx";

type Skill = NonNullable<WireStatus["skills"]>[number];

export function SkillsPage(props: {
  shell: Shell;
  /** Absent until status came, and from a local end that lists none. */
  skills: WireStatus["skills"];
  onBack: () => void;
}) {
  const skills = props.skills ?? [];
  const [query, setQuery] = useState("");
  // undefined: nothing pressed yet, so the first is open.
  const [picked, setPicked] = useState<string | null | undefined>(undefined);
  const shown = skills.filter((s) => includes(query, s.name, s.description));
  const groups = [
    { title: "目前啟用（網頁與本機）", list: shown.filter((s) => !s.localOnly) },
    { title: "僅限本機（tars claude）", list: shown.filter((s) => s.localOnly) },
  ];
  const open = picked === undefined ? groups.flatMap((g) => g.list)[0]?.name : picked;
  return (
    <Page
      shell={props.shell}
      title="Skills"
      sub="檢視目前本機 TARS 已載入的 Skills（唯讀）"
      onBack={props.onBack}
      {...(props.skills === undefined
        ? {}
        : { right: <span className="mcp-tag">共 {skills.length} 項</span> })}
    >
      {props.skills === undefined ? (
        <p className="set-none" role="status">
          還沒有收到本機端的 Skills 清單。
        </p>
      ) : (
        <>
          <SearchField label="篩選 skill 名稱或說明…" value={query} onChange={setQuery} />
          {shown.length === 0 ? (
            <div className="set-loading" role="status">
              <p>找不到符合條件的 skill。</p>
              <button className="mcp-btn" type="button" onClick={() => setQuery("")}>
                清除篩選
              </button>
            </div>
          ) : (
            groups.map((g) =>
              g.list.length === 0 ? null : (
                <Section
                  key={g.title}
                  title={g.title}
                  right={<span className="num">{g.list.length} 項</span>}
                >
                  <div className="set-card">
                    {g.list.map((s) => (
                      <SkillRow
                        key={s.name}
                        skill={s}
                        open={s.name === open}
                        onToggle={() => setPicked(s.name === open ? null : s.name)}
                      />
                    ))}
                  </div>
                </Section>
              ),
            )
          )}
        </>
      )}
      <p className="mcp-footnote">
        <Icon name="alert" size={14} />
        <span>
          Skills 由本機 <code className="mcp-code">$TARS_DATA_DIR/skills/</code>{" "}
          管理；網頁端僅提供唯讀檢視。
        </span>
      </p>
    </Page>
  );
}

function SkillRow(props: { skill: Skill; open: boolean; onToggle: () => void }) {
  const { skill: s, open } = props;
  const id = `skill-${s.name}`;
  return (
    <div className="set-skill">
      <button
        className="set-row"
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={props.onToggle}
      >
        <span className="set-skill-text">
          <span className="set-skill-head">
            <span className="set-label">{s.name}</span>
            {s.localOnly ? <span className="mcp-tag">僅限本機</span> : null}
          </span>
          {open ? null : <span className="set-skill-sub">{s.description}</span>}
        </span>
        <Icon name={open ? "chevron" : "chevron-right"} size={16} className="set-chev" />
      </button>
      <dl className="set-skill-more" id={id} hidden={!open}>
        <div>
          <dt>完整說明</dt>
          <dd>{s.description === "" ? "沒有說明" : s.description}</dd>
        </div>
        <div>
          <dt>可用環境</dt>
          <dd>{s.localOnly ? "僅限本機終端（tars claude）" : "網頁與本機"}</dd>
        </div>
        <div>
          <dt>檔案位置</dt>
          <dd>
            <code className="mcp-code">{`$TARS_DATA_DIR/skills/${s.name}/SKILL.md`}</code>
          </dd>
        </div>
      </dl>
    </div>
  );
}
