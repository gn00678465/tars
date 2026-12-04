// A conversation's full access and allow-for-this-conversation rules (M5-D2, D9): kept only in
// this process's memory, so a restart, archiving or deleting the conversation takes them away.
import { ALLOW_LABEL_CHARS, MAX_CONVERSATION_ALLOWS } from "@tars/protocol";
import type { ScriptFields } from "../tars-tool.ts";
import type { McpFields } from "../types.ts";
import { newId } from "../store.ts";

export type Rule =
  | {
      readonly id: string;
      readonly kind: "script";
      readonly script: string;
      readonly version: string;
      readonly sub: string;
      readonly label: string;
      readonly sourceApprovalId: string;
    }
  | {
      readonly id: string;
      readonly kind: "mcp";
      readonly serverId: string;
      readonly tool: string;
      readonly toolsSha256: string;
      readonly label: string;
      readonly sourceApprovalId: string;
    };

export interface AccessSnapshot {
  readonly full: boolean;
  readonly allows: readonly { readonly id: string; readonly label: string }[];
}

/** The subcommand a rule compares: argv's first word after --, "" when there is none. */
export function subOf(argv: readonly string[]): string {
  const end = argv.indexOf("--");
  return end === -1 ? "" : (argv[end + 1] ?? "");
}

/** A rule for the card it came from; its id is new, its key what matchScript or matchMcp compare. */
export function ruleFor(fields: ScriptFields | McpFields, sourceApprovalId: string): Rule {
  if (fields.action === "mcp_call")
    return {
      id: newId(),
      kind: "mcp",
      serverId: fields.serverId,
      tool: fields.tool,
      toolsSha256: fields.toolsSha256,
      label: clipLabel(`${fields.server}/${fields.tool}`),
      sourceApprovalId,
    };
  const sub = subOf(fields.argv);
  return {
    id: newId(),
    kind: "script",
    script: fields.script,
    version: fields.version,
    sub,
    label: clipLabel(
      `${fields.script}${sub === "" ? "" : ` ${sub}`}（版本 ${fields.version.slice(0, 8)}）`,
    ),
    sourceApprovalId,
  };
}

/** Cut to conv.access's limit, never inside a surrogate pair. */
function clipLabel(text: string): string {
  if (text.length <= ALLOW_LABEL_CHARS) return text;
  const max = ALLOW_LABEL_CHARS - 1;
  const end = /[\uD800-\uDBFF]/.test(text[max - 1] ?? "") ? max - 1 : max;
  return `${text.slice(0, end)}…`;
}

const sameKey = (a: Rule, b: Rule) =>
  a.kind === "script" && b.kind === "script"
    ? a.script === b.script && a.version === b.version && a.sub === b.sub
    : a.kind === "mcp" &&
      b.kind === "mcp" &&
      a.serverId === b.serverId &&
      a.tool === b.tool &&
      a.toolsSha256 === b.toolsSha256;

export function createGrants(onChange: (convId: string) => void = () => {}) {
  const convs = new Map<string, { full: boolean; rules: Map<string, Rule> }>();
  const of = (convId: string) => {
    let c = convs.get(convId);
    if (c === undefined) {
      c = { full: false, rules: new Map() };
      convs.set(convId, c);
    }
    return c;
  };
  const rules = (convId: string): readonly Rule[] => [...(convs.get(convId)?.rules.values() ?? [])];

  return {
    full: (convId: string) => convs.get(convId)?.full === true,
    setFull(convId: string, on: boolean): void {
      if ((convs.get(convId)?.full === true) === on) return;
      of(convId).full = on;
      onChange(convId);
    },
    rules,
    /** The rule with the same key, when the conversation already has one. */
    existing: (convId: string, rule: Rule) => rules(convId).find((r) => sameKey(r, rule)),
    /**
     * false when the conversation is at MAX_CONVERSATION_ALLOWS; a rule with the same key is
     * kept. It tells no one: engine.decide adds it inside Pi's quiet callback and calls changed
     * after it.
     */
    addRule(convId: string, rule: Rule): boolean {
      const c = of(convId);
      if ([...c.rules.values()].some((r) => sameKey(r, rule))) return true;
      if (c.rules.size >= MAX_CONVERSATION_ALLOWS) return false;
      c.rules.set(rule.id, rule);
      return true;
    },
    changed: (convId: string) => onChange(convId),
    revoke(convId: string, ruleId: string): boolean {
      const c = convs.get(convId);
      if (c === undefined) return false;
      if (ruleId === "all") {
        if (c.rules.size === 0) return false;
        c.rules.clear();
      } else if (!c.rules.delete(ruleId)) return false;
      onChange(convId);
      return true;
    },
    matchScript(convId: string, fields: ScriptFields, sub: string): Rule | undefined {
      return rules(convId).find(
        (r) =>
          r.kind === "script" &&
          r.script === fields.script &&
          r.version === fields.version &&
          r.sub === sub,
      );
    },
    matchMcp(convId: string, fields: McpFields): Rule | undefined {
      return rules(convId).find(
        (r) =>
          r.kind === "mcp" &&
          r.serverId === fields.serverId &&
          r.tool === fields.tool &&
          r.toolsSha256 === fields.toolsSha256,
      );
    },
    clear(convId: string): void {
      const c = convs.get(convId);
      convs.delete(convId);
      if (c !== undefined && (c.full || c.rules.size > 0)) onChange(convId);
    },
    snapshot(convId: string): AccessSnapshot {
      return {
        full: convs.get(convId)?.full === true,
        allows: rules(convId).map((r) => ({ id: r.id, label: r.label })),
      };
    },
  };
}

export type Grants = ReturnType<typeof createGrants>;
