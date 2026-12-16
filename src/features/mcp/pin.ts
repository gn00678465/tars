import type { Tool } from "@earendil-works/pi-mcp";
import { canonicalJson } from "../../core/canonical-json.ts";
import { sha256 } from "../../core/hash.ts";

const byName = (a: Tool, b: Tool) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** The tools as pinned: sorted by name, every field kept, so any change to a definition shows. */
export const pinnedTools = (tools: readonly Tool[]): string =>
  canonicalJson(tools.toSorted(byName));

export const toolsSha256 = (tools: readonly Tool[]): string => sha256(pinnedTools(tools));
