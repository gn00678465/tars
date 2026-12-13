import { vi } from "vite-plus/test";

/**
 * jsdom draws nothing: it has no WebGL and no 2D canvas. Tests give the 2D path a context that
 * records what was drawn, and drive the animation frames by hand.
 */
export interface Drawn {
  /** Each frame's gradient: its colour stops in order. */
  readonly gradients: string[][];
  clears: number;
}

export function fake2d(): Drawn {
  const drawn: Drawn = { gradients: [], clears: 0 };
  const ctx = {
    setTransform: () => undefined,
    clearRect: () => {
      drawn.clears += 1;
    },
    fillRect: () => undefined,
    fillStyle: "",
    createRadialGradient: () => {
      const stops: string[] = [];
      drawn.gradients.push(stops);
      return { addColorStop: (_at: number, colour: string) => stops.push(colour) };
    },
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(((kind: string) =>
    kind === "2d" ? ctx : null) as never);
  return drawn;
}

/** requestAnimationFrame by hand: `step(now)` runs the frames asked for so far. */
export function fakeFrames() {
  let next = 0;
  const waiting = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    waiting.set(++next, cb);
    return next;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    waiting.delete(id);
  });
  const step = (now: number) => {
    const due = [...waiting.values()];
    waiting.clear();
    for (const cb of due) cb(now);
  };
  return {
    pending: () => waiting.size,
    step,
    /** Frames every 16 ms from `from` through `to`, as a screen at 60 Hz gives them. */
    run(from: number, to: number) {
      for (let now = from; now <= to; now += 16) step(now);
    },
  };
}

/** Gives an element a layout box, which jsdom does not compute. */
export function place(el: Element, box: { x: number; y: number; width: number; height: number }) {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue(
    DOMRect.fromRect({ x: box.x, y: box.y, width: box.width, height: box.height }),
  );
}
