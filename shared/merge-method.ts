// How a board's pull requests merge, shared by the server and the UI. Code in shared/ runs in the browser too.

/** `direct` squash-merges with `gh pr merge`; the others post their merge queue's command as a PR comment. */
export const mergeMethods = ["direct", "mergify", "trunk"] as const;
export type MergeMethod = (typeof mergeMethods)[number];
export type QueueMethod = Exclude<MergeMethod, "direct">;

/** The comments that put a pull request in each comment-driven merge queue, and take it out again. */
export const queueCommands = {
  mergify: { queue: "@mergifyio queue", dequeue: "@mergifyio dequeue" },
  trunk: { queue: "/trunk merge", dequeue: "/trunk cancel" },
} as const;
