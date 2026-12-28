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
 * Hides `value` from every later `redact`. A replaced webhook stays hidden too. So does `value` as it reads inside a JSON
 * string, where a newline or quote in it is escaped: an agent's stderr or reply often prints the secret that way.
 */
export function addSecret(value: string | undefined): void {
  if (!value || value.length < minLength || known.includes(value)) return;
  const escaped = JSON.stringify(value).slice(1, -1);
  known.push(...(escaped === value ? [value] : [value, escaped]));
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

// Sessions also contain credentials pasted independently of the server environment. Hide the whole field
// before clipping it, or deriving filenames and check labels from a command. Prose that only mentions a password or
// says "Passed: 12" stays: a name needs a value after it, and after a space that value must look like a credential.
const pastedCredential = new RegExp([
  /:\/\/[^\s/:]+:[^\s/]+@/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /gh[pousr]_|github_pat_|glpat-|xox[baprs]-|[sr]k_(?:live|test)_/,
  /\bsk-[a-z0-9_-]{12,}/, /(?:AKIA|ASIA)[A-Z0-9]{16}/, /\b(?:bearer|basic)\s+[\w.~+/=-]{12,}/, /--?[\w-]*(?:password|token|secret|key)\s+\S/,
  /(?:password|token|secret|api[-_ ]?key)["'`]?\s+(?:is\s+)?["'`]?(?=[^\s"'`]*\d)[^\s"'`]{8,}/,
].map(part => part.source).join("|"), "i");
const credentialName = /(?:^|[_-])(?:api)?(?:key|token|secret|pass|password|passwd|passphrase|authorization)(?:[_-]?id)?$|[a-z](?:Key|Token|Secret|Password)$/i;
export function redactSessionText(value: string, hidden = redacted): string {
  const safe = redact(value);
  if (pastedCredential.test(safe)) return hidden;
  for (const [, name] of safe.matchAll(/(?<![\w-])([\w-]+)["']?\s*[:=](?=\s*["'`]?[^\s"'`])/g)) {
    if (credentialName.test(name)) return hidden;
  }
  return safe;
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
