// M5 G1: the child `tars script run` takes TARS_IDEMPOTENCY_KEY from tars chat only in its shape;
// anything else, or none, leaves the run to make its own.
import { expect, test } from "bun:test";
import { scriptRuntime } from "../../../src/features/script/runtime.ts";

const key = (value?: string) =>
  scriptRuntime(
    { HOME: "/home/u", ...(value === undefined ? {} : { TARS_IDEMPOTENCY_KEY: value }) },
    "/home/u",
  ).idempotencyKey();

test("a key of 32 lowercase hex is taken as it is", () => {
  expect(key("0123456789abcdef0123456789abcdef")).toBe("0123456789abcdef0123456789abcdef");
});

test.each([
  undefined,
  "",
  "ABCDEF0123456789ABCDEF0123456789",
  "0".repeat(31),
  "0".repeat(33),
  "x y",
])("%p is not taken", (value) => {
  expect(key(value)).toBeUndefined();
});
