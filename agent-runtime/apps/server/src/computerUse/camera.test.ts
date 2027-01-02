import { expect, it } from "@effect/vitest";
import { makeCamera } from "./camera.ts";

const whole = { x: 0, y: 0, width: 1, height: 1 };

it("reads an area again only when its pixels changed, and frees every image", async () => {
  let mark = "a";
  let open = 0;
  let readings = 0;
  const native: Parameters<typeof makeCamera>[0] = {
    canCaptureScreen: () => true,
    windowImage: async () => {
      open++;
      return { ref: {}, release: () => open-- };
    },
    imageFromPng: () => undefined,
    encodeImage: async () => undefined,
    drawnRegions: (_image, regions) => regions.map((region) => ({ region, mark })),
  };
  const camera = makeCamera(native, async () => [{ text: `Score ${++readings}`, box: whole }]);
  const look = () => camera.take({ kind: "pixels", windowId: 7, text: [whole] });
  const first = await look();
  expect(first).toMatchObject({ ok: true, pixels: { lines: [{ text: "Score 1" }] } });
  expect(await look()).toEqual(first);
  mark = "b";
  expect(await look()).toMatchObject({ pixels: { lines: [{ text: "Score 2" }] } });
  // An image that was asked for and could not be made is a failure, not an empty success.
  const image = { format: "png", quality: 1, maxSide: 800 } as const;
  expect(await camera.take({ kind: "pixels", windowId: 7, image })).toMatchObject({ ok: false });
  expect(open).toBe(0);
});

it("reports an image it could not process as a failed capture", async () => {
  const camera = makeCamera(
    {
      canCaptureScreen: () => true,
      windowImage: async () => ({ ref: {}, release: () => undefined }),
      imageFromPng: () => undefined,
      encodeImage: () => Promise.reject(new Error("no encoder")),
      drawnRegions: () => [],
    },
    async () => [],
  );
  const image = { format: "png", quality: 1, maxSide: 800 } as const;
  expect(await camera.take({ kind: "pixels", windowId: 7, image })).toMatchObject({
    ok: false,
    detail: { stage: "capture" },
  });
});
