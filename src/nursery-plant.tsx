// A 32 × 68 grid. The same flower heads appear on the agent key and the plants.
// Compile the stamps once, one path per ink instead of a DOM node per pixel.
const inks: Record<string, string> = {
  g: "var(--grow-mid)",
  G: "var(--grow-dark)",
  l: "var(--grow-light)",
  c: "#b66749",
  C: "#784738",
  t: "#e69864",
  h: "#ffc684",
  s: "#50362d",
  w: "#fff1c3",
  o: "#b76416",
  y: "#f4b937",
  r: "#b33837",
  p: "#ff7862",
  a: "#7662a6",
  v: "#c3a1eb",
  b: "#327696",
  i: "#73c5d5",
  k: "#371f26",
};
function stamp(rows: string[]) {
  const paths = new Map<string, string>();
  rows.forEach((row, y) =>
    [...row].forEach((ink, x) => {
      if (inks[ink])
        paths.set(ink, (paths.get(ink) ?? "") + `M${x} ${y}h1v1h-1z`);
    }),
  );
  return [...paths].map(([ink, d]) => (
    <path key={ink} fill={inks[ink]} d={d} />
  ));
}
const pot = stamp([
  "..ssssssssssssssss..",
  ".sCccssCssssCccCCCs.",
  "CttthttttttttttttccC",
  "CthhtttttttttttccccC",
  "CtttttttttttccccccCC",
  ".CCCCCCCCCCCCCCCCCC.",
  "..CttcccccccccccCC..",
  "..CtttccccccccccCC..",
  "..CtttccctccccccCC..",
  "...CttcccccccccCC...",
  "...CttcccccccccCC...",
  "...CtcccccccccCCC...",
  "....CcccccccccCC....",
  "....CCCCCCCCCCCC....",
]);
const leaf = stamp([
  ".......lllg",
  "....llllllg",
  "..glllllggG",
  ".gllgggGgG.",
  "gllggGggG..",
  "ggGGggGG...",
  "GGgGGG.....",
  "GG.........",
]);
const sprig = stamp([
  "....lg",
  "..llgg",
  ".llggG",
  "gllgG.",
  "ggGG..",
  "GG....",
]);
const beetle = stamp([
  "..kkkk...",
  ".kwwppkk.",
  "kpppkprkk",
  "kpkpprkkw",
  "kprrkrkkk",
  ".kkrkrkk.",
  "..kkkk.k.",
]);
const heads = [
  stamp([
    ".....aa......",
    "....avva.aa..",
    "..aaavvaavva.",
    ".avvvavavvva.",
    ".avvvvvvvaa..",
    "..aavwyyavva.",
    ".avvayyoavva.",
    ".avvaaavvva..",
    "..aaavvavva..",
    "....avvaaa...",
    ".....aa......",
  ]),
  stamp([
    "..o..ooo..o..",
    ".oyooyyyoyyo.",
    ".oyyywwyyyyo.",
    "ooyyyooyyyyoo",
    "oyyyoCCsoyyyo",
    ".oyyoCcssoyo.",
    "oyyyoCssoyyyo",
    "ooyyyoooyyyoo",
    ".oyyyyyyyyyo.",
    ".oyyoyyyoyyo.",
    "..oo.ooo.oo..",
  ]),
  stamp([
    "...bb...bb...",
    "..biiibiiib..",
    "..biiiwiiib..",
    ".bbiiwwiiibb.",
    "biiiiwywiiiib",
    "biiiwyyowiiib",
    ".bbiiwoiibb..",
    "..biiiiiib...",
    "..biiibiiib..",
    "...bibbibb...",
    "....b..b.....",
  ]),
  stamp([
    "...rr...rr...",
    "..rppp.rppr..",
    ".rpppprppppr.",
    ".rphpppppppr.",
    "rphhpppprprpr",
    "rpppppprrrppr",
    ".rpppryyyrpr.",
    "..rprryoyrr..",
    "...rrrrrrr...",
    "....GggGG....",
    ".....GGG.....",
  ]),
];
export function Flower({ species }: { species: number }) {
  return (
    <svg
      aria-hidden="true"
      width="21"
      height="18"
      viewBox="0 0 13 11"
      shapeRendering="crispEdges"
    >
      {heads[species % heads.length]}
    </svg>
  );
}
export function Ladybird() {
  return (
    <svg
      aria-hidden="true"
      width="18"
      height="14"
      viewBox="0 0 9 7"
      shapeRendering="crispEdges"
    >
      {beetle}
    </svg>
  );
}

/** Height is logarithmic so the shortest session and the 200-call one can share a sill. */
export function Plant({
  calls,
  species,
  seed,
  errors,
}: {
  calls: number | null;
  species: number;
  seed: number;
  errors: boolean;
}) {
  const length = Math.min(40, Math.round(5 * Math.log2(1 + (calls ?? 0))));
  const top = 54 - length;
  const side = seed % 2 ? -1 : 1;
  const head = heads[species % heads.length];
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 32 68"
      shapeRendering="crispEdges"
      className="nursery-plant"
    >
      <g transform={`translate(16 0) scale(${side} 1)`}>
        {length > 0 && (
          <>
            <path fill={inks.G} d={`M-1 55V${top + 7}h2v${length - 6}z`} />
            <path fill={inks.g} d={`M-1 53V${top + 7}h1v${length - 8}z`} />
            {Array.from({ length: Math.floor(length / 5) }, (_, i) => {
              const y = 53 - i * 5;
              const big = i < 2 || (y > top + 8 && (i + seed) % 3 !== 0);
              return (
                <g
                  key={i}
                  transform={`translate(0 ${y - (big ? 7 : 5)}) scale(${i % 2 ? 1 : -1} 1)`}
                >
                  {big ? leaf : sprig}
                </g>
              );
            })}
            {length >= 22 && (
              <g transform={`translate(0 ${top + 10})`}>
                <path d="M0 6h2V4h3V2h2v-6h2v8H6v2H3v2H0z" fill={inks.g} />
                <g transform="translate(4 -9) scale(.69)">{head}</g>
              </g>
            )}
            {length >= 31 && (
              <g transform={`translate(-1 ${top + 16}) scale(-1 1)`}>
                <path d="M0 5h3V2h4v-6h2v8H5v3H0z" fill={inks.g} />
                <g transform="translate(4 -10) scale(.69)">{head}</g>
              </g>
            )}
            <g transform={`translate(-6 ${top - 9})`}>{head}</g>
          </>
        )}
        <g transform="translate(-10 54)">{pot}</g>
        {errors && <g transform="translate(-14 48)">{beetle}</g>}
      </g>
    </svg>
  );
}
