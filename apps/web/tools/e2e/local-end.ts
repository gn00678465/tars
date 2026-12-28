// The local end's half of the settings for test/e2e/web.ts: byok.* with a real P-256 key per seal,
// so a key the page sent any other way than sealed is never accepted, and the lists 設定 shows.
import type {
  ByokOutcome,
  ByokResult,
  ByokSealed,
  ClientMessage,
  WireMcpServer,
  WireMcpTool,
  WireStatus,
} from "@tars/protocol";
import { compactDecrypt, type CryptoKey, exportJWK, generateKeyPair } from "jose";

type Provider = ByokResult["providers"][number]["id"];
type Model = ByokResult["models"][number];
type Answer = { readonly kind: string; readonly p: unknown };
type ByokMessage = Extract<ClientMessage, { kind: `byok.${string}` }>;

export const KEYS = {
  good: "sk-test-placeholder",
  rejected: "sk-test-rejected",
  unreachable: "sk-test-unreachable",
  locked: "sk-test-locked",
} as const;

const REFUSED: Readonly<Record<string, ByokOutcome>> = {
  [KEYS.rejected]: { kind: "failed", code: "key_rejected", status: 401 },
  [KEYS.unreachable]: { kind: "failed", code: "unreachable" },
  [KEYS.locked]: { kind: "failed", code: "keyring_unavailable" },
};

/** Long enough for 驗證中 to be seen. */
const CHECK_MS = 400;

const claude = (id: string, label: string, status: Model["status"]): Model => ({
  provider: "anthropic",
  id,
  label,
  status,
  isDefault: id === "claude-sonnet-5-6",
  contextWindow: 200_000,
  maxOutput: 64_000,
  reasoning: true,
});
const LISTED: readonly Model[] = [
  claude("claude-fable-5", "Claude Fable 5", "active"),
  claude("claude-fable-5-1", "Claude Fable 5.1", "active"),
  claude("claude-fable-5-2", "Claude Fable 5.2", "active"),
  claude("claude-haiku-4-5", "Claude Haiku 4.5", "candidate"),
  claude("claude-haiku-5-5", "Claude Haiku 5.5", "active"),
  claude("claude-opus-5-5", "Claude Opus 5.5", "candidate"),
  claude("claude-sonnet-5-5", "Claude Sonnet 5.5", "active"),
  claude("claude-sonnet-5-6", "Claude Sonnet 5.6", "active"),
];

const fresh = (): ByokResult => ({
  providers: (["anthropic", "gemini", "openai", "openrouter"] as const).map((id) => ({
    id,
    enabled: false,
    key: { state: "none" },
    baseUrl: null,
    revision: `${id}-0`,
  })),
  models: [],
  modelsTotal: 0,
  aliases: [],
  revision: "models-0",
});

export class FakeByok {
  private data = fresh();
  private writes = 0;
  private seals = new Map<string, CryptoKey>();
  /** Each key the page sealed, opened. */
  readonly opened: ByokSealed[] = [];

  reset(): void {
    this.data = fresh();
    this.seals = new Map();
    this.opened.length = 0;
  }

  connectAnthropic(): void {
    this.setKey("anthropic");
    this.data = {
      ...this.data,
      models: [...LISTED],
      modelsTotal: LISTED.length,
      aliases: [{ name: "sonnet-default", provider: "anthropic", model: "claude-sonnet-5-6" }],
    };
  }

  private revise(id: Provider, patch: Partial<ByokResult["providers"][number]>): void {
    const revision = `${id}-${++this.writes}`;
    this.data = {
      ...this.data,
      providers: this.data.providers.map((p) => (p.id === id ? { ...p, ...patch, revision } : p)),
    };
  }

  private setKey(id: Provider): void {
    this.revise(id, { enabled: true, key: { state: "set", last4: "lder" } });
  }

  async answer(m: ByokMessage): Promise<Answer> {
    if (m.kind === "byok.get") return { kind: "byok.result", p: this.data };
    if (m.kind === "byok.seal") return { kind: "byok.seal.result", p: await this.issue() };
    const outcome = await this.write(m);
    return { kind: "byok.done", p: { outcome } };
  }

  private async issue() {
    const { publicKey, privateKey } = await generateKeyPair("ECDH-ES", { crv: "P-256" });
    const { x, y } = await exportJWK(publicKey);
    const seal = `seal-${crypto.randomUUID()}`;
    this.seals.set(seal, privateKey);
    return { seal, jwk: { kty: "EC", crv: "P-256", x, y }, expiresAt: Date.now() + 300_000 };
  }

