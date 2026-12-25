import type { SandboxJournal } from "../shared/api.js";
import type { MarkdownFile } from "./markdown.js";

type Entry = SandboxJournal["entries"][number];
const folder = "docs/lab/";

/** Where a file in a lab branch's docs/lab/ is read from. */
export const sandboxFileUrl = (board: string, branch: string, path: string) =>
  `/api/boards/${encodeURIComponent(board)}/sandbox/file?${new URLSearchParams({ branch, path })}`;

/** An entry's address after the # in the page's URL. */
export const entryId = ({ branch, path }: Pick<Entry, "branch" | "path">) =>
  `${branch}:${path.slice(folder.length)}`;
export const entryHref = (entry: Entry) =>
  `#${encodeURIComponent(entryId(entry))}`;

/** The path in docs/lab/ that a relative link in the file at `from` names. */
function linkedPath(from: string, href: string): string | undefined {
  if (!href || href.startsWith("#")) return undefined;
  try {
    const base = `file:///${from.split("/").map(encodeURIComponent).join("/")}`;
    const url = new URL(href, base);
    if (url.protocol !== "file:" || url.host) return undefined;
    const path = decodeURIComponent(url.pathname).slice(1);
    // An escaped slash can hide a step up from the URL parser.
    return path.startsWith(folder) && !path.includes("/../") ? path : undefined;
  } catch {
    return undefined;
  }
}

/** Resolves what an entry's text shows and links to, from its own folder and branch. */
export function sandboxMarkdownFile(
  board: string,
  entry: Pick<Entry, "branch" | "path">,
  entries: Entry[],
): MarkdownFile {
  const image = (href: string) => {
    const path = linkedPath(entry.path, href);
    return path && /\.(png|jpe?g|gif|webp)$/i.test(path)
      ? sandboxFileUrl(board, entry.branch, path)
      : undefined;
  };
  return {
    image,
    link: (href) => {
      const path = linkedPath(entry.path, href);
      const target = entries.find(
        (item) =>
          item.path === path &&
          (item.branch === entry.branch || item.copies.includes(entry.branch)),
      );
      return target ? entryHref(target) : image(href);
    },
  };
}

/** The text without a first heading that the page's title already shows in full. */
export function withoutTitle(markdown: string, title: string): string {
  const heading = /^(?:[ \t]*\r?\n)* {0,3}#{1,6}[ \t]+(.*)(?:\n|$)/.exec(
    markdown,
  );
  return heading?.[1].trim() === title
    ? markdown.slice(heading[0].length)
    : markdown;
}
