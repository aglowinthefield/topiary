import { fenceRoles } from "../shared/fences.js";

/**
 * Topiary's own markdown links (`![shot.png](/api/boards/…/attachments/ID)` from `topiary attach`, chat images) are
 * relative to the local Topiary server, so GitHub cannot load them: they render as broken images or dead links. Topiary
 * never uploads attachments to GitHub or any other service, so before text goes into a pull request
 * body or comment each such link becomes plain text naming the file and saying it is kept in Topiary.
 *
 * Only Topiary's stored-file URL shapes are rewritten (card attachments and chat images); other links, such as
 * `/api/users`, are left alone. Links written entirely inside code or a fenced block are left alone, but a code span
 * inside a link's label is part of that link.
 */
const URL_SHAPE = String.raw`\/api\/boards\/[\w-]+\/(?:cards\/[\w-]+\/attachments\/[\w-]+|chats\/[\w-]+\/images\/[a-f0-9]{64})`;
// Leftmost match wins, so a link that starts before a backtick takes its code spans with it, while a code span that
// starts first protects any link inside it. A fence runs to its closing line, or to the end of the text.
const TOKEN = new RegExp(
  String.raw`(?:^|\n)(?:\x60{3}|~{3})[\s\S]*?(?:\n(?:\x60{3}|~{3})[^\n]*(?=\n|$)|$)` +
    String.raw`|\x60[^\x60\n]+\x60` +
    String.raw`|(!?)\[((?:[^\]\n\x60]|\x60[^\x60\n]*\x60)*)\]\((${URL_SHAPE})\)`,
  "g",
);

export function githubMarkdown(text: string): string {
  return text.replace(TOKEN, (match, image: string | undefined, label: string | undefined) => {
    if (label === undefined) return match; // Code.
    const name = label.replace(/\x60/g, "").trim() || (image ? "image" : "file");
    return image
      ? `_Screenshot ${name}: attachment kept in Topiary_`
      : `${name} (attachment kept in Topiary)`;
  });
}

/** The files at the root of a GitHub branch or commit, with the commit it is at; null when it doesn't exist. */
export type FolderFiles = (repo: string, ref: string) => Promise<{ commit: string; names: string[] } | null>;

const maxFolders = 5;

/** The GitHub branches and commits under `owner` that `report` links to outside code, or null when one can't be read whole. */
function linkedFolders(report: string, owner: string): { repo: string; ref: string }[] | null {
  const lines = report.split("\n"), roles = fenceRoles(lines);
  const prose = lines.filter((_, i) => roles[i] === null).join("\n").replace(TOKEN, (match, _image, label: string | undefined) => label === undefined ? "\n" : match);
  const folders = new Map<string, { repo: string; ref: string }>();
  for (const [, repo, path, cut] of prose.matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/tree\/([^\s<>()[\]"'\x60|]+)([(['"]?)/g)) {
    if (repo.split("/")[0].toLowerCase() !== owner.toLowerCase()) continue;
    // The name goes on past what Markdown lets us tell apart, as in v1(ios); reading v1 instead could be another branch.
    if (cut) return null;
    let ref: string;
    try { ref = decodeURIComponent(path.replace(/[?#].*$/, "").replace(/[.,;:!*]+$/, "").replace(/\/+$/, "")); } catch { return null; }
    // Characters Git allows in no ref, which GitHub would read as an expression such as main~1 or main:folder.
    if (!ref || /[\s~^:?*[\\]|\.\.|@\{/.test(ref)) return null;
    folders.set(`${repo} ${ref}`, { repo, ref });
  }
  return folders.size > maxFolders ? null : [...folders.values()];
}

/**
 * `text` with the attachments the run also published given their https links. An agent can publish its screenshots and
 * still report them as attachments beside one link to the evidence branch (card 20e1ce23), which leaves the pull request
 * without images. Only branches its final `report` links to under the repository's own GitHub `owner` are read. An
 * attachment is linked, pinned to the commit, when exactly one of them holds its exact file name. If any of them can't
 * be read, none is linked, because the name might be in that one too.
 */
export async function linkPublishedFiles(text: string, report: string, owner: string | undefined, folderFiles: FolderFiles): Promise<string> {
  const folders = owner && text.includes("/attachments/") ? linkedFolders(report, owner) : null;
  if (!folders?.length) return text;
  const links = new Map<string, string[]>();
  try {
    for (const { repo, ref } of folders) {
      const found = await folderFiles(repo, ref);
      if (!found) return text;
      for (const name of found.names)
        links.set(name, [...(links.get(name) ?? []), `https://github.com/${repo}/blob/${found.commit}/${encodeURIComponent(name)}?raw=true`]);
    }
  } catch (error) {
    console.error(`Could not list the screenshots a run published: ${error instanceof Error ? error.message : String(error)}`);
    return text;
  }
  return text.replace(TOKEN, (match, image: string | undefined, label: string | undefined) => {
    const urls = links.get(label?.replace(/\x60/g, "").trim() ?? "");
    return urls?.length === 1 ? `${image}[${label}](${urls[0]})` : match;
  });
}

/**
 * Every comment Topiary posts for one of its agent roles opens with the role's icon, since all of them post under the
 * operator's GitHub account: the agent reviewer's (review record, findings, its replies) with 🔍, and the coding run's
 * (status, send-backs, fix runs, "Fixed in" replies, PR drafts) with 🛠️. A comment that only relays the operator's own action (a
 * merge queue command, a merge under their Merge automatically setting) carries none, as the operator's own comments do.
 */
const roleIcons = { reviewer: "🔍", creator: "🛠️" } as const;
export type Role = keyof typeof roleIcons;
/**
 * `body` opening with `role`'s icon, or unchanged for none or when it already does (a reused PR draft, say). The icon
 * goes inside an opening heading and on its own line before other block syntax, so it never turns `## Summary` or a
 * list into plain text.
 */
export const asRole = (role: Role | null, body: string) => {
  if (!role) return body;
  const icon = roleIcons[role], heading = /^#{1,6} /.exec(body)?.[0];
  if (heading) return body.startsWith(`${heading}${icon}`) ? body : `${heading}${icon} ${body.slice(heading.length)}`;
  if (body.startsWith(icon)) return body;
  return /^([-*+>|] |\d+[.)] |```|~~~)/.test(body) ? `${icon}\n\n${body}` : `${icon} ${body}`;
};
