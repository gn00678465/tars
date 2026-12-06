// T69: migration v11 and the service's own checks on the table.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { MIGRATIONS, openDb } from "../../../src/features/agent/db.ts";
import * as store from "../../../src/features/mcp/store.ts";
import { agentDb, isolatedPaths, seedTurn } from "../agent/db-fixture.ts";
import { mcpWorld, type McpWorld } from "./fixture.ts";

const COUNTED = ["conversations", "turns", "items", "usage", "approvals"];

describe("T69 database", () => {
  test("T69(a) a version 10 file with conversations and approvals keeps every count at 14", async () => {
    const paths = isolatedPaths();
    mkdirSync(paths.agent, { recursive: true });
    const v10 = new Database(paths.agentDb, { create: true });
    for (const sql of MIGRATIONS.slice(0, 10)) if (!sql.trimStart().startsWith("--")) v10.exec(sql);
    v10.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '10')");
    const { turnId, convId } = seedTurn(v10);
    v10.run(
      `INSERT INTO tool_calls (id, turn_id, conv_id, step, provider_call_id, name, input, state)
       VALUES ('c1', ?, ?, 1, 'p1', 'tars', '{}', 'done')`,
      [turnId, convId],
    );
    v10.run(
      `INSERT INTO approvals (id, tool_call_id, conv_id, hash, fields, state, created_at, expires_at)
       VALUES ('a1', 'c1', ?, 'h', '{}', 'approved', 1, 2)`,
      [convId],
    );
    const count = (d: Database) =>
      COUNTED.map((t) => (d.query(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
    const before = count(v10);
    v10.close();
    const db = await openDb(paths);
    expect(MIGRATIONS.length).toBe(14);
    expect(db.query("SELECT value FROM meta WHERE key = 'schema_version'").get()).toEqual({
      value: "14",
    });
    expect(count(db)).toEqual(before);
    expect(db.query("SELECT COUNT(*) AS n FROM mcp_servers").get()).toEqual({ n: 0 });
    db.close();
  });

  test("T69(b) names unique without case, URLs unique, active needs a pin", async () => {
    const { db } = await agentDb();
    const add = (id: string, name: string, url: string) =>
      store.insert(db, { id, name, url, description: "", preset: undefined, now: 1 });
    add("1", "Search", "https://a.example.test/mcp");
    expect(() => add("2", "search", "https://b.example.test/mcp")).toThrow();
    expect(() => add("3", "other", "https://a.example.test/mcp")).toThrow();
    expect(() => db.run("UPDATE mcp_servers SET status = 'active' WHERE id = '1'")).toThrow();
    db.close();
  });

  describe("T69(c) the service", () => {
    let w: McpWorld;
    afterEach(async () => {
      await w.service.close();
      await w.fake.close();
    });

    test("T69(c) a bad name is invalid, the 33rd is limit, a repeat is duplicate", async () => {
      w = await mcpWorld({ appUrl: null });
      const add = (name: string, url = `https://s${name}.example.test/mcp`) =>
        w.service.add({ name, url, via: { kind: "web" } });
      expect(await add("bad name")).toMatchObject({ kind: "failed", code: "invalid" });
      expect(await add("x".repeat(65))).toMatchObject({ kind: "failed", code: "invalid" });
      for (let i = 0; i < 32; i++)
        expect(await add(`s${i}`)).toMatchObject({ kind: "failed", code: "config" });
      expect(store.count(w.db)).toBe(32);
      expect(await add("s32")).toMatchObject({ kind: "failed", code: "limit" });
      expect(await add("S0", "https://new.example.test/mcp")).toMatchObject({
        kind: "failed",
        code: "duplicate",
      });
    });
  });
});
