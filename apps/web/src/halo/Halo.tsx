import { type Ref, useEffect, useImperativeHandle, useRef } from "react";
import { readEffects } from "../settings/effects.ts";
import { reducedMotion } from "../usePullToRefresh.ts";
import type { HaloEngine, Point } from "./engine.ts";
import "./halo.css";

export type { Point } from "./engine.ts";

export interface HaloHandle {
  /** Plays one sweep with this device's settings; a sweep still playing is cut short. */
  trigger(point?: Point | null): void;
}

/**
 * The shockwave over the element that holds it, which must be positioned. The drawing is a lazy
 * chunk, fetched on mount so the first trigger does not wait for the network.
 */
export function ShockwaveHalo({ ref }: { ref?: Ref<HaloHandle> }) {
  const glCanvas = useRef<HTMLCanvasElement>(null);
  const flatCanvas = useRef<HTMLCanvasElement>(null);
  const engine = useRef<Promise<HaloEngine | undefined>>(undefined);
  const played = useRef(0);

  useEffect(() => {
    const gl = glCanvas.current;
    const flat = flatCanvas.current;
    const container = gl?.parentElement;
    if (gl === null || flat === null || container === null || container === undefined) return;
    const loaded = import("./engine.ts").then(
      (m) => m.createHaloEngine(container, gl, flat),
      () => undefined,
    );
    engine.current = loaded;
    return () => {
      engine.current = undefined;
      void loaded.then((e) => e?.dispose());
    };
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      trigger(point) {
        const run = ++played.current;
        const loaded = engine.current;
        void loaded?.then((e) => {
          if (run !== played.current || loaded !== engine.current) return;
          const { palette, origin } = readEffects();
          e?.play({
            palette,
            origin,
            point: point ?? null,
            dark: document.documentElement.classList.contains("dark"),
            reduced: reducedMotion(),
          });
        });
      },
    }),
    [],
  );

  return (
    <>
      <canvas ref={glCanvas} className="halo-canvas" aria-hidden="true" hidden />
      <canvas ref={flatCanvas} className="halo-canvas" aria-hidden="true" hidden />
    </>
  );
}
