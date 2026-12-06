import { describe, expect, test } from "bun:test";
import { parseConfig } from "../../src/features/agent/config.ts";
import { workerVars } from "../../scripts/deploy-web.ts";

const LINK = {
  url: "wss://link.example.com/link",
  access_team_domain: "team.cloudflareaccess.com",
  access_aud: "aud-123",
  owner_email: "owner@example.com",
  app_url: "https://app.example.com",
};
const configOf = (link: Record<string, string>) => parseConfig({ link }).config;

describe("workerVars", () => {
  test("the four vars come from [link]: host names from url and app_url", () => {
    expect(workerVars(configOf(LINK))).toEqual({
      APP_HOST: "app.example.com",
      LINK_HOST: "link.example.com",
      ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
      ACCESS_AUD: "aud-123",
    });
  });

  test("a missing key or a template placeholder stops the deploy, naming what is missing", () => {
    expect(() => workerVars(configOf({ ...LINK, access_aud: "<ACCESS_AUD>" }))).toThrow(
      "access_aud",
    );
    const { app_url: _, ...noApp } = LINK;
    expect(() => workerVars(configOf(noApp))).toThrow("app_url");
  });
});
