import { describe, expect, test } from "bun:test";
import {
  MESSAGE_BYTES,
  parseClient,
  parseServer,
  SCRIPT_REVIEW_BYTES,
  utf8Bytes,
  type Parsed,
} from "../src/index.ts";
import { HASH, ID, msg, status } from "./fixtures.ts";

const reason = (r: Parsed<unknown>) => (r.ok ? "ok" : r.reason);
const client = (kind: string, p: object) => reason(parseClient(JSON.stringify(msg(kind, p))));
const server = (kind: string, p: object) =>
  reason(parseServer(JSON.stringify(msg(kind, p, { re: ID }))));

describe("script.decide", () => {
  test("approve needs the digest it was shown and what was typed", () => {
    expect(client("script.decide", { decision: "approve", name: "probe", typed: "probe" })).toBe(
      "bad_message",
    );
    expect(
      client("script.decide", {
        decision: "approve",
        name: "probe",
        digest: "A".repeat(64),
        typed: "probe",
      }),
    ).toBe("bad_message");
    expect(client("script.decide", { decision: "approve", name: "probe", digest: HASH })).toBe(
      "bad_message",
    );
  });

  test("decline carries the name and nothing else", () => {
    expect(client("script.decide", { decision: "decline", name: "probe" })).toBe("ok");
    expect(client("script.decide", { decision: "decline", name: "probe", digest: HASH })).toBe(
      "bad_message",
    );
  });

  test("a name that is not a script name is refused", () => {
    for (const name of ["", "Probe", "-probe", "../probe", "a".repeat(65)])
      expect(client("script.review", { name })).toBe("bad_message");
  });
});

describe("script results", () => {
  test("the review text at its limit, all of it escaped by JSON, is refused by the schema only past the limit", () => {
    const ready = (text: string) => ({
      name: "probe",
      review: { kind: "ready", version: "0123456789abcdef", digest: HASH, text },
    });
    expect(server("script.review.result", ready("a".repeat(SCRIPT_REVIEW_BYTES)))).toBe("ok");
    expect(server("script.review.result", ready("a".repeat(SCRIPT_REVIEW_BYTES + 1)))).toBe(
      "bad_message",
    );
    // The local end checks the JSON-encoded size, so this bound is what reaches the wire.
    const encoded = utf8Bytes(JSON.stringify(msg("script.review.result", ready("a"), { re: ID })));
    expect(encoded + SCRIPT_REVIEW_BYTES).toBeLessThan(MESSAGE_BYTES);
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
