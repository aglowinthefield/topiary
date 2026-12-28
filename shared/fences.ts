// Fenced code blocks in Markdown, line by line. Card bodies and pull request bodies both hold examples in fences, and
// text inside one is never a heading, criterion or Topiary marker.

type FenceRole = "open" | "inside" | "close" | null;

/**
 * Each line's place in fenced code. A fence closes only with the marker it opened with, at least as long and with
 * nothing after it, so a four-backtick example may hold three-backtick fences. An unclosed fence runs to the end.
 */
export function fenceRoles(lines: string[]): FenceRole[] {
  let open: { char: string; length: number } | null = null;
  return lines.map((line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open) {
      if (
        marker &&
        marker[1][0] === open.char &&
        marker[1].length >= open.length &&
        !marker[2].trim()
      ) {
        open = null;
        return "close";
      }
      return "inside";
    }
    // A backtick fence's info string never holds a backtick, so "```a``` text" is inline code, not a fence.
    if (!marker || (marker[1][0] === "`" && marker[2].includes("`")))
      return null;
    open = { char: marker[1][0], length: marker[1].length };
    return "open";
  });
}
