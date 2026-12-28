import { E2E_BASE_URL_VARS } from "../../src/features/agent/provider.ts";

export interface KeyRequest {
  readonly path: string;
  readonly key: string | null;
  readonly method: string;
}

export interface FakeKeyApi {
  readonly url: string;
  readonly env: Readonly<Record<string, string>>;
  readonly requests: KeyRequest[];
  answer: (req: KeyRequest) => Response | Promise<Response>;
  stop(): Promise<void>;
}

export function startKeyApi(): FakeKeyApi {
  const requests: KeyRequest[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(raw) {
      const url = new URL(raw.url);
      const req: KeyRequest = {
        path: `${url.pathname}${url.search}`,
        key:
          raw.headers.get("x-api-key") ??
          raw.headers.get("authorization")?.replace(/^Bearer /, "") ??
          null,
        method: raw.method,
      };
      requests.push(req);
      return api.answer(req);
    },
  });
  const url = `http://127.0.0.1:${server.port}`;
  const api: FakeKeyApi = {
    url,
    env: Object.fromEntries(Object.values(E2E_BASE_URL_VARS).map((name) => [name, url])),
    requests,
    answer: goodKey,
    stop: () => server.stop(true),
  };
  return api;
}

export const goodKey = (req: KeyRequest) =>
  Response.json({ data: req.path === "/key" ? { limit: null, limit_remaining: null } : [] });
