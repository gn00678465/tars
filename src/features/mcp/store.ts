/**
 * The only reader and writer of mcp_servers. Writes that move a counter run inside the server's
 * serial lock (serial.ts); this file only runs the SQL.
 *
 * Two counters, because they guard different things. auth_epoch names whose credentials the
 * keyring holds: every keyring write compares it, so an operation that started before an unlink
 * or a removal cannot store a token afterwards. generation names the connection and the approvals
 * bound to it. Refreshing the definitions moves only generation: a token refresh in flight on the
 * old connection must still be able to save its rotated refresh token, or the owner would have to
 * sign in again.
 */
import type { Database } from "bun:sqlite";
import type { Preset } from "./url.ts";

export type McpStatus = "needs_auth" | "active";

export interface McpServerRow {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly description: string;
  readonly preset: Preset | null;
  readonly status: McpStatus;
  readonly summary: string;
  readonly pinned_tools_sha256: string | null;
  readonly pinned_tools_json: string | null;
  readonly pinned_at: number | null;
  readonly auth_epoch: number;
  readonly generation: number;
  readonly last_error: string | null;
  readonly last_error_at: number | null;
  readonly created_at: number;
  readonly updated_at: number;
}

export const NAME = /^[A-Za-z0-9_-]{1,64}$/;
export const DESCRIPTION_CHARS = 500;
/** The owner's client id and secret (tokens.ts McpOwnClient). */
export const CLIENT_ID_CHARS = 512;
export const CLIENT_SECRET_CHARS = 512;
export const SUMMARY_CHARS = 200;
export const ERROR_CHARS = 500;
export const MAX_SERVERS = 32;

export const clip = (text: string, chars: number) =>
  text.length <= chars ? text : `${text.slice(0, chars - 1)}…`;

export const byId = (db: Database, id: string): McpServerRow | undefined =>
  db.query<McpServerRow, [string]>("SELECT * FROM mcp_servers WHERE id = ?").get(id) ?? undefined;

/** Names are unique without regard to case. */
export const byName = (db: Database, name: string): McpServerRow | undefined =>
  db.query<McpServerRow, [string]>("SELECT * FROM mcp_servers WHERE name = ?").get(name) ??
  undefined;

export const byUrl = (db: Database, url: string): McpServerRow | undefined =>
  db.query<McpServerRow, [string]>("SELECT * FROM mcp_servers WHERE url = ?").get(url) ?? undefined;

export const all = (db: Database): McpServerRow[] =>
  db.query<McpServerRow, []>("SELECT * FROM mcp_servers ORDER BY name COLLATE NOCASE, id").all();

export const count = (db: Database): number =>
  db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM mcp_servers").get()?.n ?? 0;

export function insert(
  db: Database,
  r: {
    id: string;
    name: string;
    url: string;
    description: string;
    preset: Preset | undefined;
    now: number;
  },
): void {
  db.run(
    `INSERT INTO mcp_servers (id, name, url, description, preset, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'needs_auth', ?, ?)`,
    [r.id, r.name, r.url, r.description, r.preset ?? null, r.now, r.now],
  );
}

export function setError(db: Database, id: string, message: string | null, now: number): void {
  db.run("UPDATE mcp_servers SET last_error = ?, last_error_at = ?, updated_at = ? WHERE id = ?", [
    message === null ? null : clip(message, ERROR_CHARS),
    message === null ? null : now,
    now,
    id,
  ]);
}

/** Authorization expired or was revoked: keep the pin, so signing in again changes nothing about it. */
export function markNeedsAuth(db: Database, id: string, message: string, now: number): void {
  db.run(
    `UPDATE mcp_servers SET status = 'needs_auth', last_error = ?, last_error_at = ?, updated_at = ?
     WHERE id = ?`,
    [clip(message, ERROR_CHARS), now, now, id],
  );
}

/** unlink and remove: the credentials and the connection bound to them are gone. */
export function unlinkRow(db: Database, id: string, now: number): void {
  db.run(
    `UPDATE mcp_servers SET status = 'needs_auth', last_error = NULL, last_error_at = NULL,
       auth_epoch = auth_epoch + 1, generation = generation + 1, updated_at = ?
     WHERE id = ?`,
    [now, id],
  );
}

/** A sign-in completed: active, and the pin written only when the row has none yet. */
export function activate(
  db: Database,
  r: { id: string; sha256: string; toolsJson: string; summary: string; now: number },
): void {
  db.run(
    `UPDATE mcp_servers SET status = 'active', last_error = NULL, last_error_at = NULL,
       summary = ?,
       pinned_tools_json = CASE WHEN pinned_tools_sha256 IS NULL THEN ? ELSE pinned_tools_json END,
       pinned_at = CASE WHEN pinned_tools_sha256 IS NULL THEN ? ELSE pinned_at END,
       pinned_tools_sha256 = COALESCE(pinned_tools_sha256, ?),
       auth_epoch = auth_epoch + 1, generation = generation + 1, updated_at = ?
     WHERE id = ?`,
    [clip(r.summary, SUMMARY_CHARS), r.toolsJson, r.now, r.sha256, r.now, r.id],
  );
}

/** The owner's refresh of the definitions: the only write over an existing pin. */
export function repin(
  db: Database,
  r: { id: string; sha256: string; toolsJson: string; summary: string; now: number },
): void {
  db.run(
    `UPDATE mcp_servers SET pinned_tools_sha256 = ?, pinned_tools_json = ?, pinned_at = ?,
       summary = ?, last_error = NULL, last_error_at = NULL, generation = generation + 1,
       updated_at = ?
     WHERE id = ?`,
    [r.sha256, r.toolsJson, r.now, clip(r.summary, SUMMARY_CHARS), r.now, r.id],
  );
}

export function bumpEpochs(db: Database, id: string, now: number): void {
  db.run(
    `UPDATE mcp_servers SET auth_epoch = auth_epoch + 1, generation = generation + 1, updated_at = ?
     WHERE id = ?`,
    [now, id],
  );
}

export const deleteRow = (db: Database, id: string): void => {
  db.run("DELETE FROM mcp_servers WHERE id = ?", [id]);
};

/** The owner's setting for each tool of a server that has one; absent is default. */
export type ToolPolicy = "ask" | "allow";

export const toolPolicies = (db: Database, id: string): Map<string, ToolPolicy> =>
  new Map(
    db
      .query<{ tool: string; policy: ToolPolicy }, [string]>(
        "SELECT tool, policy FROM mcp_tool_policies WHERE server_id = ?",
      )
      .all(id)
      .map((r) => [r.tool, r.policy]),
  );

export const toolPolicy = (db: Database, id: string, tool: string): ToolPolicy | undefined =>
  db
    .query<{ policy: ToolPolicy }, [string, string]>(
      "SELECT policy FROM mcp_tool_policies WHERE server_id = ? AND tool = ?",
    )
    .get(id, tool)?.policy;

/** Sets `tools` to one policy in one transaction; default deletes their rows. */
export function setToolPolicies(
  db: Database,
  r: { id: string; tools: readonly string[]; policy: ToolPolicy | "default"; now: number },
): void {
  db.transaction(() => {
    for (const tool of r.tools)
      if (r.policy === "default")
        db.run("DELETE FROM mcp_tool_policies WHERE server_id = ? AND tool = ?", [r.id, tool]);
      else
        db.run(
          `INSERT INTO mcp_tool_policies (server_id, tool, policy, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (server_id, tool) DO UPDATE SET policy = excluded.policy,
             updated_at = excluded.updated_at`,
          [r.id, tool, r.policy, r.now],
        );
  })();
}
