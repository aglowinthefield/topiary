// A small markdown parser for card descriptions. It produces a tree that the
// React renderer turns into elements, so raw HTML in a description is always
// shown as text and never injected into the page.

export type Inline =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "strong" | "em" | "del"; children: Inline[] }
  | { type: "link"; href: string; children: Inline[] }
  | { type: "image"; src: string; alt: string }
  | { type: "break" };

type ListItem = { checked?: boolean; children: Block[] };

export type Block =
  | { type: "heading"; level: number; children: Inline[] }
  | { type: "paragraph"; children: Inline[] }
  | { type: "code"; lang: string; text: string }
  | { type: "quote"; children: Block[] }
  | { type: "list"; ordered: boolean; start: number; items: ListItem[] }
  | { type: "rule" }
  | {
      type: "table";
      align: ("left" | "center" | "right" | null)[];
      header: Inline[][];
      rows: Inline[][][];
    };

/**
 * Set when the text is a file from a repository rather than something typed into Topiary: it shows and links to only
 * the files these find an address for, from the target the text writes, and a line break inside a paragraph is a space.
 */
export type MarkdownFile = {
  image: (href: string) => string | undefined;
  link: (href: string) => string | undefined;
};

/** A file being parsed, and how much more work it may take. */
type Parsing = MarkdownFile & { budget: number };
/**
 * Nobody checked a file before it is shown, and parsing takes quadratic time on some texts. A character read costs 1 and
 * an element made costs `elementCost`, so a file ends up as at most 20,000 elements.
 */
const FILE_BUDGET = 20_000_000;
const elementCost = 1_000;
function spend(file: Parsing | undefined, cost: number) {
  if (file && (file.budget -= cost) < 0) throw new Error("Too much to parse");
}

const MAX_DEPTH = 8;

const fenceOpen = /^( {0,3})(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
const headingLine = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const ruleLine = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const quoteLine = /^ {0,3}> ?(.*)$/;
const listLine = /^( {0,3})([-*+]|(\d{1,9})[.)])(?:([ \t]+)(.*))?$/;
const setextLine = /^ {0,3}(=+|-+)[ \t]*$/;

const isBlank = (line: string) => line.trim() === "";

function listMarker(line: string) {
  const match = listLine.exec(line);
  if (!match) return null;
  const [, indent, marker, number, gap = "", rest = ""] = match;
  // A marker followed by 5+ spaces keeps one space as the gap (CommonMark).
  const gapWidth = rest === "" ? 1 : gap.length > 4 ? 1 : gap.length;
  const content = gap.length > 4 ? gap.slice(1) + rest : rest;
  return {
    ordered: number !== undefined,
    // Bullets of different characters, or `.` versus `)`, start a new list.
    kind: number !== undefined ? marker.slice(-1) : marker,
    start: number !== undefined ? Number(number) : 1,
    width: indent.length + marker.length + gapWidth,
    content,
  };
}

const tableDelimiter =
  /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

