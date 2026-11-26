/**
 * The user message `/<skill> [content]` sends, from the terminal's tars chat and from the web
 * page alike: one wording, so the model sees the same request from both.
 */
export function skillInvocationText(name: string, content: string): string {
  const head = `${HEAD}${name}${TAIL}`;
  return content === "" ? head : `${head}\n\n${content}`;
}

const HEAD = "請用 skill「";
const TAIL = "」處理下面的內容。先用 skill_load 讀它。";
/** A name `/<name>` can send (slashOf's), without the brackets that would make the wording ambiguous. */
const NAME = /^[^\s/「」]+$/;

/**
 * The skill and content a message was sent with, for showing it as the owner typed it; undefined
 * for anything skillInvocationText could not have made. Exact: content was trimmed before it
 * went, and the text must come back the same, so a sentence typed to look like one is not taken.
 */
export function parseSkillInvocation(text: string): { name: string; content: string } | undefined {
  if (!text.startsWith(HEAD)) return undefined;
  const end = text.indexOf(TAIL, HEAD.length);
  if (end < 0) return undefined;
  const name = text.slice(HEAD.length, end);
  if (!NAME.test(name)) return undefined;
  const rest = text.slice(end + TAIL.length);
  const content = rest.startsWith("\n\n") ? rest.slice(2) : rest;
  if (rest !== "" && (content === "" || content !== content.trim())) return undefined;
  return skillInvocationText(name, content) === text ? { name, content } : undefined;
}

/** What the owner typed: `/<name> <content>`, or `/<name>` alone. Anything else as it is. */
export function shownUserText(text: string): string {
  const s = parseSkillInvocation(text);
  if (s === undefined) return text;
  return s.content === "" ? `/${s.name}` : `/${s.name} ${s.content}`;
}
