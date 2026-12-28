import type { DraftProgress } from "../shared/api.js";
import { useEffect, useState } from "react";
import { api } from "./api.js";
import { Button } from "./components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "./dialog.js";
import type { Card, PullRequestDraft } from "./model.js";
import { draftBodyProblem, semanticTitleProblem } from "./pr-title.js";
import { ErrorMessage } from "./error-message.js";
import { PushProgressPanel, type PushProgress } from "./push-progress.js";

const field =
  "w-full rounded-md border border-border bg-background px-3 py-2 text-sm";

/**
 * Approve on a github-pr board when no PR is open yet: Topiary drafts the title and body from the repository's
 * template and semantic-PR rules, and the operator edits them before anything is pushed.
 */
export function PullRequestDialog({
  boardId,
  card,
  fingerprint,
  open,
  busy,
  submitError,
  pushProgress,
  onOpenChange,
  onSubmit,
}: {
  boardId: string;
  card: Card;
  fingerprint: string;
  open: boolean;
  busy: boolean;
  /** Why the last Approve failed, shown here because the dialog covers the card's own error line. */
  submitError: string;
  /** The card's current or last push, so the pre-push hook's output shows here while the dialog covers the card. */
  pushProgress: PushProgress | null;
  onOpenChange: (open: boolean) => void;
  onSubmit: (title: string, body: string) => void;
}) {
  const [draft, setDraft] = useState<PullRequestDraft | null>(null);
  const [error, setError] = useState("");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [progress, setProgress] = useState<
    Pick<DraftProgress, "startedAt" | "steps">
  >({ startedAt: 0, steps: [] });
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!open || draft || error) return;
    const timer = setInterval(() => {
      setNow(Date.now());
      api<typeof progress>(`/boards/${boardId}/cards/${card.id}/pr-draft`)
        .then(setProgress)
        .catch(() => {});
    }, 1000);
    return () => clearInterval(timer);
  }, [open, draft, error, boardId, card.id]);
  useEffect(() => {
    if (!open) return;
    let current = true;
    setDraft(null);
    setProgress({ startedAt: 0, steps: [] });
    setError("");
    api<PullRequestDraft>(`/boards/${boardId}/cards/${card.id}/pr-draft`, {
      method: "POST",
      body: JSON.stringify({ fingerprint }),
    })
      .then((result) => {
        if (!current) return;
        setDraft(result);
        setTitle(result.title);
        setBody(result.body);
      })
      .catch((err) => {
        if (current) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      current = false;
    };
  }, [open, boardId, card.id, fingerprint]);
  const titleProblem = !title.trim()
    ? "A title is required"
    : draft?.semantic
      ? semanticTitleProblem(title, draft.semantic)
      : "";
  const bodyProblem = draft?.source === "agent" ? draftBodyProblem(body) : "";
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(92vw,820px)]">
        <DialogTitle>Open pull request</DialogTitle>
        <DialogDescription className="mt-1 text-sm text-muted-foreground">
          Topiary commits unignored files on topiary/{card.id}, pushes that
          branch to origin, and runs gh pr create with this title and body.
          Nothing merges locally. The card is Done when the pull request merges
          on GitHub.
        </DialogDescription>
        {error && <DialogError error={error} />}
        {!draft && !error && (
          <div
            role="status"
            className="mt-4 grid gap-1 text-sm text-muted-foreground"
          >
            <div>
              Drafting the pull request…
              {progress.startedAt > 0 &&
                ` ${Math.max(0, Math.round((now - progress.startedAt) / 1000))}s`}
            </div>
            <ul className="grid gap-0.5 font-mono text-xs">
              {progress.steps.slice(-8).map((step, index, shown) => (
                <li
                  key={step.at + step.text}
                  className={
                    index === shown.length - 1 ? "text-foreground" : ""
                  }
                >
                  +{Math.round((step.at - progress.startedAt) / 1000)}s{" "}
                  {step.text}
                </li>
              ))}
            </ul>
          </div>
        )}
        {draft && (
          <form
            className="mt-4 grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (!titleProblem) onSubmit(title.trim(), body);
            }}
          >
            <div className="text-xs text-muted-foreground">
              {draft.source === "agent"
                ? `Drafted by the agent from ${[draft.templatePath, draft.semantic?.source].filter(Boolean).join(" and ")}. Review and edit before opening.`
                : draft.templatePath || draft.semantic
                  ? "The agent could not draft the pull request. Edit the card text and template by hand."
                  : "This repository has no pull request template or semantic PR check, so Topiary uses the card title and description."}
            </div>
            {draft.problem && draft.source === "card" && (
              <div role="status" className="text-xs text-destructive">
                {draft.problem}
              </div>
            )}
            <label className="grid gap-1 text-sm">
              Title
              <input
                aria-label="Pull request title"
                value={title}
                maxLength={250}
                onChange={(event) => setTitle(event.target.value)}
                className={`${field} font-mono`}
              />
            </label>
            {draft.semantic && !draft.semantic.invalid && (
              <div className="text-xs text-muted-foreground">
                {draft.semantic.source} requires type(scope): subject. Types:{" "}
                {draft.semantic.types.join(", ")}.
                {draft.semantic.scopes.length > 0 &&
                  ` Scopes: ${draft.semantic.scopes.join(", ")}.`}
              </div>
            )}
            {titleProblem && (
              <div role="alert" className="text-xs text-destructive">
                {titleProblem}
              </div>
            )}
            <label className="grid gap-1 text-sm">
              Body
              <textarea
                aria-label="Pull request body"
                value={body}
                maxLength={20000}
                rows={16}
                onChange={(event) => setBody(event.target.value)}
                className={`${field} resize-y font-mono text-xs`}
              />
            </label>
            {bodyProblem && (
              <div role="alert" className="text-xs text-destructive">
                {bodyProblem}
              </div>
            )}
            <div className="text-xs text-muted-foreground">
              Topiary appends “Opened by Topiary for card {card.id}” and the run
              summary.
            </div>
            {draft.hooks && (
              <div role="status" className="text-xs text-muted-foreground">
                {hooksNote(draft.hooks)}
              </div>
            )}
            {pushProgress &&
              (!pushProgress.finishedAt ||
                (submitError && pushProgress.error)) && (
                <PushProgressPanel progress={pushProgress} />
              )}
            {submitError && <DialogError error={submitError} />}
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="text"
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              <Button
                variant="main"
                type="submit"
                disabled={busy || !!titleProblem}
              >
                Open PR
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** What happens to the repository's hooks on Approve, given the check Topiary ran when the run reached Review. */
function hooksNote(hooks: NonNullable<PullRequestDraft["hooks"]>): string {
  if (hooks.state === "passed")
    return `The pre-push hook already passed on ${hooks.candidate?.slice(0, 12)} when the run reached Review, so Topiary pushes without running it again.`;
  if (hooks.state === "queued" || hooks.state === "running")
    return "The repository's hooks are still running from Review; Approve waits for them.";
  if (hooks.state === "failed" && hooks.hook === "commit")
    return "A commit hook refused this work at Review. It runs again when you approve.";
  if (hooks.state === "failed")
    return "The pre-push hook refused this work at Review. It runs again when you approve.";
  return "Topiary could not check the hooks at Review, so they run when you approve.";
}

function DialogError({ error }: { error: string }) {
  return (
    <div role="alert" className="mt-4 text-sm text-destructive">
      <ErrorMessage error={error} />
    </div>
  );
}
