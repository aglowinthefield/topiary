// A 16px pixel-art progress mark for a running card. A hedge grows a few leaves a frame, a clip sweeps down it row by
// row while the clippings fall, the clipped shape (ball, cube, cone, stacked balls) stands, then drops its leaves and
// the next one grows. Smoothness comes from many small frames at 12.5 fps, not from tweening: tweened vectors at this
// size read as generated, not drawn.
//
// A stepped CSS animation slides the strip of frames (`.grow-mark` in src/style.css), and the palette colours it.

type Tone = "dark" | "mid" | "light" | "trunk";
type Pixels = Map<number, Tone>;
const tones: Tone[] = ["trunk", "dark", "mid", "light"];

const size = 16;
const cx = 7.5;
const at = (x: number, y: number) => y * size + x;

// Deterministic noise, so every render draws the same hedges.
const noise = (x: number, y: number, seed: number) => {
  const n = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453;
  return n - Math.floor(n);
};

// Light falls from the upper left: the side toward it is light, the far side dark.
const shade = (dx: number, dy: number, edge: number): Tone =>
  dx + dy < -edge ? "light" : dx + dy > edge ? "dark" : "mid";

function withTrunk(): Pixels {
  const pixels: Pixels = new Map();
  for (let y = 13; y < size; y++)
    for (const x of [7, 8]) pixels.set(at(x, y), "trunk");
  return pixels;
}

function bush(seed: number): Pixels {
  const pixels: Pixels = new Map();
  for (let y = 0; y < 13; y++)
    for (let x = 0; x < size; x++) {
      const dx = x - cx;
      const dy = y - 6.6;
      const n = noise(x, y, seed);
      if (Math.hypot(dx, dy) > 6.3 + n * 1.4 - 0.7) continue;
      pixels.set(
        at(x, y),
        n > 0.82 ? "light" : n < 0.18 ? "dark" : shade(dx, dy, 5.5),
      );
    }
  return pixels;
}

function ball(pixels: Pixels, cy: number, r: number) {
  for (let y = 0; y < 13; y++)
    for (let x = 0; x < size; x++) {
      const dx = x - cx;
      const dy = y - cy;
      if (Math.hypot(dx, dy) <= r)
        pixels.set(at(x, y), shade(dx, dy, r * 0.55));
    }
  return pixels;
}

const shapes: (() => Pixels)[] = [
  () => ball(new Map(), 6.5, 5.6),
  () => {
    // An isometric cube: light top, mid left face, dark right face.
    const pixels: Pixels = new Map();
    for (let y = 0; y < 13; y++)
      for (let x = 2; x < 14; x++) {
        const half = 2.75 * (1 - Math.abs(x - cx) / 5.5);
        if (Math.abs(y - 3.75) <= half) pixels.set(at(x, y), "light");
        else if (y > 3.75 + half && y <= 8.75 + half)
          pixels.set(at(x, y), x < cx ? "mid" : "dark");
      }
    return pixels;
  },
  () => {
    const pixels: Pixels = new Map();
    for (let y = 1; y < 13; y++)
      for (let x = 0; x < size; x++) {
        const half = ((y - 0.5) / 11.5) * 5.6 + 0.3;
        const dx = x - cx;
        if (Math.abs(dx) <= half)
          pixels.set(
            at(x, y),
            dx < -half * 0.35 ? "light" : dx > half * 0.35 ? "dark" : "mid",
          );
      }
    return pixels;
  },
  () => ball(ball(new Map(), 9, 3.7), 2.9, 2.6),
];

const growing = 16;
const full = 3;
const standing = 20;
const dropping = 8;

