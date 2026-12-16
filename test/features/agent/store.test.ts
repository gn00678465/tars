import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { skillInvocationText } from "@tars/protocol";
import { TarsError } from "../../../src/core/exit.ts";
import {
  beginTurn,
  createConversation,
  findConversation,
  findTurn,
  findTurnByRequest,
  getConversation,
  newId,
  readItemsPage,
  shortId,
} from "../../../src/features/agent/store.ts";
import type { NewItem } from "../../../src/features/agent/types.ts";
import { agentDb, insertItems, MODEL, NOW, seedTurn } from "./db-fixture.ts";

const T = NOW.getTime();
const user = (text: string, step = 0): NewItem => ({ kind: "user", step, body: { text } });

function conversationWithId(db: Database, id: string, text = "title") {
  createConversation(db, {
    id,
    text,
    provider: "anthropic",
    model: MODEL.id,
    effort: "medium",
    now: T,
  });
}

describe("createConversation", () => {
  test("the title is the first 30 characters of the message", async () => {
    const { db } = await agentDb();
    const text = "一二三四五六七八九十".repeat(4);
    const { convId } = seedTurn(db, { text });
    expect(getConversation(db, convId).title).toBe("一二三四五六七八九十".repeat(3));
  });

  test("a skill's message is titled as typed; a look-alike sentence as it is", async () => {
    const { db } = await agentDb();
    const skill = seedTurn(db, {
      text: skillInvocationText("beancount-ledger", "前一次認購永豐金控的成本是多少啊"),
    });
    expect(getConversation(db, skill.convId).title).toBe(
      "/beancount-ledger 前一次認購永豐金控的成本",
    );
    const alone = seedTurn(db, { text: skillInvocationText("beancount-ledger", "") });
    expect(getConversation(db, alone.convId).title).toBe("/beancount-ledger");
    const typed = "請用 skill「x」處理下面的內容。先用 skill_load 讀它。\n成本";
    const other = seedTurn(db, { text: typed });
    expect(getConversation(db, other.convId).title).toBe([...typed].slice(0, 30).join(""));
  });
});

describe("findConversation", () => {
  test("finds by full id and by a unique tail of 4 or more characters", async () => {
    const { db } = await agentDb();
    const { convId } = seedTurn(db);
    expect(findConversation(db, convId).id).toBe(convId);
    expect(findConversation(db, shortId(convId)).id).toBe(convId);
    expect(findConversation(db, convId.slice(-4)).id).toBe(convId);
  });

  test("an ambiguous tail lists every match", async () => {
    const { db } = await agentDb();
    conversationWithId(db, "0000-aaaa-12345678", "first");
    conversationWithId(db, "0000-bbbb-12345678", "second");
    try {
      findConversation(db, "5678");
      throw new Error("expected a refusal");
    } catch (err) {
      expect(err).toBeInstanceOf(TarsError);
      const message = (err as TarsError).message;
      expect(message).toContain("0000-aaaa-12345678");
      expect(message).toContain("0000-bbbb-12345678");
    }
    expect(findConversation(db, "aaaa-12345678").title).toBe("first");
  });

  test("fewer than 4 characters, or no match, is refused", async () => {
    const { db } = await agentDb();
    conversationWithId(db, "0000-aaaa-12345678");
    expect(() => findConversation(db, "678")).toThrow(TarsError);
    expect(() => findConversation(db, "zzzz")).toThrow(TarsError);
  });
});

describe("findTurn", () => {
  test("finds a turn of the conversation by full id and by a unique tail", async () => {
    const { db } = await agentDb();
    const { convId, turnId } = seedTurn(db);
    expect(findTurn(db, convId, turnId)).toEqual({
      id: turnId,
      convId,
      kind: "chat",
      state: "running",
      startedAt: T,
    });
    expect(findTurn(db, convId, shortId(turnId)).id).toBe(turnId);
  });

  test("no match, or a turn of another conversation, is refused", async () => {
    const { db } = await agentDb();
    const { convId } = seedTurn(db);
    const other = seedTurn(db);
    expect(() => findTurn(db, convId, "zzzz")).toThrow(TarsError);
    expect(() => findTurn(db, convId, other.turnId)).toThrow(TarsError);
    expect(() => findTurn(db, convId, "abc")).toThrow("至少要 4 碼");
  });

  test("an ambiguous tail lists every match", async () => {
    const { db } = await agentDb();
    const { convId } = seedTurn(db);
    for (const id of ["0000-aaaa-12345678", "0000-bbbb-12345678"])
      beginTurn(db, { id, convId, kind: "chat", effort: "medium", now: T });
    expect(() => findTurn(db, convId, "5678")).toThrow("0000-bbbb-12345678");
    expect(findTurn(db, convId, "aaaa-12345678").id).toBe("0000-aaaa-12345678");
  });
});

describe("readItemsPage", () => {
  const texts = (page: { items: { body: unknown }[] }) =>
    page.items.map((i) => (i.body as { text: string }).text);

  test("the newest `limit` items oldest first; more while earlier ones remain", async () => {
    const { db } = await agentDb();
    const { convId, turnId } = seedTurn(db);
    insertItems(
      db,
      convId,
      turnId,
      ["1", "2", "3", "4", "5"].map((t) => user(t)),
      T,
    );
    const latest = readItemsPage(db, convId, { limit: 2 });
    expect(texts(latest)).toEqual(["4", "5"]);
    expect(latest.more).toBe(true);
    const next = readItemsPage(db, convId, { before: latest.items[0]?.seq, limit: 2 });
    expect(texts(next)).toEqual(["2", "3"]);
    expect(next.more).toBe(true);
    // Exactly the rest: no more.
    const last = readItemsPage(db, convId, { before: 2, limit: 1 });
    expect(texts(last)).toEqual(["1"]);
    expect(last.more).toBe(false);
  });

  test("a limit at or over the count gives everything; before 1 gives nothing", async () => {
    const { db } = await agentDb();
    const { convId, turnId } = seedTurn(db);
    insertItems(db, convId, turnId, [user("1"), user("2")], T);
    for (const limit of [2, 50]) {
      const page = readItemsPage(db, convId, { limit });
      expect(texts(page)).toEqual(["1", "2"]);
      expect(page.more).toBe(false);
    }
    expect(readItemsPage(db, convId, { before: 1, limit: 50 })).toEqual({ items: [], more: false });
  });

  test("only the conversation asked for", async () => {
    const { db } = await agentDb();
    const a = seedTurn(db);
    const b = seedTurn(db);
    insertItems(db, a.convId, a.turnId, [user("a")], T);
    insertItems(db, b.convId, b.turnId, [user("b")], T);
    expect(texts(readItemsPage(db, b.convId, { limit: 50 }))).toEqual(["b"]);
  });
});

describe("findTurnByRequest", () => {
  test("finds the turn by its request id; another id finds nothing", async () => {
    const { db } = await agentDb();
    const { convId } = seedTurn(db);
    const id = newId();
    const requestId = newId();
    beginTurn(db, { id, convId, kind: "chat", effort: null, now: T, requestId });
    expect(findTurnByRequest(db, requestId)).toEqual({
      id,
      convId,
      kind: "chat",
      state: "running",
      startedAt: T,
    });
    expect(findTurnByRequest(db, newId())).toBeUndefined();
  });
});
