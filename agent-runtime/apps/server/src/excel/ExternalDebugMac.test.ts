// oxlint-disable effecttsgo/node-builtin-import -- spawns the real helper when it is built
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  FrameCache,
  HelperStream,
  MAX_FRAME_BYTES,
  MAX_HELPER_BLOB,
  MAX_HELPER_LINE,
  type HelperOutput,
} from "./ExternalDebugFrames.ts";
import {
  connectMacWindow,
  createMacBroker,
  macHelperPath,
  type MacHelperProcess,
} from "./ExternalDebugMac.ts";

const line = (value: unknown) => Buffer.from(`${JSON.stringify(value)}\n`);
const jpeg = (length: number, fill = 7) => {
  const bytes = Buffer.alloc(length, fill);
  bytes.set([0xff, 0xd8], 0);
  bytes.set([0xff, 0xd9], length - 2);
  return bytes;
};
// Feeds a stream in pieces of a fixed size, as a pipe delivers them.
const feed = (stream: HelperStream, bytes: Buffer, size: number) => {
  const output: HelperOutput[] = [];
  for (let offset = 0; offset < bytes.length; offset += size)
    output.push(...stream.push(bytes.subarray(offset, offset + size)));
  return output;
};
const messages = (output: HelperOutput[]) =>
  output.map((entry) => (entry.kind === "message" ? entry.message : entry.kind));

describe("Mac helper output stream", () => {
  it("reads JSON lines and the raw bytes that follow a binary result, however chunked", () => {
    // Frame bytes may contain newlines and text that looks like a message.
    const picture = Buffer.concat([jpeg(40), Buffer.from('\n{"id":9,"result":{}}\n'), jpeg(20)]);
    const bytes = Buffer.concat([
      line({ ready: true }),
      Buffer.from("\n  \n"),
      line({ id: 1, result: { sequence: 3, binary: picture.length, at: 1700, scale: 2 } }),
      picture,
      line({ id: 2, result: { text: "naïve ✓" } }),
    ]);
    for (const size of [1, 7, 64, bytes.length]) {
      const output = messages(feed(new HelperStream(), bytes, size));
      expect(output).toHaveLength(3);
      expect(output[0]).toEqual({ ready: true });
      expect(output[1]).toEqual({
        id: 1,
        result: { sequence: 3, binary: picture.length, at: 1700, scale: 2, bytes: picture },
      });
      expect(output[2]).toEqual({ id: 2, result: { text: "naïve ✓" } });
    }
  });

  it("skips a frame over the limit, answers its call, and stays in step", () => {
    const stream = new HelperStream();
    const limit = jpeg(MAX_HELPER_BLOB);
    const output = messages([
      ...stream.push(line({ id: 1, result: { sequence: 1, binary: MAX_HELPER_BLOB + 1 } })),
      ...feed(stream, Buffer.alloc(MAX_HELPER_BLOB + 1, 10), 65_536),
      ...stream.push(line({ id: 2, result: { sequence: 2, binary: limit.length } })),
      ...feed(stream, limit, 65_536),
      ...stream.push(line({ id: 3, result: {} })),
    ]);
    expect(output[0]).toEqual({ id: 1, error: "too_large" });
    expect(output[1]).toMatchObject({ id: 2, result: { sequence: 2 } });
    expect((output[1] as { result: { bytes: Buffer } }).result.bytes.equals(limit)).toBe(true);
    expect(output[2]).toEqual({ id: 3, result: {} });
  });

  it("discards a line over the limit and reads the line after it", () => {
    const stream = new HelperStream();
    const huge = Buffer.from(`{"id":1,"result":{"data":"${"A".repeat(MAX_HELPER_LINE)}"}}\n`);
    const output = messages([
      ...feed(stream, huge, 100_000),
      ...stream.push(line({ id: 2, result: { ok: true } })),
    ]);
    expect(output).toEqual(["oversized", { id: 2, result: { ok: true } }]);
    // A line exactly at the limit is still a message.
    const padding = "x".repeat(MAX_HELPER_LINE - '{"id":3,"pad":""}'.length);
    const atLimit = Buffer.from(`{"id":3,"pad":"${padding}"}\n`);
    expect(atLimit.length).toBe(MAX_HELPER_LINE + 1);
    expect(messages(stream.push(atLimit))).toMatchObject([{ id: 3 }]);
  });

  it("reports a stream it can no longer follow", () => {
    expect(messages(new HelperStream().push(Buffer.from("not json\n")))).toEqual(["invalid"]);
    for (const binary of [0, -5, 1.5, "12", 64_000_001])
      expect(messages(new HelperStream().push(line({ id: 1, result: { binary } })))).toEqual([
        "invalid",
      ]);
  });
});