// Splits a table row on unescaped pipes outside code spans.
function splitRow(line: string): string[] {
  let text = line.trim();
  if (text.startsWith("|")) text = text.slice(1);
  const cells: string[] = [];
  let cell = "";
  let index = 0;
  let closed = false;
  while (index < text.length) {
    const character = text[index];
    if (character === "\\" && text[index + 1] === "|") {
      cell += "|";
      index += 2;
    } else if (character === "`") {
      const run = /^`+/.exec(text.slice(index))![0];
      const end = text.indexOf(run, index + run.length);
      const stop = end >= 0 ? end + run.length : index + run.length;
      cell += text.slice(index, stop);
      index = stop;
    } else if (character === "|") {
      cells.push(cell.trim());
      cell = "";
      index++;
      closed = index >= text.length;
    } else {
      cell += character;
      index++;
    }
  }
  if (!closed) cells.push(cell.trim());
  return cells;
}

function startsTable(lines: string[], index: number) {
  const header = lines[index];
  const delimiter = lines[index + 1];
  if (delimiter === undefined || !header.includes("|")) return false;
  if (!tableDelimiter.test(delimiter) || !delimiter.includes("-")) return false;
  if (!delimiter.includes("|") && !header.trim().startsWith("|")) return false;
  return splitRow(header).length === splitRow(delimiter).length;
}

function startsBlock(line: string, inParagraph: boolean) {
  if (fenceOpen.test(line) || headingLine.test(line) || quoteLine.test(line))
    return true;
  if (ruleLine.test(line)) return true;
  const item = listMarker(line);
  if (!item) return false;
  // Inside a paragraph, only a non-empty bullet or an item numbered 1 starts
  // a list, so prose like "2024. was busy" stays a sentence.
  return (
    !inParagraph ||
    (item.content.trim() !== "" && (!item.ordered || item.start === 1))
  );
}

function stripIndent(line: string, width: number) {
  let index = 0;
  while (index < width && line[index] === " ") index++;
  return line.slice(index);
}

function parseBlocks(lines: string[], depth: number, file?: Parsing): Block[] {
  const blocks: Block[] = [];
  let index = 0;
  // The patterns for a fence and for a heading's end take quadratic time on a long line that almost fits them.
  if (file)
    for (const line of lines)
      spend(
        file,
        line.length +
          (/^ *(?:```|~~~)|\S\s{99}/.test(line) ? line.length ** 2 : 0),
      );
  while (index < lines.length) {
    const line = lines[index];
    spend(file, elementCost);
    if (isBlank(line)) {
      index++;
      continue;
    }

    if (file && line.startsWith("    ")) {
      const body: string[] = [];
      while (
        index < lines.length &&
        (isBlank(lines[index]) || lines[index].startsWith("    "))
      )
        body.push(lines[index++].slice(4));
      blocks.push({ type: "code", lang: "", text: body.join("\n").trimEnd() });
      continue;
    }
    const fence = fenceOpen.exec(line);
    if (fence) {
      const [, indent, marker, lang] = fence;
      const body: string[] = [];
      index++;
      const close = new RegExp(
        `^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}[ \\t]*$`,
      );
      while (index < lines.length && !close.test(lines[index])) {
        body.push(stripIndent(lines[index], indent.length));
        index++;
      }
      index++; // closing fence, or past the end of an unclosed block
      const text = body.join("\n");
      // Highlighting takes quadratic time on some code, so a file's long blocks go without it.
      const highlighted = !!lang && (!file || text.length <= 10_000);
      if (highlighted) spend(file, text.length ** 2 / 50);
      blocks.push({
        type: "code",
        lang: highlighted ? lang.toLowerCase() : "",
        text,
      });
      continue;
    }

    const heading = headingLine.exec(line);
    if (heading) {
      blocks.push({
        type: "heading",
        level: heading[1].length,
        children: parseInline(heading[2] ?? "", depth, file),
      });
      index++;
      continue;
    }

    if (ruleLine.test(line)) {
      blocks.push({ type: "rule" });
      index++;
      continue;
    }

    if (quoteLine.test(line)) {
      const body: string[] = [];
      while (index < lines.length && !isBlank(lines[index])) {
        const quoted = quoteLine.exec(lines[index]);
        if (quoted) body.push(quoted[1]);
        else if (startsBlock(lines[index], true)) break;
        else body.push(lines[index]); // lazy paragraph continuation
        index++;
      }
      blocks.push(
        depth >= MAX_DEPTH
          ? {
              type: "paragraph",
              children: [{ type: "text", text: body.join("\n") }],
            }
          : { type: "quote", children: parseBlocks(body, depth + 1, file) },
      );
      continue;
    }

    if (startsTable(lines, index)) {
      const align = splitRow(lines[index + 1]).map((cell) =>
        cell.startsWith(":")
          ? cell.endsWith(":")
            ? ("center" as const)
            : ("left" as const)
          : cell.endsWith(":")
            ? ("right" as const)
            : null,
      );
      const fit = (cells: string[]) => {
        spend(file, align.length * elementCost);
        return align.map((_, column) =>
          parseInline(cells[column] ?? "", depth, file),
        );
      };
      const header = fit(splitRow(line));
      index += 2;
      const rows: Inline[][][] = [];
      while (
        index < lines.length &&
        !isBlank(lines[index]) &&
        !startsBlock(lines[index], true)
      ) {
        rows.push(fit(splitRow(lines[index])));
        index++;
      }
      blocks.push({ type: "table", align, header, rows });
      continue;
    }

    const first = listMarker(line);
    if (first) {
      const items: ListItem[] = [];
      while (index < lines.length) {
        const item = listMarker(lines[index]);
        if (!item || item.kind !== first.kind || ruleLine.test(lines[index]))
          break;
        const body = [item.content];
        index++;
        while (index < lines.length) {
          const next = lines[index];
          if (isBlank(next)) {
            // A blank line stays in the item only if indented content follows.
            let ahead = index + 1;
            while (ahead < lines.length && isBlank(lines[ahead])) ahead++;
            spend(file, ahead - index);
            if (
              ahead < lines.length &&
              /^ */.exec(lines[ahead])![0].length >= item.width
            ) {
              body.push("");
              index++;
              continue;
            }
            break;
          }
          if (/^ */.exec(next)![0].length >= item.width) {
            body.push(stripIndent(next, item.width));
          } else if (
            !isBlank(body.at(-1)!) &&
            !startsBlock(next, true) &&
            listMarker(next)?.kind !== item.kind
          ) {
            body.push(next); // lazy paragraph continuation
          } else break;
          index++;
        }
        const task = /^\[([ xX])\](?:[ \t]+|$)/.exec(body[0]);
        if (task) body[0] = body[0].slice(task[0].length);
        items.push({
          ...(task ? { checked: task[1] !== " " } : {}),
          children:
            depth >= MAX_DEPTH
              ? [
                  {
                    type: "paragraph",
                    children: [{ type: "text", text: body.join("\n") }],
                  },
                ]
              : parseBlocks(body, depth + 1, file),
        });
        // Blank lines between items keep the list going.
        let ahead = index;
        while (ahead < lines.length && isBlank(lines[ahead])) ahead++;
        const following =
          ahead < lines.length ? listMarker(lines[ahead]) : null;
        if (!following || following.kind !== first.kind) break;
        index = ahead;
      }
      blocks.push({
        type: "list",
        ordered: first.ordered,
        start: first.start,
        items,
      });
      continue;
    }

    // In a file only two trailing spaces or a backslash break the line, as in standard Markdown.
    const text = (raw: string) =>
      !file
        ? raw.trim()
        : /(?: {2,}|\\)$/.test(raw)
          ? `${raw.trim().replace(/\\$/, "")}\n`
          : `${raw.trim()} `;
    const paragraph = [text(line)];
    index++;
    let level = 0;
    while (index < lines.length && !isBlank(lines[index])) {
      const setext = setextLine.exec(lines[index]);
      if (setext) {
        level = setext[1][0] === "=" ? 1 : 2;
        index++;
        break;
      }
      if (startsBlock(lines[index], true) || startsTable(lines, index)) break;
      paragraph.push(text(lines[index]));
      index++;
    }
    const children = parseInline(
      file ? paragraph.join("").trimEnd() : paragraph.join("\n"),
      depth,
      file,
    );
    blocks.push(
      level
        ? { type: "heading", level, children }
        : { type: "paragraph", children },
    );
  }
  return blocks;
}

