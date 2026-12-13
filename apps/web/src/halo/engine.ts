import type { HaloOrigin, HaloPalette } from "../settings/effects.ts";
import { HALO_RINGS, type Rgb, type Rings } from "./palettes.ts";

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Play {
  readonly palette: HaloPalette;
  readonly origin: HaloOrigin;
  /** Viewport coordinates; mic-radial without one sweeps from the bottom. */
  readonly point: Point | null;
  readonly dark: boolean;
  readonly reduced: boolean;
}

/** One sweep, in the container's CSS pixels. */
export interface Wave {
  readonly centerX: number;
  readonly centerY: number;
  readonly startRadius: number;
  readonly growth: number;
  readonly duration: number;
  readonly reduced: boolean;
}

/** The ring's width in CSS px: every falloff below is in units of it. */
const RING = 110;
/** A gap between frames longer than this is a stall (a permission sheet), not elapsed time. */
const STALL_MS = 220;

export function waveOf(
  origin: HaloOrigin,
  point: Point | null,
  box: { left: number; top: number; width: number; height: number },
  reduced: boolean,
): Wave {
  const { width, height } = box;
  const duration = reduced ? 600 : 1000;
  if (origin === "mic-radial" && point !== null) {
    const centerX = point.x - box.left;
    const centerY = point.y - box.top;
    const far = Math.hypot(Math.max(centerX, width - centerX), Math.max(centerY, height - centerY));
    return { centerX, centerY, startRadius: 24, growth: far + 180, duration, reduced };
  }
  const centerX = point === null ? width / 2 : point.x - box.left;
  const below = Math.max(650, Math.round(width * 0.62));
  const far = Math.hypot(Math.max(centerX, width - centerX), height + below);
  return {
    centerX,
    centerY: height + below,
    startRadius: below,
    growth: Math.max(800, far - below + 160),
    duration,
    reduced,
  };
}

/** Under reduced motion the ring holds still and only fades in and out. */
export function frameAt(wave: Wave, t: number): { radius: number; strength: number } {
  if (wave.reduced)
    return { radius: wave.startRadius + wave.growth * 0.35, strength: Math.sin(Math.PI * t) };
  const ease = (1 - 2 ** (-9 * t)) / (1 - 2 ** -9);
  return {
    radius: wave.startRadius + wave.growth * ease,
    strength: Math.min(1, t / 0.03) * (1 - t ** 2.2),
  };
}

const VERTEX = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

/*
 * The prototype's overlay branch (uHasSnapshot == 0): no page texture, so nothing bends or splits.
 * pow(x, 2.0) is undefined in GLSL for x < 0, so squares are written out.
 */
const FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform vec2 uResolution;
uniform vec2 uCenter;
uniform float uRadius;
uniform float uStrength;
uniform float uDark;
uniform float uReduced;
uniform vec3 uRings[4];

float sq(float v) { return v * v; }

vec3 ringColor(float x) {
  float w0 = exp(-sq((x + 1.5) / 0.8));
  float w1 = exp(-sq((x + 0.5) / 0.8));
  float w2 = exp(-sq((x - 0.5) / 0.8));
  float w3 = exp(-sq((x - 1.5) / 0.8));
  float sum = max(w0 + w1 + w2 + w3, 1e-5);
  return (w0 * uRings[0] + w1 * uRings[1] + w2 * uRings[2] + w3 * uRings[3]) / sum;
}