describe("window frame cache", () => {
  it("holds one bounded JPEG and says when the picture changed", () => {
    const cache = new FrameCache();
    expect(cache.available).toBe(false);
    expect(cache.base64).toBeNull();
    const first = jpeg(64, 1);
    expect(cache.accept({ bytes: first, at: 1234 })).toBe(true);
    expect(cache.accept({ bytes: Buffer.from(first), at: 1300 })).toBe(false);
    expect(cache).toMatchObject({ available: true, at: 1300 });
    expect(cache.base64).toBe(first.toString("base64"));
    // A typed array that is not a Buffer is accepted the same way.
    expect(cache.accept({ bytes: new Uint8Array(jpeg(64, 2)) })).toBe(true);
    expect(cache.base64).toBe(jpeg(64, 2).toString("base64"));
    expect(cache.accept({ bytes: jpeg(MAX_FRAME_BYTES) })).toBe(true);
    for (const bad of [jpeg(MAX_FRAME_BYTES + 1), Buffer.from("GIF89a..."), Buffer.alloc(0)])
      expect(() => cache.accept({ bytes: bad })).toThrow();
    // A refused picture leaves the one held in place.
    expect(cache.base64).toBe(jpeg(MAX_FRAME_BYTES).toString("base64"));
    cache.clear();
    expect(cache).toMatchObject({ available: false, base64: null });
  });

  it("still accepts base64 pictures from a CDP runtime or an older helper", () => {
    const cache = new FrameCache();
    expect(cache.accept({ data: "aGVsbG8=" })).toBe(true);
    expect(cache.accept({ data: "aGVsbG8=" })).toBe(false);
    expect(cache.accept({ data: "d29ybGQ=" })).toBe(true);
    expect(cache.base64).toBe("d29ybGQ=");
    for (const bad of ["", "not base64!", "A".repeat(800_001), 42])
      expect(() => cache.accept({ data: bad })).toThrow();
  });
});

type Sent = { id: number; method: string; params: Record<string, unknown> };
function helper() {
  const sent: Sent[] = [];
  let data: (chunk: Buffer) => void = () => undefined;
  const listeners: Partial<Record<"error" | "exit", () => void>> = {};
  let killed = 0;
  // A real emitter, so an error nobody listens for throws as it does on a real pipe.
  const pipe = new NodeEvents.EventEmitter();
  const process: MacHelperProcess = {
    stdin: {
      on: (event, listener) => pipe.on(event, listener),
      write: (text, callback) => {
        sent.push(JSON.parse(text) as Sent);
        callback?.();
        return true;
      },
      end: () => undefined,
    },
    stdout: {
      on: (_event, listener) => {
        data = listener;
      },
    },
    once: (event, listener) => {
      listeners[event] = listener;
    },
    kill: () => {
      killed += 1;
    },
  };
  let closed = 0;
  const broker = createMacBroker(
    { helperPath: () => "/mock/cinderdeck-mac-external-debug", spawn: () => process },
    () => {
      closed += 1;
    },
  );
  const write = (chunk: Buffer) => data(chunk);
  write(line({ ready: true }));
  return {
    broker,
    sent,
    write,
    reply: (id: number, result: Record<string, unknown>) => write(line({ id, result })),
    killed: () => killed,
    closed: () => closed,
    exit: () => listeners.exit?.(),
    breakPipe: () => pipe.emit("error", new Error("write EPIPE")),
  };
}
const reason = (promise: Promise<unknown>) =>
  promise.then(
    () => "resolved",
    (cause: { reason?: string }) => cause.reason ?? "unknown",
  );

