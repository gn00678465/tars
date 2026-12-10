/**
 * TARS's sprite, in each pose the page draws it (app.css). The only place its class names are
 * written: the lint rule tars/sprite-owner (tools/lint/sprite-owner.ts) fails any other, since a
 * redesign that wrote them by hand dropped TARS from a place again and again.
 */
const POSES = {
  /** Working: a step, a turn, a compaction running. */
  rolling: "tars-sprite wheel sm",
  /** Waiting on the owner: the empty page, a turn waiting on an approval or an answer. */
  standing: "tars-sprite idle",
  /** The idle sprite's first frame, still: the sidebar's brand, a turn that ended. */
  still: "tars-mark",
} as const;

export type TarsPose = keyof typeof POSES;

export function TarsMark({ pose }: { pose: TarsPose }) {
  return <span className={POSES[pose]} aria-hidden="true" />;
}

/** Finds TARS drawn in this pose, for tests. */
export const tarsMarkSelector = (pose: TarsPose) => `.${POSES[pose].replaceAll(" ", ".")}`;
