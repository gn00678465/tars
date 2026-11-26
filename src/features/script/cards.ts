import { SLUG } from "./metadata.ts";

/** Longest action line on a card, in characters; past it the line ends in "…". */
export const ACTION_CHARS = 120;
/** A value the template names that the call does not give. */
export const MISSING = "（未提供）";

const PLACEHOLDER = /\{([a-z0-9-]+)\}/g;

/**
 * [tool.tars.cards]: per subcommand, the line a card shows for one call. Every placeholder must
 * be a flag the script's args text writes as --name, so a misspelt one is caught here rather than
 * showing 「（未提供）」 on every card.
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

// Characters that would break the line or hide in it become a space: the value is the model's.
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Zs}]+/gu;
const clean = (v: string) => v.replace(UNSEEN, " ").trim();

/**
 * The card's line for this call, from the args after -- as the script gets them: the first word
 * is the subcommand, --flag value and --flag=value give values, a bare -- ends the flags.
 * Undefined when the subcommand has no line. A flag given twice shows both values, though the
 * script's argparse keeps the last: the owner sees each one.
 */
export function actionText(
  cards: Readonly<Record<string, string>>,
  args: readonly string[],
): string | undefined {
  const [sub, ...rest] = args;
  if (sub === undefined || !Object.hasOwn(cards, sub)) return undefined;
  const values = new Map<string, string[]>();
  const add = (k: string, v: string) => values.set(k, [...(values.get(k) ?? []), v]);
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
      }
    }
  }
  const line = (cards[sub] as string).replace(PLACEHOLDER, (_m, name: string) => {
    const got = (values.get(name) ?? []).map(clean).filter((v) => v !== "");
    return got.length === 0 ? MISSING : got.join("、");
  });
  const chars = Array.from(line);
  return chars.length > ACTION_CHARS ? `${chars.slice(0, ACTION_CHARS - 1).join("")}…` : line;
}
