// Lays a run's files out as a garden and draws one moment of it. Files stand in the order the agent came to them, so
// the bed fills from the left and a walk back to the left is a return to something already seen.
import { fileName, type Activity, type FileTally } from "./reading.js";
import type { Doing } from "./playback.js";
import {
  catHeight,
  catWidth,
  cloudPixels,
  plant,
  poses,
  seedOf,
  speciesOf,
  sunPixels,
  type Pixel,
  type Pose,
  type Tone,
} from "./sprites.js";

const rowHeight = 28;
const soilHeight = 3;

export interface Plot {
  file: FileTally;
  name: string;
  /** Centre and width, in drawing pixels. */
  x: number;
  width: number;
  row: number;
}
export interface Bed {
  plots: Plot[];
  rows: number;
  /** Files left out because there are too many to draw. */
  hidden: number;
  /** CSS pixels to one drawing pixel. */
  scale: number;
  width: number;
  height: number;
  sky: number;
  band: number;
  labels: { plot: Plot; text: string; left: number; width: number }[];
}

const plotWidth = (file: FileTally) =>
  file.changes
    ? 16 + Math.min(6, file.changes)
    : file.looks > 2
      ? 9
      : file.outside
        ? 9
        : 7;

export function layBed(
  files: FileTally[],
  cssWidth: number,
  skyCss: number,
): Bed {
  const scale = 3;
  const width = Math.max(60, Math.floor(cssWidth / scale));
  const arrange = (shown: FileTally[]) => {
    const plots: Plot[] = [];
    let x = catWidth,
      row = 0;
    for (const file of shown) {
      const wide = plotWidth(file);
      if (x + wide > width - 6) {
        x = catWidth;
        row++;
      }
      plots.push({
        file,
        name: fileName(file.path),
        x: x + wide / 2,
        width: wide,
        row,
      });
      x += wide;
    }
    return { plots, rows: row + 1 };
  };
  // Changed files matter most, then the repository's own, then those read most. The rest give up their place until the
  // garden fits on a screen.
  const ranked = [...files].sort(
    (a, b) =>
      Number(b.changes > 0) - Number(a.changes > 0) ||
      Number(a.outside) - Number(b.outside) ||
      b.changes - a.changes ||
      b.looks - a.looks,
  );
  const mostRows = cssWidth < 560 ? 4 : 3;
  let count = files.length;
  let { plots, rows } = arrange(files);
  while (rows > mostRows && count > 1) {
    const kept = new Set(ranked.slice(0, --count));
    ({ plots, rows } = arrange(files.filter((file) => kept.has(file))));
  }
  // A short run's few plants spread out instead of huddling at the start.
  const last = plots.at(-1);
  if (rows === 1 && last) {
    const used = last.x + last.width / 2 - catWidth;
    const spread = Math.min(2.6, (width - 6 - catWidth) / used);
    for (const plot of plots) plot.x = catWidth + (plot.x - catWidth) * spread;
  }
  const sky = Math.ceil(skyCss / scale);
  const band = Math.ceil(17 / scale);
  const bed: Bed = {
    plots,
    rows,
    hidden: files.length - plots.length,
    scale,
    width,
    sky,
    band,
    height: sky + rows * (rowHeight + soilHeight + band),
    labels: [],
  };
  const characterWidth = 6.7;
  for (const plot of [...plots]
    .filter((item) => item.file.changes)
    .sort((a, b) => b.file.changes - a.file.changes)) {
    const text =
      plot.name.length > 26 ? `${plot.name.slice(0, 24)}…` : plot.name;
    const wide = text.length * characterWidth + 10;
    const left = Math.max(
      0,
      Math.min(cssWidth - wide, plot.x * scale - wide / 2),
    );
    if (
      bed.labels.every(
        (other) =>
          other.plot.row !== plot.row ||
          left >= other.left + other.width ||
          left + wide <= other.left,
      )
    )
      bed.labels.push({ plot, text, left, width: wide });
  }
  return bed;
}

/** The y of a row's soil line. */
export const groundOf = (bed: Bed, row: number) =>
  bed.sky + row * (rowHeight + soilHeight + bed.band) + rowHeight;

export type Palette = Record<Tone, string>;
const toneVariables: Record<Tone, string> = {
  trunk: "--grow-trunk",
  dark: "--grow-dark",
  mid: "--grow-mid",
  light: "--grow-light",
  soil: "--lapse-soil",
  straw: "--lapse-straw",
  band: "--lapse-band",
  fur: "--lapse-fur",
  stripe: "--lapse-stripe",
  cream: "--lapse-cream",
  nose: "--lapse-nose",
  line: "--lapse-line",
  pot: "--lapse-pot",
  potDark: "--lapse-pot-dark",
  sun: "--lapse-sun",
  violet: "--lapse-violet",
  cap: "--lapse-cap",
  rain: "--lapse-rain",
  cloud: "--lapse-cloud",
  paper: "--color-raised",
};
export function readPalette(element: Element): Palette {
  const probe = document.createElement("i");
  element.append(probe);
  const palette = Object.fromEntries(
    Object.entries(toneVariables).map(([tone, variable]) => {
      // A canvas can't take a variable that names another one, so the browser works the colour out.
      probe.style.color = `var(${variable})`;
      return [tone, getComputedStyle(probe).color];
    }),
  ) as Palette;
  probe.remove();
  return palette;
}

