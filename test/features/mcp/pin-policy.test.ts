// T66 pin.ts and T67 policy.ts.
import { describe, expect, test } from "bun:test";
import type { Tool } from "@earendil-works/pi-mcp";
import { toolsSha256 } from "../../../src/features/mcp/pin.ts";
import { mcpReasons } from "../../../src/features/mcp/policy.ts";

const a: Tool = {
  name: "a",
  description: "A",
  inputSchema: { type: "object", properties: { x: { type: "string" } } },
  annotations: { readOnlyHint: true },
};
const b: Tool = { name: "b", inputSchema: { type: "object" } };

describe("T66 pin", () => {
  test("T66(a) tool order and key order do not change the sha", () => {
    const reordered = {
      annotations: { readOnlyHint: true },
      inputSchema: { properties: { x: { type: "string" } }, type: "object" },
      description: "A",
      name: "a",
    } as Tool;
    expect(toolsSha256([b, reordered])).toBe(toolsSha256([a, b]));
  });

  test("T66(b) description, annotations, inputSchema or _meta changed: another sha", () => {
    const base = toolsSha256([a, b]);
    for (const changed of [
      { ...a, description: "A!" },
      { ...a, annotations: { readOnlyHint: false } },
      { ...a, inputSchema: { type: "object" as const } },
      { ...a, _meta: { x: 1 } },
    ])
      expect(toolsSha256([changed, b])).not.toBe(base);
  });
});

describe("T67 policy", () => {
  const ro: Tool = {
    name: "t",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true },
  };
  const cases: [string, Tool, string, string[]][] = [
    ["readOnly, same sha", ro, "s", []],
    ["no annotations", { name: "t", inputSchema: { type: "object" } }, "s", ["not_read_only"]],
    ["readOnlyHint false", { ...ro, annotations: { readOnlyHint: false } }, "s", ["not_read_only"]],
    [
      "destructive and readOnly",
      { ...ro, annotations: { readOnlyHint: true, destructiveHint: true } },
      "s",
      ["destructive"],
    ],
    [
      "destructive, no readOnly",
      { ...ro, annotations: { destructiveHint: true } },
      "s",
      ["destructive", "not_read_only"],
    ],
    ["readOnly, another sha", ro, "x", ["changed"]],
    [
      "all three",
      { ...ro, annotations: { destructiveHint: true } },
      "x",
      ["destructive", "not_read_only", "changed"],
    ],
  ];
  for (const [label, tool, live, want] of cases)
    test(`T67 ${label}`, () => expect(mcpReasons(tool, live, "s")).toEqual(want as never));
});
