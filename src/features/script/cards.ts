import { ACTION_TEXT_CHARS } from "@tars/protocol";
import { SLUG } from "./metadata.ts";

/** Longest value inside its 「」, in characters; past it the value ends in "…". */
export const VALUE_CHARS = 40;
/** A value the template names that the call does not give. */
export const MISSING = "（未提供）";

const PLACEHOLDER = /\{([a-z0-9-]+)\}/g;
// Each value goes inside these, so a value cannot pass for the template's own words.
const OPEN = "「";
const CLOSE = "」";

/**
 * [tool.tars.cards]: per subcommand, the line a card shows for one call. Every placeholder must
 * be a flag the script's args text writes as --name, so a misspelt one is caught here rather than
 * showing 「（未提供）」 on every card. The template may not use 「」: they mark the values.
 */
export function parseCards(
  value: unknown,
  args: string,
  problems: string[],
): Readonly<Record<string, string>> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    problems.push("[tool.tars.cards] must be a table of subcommand = line");
    return {};
  }
  const cards: Record<string, string> = {};
  for (const [sub, line] of Object.entries(value)) {
    const at = `[tool.tars.cards] ${sub}`;
    if (!SLUG.test(sub)) problems.push(`${at}: the key must be a subcommand name`);
    else if (typeof line !== "string" || line.trim() === "" || /[\n\r]/.test(line))
      problems.push(`${at} must be one non-empty line`);
    else if (/[{}]/.test(line.replace(PLACEHOLDER, "")))
      problems.push(`${at}: write a placeholder as {flag}, with a-z, 0-9 and -`);
    else if (line.includes(OPEN) || line.includes(CLOSE))
      problems.push(`${at}: ${OPEN}${CLOSE} are kept for the values; use other brackets`);
    else {
      const unknown = [...line.matchAll(PLACEHOLDER)]
        .map((m) => m[1] as string)
        .find((name) => !new RegExp(`(?<![\\w-])--${name}(?![\\w-])`).test(args));
      if (unknown === undefined) cards[sub] = line;
      else problems.push(`${at}: {${unknown}} is not a flag args names (--${unknown})`);
    }
  }
  return cards;
}

// What would break the line or print as nothing becomes a space: controls, format characters,
// separators, every space, and the fillers outside those classes (Hangul, Mongolian, Braille).
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Zs}ᅟᅠ᠎⠀ㅤﾠ]+/gu;
/** Flags the line does not name, listed by name up to this many; more are only counted. */
export const NAMED_OTHERS = 2;
/** A flag name shown as it is; any other is only counted. */
const PLAIN_FLAG = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

function shown(v: string): string {
  const chars = Array.from(
    v.replace(UNSEEN, " ").trim().replaceAll(OPEN, "『").replaceAll(CLOSE, "』"),
  );
  const cut =
    chars.length > VALUE_CHARS ? `${chars.slice(0, VALUE_CHARS - 1).join("")}…` : chars.join("");
  return `${OPEN}${cut}${CLOSE}`;
}

/**
 * The card's line for this call, from the args after -- as the script gets them: the first word
 * is the subcommand, --flag value and --flag=value give values, a bare -- ends the flags. Each
 * value sits in 「」 and is cut on its own. After the line: the template's flags given more than
 * once (all values shown; argparse keeps the last), and the flags it does not name: by name only,
 * or, past NAMED_OTHERS of them, their count.
 * Undefined when the subcommand has no line, or the line is over the protocol's limit: the card
 * then shows the script's summary rather than a line cut short.
 */
export function actionText(
  cards: Readonly<Record<string, string>>,
  args: readonly string[],
): string | undefined {
  const [sub, ...rest] = args;
  if (sub === undefined || !Object.hasOwn(cards, sub)) return undefined;
  const template = cards[sub] as string;
  const values = new Map<string, string[]>();
  const given: string[] = [];
  const add = (k: string, v?: string) => {
    if (!given.includes(k)) given.push(k);
    if (v !== undefined) values.set(k, [...(values.get(k) ?? []), v]);
  };
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i] as string;
    if (t === "--") break;
    if (!t.startsWith("--")) continue;
    const eq = t.indexOf("=");
    if (eq > 2) add(t.slice(2, eq), t.slice(eq + 1));
    else {
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        add(t.slice(2), next);
        i++;
      } else add(t.slice(2));
    }
  }
  const named = new Set([...template.matchAll(PLACEHOLDER)].map((m) => m[1] as string));
  let line = template.replace(PLACEHOLDER, (_m, name: string) => {
    const got = values.get(name) ?? [];
    return got.length === 0 ? MISSING : got.map(shown).join("、");
  });
  const twice = [...named].filter((k) => (values.get(k)?.length ?? 0) > 1);
  if (twice.length > 0) line += `；重複旗標：${twice.map((k) => `--${k}`).join("、")}`;
  const others = given.filter((k) => !named.has(k));
  const plain = others.filter((k) => PLAIN_FLAG.test(k));
  const odd = others.length - plain.length;
  // Past NAMED_OTHERS only the count: a template that leaves the accounts to 細節 would
  // otherwise end every card in the same list of names (owner, 2026-11-26).
  if (others.length > NAMED_OTHERS) line += `；另有 ${others.length} 個旗標，見細節`;
  else if (others.length > 0)
    line += `；另有旗標：${[...plain.map((k) => `--${k}`), ...(odd === 0 ? [] : [`${odd} 個名稱特殊的旗標`])].join("、")}`;
  return line.length > ACTION_TEXT_CHARS ? undefined : line;
}