export interface Cat {
  x: number;
  row: number;
  /** Pixels above the soil, while it jumps between rows. */
  lift: number;
  left: boolean;
}

const poseFor: Record<Doing["activity"], Pose> = {
  think: "sit",
  say: "sit",
  look: "look",
  change: "change",
  check: "check",
  run: "check",
  help: "wait",
  wait: "wait",
  pack: "pack",
};

/** Where the cat stands for a file: beside its plant, on the side it comes from. */
export function standBy(
  plot: Plot,
  from: number,
): { x: number; left: boolean } {
  const left = from > plot.x;
  const beside = plot.width / 2 + catWidth / 2 - 5;
  return {
    x: Math.max(catWidth / 2, plot.x + (left ? beside : -beside)),
    left,
  };
}

export interface Scene {
  bed: Bed;
  /** How many replies had read and changed each file so far, by file index. */
  looks: Map<number, number>;
  changes: Map<number, number>;
  /** Seconds since a file was last touched, for the leaf that jumps. */
  fresh: Map<number, number>;
  cat: Cat;
  walking: boolean;
  activity: Activity | "think" | "pack" | "wait";
  passed: boolean | null;
  /** Seconds on the drawing's own clock; stands still when nothing plays. */
  tick: number;
  picked: number | null;
  ghost: boolean;
}

const plantCache = new Map<string, Pixel[]>();
function cachedPlant(plot: Plot, looks: number, changes: number): Pixel[] {
  const key = `${plot.file.path}|${Math.min(5, looks)}|${Math.min(6, changes)}|${plot.file.outside}`;
  let pixels = plantCache.get(key);
  if (!pixels) {
    if (plantCache.size > 3000) plantCache.clear();
    pixels = plant({
      species: speciesOf(plot.file.path),
      seed: seedOf(plot.file.path),
      looks,
      changes,
      potted: plot.file.outside,
    });
    plantCache.set(key, pixels);
  }
  return pixels;
}

export function drawGarden(
  context: CanvasRenderingContext2D,
  palette: Palette,
  scene: Scene,
) {
  const { bed, cat, tick } = scene;
  context.clearRect(0, 0, bed.width, bed.height);
  const dot = (x: number, y: number, tone: Tone, wide = 1) => {
    context.fillStyle = palette[tone];
    context.fillRect(x, y, wide, 1);
  };
  const stamp = (pixels: Pixel[], left: number, top: number) => {
    for (const pixel of pixels) dot(left + pixel.x, top + pixel.y, pixel.tone);
  };

  for (let row = 0; row < bed.rows; row++) {
    const ground = groundOf(bed, row);
    for (let x = 0; x < bed.width; x++) {
      const n = Math.sin(x * 12.9 + row * 78.2) * 43758.5;
      const rough = n - Math.floor(n);
      if (rough > 0.06) dot(x, ground, "soil");
      if (rough > 0.8) dot(x, ground + 1, "soil");
      if (rough > 0.965) dot(x, ground - 1, "mid");
    }
  }

  for (const plot of bed.plots) {
    const { index } = plot.file;
    const looks = scene.looks.get(index) ?? 0;
    const changes = scene.changes.get(index) ?? 0;
    const ground = groundOf(bed, plot.row);
    const x = Math.round(plot.x);
    if (!looks && !changes) {
      // A seed marks where something will come up.
      if (scene.ghost) dot(x, ground + 1, "trunk");
      continue;
    }
    const since = scene.fresh.get(index) ?? 9;
    stamp(
      cachedPlant(plot, looks, changes),
      x,
      ground - (since < 0.14 ? 1 : 0),
    );
    if (scene.picked === index)
      for (let dx = -3; dx <= 3; dx++) dot(x + dx, ground + 2, "line");
  }

  if (scene.passed !== null) {
    const pixels = scene.passed ? sunPixels : cloudPixels;
    const left = bed.width - 22;
    stamp(pixels, left, 5);
    if (!scene.passed) {
      const drops = Math.round(bed.width / 9);
      for (let drop = 0; drop < drops; drop++) {
        const n = Math.sin(drop * 91.7) * 9973.3;
        const lane = n - Math.floor(n);
        const fall = (lane * 5 + tick * (0.9 + lane * 0.5)) % 1;
        const x = Math.floor(((drop + lane) / drops) * bed.width);
        const y = Math.floor(8 + fall * (bed.height - 14));
        // Rain starts below the words in the sky.
        if (y < bed.sky - 8) continue;
        dot(x, y, "rain");
        dot(x, y + 1, "rain");
      }
    }
  }

  const pose: Pose = scene.walking ? "walk" : poseFor[scene.activity];
  const frames = poses[pose];
  const pixels =
    frames[
      Math.floor(tick * (scene.walking ? 9 : pose === "change" ? 7 : 2.2)) %
        frames.length
    ];
  const left = Math.round(cat.x - catWidth / 2);
  const top = Math.round(groundOf(bed, cat.row) - catHeight - cat.lift);
  for (const pixel of pixels)
    dot(
      left + (cat.left ? catWidth - 1 - pixel.x : pixel.x),
      top + pixel.y,
      pixel.tone,
    );
  // A reply being thought through shows as three dots, a wait on a command as steam from its tea.
  if (!scene.walking && scene.activity === "think") {
    const count = 1 + (Math.floor(tick * 3) % 3);
    for (let index = 0; index < count; index++)
      dot(left + (cat.left ? 2 : 13) + index * 2, top - 3, "line");
  }
}
