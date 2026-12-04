// @vitest-environment jsdom
// T88: the callback leaves the address bar before the page connects.
import { afterEach, expect, test, vi } from "vite-plus/test";
import { takeMcpCallback } from "./mcp-callback.ts";
import main from "./main.tsx?raw";

afterEach(() => {
  vi.restoreAllMocks();
  history.replaceState(null, "", "/");
});

test("the code, state and iss are read, then the URL becomes / at once", () => {
  history.replaceState(null, "", "/mcp/oauth/callback?code=c&state=s&iss=i");
  const replace = vi.spyOn(history, "replaceState");
  expect(takeMcpCallback(location, history)).toEqual({ state: "s", code: "c", iss: "i" });
  expect(replace).toHaveBeenCalledWith(null, "", "/");
  expect(location.pathname + location.search).toBe("/");
});

test("an error response carries the error, not a code", () => {
  history.replaceState(null, "", "/mcp/oauth/callback?error=access_denied&state=s");
  expect(takeMcpCallback(location, history)).toEqual({ state: "s", error: "access_denied" });
});

test("any other path is left alone", () => {
  history.replaceState(null, "", "/?code=c&state=s");
  const replace = vi.spyOn(history, "replaceState");
  expect(takeMcpCallback(location, history)).toBeUndefined();
  expect(replace).not.toHaveBeenCalled();
  expect(location.search).toBe("?code=c&state=s");
});

test("main reads the callback before it makes the socket", () => {
  const take = main.indexOf("takeMcpCallback(window.location");
  expect(take).toBeGreaterThan(0);
  expect(take).toBeLessThan(main.indexOf("browserSocket()"));
});
