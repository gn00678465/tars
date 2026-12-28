// @vitest-environment node
import { expect, test } from "vite-plus/test";
import { reach } from "./StatusBar.tsx";

test("reach: online only with the local end there; the first connect is not offline yet", () => {
  const online = { connection: "open", relay: { online: true } } as const;
  expect(reach(online)).toBe("online");
  expect(reach({ ...online, relay: { online: false } })).toBe("offline");
  expect(reach({ connection: "connecting", relay: { online: false } })).toBe("connecting");
  expect(reach({ connection: "connecting", reconnect: 1, relay: { online: false } })).toBe(
    "offline",
  );
  expect(reach({ connection: "auth_expired", relay: { online: true } })).toBe("offline");
});
