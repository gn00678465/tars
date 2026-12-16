import { describe, expect, test } from "bun:test";
import {
  parseClient,
  parseServer,
  PARTED_BYTES,
  PARTS,
  SCRIPT_REVIEW_BYTES,
  type Parsed,
} from "../src/index.ts";
import { ACTION, HASH, ID, msg, status } from "./fixtures.ts";

const reason = (r: Parsed<unknown>) => (r.ok ? "ok" : r.reason);
const client = (kind: string, p: object) => reason(parseClient(JSON.stringify(msg(kind, p))));
const server = (kind: string, p: object) =>
  reason(parseServer(JSON.stringify(msg(kind, p, { re: ID }))));

describe("script.decide", () => {
  const approve = { decision: "approve", name: "probe", action: ACTION };

  test("approve needs the digest it was shown and what was typed", () => {
    expect(client("script.decide", { ...approve, digest: HASH, typed: "probe" })).toBe("ok");
    expect(client("script.decide", { ...approve, typed: "probe" })).toBe("bad_message");
    expect(client("script.decide", { ...approve, digest: "A".repeat(64), typed: "probe" })).toBe(
      "bad_message",
    );
    expect(client("script.decide", { ...approve, digest: HASH })).toBe("bad_message");
  });

  test("decline carries the name and the action and nothing else", () => {
    expect(client("script.decide", { decision: "decline", name: "probe", action: ACTION })).toBe(
      "ok",
    );
    expect(
      client("script.decide", { decision: "decline", name: "probe", action: ACTION, digest: HASH }),
    ).toBe("bad_message");
  });

  test("a decision and the question about it carry an action that names nothing but itself", () => {
    expect(client("script.decide", { decision: "decline", name: "probe" })).toBe("bad_message");
    expect(client("script.state", { name: "probe", action: ACTION })).toBe("ok");
    expect(client("script.state", { name: "probe", version: "0123456789abcdef" })).toBe(
      "bad_message",
    );
    for (const action of [
      "",
      ID,
      ACTION.toUpperCase(),
      `${ACTION}/../x`,
      "../../decisions/3b241101-e2bb-4255-8caf-4136c566a962",
    ])
      expect(client("script.state", { name: "probe", action })).toBe("bad_message");
  });

  test("a name that is not a script name is refused", () => {
    for (const name of ["", "Probe", "-probe", "../probe", "a".repeat(65)])
      expect(client("script.review", { name })).toBe("bad_message");
  });
});

describe("script results", () => {
  test("a ready review names its parts; the text comes in text.part", () => {
    const ready = (parts: number) => ({
      name: "probe",
      review: { kind: "ready", version: "0123456789abcdef", digest: HASH, parts },
    });
    expect(server("script.review.result", ready(1))).toBe("ok");
    expect(server("script.review.result", ready(PARTS))).toBe("ok");
    for (const parts of [0, PARTS + 1, 1.5])
      expect(server("script.review.result", ready(parts))).toBe("bad_message");
    const withText = { ...ready(1), review: { ...ready(1).review, text: "x" } };
    expect(server("script.review.result", withText)).toBe("bad_message");
    expect(SCRIPT_REVIEW_BYTES).toBe(PARTED_BYTES);
  });

  test("what became of a decision: installed, or what it answered when it installed nothing", () => {
    const state = (st: object) => server("script.state.result", { name: "probe", state: st });
    expect(state({ kind: "unknown" })).toBe("ok");
    expect(state({ kind: "approved", version: "0123456789abcdef", current: null })).toBe("ok");
    expect(state({ kind: "not-approved", outcome: { kind: "interrupted" } })).toBe("ok");
    expect(state({ kind: "not-approved", outcome: { kind: "declined", reason: "declined" } })).toBe(
      "ok",
    );
    expect(
      state({
        kind: "not-approved",
        outcome: {
          kind: "approved",
          version: "0123456789abcdef",
          reused: false,
          pending: "removed",
        },
      }),
    ).toBe("bad_message");
    // A decision's own answer never says interrupted: that is only what tars serve found after a restart.
    expect(
      server("script.decide.result", { name: "probe", outcome: { kind: "interrupted" } }),
    ).toBe("bad_message");
  });

  test("status takes the count of submissions waiting", () => {
    expect(
      reason(parseServer(JSON.stringify(msg("status", { ...status, scriptsAwaiting: 2 })))),
    ).toBe("ok");
    expect(
      reason(parseServer(JSON.stringify(msg("status", { ...status, scriptsAwaiting: -1 })))),
    ).toBe("bad_message");
  });
});
