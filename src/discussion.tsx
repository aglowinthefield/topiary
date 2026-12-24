import { useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "./api.js";
import { Button } from "./components/ui/button";
import { Textarea } from "./components/ui/input";
import { Markdown } from "./markdown-view.js";
import { AttachmentGrid, FilePicker, uploadAttachment } from "./attachments.js";
import type { Attachment, DiscussionMessage, ReviewComment } from "./model.js";
import { messageLimit } from "../shared/card-state.js";
import type { Discussion } from "../shared/api.js";

/** The card's questions and answers, polled while the card is open and faster while an answer is due. */
export function useDiscussion(
  boardId: string,
  cardId: string | undefined,
  onError: (message: string) => void,
) {
  const [data, setData] = useState<Discussion>({
    messages: [],
    pending: false,
  });
  const url = `/boards/${boardId}/cards/${cardId}/discussion`;
  useEffect(() => {
    if (!cardId) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await api<Discussion>(url);
        if (current) setData(next);
      } catch (err) {
        if (current) onError(String(err));
      } finally {
        if (current)
          timer = setTimeout(() => void poll(), data.pending ? 1500 : 5000);
      }
    };
    void poll();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [url, cardId, data.pending]);
  /** Asks the agent a question. It answers without starting a run or changing the card. */
  const ask = async (message: string, attachmentIds: string[]) => {
    const saved = await api<DiscussionMessage>(url, {
      method: "POST",
      body: JSON.stringify({ message, attachmentIds }),
    });
    setData((previous) => ({
      messages: [...previous.messages, saved],
      pending: true,
    }));
  };
  return { ...data, ask };
}

/** What was said about the card: questions and answers, and the changes a person asked for. */
export function Conversation({
  boardId,
  messages = [],
  pending,
  requested,
  follow,
}: {
  boardId: string;
  messages?: DiscussionMessage[];
  pending?: boolean;
  /** Requested changes about the whole card. Comments on a line stay with their diff. */
  requested: ReviewComment[];
  /** Scrolls to each new message, once the person has asked something here. */
  follow: boolean;
}) {
  const end = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (follow) end.current?.scrollIntoView?.({ block: "nearest" });
  }, [follow, messages.length, pending]);
  const entries = [
    ...messages.map((item) => ({ ...item, tag: "" })),
    ...requested.map((item) => ({
      id: item.id,
      role: "user" as const,
      body: item.body,
      createdAt: item.createdAt,
      attachments: undefined,
      tag: "requested changes",
    })),
  ].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (!entries.length && !pending) return null;
  return (
    <section aria-label="Conversation" className="mt-6">
      <h3 className="small-print flex items-center gap-3 text-ink-muted">
        Conversation
        <i aria-hidden="true" className="flex-1 border-t border-hairline" />
      </h3>
      <ol aria-live="polite" className="text-sm">
        {entries.map((item) => (
          <li
            key={item.id}
            data-role={item.role}
            className="chat-entry border-b border-hairline py-2.5"
          >
            <div className="mb-0.5 flex gap-2 text-xs text-ink-muted">
              <b className="font-semibold text-ink">
                {item.role === "user"
                  ? "You"
                  : item.role === "error"
                    ? "Agent failed"
                    : "Agent"}
              </b>
              {item.tag}
            </div>
            {item.role === "agent" ? (
              <Markdown source={item.body} className="leading-6" />
            ) : (
              item.body && (
                <p
                  className={`whitespace-pre-wrap [overflow-wrap:anywhere] ${item.role === "error" ? "text-status-danger" : ""}`}
                >
                  {item.body}
                </p>
              )
            )}
            <AttachmentGrid boardId={boardId} items={item.attachments ?? []} />
          </li>
        ))}
        {pending && (
          <li role="status" className="py-2.5 text-xs text-ink-muted">
            The agent is answering…
          </li>
        )}
        <li ref={end} aria-hidden="true" />
      </ol>
    </section>
  );
}

/** The text and files in the message box, kept by the card so its status menu can send them along too. */
export type Message = {
  text: string;
  files: Attachment[];
  uploading: boolean;
};

/** The message as requested changes. Its files are already on the card, where the next run is told of every one. */
export const changesText = ({ text, files }: Message): string => {
  const names = files.map((item) => item.name).join(", ");
  return [text.trim(), names && `Attached files: ${names}`]
    .filter(Boolean)
    .join("\n\n");
};

