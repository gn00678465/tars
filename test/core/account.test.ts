import { describe, expect, test } from "bun:test";
import { homeFromPasswdLine } from "../../src/core/account.ts";

describe("homeFromPasswdLine", () => {
  test("reads home from getent passwd", () => {
    expect(homeFromPasswdLine("owner:x:1000:1000:Owner:/home/owner:/bin/bash\n")).toBe(
      "/home/owner",
    );
  });

  test("reads home from macOS id -P", () => {
    expect(homeFromPasswdLine("owner:********:501:20::0:0:擁有者:/Users/owner:/bin/zsh\n")).toBe(
      "/Users/owner",
    );
  });

  test("refuses a line without an absolute home", () => {
    expect(homeFromPasswdLine("")).toBeUndefined();
    expect(homeFromPasswdLine("owner:x:1000:1000::relative:/bin/sh")).toBeUndefined();
  });
});
