import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Loops } from "../server/loops.js";
import { formatSchedule, parseSchedule, scheduleText } from "../src/loop-schedule.js";
import { detail, hash } from "./loop-detail.js";

// One loop in full, and the changes the server's loops command makes to it.

test("a schedule is a day and a time when that is all it says, and itself otherwise", () => {
  for (const expression of ["*-*-* 03:30:00", "Sun *-*-* 05:00:00"]) {
    const { day, time } = parseSchedule(expression)!;
    assert.equal(formatSchedule(day, time), expression);
  }
  assert.equal(scheduleText("Sun *-*-* 05:00"), "Sundays at 05:00");
  for (const expression of ["Mon..Fri *-*-* 05:00:00", "*-*-01 05:00:00", "hourly"]) assert.equal(scheduleText(expression), expression);
});

test("the server passes a loop's name and action to its command, and the command's refusal back", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-loop-")), cwd = process.cwd();
  process.chdir(dir);
  try {
    writeFileSync("detail.json", JSON.stringify(detail({ runs: [{ at: "2026-12-02T08:40:00Z", half: "", summary: "token=inventedABC1234" }], limits: { path: "gate", text: "sorted(rows, key=lambda row: row.at)" } })));
    writeFileSync("loops.cjs", `const fs = require("node:fs"), [name, action, value] = process.argv.slice(2);
      if (!name) console.log('{"loops":[]}');
      else if (!action) console.log(fs.readFileSync("detail.json", "utf8"));
      else if (value === "long") { process.stderr.write("x".repeat(20000) + " token=inventedABC1234"); process.exitCode = 1; }
      else if (value === "never") { console.error("can't read the schedule"); process.exit(1); }
      else fs.appendFileSync("calls", JSON.stringify([name, action, value, action === "save" ? fs.readFileSync(0, "utf8") : undefined]) + "\\n");`);
    const loops = new Loops("node loops.cjs");
    const shown = await loops.detail("tidy");
    assert.equal(shown.about, "Tidies the backlog");
    assert.doesNotMatch(JSON.stringify(shown), /invented/);
    assert.equal(shown.limits.text, "sorted(rows, key=lambda row: row.at)");
    assert.deepEqual(shown.instructions, detail().instructions);
    await loops.act("tidy", { action: "pause" });
    await loops.act("tidy", { action: "schedule", schedule: "" });
    await loops.act("tidy", { action: "save", hash, text: "File 5 — café\n" });
    assert.deepEqual(readFileSync("calls", "utf8").trim().split("\n").map(line => JSON.parse(line)), [
      ["tidy", "pause", null, null], ["tidy", "schedule", "", null], ["tidy", "save", hash, "File 5 — café\n"],
    ]);
    await assert.rejects(loops.act("tidy", { action: "schedule", schedule: "never" }), { status: 400, message: "can't read the schedule" });
    await assert.rejects(loops.act("tidy", { action: "schedule", schedule: "long" }), { status: 502, message: "node exited 1" });
    await assert.rejects(loops.detail("--local"), { status: 404 });
    await assert.rejects(new Loops("").detail("tidy"), { status: 404 });
  } finally { process.chdir(cwd); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});
