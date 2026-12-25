// The time-lapse's pixel drawings: a gardening cat and the plants it tends, on the same grid and with the same four
// hedge greens as the grow mark (src/grow.tsx). Pixels are drawn by hand or by a rule with some irregularity in it.

export type Tone =
  | "trunk"
  | "dark"
  | "mid"
  | "light"
  | "soil"
  | "straw"
  | "band"
  | "fur"
  | "stripe"
  | "cream"
  | "nose"
  | "line"
  | "pot"
  | "potDark"
  | "sun"
  | "violet"
  | "cap"
  | "rain"
  | "cloud"
  | "paper";
export interface Pixel {
  x: number;
  y: number;
  tone: Tone;
}

const key: Record<string, Tone> = {
  h: "straw",
  H: "band",
  f: "fur",
  s: "stripe",
  c: "cream",
  n: "nose",
  k: "line",
  g: "mid",
  o: "soil",
  w: "cloud",
  p: "paper",
};
function read(drawing: string): Pixel[] {
  return drawing
    .split("\n")
    .slice(1)
    .flatMap((row, y) =>
      [...row].flatMap((mark, x) =>
        key[mark] ? [{ x, y, tone: key[mark] }] : [],
      ),
    );
}

export const catWidth = 18;
export const catHeight = 15;

/** Every pose faces right, stands on row 14 and is 18 wide. */
const cat = {
  walk: [
    `
..................
..........hhhh....
.........hHHHHh...
.f......hhhhhhhh..
f........ff..ff...
f........ffffff...
.f.......fkffkf...
.ff.....fffffnf...
..fffsffsffcccf...
..ffsffsffffcc....
..ffsffsfffff.....
..fcccccccfff.....
..ff.ff.ff.ff.....
..f..f...f..f.....
..c..c...c..c.....`,
    `
..................
..........hhhh....
f........hHHHHh...
f.......hhhhhhhh..
.f.......ff..ff...
.f.......ffffff...
.f.......fkffkf...
.ff.....fffffnf...
..fffsffsffcccf...
..ffsffsffffcc....
..ffsffsfffff.....
..fcccccccfff.....
...ffff..ffff.....
...f.f....ff......
...c.c....cc......`,
  ],
  sit: [
    `
........hhhh......
.......hHHHHh.....
......hhhhhhhh....
.......ff..ff.....
.......ffffff.....
.......fkffkf.....
.......fffnff.....
........cccc......
.......fffff......
......fsffcff.....
.f....sfffcff.....
.f...ffsffcff.....
.ff..fffffcff.....
..ffffffffffff....
.....cccffcc.cc...`,
    `
........hhhh......
.......hHHHHh.....
......hhhhhhhh....
.......ff..ff.....
.......ffffff.....
.......fkffkf.....
.......fffnff.....
........cccc......
.......fffff......
......fsffcff.....
......sfffcff.....
.....ffsffcff.....
ff...fffffcff.....
.fffffffffffff....
.....cccffcc.cc...`,
  ],
  look: [
    `
..................
..................
..................
f.................
f..........hhhh...
.f........hHHHHh..
.ff......hhhhhhhh.
..fffsffs.ff..ff..
..ffsffsffffffff..
..ffsffsffffkffkf.
..fcccccfffffffnn.
..ff.ff..fffcccc..
..f..f...ff.ff....
..f..f...f..f.....
..c..c...c..c.....`,
    `
..................
..................
..................
.f................
f..........hhhh...
f.........hHHHHh..
.ff......hhhhhhhh.
..fffsffs.ff..ff..
..ffsffsffffffff..
..ffsffsffffkffkf.
..fcccccffffffffn.
..ff.ff..fffccccn.
..f..f...ff.ff....
..f..f...f..f.....
..c..c...c..c.....`,
  ],
  change: [
    `
.f................
f.................
f.................
f..ff.............
.fffsff....hhhh...
..ffsffs..hHHHHh..
..ffsffsfhhhhhhhh.
..fffffsffff..ff..
..ffcccfffffffff..
..ff.ffffffkffkf..
..f..f..ffffffnf..
..f..f...ffccccf..
..f..f....ff...ff.
..f..f.........c..
..c..c.......oo..o`,
    `
..f...............
.f................
.f................
.f.ff...........o.
.fffsff....hhhh...
..ffsffs..hHHHHh..
..ffsffsfhhhhhhhh.
..fffffsffff..ff..
..ffcccfffffffff.o
..ff.ffffffkffkf..
..f..f..ffffffnf..
..f..f...ffcccc...
..f..f....fff..o..
..f..f....fc......
..c..c.......oooo.`,
  ],
  check: [
    `
..................
........hhhh......
.......hHHHh..k.k.
......hhhhhhh..k..
......ff..ff..ff..
......ffffffk.ff..
......ffffffnff...
.......ffccc.f....
......fffff.ff....
......fsffcff.....
.f....sfffcff.....
.f...ffsffcff.....
.ff..fffffcff.....
..fffffffffff.....
.....cccffcc......`,
  ],
  wait: [
    `
..................
..................
..................
..................
..................
..........hhhh....
.........hHHHHh...
........hhhhhhhh..
...fsffs.ff..ff...
..ffsffsfffffff...
.fffsffsffkkffkk..
.ffffffffffffnff..
fffffffffffcccc...
fffcccccccccffff..
.cccccccccccccc...`,
  ],
  pack: [
    `
..................
..........hhhh....
.........hHHHHh...
.f......hhhhhhhh..
f........ff..ff...
f........ffffff...
.f.......fkffkf...
.ff.....fffffnf...
..fffsffsffppppppp
..ffsffsfffpkkkkkp
..ffsffsfffppppppp
..fcccccccfpkkkkkp
..ff.ff.ff.ppppppp
..f..f...f..f.....
..c..c...c..c.....`,
  ],
} satisfies Record<string, string[]>;
export type Pose = keyof typeof cat;
export const poses = Object.fromEntries(
  Object.entries(cat).map(([name, frames]) => [name, frames.map(read)]),
) as Record<Pose, Pixel[][]>;