  private async open(p: { seal: string; jwe: string }): Promise<ByokSealed | undefined> {
    const key = this.seals.get(p.seal);
    this.seals.delete(p.seal);
    if (key === undefined) return undefined;
    const { plaintext } = await compactDecrypt(p.jwe, key, {
      keyManagementAlgorithms: ["ECDH-ES"],
      contentEncryptionAlgorithms: ["A256GCM"],
    });
    const sealed = JSON.parse(new TextDecoder().decode(plaintext)) as ByokSealed;
    if (sealed.seal !== p.seal) return undefined;
    this.opened.push(sealed);
    return sealed;
  }

  private async write(
    m: Exclude<ByokMessage, { kind: "byok.get" | "byok.seal" }>,
  ): Promise<ByokOutcome> {
    switch (m.kind) {
      case "byok.key.set": {
        const sealed = await this.open(m.p);
        if (sealed?.provider !== m.p.provider) return { kind: "failed", code: "seal_invalid" };
        await new Promise((r) => setTimeout(r, CHECK_MS));
        const refused = REFUSED[sealed.key];
        if (refused !== undefined) return refused;
        this.setKey(m.p.provider);
        return { kind: "ok" };
      }
      case "byok.key.delete":
        this.revise(m.p.provider, { enabled: false, key: { state: "none" } });
        return { kind: "ok" };
      case "byok.provider.save": {
        this.revise(m.p.provider, { baseUrl: m.p.baseUrl });
        return { kind: "ok" };
      }
      case "byok.models.refresh": {
        const added = this.data.models.length === 0 ? LISTED.length : 0;
        this.data = { ...this.data, models: [...LISTED], modelsTotal: LISTED.length };
        return { kind: "ok", refreshed: { added, updated: 0, retired: 0 } };
      }
      case "byok.models.save": {
        if (m.p.revision !== this.data.revision) return { kind: "failed", code: "conflict" };
        const edits = m.p.models ?? [];
        this.data = {
          ...this.data,
          aliases: m.p.aliases ?? this.data.aliases,
          models: this.data.models.map((model) => {
            const e = edits.find((x) => x.provider === model.provider && x.id === model.id);
            if (e === undefined) return model;
            const { active, provider: _, id: __, ...fields } = e;
            const status =
              active === undefined ? model.status : active ? "active" : ("disabled" as const);
            return { ...model, ...fields, status };
          }),
          revision: `models-${++this.writes}`,
        };
        return { kind: "ok" };
      }
    }
  }
}

export const SKILLS: NonNullable<WireStatus["skills"]> = [
  {
    name: "tars-mode",
    description:
      "使用者的訊息以「hey tars」或「tars」開頭時使用，依後面的內容選一個 playbook 或 skill 執行。",
    localOnly: false,
  },
  {
    name: "beancount-ledger",
    description: "在使用者的 beancount 帳本記帳與查帳。",
    localOnly: false,
  },
  {
    name: "learning-how-to-learn",
    description: "提供讀書計畫、記憶方法與備考建議。",
    localOnly: false,
  },
  { name: "serenity-skill", description: "科技與先進製造的供應鏈瓶頸研究框架。", localOnly: false },
  { name: "socratic-tutor", description: "蘇格拉底式結構化教學，透過提問引導。", localOnly: false },
  { name: "memory", description: "用 tars memory 寫入與管理助理長期記憶。", localOnly: true },
];

export const PLUGINS = [
  {
    id: "mcp",
    name: "MCP",
    package: "@earendil-works/pi-mcp",
    version: "1.7.0",
    description: "連接 Remote MCP server。",
    tools: ["mcp_list", "mcp_describe", "mcp_call"],
  },
];

const tool = (name: string, description: string, readOnly: boolean): WireMcpTool => ({
  name,
  description,
  readOnly,
  destructive: false,
  policy: "default",
});
export const MCP_TOOLS: readonly WireMcpTool[] = [
  tool("get_url_markdown", "把網頁轉成 Markdown。", true),
  tool("get_url_screenshot", "擷取網頁畫面。", true),
  tool("browser_navigate", "在遠端瀏覽器開啟網址。", false),
  tool("browser_click", "點擊頁面上的元素。", false),
];
export const MCP_SERVER: WireMcpServer = {
  id: "mcp-browser",
  name: "browser",
  url: "https://browser.mcp.example.com/mcp",
  description: "",
  status: "active",
  signInPending: false,
  tools: MCP_TOOLS.length,
  readOnlyTools: MCP_TOOLS.filter((t) => t.readOnly).length,
  toolsSha256: "5993d98a".padEnd(64, "0"),
  pinnedAt: Date.UTC(2026, 10, 20),
  updatedAt: Date.UTC(2026, 10, 20),
};
