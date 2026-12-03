// Layer 2's cache breakpoint: the <tars-context> block, after the tools and the system and before
// the last message, so a new conversation reads what an earlier one with the same context wrote.

const CONTEXT_HEAD = "<tars-context>\n";
/** Anthropic's limit on cache_control marks in one request. */
const MAX_MARKS = 4;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function marks(v: unknown, found: unknown[]): unknown[] {
  if (Array.isArray(v)) for (const x of v) marks(x, found);
  else if (isObj(v))
    for (const [k, x] of Object.entries(v)) {
      if (k === "cache_control") found.push(x);
      else marks(x, found);
    }
  return found;
}

/**
 * The body with a breakpoint on the first user <tars-context> block, its value copied from one
 * pi-ai already placed (so the TTL matches the system's); undefined to leave the body as it is.
 * No mark at all means the provider or the retention takes none (Gemini, OpenRouter's other
 * models, cache_ttl none). Never changes `payload`.
 */
export function withContextBreakpoint(payload: unknown): unknown {
  const placed = marks(payload, []);
  if (placed.length === 0 || placed.length >= MAX_MARKS) return undefined;
  const messages = isObj(payload) ? payload.messages : undefined;
  if (!Array.isArray(messages)) return undefined;
  for (const [i, m] of messages.entries()) {
    if (!isObj(m) || m.role !== "user" || !Array.isArray(m.content)) continue;
    const j = m.content.findIndex(
      (b) =>
        isObj(b) &&
        b.type === "text" &&
        typeof b.text === "string" &&
        b.text.startsWith(CONTEXT_HEAD),
    );
    if (j < 0) continue;
    if ((m.content[j] as Obj).cache_control !== undefined) return undefined;
    const copy = structuredClone(payload) as { messages: { content: Obj[] }[] };
    (copy.messages[i] as { content: Obj[] }).content[j] = {
      ...(m.content[j] as Obj),
      cache_control: structuredClone(placed[0]),
    };
    return copy;
  }
  return undefined;
}