// Deterministic noise, so a file's plant is the same on every visit.
const noise = (x: number, y: number, seed: number) => {
  const n = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453;
  return n - Math.floor(n);
};
export const seedOf = (text: string) =>
  [...text].reduce((sum, mark) => (sum * 31 + mark.charCodeAt(0)) % 9973, 7);

export type Species = "hedge" | "flower" | "lavender" | "mushroom";
/** The plant a file grows as: code a clipped hedge, tests a sunflower, writing lavender, and settings or data a mushroom. */
export function speciesOf(path: string): Species {
  if (
    /(^|\/)(tests?|__tests__|e2e|spec|fixtures)\/|[.-](test|spec)\.|_test\./i.test(
      path,
    )
  )
    return "flower";
  if (/\.(mdx?|txt|rst|html?)$|(^|\/)(README|LICENSE|CHANGELOG)/i.test(path))
    return "lavender";
  if (
    /\.(jsonc?|ya?ml|toml|lock|xml|plist|sql|csv|ini|env.*|log|svg|png|jpe?g|webp)$|(^|\/)\.[\w-]+(rc)?$/i.test(
      path,
    )
  )
    return "mushroom";
  return "hedge";
}

export interface Growth {
  species: Species;
  seed: number;
  /** How many replies read it, and how many changed it, so far. */
  looks: number;
  changes: number;
  potted: boolean;
}

/** A plant's pixels, standing on y = 0 and growing toward negative y, centred on x = 0. */
export function plant({
  species,
  seed,
  looks,
  changes,
  potted,
}: Growth): Pixel[] {
  const pixels: Pixel[] = [];
  const put = (x: number, y: number, tone: Tone) =>
    pixels.push({ x: Math.round(x), y: Math.round(y), tone });
  const lift = potted ? 5 : 0;
  const lean = noise(1, 2, seed) > 0.5 ? 1 : -1;
  if (!changes) sprout(put, Math.min(5, looks), seed, lean, lift, species);
  else if (species === "hedge") hedge(put, Math.min(6, changes), seed, lift);
  else if (species === "flower") flower(put, Math.min(6, changes), seed, lift);
  else if (species === "lavender")
    lavender(put, Math.min(6, changes), seed, lift);
  else mushroom(put, Math.min(6, changes), seed, lift);
  if (potted) {
    for (let x = -3; x <= 3; x++) put(x, -5, x > 1 ? "potDark" : "pot");
    for (let y = -4; y < 0; y++)
      for (let x = -2; x <= 2; x++) put(x, y, x > 0 ? "potDark" : "pot");
  }
  return pixels;
}

type Put = (x: number, y: number, tone: Tone) => void;

function sprout(
  put: Put,
  looks: number,
  seed: number,
  lean: number,
  lift: number,
  species: Species,
) {
  const tall = 1 + looks * 2;
  for (let y = 1; y <= tall; y++) put(0, -y - lift, "dark");
  for (let leaf = 0; leaf < looks; leaf++) {
    const y = -(2 + leaf * 2) - lift;
    const side = (leaf % 2 ? -1 : 1) * lean;
    put(side, y, "mid");
    if (noise(leaf, 3, seed) > 0.35 || leaf === 0)
      put(side * 2, y - 1, "light");
  }
  // The tip hints at what it would grow into.
  const tip: Tone =
    species === "flower"
      ? "sun"
      : species === "lavender"
        ? "violet"
        : species === "mushroom"
          ? "cap"
          : "light";
  if (looks > 1) put(0, -tall - 1 - lift, tip);
}

