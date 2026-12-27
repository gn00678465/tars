import { describe, expect, test } from "bun:test";
import { SEAL_TTL_MS, Seals } from "../../../src/features/serve/seals.ts";
import { sealed } from "./byok-fixture.ts";

function setup() {
  const clock = { now: 1_000 };
  let n = 0;
  return {
    clock,
    seals: new Seals(
      () => clock.now,
      () => `seal-${++n}`,
    ),
  };
}

describe("Seals", () => {
  test("opens what was sealed to it, once", async () => {
    const { seals } = setup();
    const made = await seals.issue("a");
    expect(made).toMatchObject({ seal: "seal-1", expiresAt: 1_000 + SEAL_TTL_MS });
    expect(made.jwk).not.toHaveProperty("d");
    const sent = await sealed(made, { provider: "openai", key: "k" });
    expect(await seals.open("a", sent)).toEqual({
      seal: "seal-1",
      provider: "openai",
      baseUrl: null,
      key: "k",
    });
    expect(await seals.open("a", sent)).toBeUndefined();
  });

  test("another connection's, an older one, or an expired one does not open", async () => {
    const { seals, clock } = setup();
    const first = await sealed(await seals.issue("a"), { provider: "openai", key: "k" });
    expect(await seals.open("b", first)).toBeUndefined();
    const second = await sealed(await seals.issue("a"), { provider: "openai", key: "k" });
    expect(await seals.open("a", first)).toBeUndefined();
    clock.now += SEAL_TTL_MS;
    expect(await seals.open("a", second)).toBeUndefined();
  });

  test("a JWE that does not open uses the key up", async () => {
    const { seals } = setup();
    const made = await seals.issue("a");
    const sent = await sealed(made, { provider: "openai", key: "k" });
    expect(await seals.open("a", { seal: made.seal, jwe: "a.b.c.d.e" })).toBeUndefined();
    expect(await seals.open("a", sent)).toBeUndefined();
  });

  test("another algorithm, or a payload off the rules, does not open", async () => {
    const { seals } = setup();
    for (const change of [
      { enc: "A128GCM" },
      { alg: "ECDH-ES+A256KW" },
      { payload: { seal: "other", provider: "openai", baseUrl: null, key: "k" } },
      { payload: { provider: "openai", key: "k" } },
    ]) {
      const made = await seals.issue("a");
      expect(
        await seals.open("a", await sealed(made, { provider: "openai", key: "k", ...change })),
      ).toBeUndefined();
    }
  });

  test("a closed connection's is forgotten", async () => {
    const { seals } = setup();
    const sent = await sealed(await seals.issue("a"), { provider: "openai", key: "k" });
    seals.forget("a");
    expect(await seals.open("a", sent)).toBeUndefined();
  });
});