const SAFE_URL = /^(?:https?:\/\/|mailto:)/i;
/**
 * Images render only from Topiary's own stored files: chat images and card attachments. Any other source, a local path
 * such as /tmp/shot.png or a remote URL, stays text, so markdown never makes the browser fetch outside these routes.
 */
const IMAGE_URL =
  /^\/api\/boards\/[\w-]+\/(?:chats\/[\w-]+\/images\/[a-f0-9]{64}|cards\/[\w-]+\/attachments\/[\w-]+)$/;
/** A card attachment, linked as `[run.log](…)` for files that are not images. Same narrow shape as the image URLs. */
const ATTACHMENT_URL =
  /^\/api\/boards\/[\w-]+\/cards\/[\w-]+\/attachments\/[\w-]+$/;
const PUNCTUATION = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;

function isSpace(character: string | undefined) {
  return character === undefined || /\s/.test(character);
}
function isWordCharacter(character: string | undefined) {
  return character !== undefined && /[\p{L}\p{N}]/u.test(character);
}

// Finds the closing delimiter for emphasis that opens at `from`.
function findCloser(source: string, delimiter: string, from: number) {
  const character = delimiter[0];
  let found = from;
  while (found < source.length) {
    if (source[found] === "\\") {
      found += 2;
      continue;
    }
    if (source[found] === "`") {
      // Skip a code span so a delimiter inside code does not close emphasis.
      const run = /^`+/.exec(source.slice(found))![0];
      const end = source.indexOf(run, found + run.length);
      found = end >= 0 ? end + run.length : found + run.length;
      continue;
    }
    if (!source.startsWith(delimiter, found)) {
      found++;
      continue;
    }
    let runEnd = found;
    while (source[runEnd] === character) runEnd++;
    const runLength = runEnd - found;
    // A single `*` must not close on a `**` run, so `*a **b** c*` nests.
    if (delimiter.length === 1 && runLength === 2) {
      found = runEnd;
      continue;
    }
    const closer = runEnd - delimiter.length;
    if (
      closer > from &&
      !isSpace(source[closer - 1]) &&
      (character !== "_" || !isWordCharacter(source[closer + delimiter.length]))
    ) {
      return closer;
    }
    found = runEnd;
  }
  return -1;
}

function parseInline(source: string, depth: number, file?: Parsing): Inline[] {
  const nodes: Inline[] = [];
  let text = "";
  const flush = () => {
    const parts = text.split("\n");
    parts.forEach((part, index) => {
      if (index > 0) spend(file, elementCost);
      if (index > 0) nodes.push({ type: "break" });
      if (part) nodes.push({ type: "text", text: part });
    });
    text = "";
  };
  const push = (node: Inline) => {
    spend(file, elementCost);
    flush();
    nodes.push(node);
  };

  let index = 0;
  while (index < source.length) {
    const character = source[index];
    const rest = source.slice(index);
    // These look ahead for what closes them, which can be the whole text again.
    spend(file, /[`![*_~]/.test(character) ? rest.length : 1);

    if (character === "\\" && PUNCTUATION.test(source[index + 1] ?? "")) {
      text += source[index + 1];
      index += 2;
      continue;
    }

    if (character === "`") {
      const run = /^`+/.exec(rest)![0];
      const end = source.indexOf(run, index + run.length);
      if (end >= 0 && source[end + run.length] !== "`") {
        let code = source.slice(index + run.length, end).replace(/\n/g, " ");
        if (code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code))
          code = code.slice(1, -1);
        push({ type: "code", text: code });
        index = end + run.length;
        continue;
      }
      text += run;
      index += run.length;
      continue;
    }

    if (character === "!" && source[index + 1] === "[") {
      const image = parseLink(source, index + 1);
      const src =
        image &&
        (file
          ? file.image(image.href)
          : IMAGE_URL.test(image.href) && image.href);
      if (src) {
        push({ type: "image", src, alt: image.label });
        index = image.end;
        continue;
      }
      if (image && file) {
        // Leaves its description, linked if the address may be.
        index++;
        continue;
      }
    }

    if (character === "[" && depth < MAX_DEPTH) {
      const link = parseLink(source, index);
      if (link) {
        const children = parseInline(link.label, depth + 1, file);
        const href =
          SAFE_URL.test(link.href) || (!file && ATTACHMENT_URL.test(link.href))
            ? link.href
            : file?.link(link.href);
        if (href) push({ type: "link", href, children });
        else {
          flush();
          nodes.push(...children);
        }
        index = link.end;
        continue;
      }
    }

    const autolink = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(rest);
    if (autolink) {
      push({
        type: "link",
        href: autolink[1],
        children: [{ type: "text", text: autolink[1] }],
      });
      index += autolink[0].length;
      continue;
    }

    if (!isWordCharacter(source[index - 1])) {
      const bare = /^https?:\/\/[^\s<]+/i.exec(rest);
      if (bare) {
        let url = bare[0];
        // Trailing punctuation usually ends the sentence, not the URL.
        while (
          /[.,:;!?'"*_~]$/.test(url) ||
          (url.endsWith(")") && count(url, "(") < count(url, ")"))
        ) {
          spend(file, url.length);
          url = url.slice(0, -1);
        }
        push({
          type: "link",
          href: url,
          children: [{ type: "text", text: url }],
        });
        index += url.length;
        continue;
      }
    }

    if (
      (character === "*" || character === "_" || character === "~") &&
      depth < MAX_DEPTH
    ) {
      const run = new RegExp(`^\\${character}+`).exec(rest)![0];
      const candidates =
        character === "~"
          ? run.length === 2
            ? ["~~"]
            : []
          : run.length >= 2
            ? [character.repeat(2), character]
            : [character];
      const opensWord =
        character !== "_" || !isWordCharacter(source[index - 1]);
      let matched = false;
      for (const delimiter of candidates) {
        if (!opensWord || isSpace(source[index + delimiter.length])) continue;
        const closer = findCloser(source, delimiter, index + delimiter.length);
        if (closer < 0) continue;
        const type =
          character === "~" ? "del" : delimiter.length === 2 ? "strong" : "em";
        push({
          type,
          children: parseInline(
            source.slice(index + delimiter.length, closer),
            depth + 1,
            file,
          ),
        });
        index = closer + delimiter.length;
        matched = true;
        break;
      }
      if (matched) continue;
      text += run;
      index += run.length;
      continue;
    }

    text += character;
    index++;
  }
  flush();
  return nodes;
}