function hedge(put: Put, size: number, seed: number, lift: number) {
  const radius = 3.6 + size * 0.75;
  const trunk = 3;
  const cy = -(trunk + radius) - lift;
  for (let y = 1; y <= trunk + 2; y++) {
    put(0, -y - lift, "trunk");
    if (size > 2) put(-1, -y - lift, "trunk");
  }
  const shape = Math.floor(noise(4, 9, seed) * 4);
  const inside = (dx: number, dy: number) => {
    // Clipped only once it has been worked on enough to have a shape: before that it is a rough bush.
    if (size < 3)
      return Math.hypot(dx, dy) <= radius + noise(dx, dy, seed) * 1.6 - 0.9;
    if (shape === 0) return Math.hypot(dx, dy) <= radius;
    if (shape === 1)
      return Math.abs(dx) <= radius * 0.86 && Math.abs(dy) <= radius * 0.86;
    if (shape === 2)
      return (
        dy >= -radius - 2 &&
        dy <= radius &&
        Math.abs(dx) <= ((dy + radius + 2) / (2 * radius + 2)) * radius + 0.4
      );
    return (
      Math.hypot(dx, dy - radius * 0.35) <= radius * 0.72 ||
      Math.hypot(dx, dy + radius * 0.75) <= radius * 0.5
    );
  };
  const reach = Math.ceil(radius) + 3;
  for (let dy = -reach; dy <= reach; dy++)
    for (let dx = -reach; dx <= reach; dx++) {
      if (!inside(dx, dy)) continue;
      const n = noise(dx, dy, seed);
      const side = dx + dy;
      put(
        dx,
        cy + dy,
        n > 0.86
          ? "light"
          : n < 0.12
            ? "dark"
            : side < -radius * 0.55
              ? "light"
              : side > radius * 0.55
                ? "dark"
                : "mid",
      );
    }
}

function flower(put: Put, size: number, seed: number, lift: number) {
  const heads = Math.min(3, Math.ceil(size / 2));
  for (let head = 0; head < heads; head++) {
    const x = [0, -5, 5][head] + (noise(head, 1, seed) > 0.6 ? 1 : 0);
    const tall =
      9 + Math.min(6, size) - head * 3 + Math.floor(noise(head, 2, seed) * 3);
    for (let y = 1; y <= tall; y++) put(x, -y - lift, "dark");
    put(x + 1, -3 - lift - head, "mid");
    put(x + 2, -4 - lift - head, "light");
    put(x - 1, -5 - lift, "mid");
    put(x - 2, -6 - lift, "light");
    const cy = -tall - 2 - lift;
    for (let dy = -2; dy <= 2; dy++)
      for (let dx = -2; dx <= 2; dx++) {
        if (Math.abs(dx) === 2 && Math.abs(dy) === 2) continue;
        put(
          x + dx,
          cy + dy,
          Math.abs(dx) <= 1 && Math.abs(dy) <= 1 && !(dx === -1 && dy === -1)
            ? "soil"
            : "sun",
        );
      }
  }
}

function lavender(put: Put, size: number, seed: number, lift: number) {
  const stems = 2 + Math.min(4, size);
  for (let stem = 0; stem < stems; stem++) {
    const side = stem - (stems - 1) / 2;
    const tall =
      9 +
      Math.floor(noise(stem, 5, seed) * 4) +
      Math.min(4, size) -
      Math.floor(Math.abs(side) * 1.5);
    for (let y = 1; y <= tall; y++) {
      // Stems leave one root and lean apart, so the spikes have air between them.
      const x = side * (0.6 + (y / tall) * 2);
      const spike = y > tall - 6;
      put(x, -y - lift, spike ? "violet" : y % 4 === 1 ? "mid" : "dark");
      if (spike && y < tall && y % 2)
        put(x + (stem % 2 ? 1 : -1), -y - lift, "violet");
    }
  }
}

function mushroom(put: Put, size: number, seed: number, lift: number) {
  const count = Math.min(3, Math.ceil(size / 2));
  for (let index = 0; index < count; index++) {
    const x = [0, 6, -6][index];
    const tall = [4, 2, 3][index] + Math.min(3, size >> 1);
    const wide = [4, 2, 3][index];
    for (let y = 1; y <= tall; y++) {
      put(x, -y - lift, "cream");
      put(x + 1, -y - lift, "soil");
    }
    for (let row = 0; row < wide; row++)
      for (
        let dx = -(wide - Math.max(0, row - 1));
        dx <= wide - Math.max(0, row - 1);
        dx++
      )
        put(
          x + dx,
          -tall - row - lift,
          noise(dx, row, seed + index) > 0.82 && row > 0 ? "cream" : "cap",
        );
  }
}

export const sunPixels = read(`
...h...h...
.h.......h.
....hhh....
...hhhhh...
h.hhhhhhh.h
..hhhhhhh..
h.hhhhhhh.h
...hhhhh...
....hhh....
.h.......h.
...h...h...`);
export const cloudPixels = read(`
.....www........
...wwwwwww......
..wwwwwwwwwww...
.wwwwwwwwwwwwww.
wwwwwwwwwwwwwwww
.wwwwwwwwwwwwww.`);
