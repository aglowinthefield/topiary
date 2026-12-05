/**
 * Secrets Topiary holds, the webhook URL and tokens in its environment, must never reach a log line, a stored
 * transcript, a chat shown in the UI or a pull request. Each of those writes passes its text through `redact`, or
 * structured data through `redactValue`. Streamed text also holds back a tail that could be a secret's first half.
 */
/** Longest first, so a webhook URL is replaced whole rather than around its token. */
const known: string[] = [];
/** The names `topiary doctor` hides, less ENDPOINT: an endpoint is usually a plain URL that runs print on purpose. */
const secretName = /TOKEN|SECRET|KEY|PASSWORD|WEBHOOK/;
/** Shorter values ("1", "true") are flags, not secrets, and replacing them would garble every line. */
const minLength = 12;
const redacted = "[redacted]";

/**
 * Hides `value` from every later `redact`, as written and as JSON writers spell it inside a string: quotes, backslashes
 * and control characters escaped, and optionally "/" as "\/" and every non-ASCII character as "\uXXXX". Output such as
 * a reviewer's JSON verdict holds the secret in one of those spellings. A replaced webhook stays hidden too.
 */
export function addSecret(value: string | undefined): void {
  if (!value || value.length < minLength) return;
  const json = JSON.stringify(value).slice(1, -1), slashes = json.replaceAll("/", "\\/");
  const ascii = (text: string) => text.replace(/[\u007f-\uffff]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const added = [value, json, slashes, ascii(json), ascii(slashes)].filter((form, index, forms) => forms.indexOf(form) === index && !known.includes(form));
  if (!added.length) return;
  known.push(...added);
  known.sort((a, b) => b.length - a.length);
}

/**
 * A webhook URL, the URL without its query (`?wait=true`, say), and its token, the last path segment: the token alone
 * is enough to post.
 */
export function addWebhookSecret(url: string | undefined): void {
  if (!url) return;
  addSecret(url);
  let parsed: URL;
  try { parsed = new URL(url); } catch { return; }
  addSecret(`${parsed.origin}${parsed.pathname}`);
  addSecret(parsed.pathname.split("/").filter(Boolean).pop());
}

/** Hides every environment value whose name marks it as a secret. */
export function addEnvSecrets(env: NodeJS.ProcessEnv = process.env): void {
  for (const [name, value] of Object.entries(env)) if (secretName.test(name)) addSecret(value);
}

/** Every secret `redact` hides, so a run's shim can hide the same ones in what it writes. */
export function knownSecrets(): string[] { return [...known]; }

export function redact(text: string): string {
  for (const secret of known) if (text.includes(secret)) text = text.replaceAll(secret, redacted);
  return text;
}

/**
 * `value` with every string in its arrays, plain objects (keys too) and errors (message, stack, cause, custom fields) redacted,
 * copying only what changed. Use it before JSON or console formatting, which escapes quotes and newlines so the
 * formatted text no longer contains the secret. Other objects, and a cycle back to an enclosing value, come back as is.
 */
export function redactValue<T>(value: T, enclosing = new WeakSet<object>()): T {
  if (typeof value === "string") return redact(value) as T;
  if (!value || typeof value !== "object" || enclosing.has(value)) return value;
  enclosing.add(value);
  try { return redactObject(value, enclosing); } finally { enclosing.delete(value); }
}
function redactObject<T extends object>(value: T, seen: WeakSet<object>): T {
  if (Array.isArray(value)) {
    const items = value.map(item => redactValue(item, seen));
    return items.some((item, index) => item !== value[index]) ? items as T : value;
  }
  if (value instanceof Error) {
    const keys = Reflect.ownKeys(value), safe = keys.map(key => redactValue(Reflect.get(value, key), seen));
    if (safe.every((item, index) => item === Reflect.get(value, keys[index]))) return value;
    // An own `stack` is an accessor that only works on the original, so the copy gets plain values.
    const copy = Object.create(Object.getPrototypeOf(value)) as Error;
    keys.forEach((key, index) => Object.defineProperty(copy, key, { value: safe[index], writable: true, configurable: true, enumerable: Object.getOwnPropertyDescriptor(value, key)!.enumerable }));
    return copy as T;
  }
  if ([Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    // Keys too: a tool call's arguments can name a file or header after a secret.
    const entries = Object.entries(value), safe = entries.map(([key, item]) => [redact(key), redactValue(item, seen)] as const);
    return safe.some(([key, item], index) => key !== entries[index][0] || item !== entries[index][1]) ? Object.fromEntries(safe) as T : value;
  }
  return value;
}

/**
 * The last `max` characters of process output, redacted before the cap: capping first could cut a secret's start
 * and keep the rest. Use it for every rolling stderr or output buffer.
 */
export function redactedTail(text: string, max: number): string {
  return redact(text).slice(-max);
}

/** The first `max` characters of `text`, redacted before the cut so no part of a secret is kept. */
export function redactedHead(text: string, max: number): string {
  return redact(text).slice(0, max);
}

/** How many trailing characters of `text` could be the start of a secret still being written. */
export function pendingSecretLength(text: string): number {
  for (let start = Math.max(0, text.length - (known[0]?.length ?? 0) + 1); start < text.length; start++) {
    const tail = text.slice(start);
    if (known.some(secret => secret.length > tail.length && secret.startsWith(tail))) return tail.length;
  }
  return 0;
}

/** Streamed text, redacted, split into what is safe to keep now and a tail to hold until more text arrives. */
export function splitPending(text: string): { safe: string; pending: string } {
  const safe = redact(text), held = pendingSecretLength(safe);
  return { safe: safe.slice(0, safe.length - held), pending: safe.slice(safe.length - held) };
}

/** A held tail the stream ended on. A long one is most of a secret, so it is replaced; a short one is kept. */
export function settlePending(pending: string): string {
  return pending.length < minLength ? pending : redacted;
}

/**
 * One output stream, redacted as it arrives: `write` returns the text that is safe to keep and holds back a tail that
 * could be a secret's start, and `end` returns that tail settled. Redact each stream on its own before cutting it into
 * lines, capping it or mixing it with another stream: any of those can split a secret so `redact` no longer sees it.
 */
export function redactingStream() {
  let pending = "";
  return {
    write(chunk: string): string {
      const split = splitPending(pending + chunk);
      pending = split.pending;
      return split.safe;
    },
    end(): string { const rest = settlePending(pending); pending = ""; return rest; },
  };
}

/**
 * `text` with JSON string escapes decoded (`\"`, `\\`, `\/`, `\b\f\n\r\t`, and `\uXXXX` for any character, as Go writes
 * `<` and Python writes every non-ASCII character), keeping where each decoded UTF-16 unit came from in `text`.
 */
function decodeEscapes(text: string): { decoded: string; from: number[]; to: number[] } {
  const simple: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
  let decoded = "";
  const from: number[] = [], to: number[] = [];
  for (let i = 0; i < text.length;) {
    let char = text[i], length = 1;
    if (char === "\\" && text[i + 1] !== undefined) {
      if (text[i + 1] in simple) { char = simple[text[i + 1]]; length = 2; }
      else if (text[i + 1] === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) { char = String.fromCharCode(parseInt(text.slice(i + 2, i + 6), 16)); length = 6; }
    }
    decoded += char; from.push(i); to.push(i + length);
    i += length;
  }
  return { decoded, from, to };
}

/** Where each known secret occurs in `text`, as written or JSON-escaped, as spans of `text`; with `complete`, also a secret's start the text ends on. */
function secretSpans(text: string, complete: boolean): [number, number][] {
  const spans: [number, number][] = [];
  const find = (haystack: string, span: (start: number, end: number) => [number, number]) => {
    for (const secret of known)
      for (let at = haystack.indexOf(secret); at !== -1; at = haystack.indexOf(secret, at + 1)) spans.push(span(at, at + secret.length));
  };
  find(text, (start, end) => [start, end]);
  const { decoded, from, to } = decodeEscapes(text);
  find(decoded, (start, end) => [from[start], to[end - 1]]);
  if (complete) {
    // A stream that ends partway through a secret: a long start is most of it, so it goes too (see `settlePending`).
    const held = pendingSecretLength(decoded);
    if (held >= minLength) spans.push([from[decoded.length - held], text.length]);
  }
  return spans;
}

/** `text` with each span replaced by one marker; overlapping spans merge. */
function replaceSpans(text: string, spans: [number, number][]): string {
  let out = "", at = 0;
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    if (end <= at) continue;
    out += start >= at ? `${text.slice(at, start)}${redacted}` : "";
    at = end;
  }
  return out + text.slice(at);
}

/**
 * Process output that may hold JSON, such as a reviewer's stdout or stderr, with every known secret replaced however
 * JSON spelled it: as written, or with any of its characters escaped. Run it on the whole output before trimming or
 * cutting it, since either can break a secret apart. A secret's start at the very end goes too.
 */
export function redactOutput(text: string): string {
  return replaceSpans(text, secretSpans(text, true));
}

/**
 * `redactOutput` for a stream: `write` returns what is safe to keep and holds back a tail long enough to hold the start
 * of any known secret, escaped, and `end` returns that tail redacted. Cap only what `write` returned, never the tail.
 */
export function redactingOutput() {
  let pending = "";
  return {
    write(chunk: string): string {
      const text = pending + chunk, safe = replaceSpans(text, secretSpans(text, false));
      // An escape takes at most 6 characters for each UTF-16 unit it stands for.
      const hold = Math.min(safe.length, 6 * (known[0]?.length ?? 0));
      pending = safe.slice(safe.length - hold);
      return safe.slice(0, safe.length - hold);
    },
    end(): string { const rest = redactOutput(pending); pending = ""; return rest; },
  };
}

/** Redact both the original stream and the text after removing terminal color sequences. */
export function gitOutputStream() {
  const raw = redactingStream(), rendered = redactingStream();
  let state: "text" | "escape" | "csi" = "text";
  const strip = (chunk: string) => {
    let text = "";
    for (const char of chunk) {
      if (char === "\x1b") { state = "escape"; continue; }
      if (state === "escape" && char === "[") { state = "csi"; continue; }
      if (state === "csi") { if (char >= "@" && char <= "~") state = "text"; continue; }
      state = "text";
      text += char;
    }
    return rendered.write(text);
  };
  return { write: (chunk: string) => strip(raw.write(chunk)), end: () => strip(raw.end()) + rendered.end() };
}

export function safeGitOutput(text: string): string {
  const stream = gitOutputStream();
  return stream.write(text) + stream.end();
}