// One shape's run, frame by frame.
function run(shape: Pixels, seed: number): Pixels[] {
  const leaves = bush(seed);
  const frames: Pixels[] = [];
  const draw = (...layers: Pixels[]) => {
    const frame = withTrunk();
    for (const layer of layers)
      for (const [key, tone] of layer) frame.set(key, tone);
    frames.push(frame);
  };

  // Grow outward from the top of the trunk, a few leaves a frame; a new leaf shows light for one frame.
  const reach = (key: number) =>
    Math.hypot((key % size) - cx, Math.floor(key / size) - 12) +
    noise(key, 1, seed) * 2;
  const far = Math.max(...[...leaves.keys()].map(reach));
  let shown: Pixels = new Map();
  for (let frame = 0; frame < growing; frame++) {
    const next: Pixels = new Map();
    for (const [key, tone] of leaves)
      if (reach(key) <= far * ((frame + 1) / growing) ** 0.8)
        next.set(key, shown.has(key) ? tone : "light");
    shown = next;
    draw(shown);
  }
  for (let frame = 0; frame < full; frame++) draw(leaves);

  // The clip sweeps down a row a frame: above it the shape, on it a glint, below it the bush.
  // Some of each cut row falls as clippings, a pixel a frame with a little drift.
  const rows = [...leaves.keys(), ...shape.keys()].map((key) =>
    Math.floor(key / size),
  );
  const top = Math.min(...rows);
  const bottom = Math.max(...rows);
  const falling: { x: number; y: number; from: number }[] = [];
  const clippings = (frame: number) => {
    const layer: Pixels = new Map();
    for (const leaf of falling) {
      const fell = frame - leaf.from;
      const y = leaf.y + fell;
      const x = leaf.x + (fell > 1 ? Math.sign(leaf.x - cx) : 0);
      if (fell >= 0 && y < size && fell < 6) layer.set(at(x, y), "mid");
    }
    return layer;
  };
  const start = frames.length;
  for (let row = top; row <= bottom + 1; row++) {
    const frame = frames.length - start;
    const cut: Pixels = new Map();
    for (const [key, tone] of shape)
      if (Math.floor(key / size) < row) cut.set(key, tone);
    for (const [key, tone] of leaves) {
      const y = Math.floor(key / size);
      if (y > row) cut.set(key, tone);
      else if (y === row)
        cut.set(key, shape.has(key) ? shape.get(key)! : "light");
      else if (y === row - 1 && !shape.has(key) && noise(key, 2, seed) < 0.4)
        falling.push({ x: key % size, y, from: frame });
    }
    draw(cut, clippings(frame));
  }
  for (let frame = 0; frame < standing; frame++)
    draw(shape, clippings(frames.length - start));

  // The shape drops its leaves in a scattered order.
  const order = [...shape.keys()].sort(
    (a, b) => noise(a, 3, seed) - noise(b, 3, seed),
  );
  for (let frame = 1; frame <= dropping; frame++) {
    const kept = new Map(shape);
    for (const key of order.slice(
      0,
      Math.ceil((order.length * frame) / dropping),
    ))
      kept.delete(key);
    draw(kept);
  }
  return frames;
}

const frames = shapes.flatMap((shape, index) => run(shape(), index + 1));
const still = growing + full + 14; // the ball standing, for reduced motion

// Every frame sits side by side in one strip, one path per tone with each row's runs merged, drawn once into a hidden
// <symbol> that every mark shows through <use>. Crisp edges keep the pixels square at any screen scale.
function path(tone: Tone) {
  let d = "";
  frames.forEach((pixels, frame) => {
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        if (
          pixels.get(at(x, y)) !== tone ||
          (pixels.get(at(x - 1, y)) === tone && x > 0)
        )
          continue;
        let run = 1;
        while (x + run < size && pixels.get(at(x + run, y)) === tone) run++;
        d += `M${frame * size + x} ${y}h${run}v1h-${run}z`;
      }
  });
  return d;
}

const strip = "grow-strip";
function paint() {
  if (typeof document === "undefined" || document.getElementById(strip)) return;
  const width = frames.length * size;
  const holder = document.createElement("div");
  holder.innerHTML = `<svg aria-hidden="true" width="0" height="0" style="position:absolute"><symbol id="${strip}" viewBox="0 0 ${width} ${size}">${tones
    .map((tone) => `<path style="fill:var(--grow-${tone})" d="${path(tone)}"/>`)
    .join("")}</symbol></svg>`;
  document.body.append(holder.firstChild!);
}

/** An offset for `Grow` from a card id, so each card's mark keeps its own place in the loop. */
export const spread = (id: string) =>
  [...id].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 997, 0) / 997;

/** `offset` (0 to 1) starts this mark part-way through its loop, so marks side by side don't move in step. */
export function Grow({ offset = 0 }: { offset?: number }) {
  paint();
  return (
    <svg
      aria-hidden="true"
      className="grow-mark"
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      style={
        {
          "--grow-frames": frames.length,
          "--grow-offset": offset,
          "--grow-still": still,
        } as React.CSSProperties
      }
    >
      <use href={`#${strip}`} width={frames.length * size} height={size} />
    </svg>
  );
}
