import type { HaloPalette } from "../settings/effects.ts";

export type Rgb = readonly [number, number, number];
/** The four rings, inside to outside, in 0–255 sRGB. */
export type Rings = readonly [Rgb, Rgb, Rgb, Rgb];

/** The owner's tested prototype (AuraChat haloPalettes.ts), value for value. */
export const HALO_RINGS: Record<HaloPalette, { readonly dark: Rings; readonly light: Rings }> = {
  aurora: {
    dark: [
      [80, 140, 255],
      [160, 110, 255],
      [255, 110, 180],
      [255, 190, 140],
    ],
    light: [
      [110, 150, 255],
      [180, 130, 255],
      [255, 130, 190],
      [255, 180, 120],
    ],
  },
  halo: {
    dark: [
      [255, 150, 60],
      [255, 190, 70],
      [255, 225, 120],
      [255, 245, 210],
    ],
    light: [
      [255, 140, 50],
      [255, 175, 60],
      [245, 200, 80],
      [255, 225, 150],
    ],
  },
  frost: {
    dark: [
      [80, 220, 175],
      [70, 195, 225],
      [180, 240, 150],
      [235, 255, 245],
    ],
    light: [
      [40, 190, 150],
      [50, 170, 210],
      [140, 210, 90],
      [180, 235, 215],
    ],
  },
  spark: {
    dark: [
      [140, 100, 255],
      [200, 130, 255],
      [255, 200, 110],
      [255, 235, 170],
    ],
    light: [
      [130, 95, 240],
      [185, 125, 245],
      [245, 185, 80],
      [250, 215, 120],
    ],
  },
};
