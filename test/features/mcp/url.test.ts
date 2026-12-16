// T68: server URLs, the redirect URIs, and [link] app_url.
import { describe, expect, test } from "bun:test";
import { TarsError } from "../../../src/core/exit.ts";
import { CONFIG_TEMPLATE, parseConfig } from "../../../src/features/agent/config.ts";
import { loopbackRedirectUrl, serverUrl, webRedirectUrl } from "../../../src/features/mcp/url.ts";
import { linkSettings } from "../../../src/features/serve/command.ts";

const ok = (u: string, env = {}) => serverUrl(u, env).ok;

describe("T68 url.ts", () => {
  test("T68(a) https accepted; http, javascript:, userinfo, fragment, over 2048 refused", () => {
    expect(serverUrl("https://mcp.example.test/mcp", {})).toEqual({
      ok: true,
      url: "https://mcp.example.test/mcp",
    });
    for (const bad of [
      "http://mcp.example.test/mcp",
      "javascript:alert(1)",
      "https://u:p@mcp.example.test/mcp",
      "https://mcp.example.test/mcp#x",
      `https://mcp.example.test/${"a".repeat(2048)}`,
    ])
      expect(serverUrl(bad, {})).toMatchObject({ ok: false, code: "invalid" });
  });

  test("T68(b) loopback only with TARS_E2E_MCP_ORIGIN, and only its origin", () => {
    expect(ok("http://127.0.0.1:4000/mcp")).toBe(false);
    const env = { TARS_E2E_MCP_ORIGIN: "http://127.0.0.1:4000" };
    expect(ok("http://127.0.0.1:4000/mcp", env)).toBe(true);
    expect(ok("http://127.0.0.1:4001/mcp", env)).toBe(false);
    expect(() =>
      serverUrl("https://x.test/", { TARS_E2E_MCP_ORIGIN: "http://localhost:4000" }),
    ).toThrow(TarsError);
  });

  test("T68(c) webRedirectUrl", () => {
    expect(webRedirectUrl("https://app.example.test")).toBe(
      "https://app.example.test/mcp/oauth/callback",
    );
    expect(webRedirectUrl(undefined)).toBeUndefined();
  });

  test("T68(d) loopbackRedirectUrl takes only http://127.0.0.1:<port>/callback", () => {
    expect(loopbackRedirectUrl("http://127.0.0.1:53682/callback")).toBe(
      "http://127.0.0.1:53682/callback",
    );
    for (const bad of [
      "http://localhost:53682/callback",
      "http://10.0.0.1:53682/callback",
      "https://attacker.example/mcp/oauth/callback",
      "http://127.0.0.1:53682/other",
      "http://127.0.0.1:53682/callback?x=1",
    ])
      expect(loopbackRedirectUrl(bad)).toBeUndefined();
  });

  test("T68(e) [link] app_url: an https origin only; without it linkSettings still passes", () => {
    const link = (extra: string) =>
      parseConfig(
        Bun.TOML.parse(
          `${CONFIG_TEMPLATE}\n[link]\nurl = "wss://link.example.test/link"\naccess_team_domain = "t.example.test"\naccess_aud = "aud"\nowner_email = "o@example.test"\n${extra}`,
        ),
      );
    expect(link('app_url = "https://app.example.test"').problems).toEqual([]);
    expect(link('app_url = "https://app.example.test"').config.link?.app_url).toBe(
      "https://app.example.test",
    );
    for (const bad of [
      "http://app.example.test",
      "https://app.example.test/path",
      "https://app.example.test?x=1",
      "https://<APP_HOST>",
      "https://app.example.test>",
    ])
      expect(link(`app_url = "${bad}"`).problems.join("\n")).toContain("[link] app_url");
    const without = link("");
    expect(without.problems).toEqual([]);
    expect(() => linkSettings(without.config, {}, () => {})).not.toThrow();
  });

  test("T68(f) a private IP literal is blocked", () => {
    for (const u of ["https://10.0.0.1/mcp", "https://[::1]/mcp", "https://169.254.169.254/"])
      expect(serverUrl(u, {})).toMatchObject({ ok: false, code: "blocked" });
  });
});
