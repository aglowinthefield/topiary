export const hash = "a".repeat(64);
/** One loop, as the loops command prints it. */
export const detail = (fields: Record<string, unknown> = {}) => ({
  name: "tidy", about: "Tidies the backlog", schedule: "*-*-* 03:30:00", zone: "EST", paused: false, stopped: [] as string[], restarts: true, answers: "Desk", ends: "after 4 empty runs",
  instructions: { path: "/skills/tidy.md", text: "---\nname: tidy\n---\n# Tidy\n\nFile up to 8 cards.\n", hash, published: "" },
  limits: { path: "/skills/gate.mjs", text: "const max = 8;" },
  runs: [{ at: "2026-12-02T08:40:00Z", half: "", summary: "Filed 3 cards" }], ...fields,
});
