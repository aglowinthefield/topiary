export type RouteView =
  | "today"
  | "nursery"
  | "loop"
  | "board"
  | "pulls"
  | "visualizer"
  | "chat"
  | "sandbox"
  | "stats"
  | "logs"
  | "settings";
export const settingsSections = [
  "general",
  "appearance",
  "models",
  "updates",
  "server",
] as const;
export type SettingsSection = (typeof settingsSections)[number];
export interface Route {
  view: RouteView;
  boardId: string | null;
  cardId: string | null;
  /** Only on the settings view: which category is open. */
  section?: SettingsSection;
  /** Nursery shows the selected pot or its time-lapse. */
  runId?: string;
  timeLapse?: boolean;
  /** Only on the loop view: which one. */
  loop?: string;
}

/**
 * The URL path for a screen: /today, /nursery, /nursery/:run, /nursery/:run/time-lapse, /loop/:name, /stats, /logs, /settings/:section, /board/:id, /board/:id/pulls, /board/:id/visualizer, /board/:id/chat, /board/:id/sandbox, /board/:id/card/:cardId.
 * `/` is not a screen: it opens whichever screen was viewed last, so a new tab picks up where you were.
 */
export function formatRoute({
  view,
  boardId,
  cardId,
  section,
  runId,
  timeLapse,
  loop,
}: Route): string {
  if (view === "nursery" && runId)
    return `/nursery/${encodeURIComponent(runId)}${timeLapse ? "/time-lapse" : ""}`;
  if (view === "loop")
    return loop ? `/loop/${encodeURIComponent(loop)}` : "/today";
  if (view === "settings") return `/settings/${section ?? "general"}`;
  if (
    view === "today" ||
    view === "nursery" ||
    view === "stats" ||
    view === "logs"
  )
    return `/${view}`;
  if (!boardId) return "/";
  const base = `/board/${encodeURIComponent(boardId)}`;
  if (
    view === "pulls" ||
    view === "visualizer" ||
    view === "chat" ||
    view === "sandbox"
  )
    return `${base}/${view}`;
  return cardId ? `${base}/card/${encodeURIComponent(cardId)}` : base;
}

/** Inverse of formatRoute; null for paths Topiary does not own. */
export function parseRoute(path: string): Route | null {
  const parts = path.split("/").filter(Boolean).map(safeDecode);
  if (parts.length === 0) return null;
  if (
    (parts[0] === "today" ||
      parts[0] === "nursery" ||
      parts[0] === "stats" ||
      parts[0] === "logs") &&
    parts.length === 1
  )
    return { view: parts[0], boardId: null, cardId: null };
  if (
    parts[0] === "nursery" &&
    parts[1] &&
    (parts.length === 2 || (parts.length === 3 && parts[2] === "time-lapse"))
  )
    return {
      view: "nursery",
      boardId: null,
      cardId: null,
      runId: parts[1],
      ...(parts.length === 3 && { timeLapse: true }),
    };
  if (parts[0] === "loop" && parts[1] && parts.length === 2)
    return { view: "loop", boardId: null, cardId: null, loop: parts[1] };
  if (parts[0] === "settings" && parts.length <= 2) {
    const section = settingsSections.find(
      (item) => item === (parts[1] ?? "general"),
    );
    return section
      ? { view: "settings", boardId: null, cardId: null, section }
      : null;
  }
  if (parts[0] !== "board" || !parts[1]) return null;
  const boardId = parts[1];
  if (parts.length === 2) return { view: "board", boardId, cardId: null };
  if (
    parts.length === 3 &&
    (parts[2] === "pulls" ||
      parts[2] === "visualizer" ||
      parts[2] === "chat" ||
      parts[2] === "sandbox")
  )
    return { view: parts[2], boardId, cardId: null };
  if (parts.length === 4 && parts[2] === "card" && parts[3])
    return { view: "board", boardId, cardId: parts[3] };
  return null;
}

export function nurseryPath(runId: string, timeLapse = false) {
  return formatRoute({
    view: "nursery",
    boardId: null,
    cardId: null,
    runId,
    timeLapse,
  });
}

/** Enter a deep link through the same handler as browser navigation. */
export function visit(event: React.MouseEvent<HTMLAnchorElement>) {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  history.pushState(null, "", event.currentTarget.href);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

function safeDecode(part: string) {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}
