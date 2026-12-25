import type { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import type { NurseryRun, NurseryTrail } from "../shared/api.js";
import type { StoryStepDetail } from "../shared/run-story.js";
import type { StoryReading } from "./run-story.js";
import type { Reading, Session } from "./nursery-session.js";
import { HttpError } from "./router.js";
import { knownSecrets, redactSessionText, redactValue } from "./secrets.js";

type Row = Omit<NurseryRun, "calls" | "errors" | "partial" | "mentions"> & Session;

function sessionFields({id, sessionId, sessionFile, startedAt, finishedAt}: Session): Session {
  return {id, sessionId, sessionFile, startedAt, finishedAt};
}

function scan<T>(sessions: Session[], receive: (message: T) => void, story = false, step?: number) {
  return new Promise<void>((done, fail) => {
    const worker = new Worker(new URL("./nursery-session.ts", import.meta.url), {
      execArgv: [], workerData: { nursery: true, sessions, secrets: knownSecrets(), story, step },
    });
    worker.on("message", receive);
    worker.once("error", () => fail(new Error("Could not read the run sessions")));
    worker.once("exit", code => code ? fail(new Error("Session reader stopped")) : done());
  });
}

/** Only completed attempts are immutable. The live strip uses the schedulers, not session files. One short-lived
 * reader handles all cold files serially, off the server thread; simultaneous views share its work. */
export class Nursery {
  private cache = new Map<string, Reading>();
  private scanning?: Promise<void>;
  private storyQueue = Promise.resolve();
  private pendingStories = 0;
  constructor(private readonly db: DatabaseSync) {}

  // An interrupted run's times come from SQLite, in UTC without a zone; the rest are ISO. Both leave here as ISO.
  private rows() {
    return this.db.prepare(`SELECT r.id, r.cardId, r.attempt, r.status, r.agent, strftime('%Y-%m-%dT%H:%M:%fZ', r.startedAt) AS startedAt,
      strftime('%Y-%m-%dT%H:%M:%fZ', r.finishedAt) AS finishedAt,
      r.turns, r.turnsIncomplete, r.cost, r.sessionFile, r.sessionId, c.title, c.status AS cardStatus, c.repo, b.id AS boardId
      FROM runs r JOIN cards c ON c.id=r.cardId JOIN boards b ON b.repo=c.repo
      WHERE b.archived=0 AND c.status!='archived' AND r.startedAt IS NOT NULL AND r.finishedAt IS NOT NULL
      ORDER BY finishedAt DESC, r.id LIMIT 200`).all() as Row[];
  }

  private async load() {
    if (this.scanning) await this.scanning;
    const rows = this.rows();
    const visible = new Set(rows.map(row => row.id));
    for (const id of this.cache.keys()) if (!visible.has(id)) this.cache.delete(id);
    const sessions = rows.filter(row => row.sessionFile && !this.cache.has(row.id))
      .map(sessionFields);
    if (sessions.length && !this.scanning) {
      this.scanning = scan<{id: string; reading: Reading}>(sessions, ({id, reading}) => this.cache.set(id, reading))
        .finally(() => { this.scanning = undefined; });
      await this.scanning;
    }
    return rows;
  }

  // Only one additional worker, even if several steps are opened during a live poll.
  async story(run: Session, step?: number) {
    if (this.pendingStories >= 16) throw new HttpError(503, "Session reader is busy. Try again shortly.");
    this.pendingStories++;
    const session = sessionFields(run);
    let result: {summary?: StoryReading; detail?: StoryStepDetail} = {};
    const work = this.storyQueue.then(() => scan<typeof result>([session], message => { result = message; }, true, step));
    this.storyQueue = work.catch(() => {});
    try { await work; return result; }
    finally { this.pendingStories--; }
  }

  async runs(): Promise<NurseryRun[]> {
    return (await this.load()).map(({ sessionFile: _file, sessionId: _session, ...row }) => {
      const reading = this.cache.get(row.id);
      const calls = reading?.calls;
      return { ...row, title: redactSessionText(row.title), agent: redactSessionText(row.agent), calls: calls?.length ?? null, errors: calls?.filter(call => call.result === "error").length ?? null,
        mentions: [...new Set(calls?.flatMap(call => call.mentions))], partial: reading?.partial ?? false };
    });
  }

  async trail(id: string): Promise<NurseryTrail> {
    if (!(await this.load()).some(row => row.id === id)) return null;
    return redactValue(this.cache.get(id)?.calls ?? null);
  }
}
