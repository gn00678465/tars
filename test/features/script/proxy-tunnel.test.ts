import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { connect, createServer, type Server } from "node:net";

// Scripts reach the network through sandbox-runtime's proxy. Its CONNECT tunnel used to destroy the
// client socket as soon as the origin closed, throwing away the response bytes still queued for
// the client: on macOS, where the proxy runs inside tars on Bun, almost every response large enough
// to queue lost its tail (Python's urllib raised IncompleteRead). patches/ carries the fix from
// anthropics/sandbox-runtime#882 until a release has it.

const SIZE = 4 * 1024 * 1024;
let origin: Server;
let originPort = 0;

beforeAll(async () => {
  const body = Buffer.alloc(SIZE, 0x61);
  origin = createServer((socket) => socket.end(body));
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const address = origin.address();
  if (address === null || typeof address !== "object") throw new Error("origin has no port");
  originPort = address.port;
  await SandboxManager.initialize({
    network: { allowedDomains: ["localhost"], deniedDomains: [] },
    filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
  });
  await SandboxManager.waitForNetworkInitialization();
});

afterAll(async () => {
  await SandboxManager.reset();
  origin.close();
});

test("a CONNECT tunnel delivers the whole response when the origin closes first", async () => {
  const proxyPort = SandboxManager.getProxyPort();
  if (proxyPort === undefined) throw new Error("the proxy has no port");
  // The proxy wants the credential it hands the sandboxed command in its proxy URL.
  const token = SandboxManager.getProxyAuthToken();
  const auth =
    token === undefined
      ? ""
      : `Proxy-Authorization: Basic ${Buffer.from(`srt:${token}`).toString("base64")}\r\n`;
  const received = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const client = connect(proxyPort, "127.0.0.1", () => {
      client.write(
        `CONNECT localhost:${originPort} HTTP/1.1\r\nHost: localhost:${originPort}\r\n${auth}\r\n`,
      );
    });
    // A slow reader: the proxy queues what the origin sends, and the origin is long done by the
    // time the client reads it.
    client.pause();
    setTimeout(() => client.resume(), 300);
    client.on("data", (chunk: Buffer) => chunks.push(chunk));
    client.on("error", reject);
    client.on("close", () => resolve(Buffer.concat(chunks)));
  });
  const headerEnd = received.indexOf("\r\n\r\n");
  expect(received.subarray(0, headerEnd).toString()).toStartWith("HTTP/1.1 200");
  expect(received.length - headerEnd - 4).toBe(SIZE);
});
