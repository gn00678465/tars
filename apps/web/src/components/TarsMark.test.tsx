// @vitest-environment jsdom
import { afterEach, expect, test } from "vite-plus/test";
import { render } from "../render.ts";
import { TarsMark, type TarsPose } from "./TarsMark.tsx";

afterEach(() => {
  document.body.innerHTML = "";
});

// Written out rather than read from TarsMark: the state tests find TARS through tarsMarkSelector,
// which shares TarsMark's own map, so a pose mapped to the wrong sprite passes them.
const SPRITE: Record<TarsPose, string> = {
  // oxlint-disable-next-line tars/sprite-owner -- 姿勢對照的獨立預期
  rolling: "tars-sprite wheel sm",
  // oxlint-disable-next-line tars/sprite-owner -- 姿勢對照的獨立預期
  standing: "tars-sprite idle",
  // oxlint-disable-next-line tars/sprite-owner -- 姿勢對照的獨立預期
  still: "tars-mark",
};

test.each(Object.entries(SPRITE))("pose %s draws the sprite %s", async (pose, sprite) => {
  const { root } = await render(<TarsMark pose={pose as TarsPose} />);
  const mark = root.firstElementChild;
  expect([mark?.className, mark?.getAttribute("aria-hidden")]).toEqual([sprite, "true"]);
});
