import type { ByokProvider } from "../byok/providers.ts";

/** The settings page open. A provider's page is named by the provider; mcp's is plugin.page. */
export type SettingsRoute = "home" | "theme" | "voice" | "skills" | ByokProvider;
