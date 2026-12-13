import { vi } from "vite-plus/test";

/** jsdom has no WebGL and no 2D canvas context. */
export interface Drawn {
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