describe("Mac helper broker", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("matches replies to calls and maps helper errors", async () => {
    const h = helper();
    await h.broker.ready;
    const listed = h.broker.call("Native.list");
    const opened = h.broker.call("Native.open", { bundleId: "com.microsoft.Excel" });
    const denied = h.broker.call("Native.snapshot", { targetId: "mac:1:2" });
    expect(h.sent.map((entry) => entry.method)).toEqual([
      "Native.list",
      "Native.open",
      "Native.snapshot",
    ]);
    h.write(line({ id: h.sent[2]!.id, error: "accessibility_permission" }));
    h.write(line({ id: h.sent[1]!.id, error: "something new" }));
    h.reply(h.sent[0]!.id, { targets: [] });
    expect(await listed).toEqual({ targets: [] });
    expect(await reason(opened)).toBe("unavailable");
    expect(await reason(denied)).toBe("accessibility_permission");
    expect(h.closed()).toBe(0);
  });

  it("delivers a binary frame with its sequence, time and scale", async () => {
    const h = helper();
    const picture = jpeg(4096);
    const frame = h.broker.call("Native.frame", { targetId: "mac:1:2", binary: true });
    const header = line({
      id: h.sent[0]!.id,
      result: { sequence: 12, binary: picture.length, at: 1_765_000_000_000, scale: 2 },
    });
    h.write(Buffer.concat([header, picture.subarray(0, 1000)]));
    h.write(picture.subarray(1000));
    const value = await frame;
    expect(value).toMatchObject({ sequence: 12, at: 1_765_000_000_000, scale: 2 });
    expect((value.bytes as Buffer).equals(picture)).toBe(true);
  });

  it("gives each window one frame read at a time without using the control budget", async () => {
    const h = helper();
    const first = h.broker.call("Native.frame", { targetId: "mac:1:2", waitMs: 1500 });
    expect(await reason(h.broker.call("Native.frame", { targetId: "mac:1:2" }))).toBe("busy");
    const other = h.broker.call("Native.frame", { targetId: "mac:1:3", waitMs: 1500 });
    // Input and control calls are unaffected by waiting frame reads.
    const controls = Array.from({ length: 16 }, (_, index) =>
      h.broker.call("Native.click", { targetId: "mac:1:2", x: index / 16, y: 0.5 }),
    );
    expect(h.sent).toHaveLength(18);
    expect(await reason(h.broker.call("Native.click", { targetId: "mac:1:2" }))).toBe("busy");
    // A full control budget does not block frames either.
    h.reply(h.sent[0]!.id, { sequence: 1, unchanged: true });
    await first;
    const again = h.broker.call("Native.frame", { targetId: "mac:1:2" });
    expect(h.sent.at(-1)).toMatchObject({ method: "Native.frame" });
    for (const entry of h.sent.slice(1)) h.reply(entry.id, {});
    await Promise.all([other, again, ...controls]);
    // With the control calls answered, the budget is free again.
    const next = h.broker.call("Native.click", { targetId: "mac:1:2" });
    h.reply(h.sent.at(-1)!.id, { accepted: true });
    expect(await next).toEqual({ accepted: true });
  });

  it("fails only a slow frame read, and restarts the helper after two in a row", async () => {
    vi.useFakeTimers();
    const h = helper();
    const slow = reason(h.broker.call("Native.frame", { targetId: "mac:1:2", waitMs: 1000 }));
    // The helper may use its whole wait and a grace period before the call is given up.
    await vi.advanceTimersByTimeAsync(4900);
    expect(h.sent).toHaveLength(1);
    expect(h.closed()).toBe(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(await slow).toBe("timeout");
    expect(h.closed()).toBe(0);
    // Its late reply, bytes included, is dropped and the stream stays usable.
    const late = jpeg(128);
    h.write(
      Buffer.concat([
        line({ id: h.sent[0]!.id, result: { sequence: 1, binary: late.length } }),
        late,
      ]),
    );
    const ok = h.broker.call("Native.frame", { targetId: "mac:1:2" });
    h.reply(h.sent[1]!.id, { sequence: 2, unchanged: true });
    expect(await ok).toEqual({ sequence: 2, unchanged: true });
    // A success in between resets the count: one more slow read still restarts nothing.
    const third = reason(h.broker.call("Native.frame", { targetId: "mac:1:2" }));
    await vi.advanceTimersByTimeAsync(4100);
    expect(await third).toBe("timeout");
    expect(h.killed()).toBe(0);
    const fourth = reason(h.broker.call("Native.frame", { targetId: "mac:1:2" }));
    const waiting = reason(h.broker.call("Native.list"));
    await vi.advanceTimersByTimeAsync(4100);
    expect(await fourth).toBe("timeout");
    // Two in a row: the helper is stopped, and everything waiting on it is told.
    expect(await waiting).toBe("timeout");
    expect(h.killed()).toBe(1);
    expect(h.closed()).toBe(1);
    expect(await reason(h.broker.call("Native.list"))).toBe("disconnected");
  });

  it("fails only the slow call, whether a query or stuck input, and keeps the helper", async () => {
    vi.useFakeTimers();
    const h = helper();
    const info = reason(h.broker.call("Native.appInfo", { bundleId: "com.microsoft.Excel" }));
    const permissions = reason(h.broker.call("Native.permissions"));
    const click = reason(h.broker.call("Native.click", { targetId: "mac:1:2", x: 0.5, y: 0.5 }));
    const list = h.broker.call("Native.list");
    await vi.advanceTimersByTimeAsync(3100);
    expect(await info).toBe("timeout");
    expect(await permissions).toBe("timeout");
    h.reply(h.sent[3]!.id, { targets: [] });
    expect(await list).toEqual({ targets: [] });
    await vi.advanceTimersByTimeAsync(7000);
    expect(await click).toBe("timeout");
    // Other windows' sessions share this helper, so one stuck call never restarts it.
    expect(h.killed()).toBe(0);
    expect(h.closed()).toBe(0);
    expect(h.broker.isClosed()).toBe(false);
  });

  it("fails the frame read whose reply was too large to accept and keeps running", async () => {
    const h = helper();
    const frame = reason(h.broker.call("Native.frame", { targetId: "mac:1:2" }));
    const list = h.broker.call("Native.list");
    h.write(
      Buffer.from(`{"id":${h.sent[0]!.id},"result":{"data":"${"A".repeat(MAX_HELPER_LINE)}"}}\n`),
    );
    expect(await frame).toBe("too_large");
    h.reply(h.sent[1]!.id, { targets: [] });
    expect(await list).toEqual({ targets: [] });
    // A binary frame over the limit fails the same way, by its own id.
    const big = reason(h.broker.call("Native.frame", { targetId: "mac:1:2", binary: true }));
    h.write(line({ id: h.sent[2]!.id, result: { sequence: 3, binary: MAX_HELPER_BLOB + 1 } }));
    h.write(Buffer.alloc(MAX_HELPER_BLOB + 1));
    expect(await big).toBe("too_large");
    expect(h.closed()).toBe(0);
    // Output that is not the protocol at all ends the helper.
    const pending = reason(h.broker.call("Native.list"));
    h.write(Buffer.from("Segmentation fault\n"));
    expect(await pending).toBe("disconnected");
    expect(h.killed()).toBe(1);
  });

  it("scopes a window's calls, reports its loss, and detaches on close", async () => {
    const h = helper();
    const events: string[] = [];
    let lost = 0;
    const attach = (targetId: string) =>
      connectMacWindow(
        h.broker,
        targetId,
        (method) => events.push(method),
        () => {
          lost += 1;
        },
      );
    expect(await reason(attach("mac:1:2; rm -rf"))).toBe("invalid_command");
    const connecting = attach("mac:1:2");
    expect(await reason(attach("mac:1:2"))).toBe("busy");
    expect(h.sent).toMatchObject([{ method: "Native.attach", params: { targetId: "mac:1:2" } }]);
    h.reply(h.sent[0]!.id, {});
    const peer = await connecting;
    const click = peer.call("Native.click", { x: 0.1, y: 0.2 });
    expect(h.sent.at(-1)?.params).toEqual({
      x: 0.1,
      y: 0.2,
      targetId: "mac:1:2",
      deadline: expect.any(Number),
    });
    h.reply(h.sent.at(-1)!.id, { accepted: true });
    expect(await click).toEqual({ accepted: true });
    // The helper announces that the window went away.
    h.write(line({ method: "Native.disconnected", params: { targetId: "mac:1:2", code: -3808 } }));
    expect(events).toEqual(["Native.disconnected"]);
    expect(lost).toBe(1);
    expect(h.sent.at(-1)).toMatchObject({ method: "Native.detach" });
    // The window can be attached again, and closing it detaches once.
    const again = attach("mac:1:2");
    expect(h.sent.at(-1)).toMatchObject({ method: "Native.attach" });
    h.reply(h.sent.at(-1)!.id, {});
    const reopened = await again;
    reopened.close();
    reopened.close();
    expect(lost).toBe(2);
    expect(h.sent.filter((entry) => entry.method === "Native.detach")).toHaveLength(2);
    expect(await reason(reopened.call("Native.click"))).toBe("disconnected");
  });

  it("tells every attached window when the helper exits", async () => {
    const h = helper();
    let lost = 0;
    const connecting = connectMacWindow(
      h.broker,
      "mac:4:5",
      () => undefined,
      () => {
        lost += 1;
      },
    );
    h.reply(h.sent[0]!.id, {});
    const peer = await connecting;
    const pending = reason(peer.call("Native.frame"));
    h.exit();
    expect(await pending).toBe("disconnected");
    expect(lost).toBe(1);
    expect(h.closed()).toBe(1);
  });

  it("survives writing to a helper that has already died", async () => {
    const h = helper();
    const pending = reason(h.broker.call("Native.list"));
    // Each write in flight fails separately, and the exit may be reported after them.
    h.breakPipe();
    h.breakPipe();
    h.exit();
    expect(await pending).toBe("disconnected");
    expect(h.closed()).toBe(1);
  });

  it("tells the helper when each caller stops waiting", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const h = helper();
    const click = reason(h.broker.call("Native.click", { targetId: "mac:1:2" }));
    const frame = reason(h.broker.call("Native.frame", { targetId: "mac:1:2", waitMs: 1000 }));
    const write = reason(h.broker.call("Excel.write", { book: "Book1", rows: [[1]] }));
    // A write that starts after its caller gave up could be made twice.
    expect(h.sent.map((entry) => entry.params.deadline)).toEqual([1_010_000, 1_005_000, 1_120_000]);
    expect(h.sent[2]!.params).toMatchObject({ book: "Book1", rows: [[1]] });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await Promise.all([click, frame, write])).toEqual(["timeout", "timeout", "timeout"]);
  });

  it("lets go of a window whose attach timed out, so it can be attached again", async () => {
    vi.useFakeTimers();
    const h = helper();
    const attach = () =>
      connectMacWindow(
        h.broker,
        "mac:1:2",
        () => undefined,
        () => undefined,
      );
    const failed = reason(attach());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await failed).toBe("timeout");
    const again = attach();
    expect(h.sent.map((entry) => entry.method)).toEqual([
      "Native.attach",
      "Native.detach",
      "Native.attach",
    ]);
    h.reply(h.sent[2]!.id, { attached: true });
    (await again).close();
  });

  it("speaks JSON-line protocol with the compiled Mac helper binary when present", async () => {
    let binary: string;
    try {
      binary = macHelperPath();
    } catch {
      return;
    }
    if (HostProcess.Platform.defaultValue() !== "darwin") return;
    let spawned: NodeChildProcess.ChildProcess | undefined;
    const broker = createMacBroker({
      helperPath: () => binary,
      spawn: (command, args) => {
        spawned = NodeChildProcess.spawn(command, [...args], {
          stdio: ["pipe", "pipe", "ignore"],
        });
        return spawned as unknown as MacHelperProcess;
      },
    });
    try {
      await broker.ready;
      const [permissions, excel, missing] = await Promise.all([
        broker.call("Native.permissions"),
        broker.call("Native.appInfo", { bundleId: "com.microsoft.Excel" }),
        broker.call("Native.appInfo", { bundleId: "com.cinderdeck.nonexistent.test.app" }),
      ]);
      expect(typeof permissions.screenRecording).toBe("boolean");
      expect(typeof permissions.accessibility).toBe("boolean");
      expect(typeof excel.installed).toBe("boolean");
      expect(typeof excel.isAppStore).toBe("boolean");
      expect(Array.isArray(excel.runningPids)).toBe(true);
      expect(missing).toMatchObject({ installed: false, isAppStore: false, runningPids: [] });
    } finally {
      spawned?.stdin?.end();
      spawned?.kill();
    }
  });
});