/** Why the message can't be sent as requested changes, or "". */
export const messageRefusal = (message: Message): string =>
  message.uploading
    ? "Wait for the file to finish uploading."
    : changesText(message).length > messageLimit
      ? "The message is too long to send with its file names."
      : "";

/**
 * The one box for writing to a card's agent. Empty, it shows `children`: the card's own next step. With a message or
 * draft line comments it offers Request changes, and Ask for a message.
 */
export function MessageBox({
  boardId,
  cardId,
  message,
  onChange,
  drafts,
  saves,
  changesRefusal,
  answering,
  busy,
  onAsk,
  onRequestChanges,
  onError,
  children,
}: {
  boardId: string;
  cardId: string;
  message: Message;
  onChange: (update: (previous: Message) => Message) => void;
  /** Draft comments on the latest attempt; Request changes sends them too. */
  drafts: number;
  /** Why Request changes only saves the message now, instead of starting a run. */
  saves: string;
  /** Why changes can't be requested now, or "". */
  changesRefusal: string;
  answering: boolean;
  busy: boolean;
  onAsk: () => void;
  onRequestChanges: () => void;
  onError: (message: string) => void;
  children: ReactNode;
}) {
  const { uploading } = message;
  const setUploading = (uploading: boolean) =>
    onChange((previous) => ({ ...previous, uploading }));
  const written = !!message.text.trim() || message.files.length > 0;
  const attach = async (picked: File[]) => {
    setUploading(true);
    try {
      for (const file of picked) {
        const saved = await uploadAttachment(boardId, cardId, file);
        onChange((previous) => ({
          ...previous,
          files: [...previous.files, saved],
        }));
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
    }
  };
  const refusal = changesRefusal || messageRefusal(message);
  const canRequest = !busy && !refusal;
  const sent = [
    written && "your message",
    drafts && `your ${drafts} draft comment${drafts === 1 ? "" : "s"}`,
  ]
    .filter(Boolean)
    .join(" and ");
  const says = [
    refusal ||
      (saves
        ? `${saves} Request changes saves ${sent} without starting a run.`
        : `Request changes starts a new run with ${sent}.`),
    !written
      ? "To approve instead, remove the drafts in the Review tab."
      : answering
        ? "You can ask again once the agent answers."
        : "Ask only gets an answer.",
  ].join(" ");
  return (
    <div>
      <AttachmentGrid
        boardId={boardId}
        items={message.files}
        onRemove={(item) => {
          onChange((previous) => ({
            ...previous,
            files: previous.files.filter((it) => it.id !== item.id),
          }));
          void api(
            `/boards/${boardId}/cards/${cardId}/attachments/${item.id}`,
            { method: "DELETE" },
          ).catch((err) => onError(String(err)));
        }}
      />
      <Textarea
        aria-label="Message"
        aria-describedby="card-message-says"
        value={message.text}
        rows={2}
        maxLength={messageLimit}
        // What is typed while the message is on its way would be cleared with it.
        readOnly={busy}
        onChange={(event) => {
          const text = event.target.value;
          onChange((previous) => ({ ...previous, text }));
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey))
            return;
          event.preventDefault();
          if ((written || drafts) && canRequest) onRequestChanges();
        }}
        placeholder="Ask a question or say what to change"
        className="mt-1 max-h-45 resize-y bg-raised"
      />
      <div className="mt-2.5 flex flex-wrap items-center gap-2.5">
        <FilePicker
          onPick={(picked) => void attach(picked)}
          disabled={uploading || busy}
        />
        {written || uploading || drafts ? (
          <>
            <p id="card-message-says" className={saysClass}>
              {uploading ? "Uploading…" : says}
            </p>
            {written && (
              <Button
                className="max-sm:flex-1"
                disabled={busy || uploading || answering}
                onClick={onAsk}
              >
                Ask
              </Button>
            )}
            <Button
              variant="main"
              className="max-sm:flex-1"
              disabled={!canRequest}
              title="⌘/Ctrl+Enter"
              onClick={onRequestChanges}
            >
              Request changes
            </Button>
          </>
        ) : (
          children
        )}
      </div>
    </div>
  );
}

/** The line beside a card's buttons that says what they do. On a phone it takes its own row. */
export const saysClass =
  "min-w-0 flex-1 text-xs text-ink-muted max-sm:order-first max-sm:basis-full";
