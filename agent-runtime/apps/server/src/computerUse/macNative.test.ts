// oxlint-disable effecttsgo/node-builtin-import -- Tests native macOS FFI bindings directly.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import { beforeAll, describe, expect, it } from "@effect/vitest";
import {
  loadMacNative,
  type DirectAxElement,
  type FrontProcess,
  type MacNative,
  type MenuItem,
  type PointerWindow,
} from "./macNative.ts";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8]);
const INVALID_PID = 999_999_999;

const readPngDimensions = (png: Buffer) => ({
  width: png.readUInt32BE(16),
  height: png.readUInt32BE(20),
});

describe.skipIf(NodeProcess.platform !== "darwin")("macNative (koffi)", () => {
  let native: MacNative;

  beforeAll(async () => {
    native = await loadMacNative();
  });

  it("loads cleanly and exposes all existing and new MacNative methods", async () => {
    const again = await loadMacNative();
    expect(again).toBe(native);

    const expectedMethods: Array<keyof MacNative> = [
      "windows",
      "stack",
      "listWindows",
      "hasOnScreenWindow",
      "pidsByWindowName",
      "postMouse",
      "postActivation",
      "postKeyWindowClick",
      "postScroll",
      "pressAt",
      "webAccessibilityEnabled",
      "isElectron",
      "enableWebAccessibility",
      "postKey",
      "pidAt",
      "isAccessibilityTrusted",
      "canCaptureScreen",
      "windowImageBuffer",
      "windowPngBuffer",
      "windowPng",
      "pointerReleaseCount",
      "postDrag",
      "pointer",
      "frontProcess",
      "frontmostPid",
      "bringToFront",
      "secondsSinceUserClick",
      "keyHeld",
      "focusedText",
      "menuBar",
      "menuBarTitles",
      "focusedWindowBounds",
      "stageWindow",
      "directPathElement",
    ];
    for (const method of expectedMethods) {
      expect(typeof native[method]).toBe("function");
    }
  });

  it("reports permissions and HID input state", () => {
    expect(typeof native.isAccessibilityTrusted()).toBe("boolean");
    expect(typeof native.canCaptureScreen()).toBe("boolean");

    const sinceClick = native.secondsSinceUserClick();
    expect(typeof sinceClick).toBe("number");
    expect(Number.isFinite(sinceClick)).toBe(true);
    expect(sinceClick).toBeGreaterThanOrEqual(0);

    // Virtual key 55 = Left Command.
    expect(typeof native.keyHeld(55)).toBe("boolean");

    const leftReleases = native.pointerReleaseCount("left");
    const rightReleases = native.pointerReleaseCount("right");
    expect(Number.isInteger(leftReleases)).toBe(true);
    expect(Number.isInteger(rightReleases)).toBe(true);
    expect(leftReleases).toBeGreaterThanOrEqual(0);
    expect(rightReleases).toBeGreaterThanOrEqual(0);
  });

  it("reads pointer location, frontProcess, and frontmostPid", () => {
    const pos = native.pointer();
    expect(Number.isFinite(pos.x)).toBe(true);
    expect(Number.isFinite(pos.y)).toBe(true);

    const fp: FrontProcess | undefined = native.frontProcess();
    const pid = native.frontmostPid();
    if (fp !== undefined) {
      expect(Number.isInteger(fp.pid)).toBe(true);
      expect(fp.pid).toBeGreaterThan(0);
      expect(typeof fp.psn).toBe("bigint");
      expect(fp.psn).toBeGreaterThan(0n);
      // frontmostPid may shift if the user switches apps between calls, so check type/positivity.
      expect(pid).toBeDefined();
      expect(pid!).toBeGreaterThan(0);
    }
  });

  it("lists on-screen windows via stack() and windows(pid)", () => {
    const stack = native.stack();
    expect(Array.isArray(stack)).toBe(true);

    for (const win of stack) {
      expect(win.layer).toBe(0);
      expect(Number.isInteger(win.id)).toBe(true);
      expect(win.id).toBeGreaterThan(0);
      expect(Number.isInteger(win.pid)).toBe(true);
      expect(win.pid).toBeGreaterThan(0);
      expect(Number.isFinite(win.bounds.x)).toBe(true);
      expect(Number.isFinite(win.bounds.y)).toBe(true);
      expect(win.bounds.width).toBeGreaterThanOrEqual(0);
      expect(win.bounds.height).toBeGreaterThanOrEqual(0);
    }

    const sample = stack[0];
    if (sample) {
      const appWindows = native.windows(sample.pid);
      expect(appWindows.length).toBeGreaterThan(0);
      for (const win of appWindows) {
        expect(win.pid).toBe(sample.pid);
      }
      const asPointerWindow: PointerWindow = { id: sample.id, bounds: sample.bounds };
      expect(appWindows.some((w) => w.id === asPointerWindow.id)).toBe(true);
    }

    expect(native.windows(INVALID_PID)).toEqual([]);
    expect(native.hasOnScreenWindow(INVALID_PID)).toBe(false);

    const listed = native.listWindows();
    expect(Array.isArray(listed)).toBe(true);
    for (const win of listed) {
      expect(Number.isSafeInteger(win.id)).toBe(true);
      expect(typeof win.app).toBe("string");
      expect(win.app.length).toBeGreaterThan(0);
      expect(win.title === null || typeof win.title === "string").toBe(true);
      expect(win.bounds.width).toBeGreaterThanOrEqual(1);
      expect(win.bounds.height).toBeGreaterThanOrEqual(1);
    }
    if (sample) {
      expect(native.hasOnScreenWindow(sample.pid)).toBe(true);
      expect(native.hasOnScreenWindow(sample.pid, "__NonExistentApp_987__")).toBe(false);
    }
    expect(native.stageWindow(INVALID_PID, { width: 800, height: 600 })).toBeUndefined();
  });

  it("resolves PIDs in-process via pidsByWindowName", () => {
    expect(native.pidsByWindowName("")).toEqual([]);
    expect(native.pidsByWindowName("__NonExistentCinderdeckApp_987654__")).toEqual([]);

    const finderPids = native.pidsByWindowName("Finder");
    expect(Array.isArray(finderPids)).toBe(true);
    // Deduplicated positive integer PIDs.
    expect(new Set(finderPids).size).toBe(finderPids.length);
    for (const pid of finderPids) {
      expect(Number.isInteger(pid)).toBe(true);
      expect(pid).toBeGreaterThan(0);
    }
    // Finder is always running in a macOS GUI login session.
    if (native.frontProcess() !== undefined) {
      expect(finderPids.length).toBeGreaterThan(0);
    }
  });

  it("reads menuBarTitles, menuBar, focusedText, and pidAt safely without mutating focus", () => {
    expect(native.menuBarTitles(INVALID_PID)).toEqual([]);
    expect(native.menuBar(INVALID_PID)).toEqual([]);
    expect(native.focusedText(INVALID_PID)).toBeNull();
    expect(native.webAccessibilityEnabled(INVALID_PID)).toBe(false);
    expect(native.isElectron(INVALID_PID)).toBe(false);

    if (!native.isAccessibilityTrusted()) return;

    const fp = native.frontProcess();
    if (!fp) return;

    const titles = native.menuBarTitles(fp.pid);
    const items: MenuItem[] = native.menuBar(fp.pid);
    expect(titles.length).toBeGreaterThan(0);
    expect(titles[0]).toBe("Apple");
    expect(items.map((item) => item.title)).toEqual(titles);

    // Verify retained MenuItem closures work after menuBar() releases parent CFArray.
    const appMenu = items[1];
    if (appMenu) {
      expect(typeof appMenu.enabled).toBe("boolean");
      expect(typeof appMenu.hasSubmenu()).toBe("boolean");
      const subItems = appMenu.children();
      expect(Array.isArray(subItems)).toBe(true);
      for (const sub of subItems) {
        expect(typeof sub.enabled).toBe("boolean");
        if (sub.shortcut !== null) {
          expect(typeof sub.shortcut.character).toBe("string");
          expect(sub.shortcut.character).toBe(sub.shortcut.character.toLowerCase());
          expect(typeof sub.shortcut.mask).toBe("number");
        }
      }
    }

    const focused = native.focusedText(fp.pid);
    if (focused !== null) {
      expect(focused.value === null || typeof focused.value === "string").toBe(true);
      expect(focused.selected === null || typeof focused.selected === "string").toBe(true);
    }

    const pos = native.pointer();
    const hitPid = native.pidAt([pos.x, pos.y]);
    if (hitPid !== undefined) {
      expect(Number.isInteger(hitPid)).toBe(true);
      expect(hitPid).toBeGreaterThan(0);
    }
  });

  it("walks elements via directPathElement with batched attributes and idempotent release", () => {
    expect(native.directPathElement(INVALID_PID, [])).toBeUndefined();
    expect(native.directPathElement(INVALID_PID, [0])).toBeUndefined();

    if (!native.isAccessibilityTrusted()) return;

    const fp = native.frontProcess();
    if (!fp) return;

    // Invalid paths must return undefined cleanly.
    expect(native.directPathElement(fp.pid, [-1])).toBeUndefined();
    expect(native.directPathElement(fp.pid, [1.5])).toBeUndefined();
    expect(native.directPathElement(fp.pid, [999_999])).toBeUndefined();

    // Empty path targets the application root (independently retained from LRU cache).
    const root: DirectAxElement | undefined = native.directPathElement(fp.pid, []);
    expect(root).toBeDefined();
    if (root) {
      try {
        expect(root.axRole).toBe("AXApplication");
        expect(root.title === null || typeof root.title === "string").toBe(true);
        expect(Array.isArray(root.actions())).toBe(true);
      } finally {
        root.release();
        // Idempotent second release and safe post-release behavior.
        root.release();
      }
      expect(root.actions()).toEqual([]);
      expect(root.readValue()).toBeNull();
      expect(root.press()).toBe(false);
      expect(root.focus()).toBe(false);
      expect(root.select()).toBe(false);
      expect(root.setValue("noop")).toBe(false);
      expect(root.performAction("AXPress")).toBe(false);
    }

    // First child (typically an AXWindow or AXMenuBar) should decode role/bounds cleanly.
    const child = native.directPathElement(fp.pid, [0]);
    if (child) {
      try {
        expect(typeof child.axRole).toBe("string");
        expect(child.axRole!.length).toBeGreaterThan(0);
        if (child.bounds !== null) {
          expect(Number.isFinite(child.bounds.x)).toBe(true);
          expect(Number.isFinite(child.bounds.y)).toBe(true);
          expect(child.bounds.width).toBeGreaterThanOrEqual(0);
          expect(child.bounds.height).toBeGreaterThanOrEqual(0);
        }
        const actions = child.actions();
        expect(Array.isArray(actions)).toBe(true);
        for (const action of actions) {
          expect(typeof action).toBe("string");
        }
        const val = child.readValue();
        expect(val === null || typeof val === "string").toBe(true);
      } finally {
        child.release();
      }
    }
  });

  it("captures windows in-memory via windowPngBuffer and to disk via windowPng", async () => {
    // Non-existent window ID returns undefined cleanly.
    expect(await native.windowPngBuffer(INVALID_PID, 320, 500)).toBeUndefined();

    if (!native.canCaptureScreen()) return;

    const stack = native.stack();
    const target = stack.find((w) => w.bounds.width >= 100 && w.bounds.height >= 100) ?? stack[0];
    if (!target) return;

    // In-memory capture with downscale.
    const captured = await native.windowPngBuffer(target.id, 320, 2_000);
    expect(captured).toBeDefined();
    if (captured) {
      expect(Buffer.isBuffer(captured.data)).toBe(true);
      expect(captured.data.length).toBeGreaterThan(24);
      expect(captured.data.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
      expect(Math.max(captured.width, captured.height)).toBeLessThanOrEqual(320);
      expect(readPngDimensions(captured.data)).toEqual({
        width: captured.width,
        height: captured.height,
      });
    }

    // In-memory JPEG capture with lossy compression quality.
    const jpegCaptured = await native.windowImageBuffer(target.id, 320, 2_000, {
      format: "jpeg",
      quality: 0.75,
    });
    expect(jpegCaptured).toBeDefined();
    if (jpegCaptured) {
      expect(jpegCaptured.mimeType).toBe("image/jpeg");
      expect(Buffer.isBuffer(jpegCaptured.data)).toBe(true);
      expect(jpegCaptured.data.length).toBeGreaterThan(24);
      expect(jpegCaptured.data.subarray(0, 2).equals(JPEG_SIGNATURE)).toBe(true);
      expect(Math.max(jpegCaptured.width, jpegCaptured.height)).toBeLessThanOrEqual(320);
    }

    // Immediate timeout must resolve cleanly to undefined (and release any late image).
    const timedOut = await native.windowPngBuffer(target.id, 320, 0);
    expect(timedOut === undefined || Buffer.isBuffer(timedOut.data)).toBe(true);

    // Backward-compatible windowPng writes valid PNG to disk.
    const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cinderdeck-macnative-"));
    const tmpFile = NodePath.join(tmpDir, `out-${NodeProcess.pid}.png`);
    try {
      const written = await native.windowPng(target.id, 320, tmpFile, 2_000);
      expect(written).toBeDefined();
      if (written) {
        const fileBytes = await NodeFSP.readFile(tmpFile);
        expect(fileBytes.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
        expect(readPngDimensions(fileBytes)).toEqual(written);
      }
    } finally {
      await NodeFSP.rm(tmpDir, { recursive: true, force: true });
    }

    // Unwritable destination returns undefined rather than throwing.
    expect(
      await native.windowPng(
        target.id,
        320,
        `/nonexistent-cinderdeck-dir-${NodeProcess.pid}/out.png`,
        2_000,
      ),
    ).toBeUndefined();
  });

  it("handles LRU app cache eviction and 200-iteration stress loop cleanly", () => {
    // Exercise LRU eviction (> 32 entries) with synthetic PIDs.
    for (let pid = 900_000; pid < 900_045; pid++) {
      expect(native.webAccessibilityEnabled(pid)).toBe(false);
    }

    const fp = native.frontProcess();
    const trusted = native.isAccessibilityTrusted();
    let iterations = 0;
    for (let i = 0; i < 200; i++) {
      const stack = native.stack();
      expect(Array.isArray(stack)).toBe(true);
      native.frontProcess();
      native.pointer();
      native.pidsByWindowName("Finder");
      if (fp) {
        native.windows(fp.pid);
        if (trusted) {
          native.menuBarTitles(fp.pid);
          const el = native.directPathElement(fp.pid, [0]);
          el?.release();
        }
      }
      iterations += 1;
    }
    expect(iterations).toBe(200);
  });
});
