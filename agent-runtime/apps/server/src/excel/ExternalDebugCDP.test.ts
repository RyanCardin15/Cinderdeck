// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  debugEndpoint,
  debugURL,
  nativeDebugTransport,
  redactDebugText,
  sanitizeDebugValue,
} from "./ExternalDebugCDP.ts";

const servers: NodeHttp.Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

describe("ExternalDebugCDP URL validation and redaction", () => {
  it("allows only mac://local and loopback http endpoints", () => {
    expect(debugEndpoint("mac://local").href).toBe("mac://local/");
    expect(debugEndpoint("http://localhost:9222/").href).toBe("http://127.0.0.1:9222/");
    expect(debugEndpoint("http://127.0.0.1:9229").href).toBe("http://127.0.0.1:9229/");
    expect(debugEndpoint("http://[::1]:9222/").href).toBe("http://[::1]:9222/");

    for (const invalid of [
      "https://127.0.0.1:9222/",
      "http://example.com:9222/",
      "http://127.0.0.1:9222/custom",
      "http://user:pass@127.0.0.1:9222/",
      "http://127.0.0.1:9222/?x=1",
      "mac://remote/",
      "not-a-url",
    ]) {
      expect(() => debugEndpoint(invalid)).toThrow();
    }
  });

  it("strips credentials, queries, and hashes from URLs and redacts tokens", () => {
    expect(debugURL("https://alice:secret@office.example.com/addin?code=123#hash")).toBe(
      "https://office.example.com/addin",
    );
    expect(debugURL("data:text/html,<script>secret</script>")).toBe("data:");

    const redacted = redactDebugText(
      "token=Bearer abc123 eyJhbGciOiJIUzI1NiJ9.payload.sig https://x.test/p?secret=1 password=hunter2",
    );
    expect(redacted).not.toContain("abc123");
    expect(redacted).not.toContain("payload");
    expect(redacted).not.toContain("secret=1");
    expect(redacted).not.toContain("hunter2");
    expect(redacted).toContain("Bearer [redacted]");
    expect(redacted).toContain("[redacted token]");
    expect(redacted).toContain("https://x.test/p");

    const sanitized = sanitizeDebugValue({
      access_token: "top-secret",
      nested: { cookie: "sid=123", url: "https://a.test/b?k=v" },
    });
    expect(sanitized).toEqual({
      access_token: "[redacted]",
      nested: { cookie: "[redacted]", url: "https://a.test/b" },
    });
  });

  it("discovers targets from loopback /json/list and pins ws authority to selected endpoint", async () => {
    const server = NodeHttp.createServer((req, res) => {
      if (req.url === "/json/list") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            {
              id: "target-1",
              type: "page",
              title: "Sheet Bearer secret-token",
              url: "https://addin.local/taskpane?token=abc",
              webSocketDebuggerUrl: "ws://evil.host:9999/devtools/page/target-1",
            },
            {
              id: "worker-ignored",
              type: "service_worker",
              title: "SW",
              url: "https://addin.local/sw.js",
              webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/sw",
            },
          ]),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(server);
    const port = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        resolve(typeof addr === "object" && addr ? addr.port : 0);
      });
    });

    const targets = await nativeDebugTransport.discover(`http://127.0.0.1:${port}/`);
    expect(targets).toHaveLength(1);
    expect(targets[0]).toEqual({
      id: "target-1",
      type: "page",
      title: "Sheet Bearer [redacted]",
      url: "https://addin.local/taskpane",
      socketURL: `ws://127.0.0.1:${port}/devtools/page/target-1`,
    });
  });
});