void main() {
  vec2 pos = vec2(vUv.x * uResolution.x, (1.0 - vUv.y) * uResolution.y);
  float x = (length(pos - uCenter) - uRadius) / ${RING.toFixed(1)};
  vec3 ring = ringColor(x);
  float alpha = uStrength * exp(-1.1 * sq(x * 0.5));
  bool reduced = uReduced > 0.5;
  float crest = reduced ? 0.0 : uStrength * exp(-sq((x - 0.15) * 1.35)) * 0.14;
  float a = (reduced ? alpha * 0.5 : alpha) * mix(0.42, 0.58, uDark) + crest;
  vec3 col = mix(ring, mix(ring, vec3(1.0), 0.35), crest * 2.0);
  // A thin line of light along the left, right and bottom edges, not under the top bar.
  float side = min(min(pos.x, uResolution.x - pos.x), uResolution.y - pos.y);
  if (!reduced && side < 36.0) {
    float edge = exp(-side / 7.0) * alpha * mix(0.55, 0.72, uDark);
    col = mix(col, mix(ring, vec3(1.0), 0.45), clamp(edge, 0.0, 1.0));
    a += edge * 0.65;
  }
  a = clamp(a, 0.0, 0.92);
  fragColor = vec4(col * a, a);
}
`;

const uniformsOf = (gl: WebGL2RenderingContext, program: WebGLProgram) => {
  const at = (name: string) => gl.getUniformLocation(program, name);
  return {
    uResolution: at("uResolution"),
    uCenter: at("uCenter"),
    uRadius: at("uRadius"),
    uStrength: at("uStrength"),
    uDark: at("uDark"),
    uReduced: at("uReduced"),
    uRings: at("uRings"),
  };
};

type Renderer =
  | {
      readonly kind: "gl";
      readonly canvas: HTMLCanvasElement;
      readonly gl: WebGL2RenderingContext;
      readonly program: WebGLProgram;
      readonly vao: WebGLVertexArrayObject;
      readonly buffer: WebGLBuffer;
      readonly at: ReturnType<typeof uniformsOf>;
    }
  | {
      readonly kind: "2d";
      readonly canvas: HTMLCanvasElement;
      readonly ctx: CanvasRenderingContext2D;
    }
  | { readonly kind: "none" };

function shader(gl: WebGL2RenderingContext, type: number, source: string) {
  const s = gl.createShader(type);
  if (s === null) return null;
  gl.shaderSource(s, source);
  gl.compileShader(s);
  if (gl.getShaderParameter(s, gl.COMPILE_STATUS) === true) return s;
  gl.deleteShader(s);
  return null;
}

function glRenderer(canvas: HTMLCanvasElement): Renderer | undefined {
  const gl = canvas.getContext("webgl2", {
    alpha: true,
    premultipliedAlpha: true,
    antialias: false,
    depth: false,
    stencil: false,
  });
  if (gl === null) return undefined;
  const vs = shader(gl, gl.VERTEX_SHADER, VERTEX);
  const fs = shader(gl, gl.FRAGMENT_SHADER, FRAGMENT);
  if (vs === null || fs === null) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return undefined;
  }
  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (gl.getProgramParameter(program, gl.LINK_STATUS) !== true) {
    gl.deleteProgram(program);
    return undefined;
  }
  // An explicit VAO: Safari's WebGL2 on Metal draws nothing without one.
  const vao = gl.createVertexArray();
  const buffer = gl.createBuffer();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const pos = gl.getAttribLocation(program, "aPos");
  gl.enableVertexAttribArray(pos);
  gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 0, 0);
  gl.bindVertexArray(null);
  return { kind: "gl", canvas, gl, program, vao, buffer, at: uniformsOf(gl, program) };
}

const rgba = ([r, g, b]: Rgb, a: number) => `rgba(${r}, ${g}, ${b}, ${a.toFixed(3)})`;

interface Frame {
  readonly wave: Wave;
  readonly rings: Rings;
  readonly dark: boolean;
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
  readonly radius: number;
  readonly strength: number;
}

function draw2d(ctx: CanvasRenderingContext2D, f: Frame) {
  ctx.setTransform(f.dpr, 0, 0, f.dpr, 0, 0);
  ctx.clearRect(0, 0, f.width, f.height);
  const strength = f.wave.reduced ? f.strength * 0.5 : f.strength;
  const max = strength * (f.dark ? 0.55 : 0.42);
  if (max <= 0.002) return;
  const inner = Math.max(0, f.radius - RING * 2.4);
  const outer = Math.max(inner + 1, f.radius + RING * 2.4);
  const { centerX: x, centerY: y } = f.wave;
  const grad = ctx.createRadialGradient(x, y, inner, x, y, outer);
  const [r0, r1, r2, r3] = f.rings;
  grad.addColorStop(0, rgba(r0, 0));
  grad.addColorStop(0.22, rgba(r0, max * 0.72));
  grad.addColorStop(0.42, rgba(r1, max));
  grad.addColorStop(0.6, rgba(r2, max * 0.92));
  grad.addColorStop(0.78, rgba(r3, max * 0.58));
  grad.addColorStop(1, rgba(r3, 0));
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, f.width, f.height);
}

function drawGl(r: Extract<Renderer, { kind: "gl" }>, f: Frame) {
  const { gl, at } = r;
  gl.useProgram(r.program);
  gl.bindVertexArray(r.vao);
  gl.uniform2f(at.uResolution, f.width, f.height);
  gl.uniform2f(at.uCenter, f.wave.centerX, f.wave.centerY);
  gl.uniform1f(at.uRadius, f.radius);
  gl.uniform1f(at.uStrength, f.strength);
  gl.uniform1f(at.uDark, f.dark ? 1 : 0);
  gl.uniform1f(at.uReduced, f.wave.reduced ? 1 : 0);
  gl.uniform3fv(
    at.uRings,
    f.rings.flat().map((c) => c / 255),
  );
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.bindVertexArray(null);
}

interface Glint {
  readonly el: HTMLElement;
  readonly x: number;
  readonly y: number;
}

export interface HaloEngine {
  play(p: Play): void;
  stop(): void;
  dispose(): void;
}

/**
 * The canvases sit inside `container` and cover it. The first play picks WebGL2 or, without it,
 * the 2D canvas; until then neither context exists.
 */
export function createHaloEngine(
  container: HTMLElement,
  glCanvas: HTMLCanvasElement,
  flatCanvas: HTMLCanvasElement,
): HaloEngine {
  let renderer: Renderer | undefined;
  let raf: number | undefined;
  let glints: Glint[] = [];

  const pick = (): Renderer => {
    renderer ??= glRenderer(glCanvas) ?? flat();
    return renderer;
  };
  const flat = (): Renderer => {
    const ctx = flatCanvas.getContext("2d");
    return ctx === null ? { kind: "none" } : { kind: "2d", canvas: flatCanvas, ctx };
  };

  const stop = () => {
    if (raf !== undefined) cancelAnimationFrame(raf);
    raf = undefined;
    container.classList.remove("halo-active");
    for (const g of glints) g.el.style.removeProperty("--halo-glint");
    glints = [];
    glCanvas.hidden = true;
    flatCanvas.hidden = true;
  };

  const play = (p: Play) => {
    stop();
    const r = pick();
    const box = container.getBoundingClientRect();
    const width = Math.max(1, box.width);
    const height = Math.max(1, box.height);
    const dpr = Math.min(globalThis.devicePixelRatio || 1, width < 768 ? 1.5 : 2);
    if (r.kind !== "none") {
      r.canvas.width = Math.round(width * dpr);
      r.canvas.height = Math.round(height * dpr);
      r.canvas.hidden = false;
      if (r.kind === "gl") r.gl.viewport(0, 0, r.canvas.width, r.canvas.height);
    }
    container.dataset.haloPalette = p.palette;
    if (!p.reduced) {
      for (const el of container.querySelectorAll<HTMLElement>("[data-halo-border]")) {
        const b = el.getBoundingClientRect();
        if (b.width > 0 && b.height > 0)
          glints.push({
            el,
            x: b.left - box.left + b.width / 2,
            y: b.top - box.top + b.height / 2,
          });
      }
      container.classList.add("halo-active");
    }
    const wave = waveOf(p.origin, p.point, box, p.reduced);
    const rings = HALO_RINGS[p.palette][p.dark ? "dark" : "light"];
    // Latched on the first frame, so a sweep that waits for the screen still plays in full.
    let start: number | undefined;
    let last = 0;
    const frame = (now: number) => {
      if (start === undefined) start = last = now;
      if (now - last > STALL_MS) start += now - last - 16;
      last = now;
      const t = (now - start) / wave.duration;
      if (t >= 1) {
        stop();
        return;
      }
      const { radius, strength } = frameAt(wave, Math.max(0, t));
      for (const g of glints) {
        const x = (Math.hypot(g.x - wave.centerX, g.y - wave.centerY) - radius) / RING;
        const glint = strength * Math.exp(-1.4 * (x * 0.5) ** 2);
        g.el.style.setProperty("--halo-glint", glint.toFixed(3));
      }
      const f = { wave, rings, dark: p.dark, width, height, dpr, radius, strength };
      if (r.kind === "gl") drawGl(r, f);
      else if (r.kind === "2d") draw2d(r.ctx, f);
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
  };

  const dispose = () => {
    stop();
    if (renderer?.kind === "gl") {
      renderer.gl.deleteBuffer(renderer.buffer);
      renderer.gl.deleteVertexArray(renderer.vao);
      renderer.gl.deleteProgram(renderer.program);
    }
    renderer = undefined;
  };

  return { play, stop, dispose };
}