function count(text: string, character: string) {
  return text.split(character).length - 1;
}

function parseLink(source: string, start: number) {
  let depth = 0;
  let index = start;
  for (; index < source.length; index++) {
    const character = source[index];
    if (character === "\\") index++;
    else if (character === "[") depth++;
    else if (character === "]" && --depth === 0) break;
  }
  if (index >= source.length || source[index + 1] !== "(") return null;
  const label = source.slice(start + 1, index);
  const target =
    /^\(\s*(<[^<>\n]*>|[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)(?:\s+("[^"]*"|'[^']*'|\([^()]*\)))?\s*\)/.exec(
      source.slice(index + 1),
    );
  if (!target) return null;
  const href = target[1].startsWith("<") ? target[1].slice(1, -1) : target[1];
  return { label, href, end: index + 1 + target[0].length };
}

/** A file that would take too much to parse is one block of plain text. */
export function parseMarkdown(source: string, file?: MarkdownFile): Block[] {
  const lines = source
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "    ")
    .split("\n");
  if (!file) return parseBlocks(lines, 0);
  try {
    // A line separator is a character `.` doesn't match, which makes the heading pattern take cubic time.
    const safe = lines.map((line) => line.replace(/[\u2028\u2029]/g, " "));
    return parseBlocks(safe, 0, { ...file, budget: FILE_BUDGET });
  } catch {
    return [{ type: "code", lang: "", text: source }];
  }
}

function inlineText(nodes: Inline[]): string {
  return nodes
    .map((node) =>
      node.type === "text" || node.type === "code"
        ? node.text
        : node.type === "break"
          ? " "
          : "children" in node
            ? inlineText(node.children)
            : "",
    )
    .join("");
}

function blockText(blocks: Block[]): string[] {
  return blocks.flatMap((block): string[] => {
    switch (block.type) {
      case "heading":
      case "paragraph":
        return [inlineText(block.children)];
      case "code":
        return [block.text];
      case "quote":
        return blockText(block.children);
      case "list":
        return block.items.flatMap((item) => blockText(item.children));
      case "table":
        return [block.header, ...block.rows].map((row) =>
          row.map(inlineText).join(" "),
        );
      case "rule":
        return [];
    }
  });
}

/** Description text without markdown syntax, for compact previews. */
export function markdownToPlainText(source: string): string {
  return blockText(parseMarkdown(source)).join(" ").replace(/\s+/g, " ").trim();
}
