import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { Eye } from "lucide-react";
import { Badge } from "./components/ui/badge";
import { Button } from "./components/ui/button";
import { ListRow } from "./components/ui/card";
import { Display, EmptyState, SmallPrint } from "./components/ui/drawn";
import { Checkbox } from "./components/ui/checkbox";
import { Input, Select } from "./components/ui/input";
import { Circled, PenMark } from "./components/ui/pen-mark";
import { cn } from "./lib/utils";
import { Grow, spread } from "./grow.js";
import type { LoopsView, RunningView } from "../shared/api.js";
import { api, CardDraft, date, type Created } from "./api.js";
import { formatCost } from "./usage.js";
import { repoName } from "./repo-appearance.js";
import { formatRoute, visit } from "./route.js";
import {
  laneName,
  needsYouLabels,
  reviewOrder,
  reviewWaitText,
  statusTone,
  todaySections,
  type Board,
  type Card,
} from "./model.js";
import {
  defaultStaleReviewDays,
  isStaleReview,
  reviewAgeDays,
} from "./stale-review.js";

/** Review cards past their board's stale threshold, oldest first: what the daily push digest lists. */
const staleReviewCards = (cards: Card[], boards: Board[], now = Date.now()) =>
  cards
    .filter((card) => {
      const board = boards.find((item) => item.repo === card.repo);
      return (
        !!board &&
        isStaleReview(
          card,
          board.staleReviewDays ?? defaultStaleReviewDays,
          now,
        )
      );
    })
    .sort((a, b) => (a.reviewSince ?? "").localeCompare(b.reviewSince ?? ""));

type Props = {
  boards: Board[];
  cards: Card[];
  /** When you last opened Topiary. Cards finished after it count as new. */
  since: string;
  onOpen: (card: Card) => void;
  onReview: () => void;
  /** Opens the card's review, where Approve is. */
  onApprove: (card: Card) => void;
  onClose: (card: Card) => void;
  /** Runs one try of a capture (Ready unless `triage` holds it), reporting a failure on the page. Resolves null on failure. */
  onCapture: (attempt: () => Promise<Created>) => Promise<Created | null>;
};

// Capture keeps a form's width; the sections fill their column.
const column = "w-full max-w-[640px]";

/** A card's short name for Topiary to say: its leading ID (SIL-912, gh-6638/t1) or its quoted title. */
const shortName = (card: Card) =>
  /^[A-Za-z]+-\d+(\/t\d+)?(?=[:\s]|$)/.exec(card.title)?.[0] ??
  `“${card.title.length > 40 ? `${card.title.slice(0, 39)}…` : card.title}”`;

const days = (count: number) => `${count} ${count === 1 ? "day" : "days"}`;

export function Today({
  boards,
  cards,
  since,
  onOpen,
  onReview,
  onApprove,
  onClose,
  onCapture,
}: Props) {
  const stale = staleReviewCards(cards, boards);
  const { attention, approved, running, finished } = todaySections(
    cards,
    since,
  );
  const reviews = reviewOrder(cards).length;
  const spent = boards.reduce((sum, board) => sum + (board.cost24h ?? 0), 0);
  const today = new Date();
  const oldest = stale[0];
  // Stale cards are listed with their actions above, so Needs you lists the rest.
  const waiting = attention.filter((card) => !stale.includes(card));
  return (
    <div className="@container min-h-[calc(100vh_-_var(--titlebar-h))] px-6 py-10 lg:pl-14">
      <SmallPrint>
        {today.toLocaleDateString("en", { weekday: "short" })}{" "}
        {today.toLocaleDateString("en-CA")}
      </SmallPrint>
      <Display className="mt-2">Today</Display>
      <p
        role="status"
        aria-label="Since your last visit"
        className="small-print mt-3 flex flex-wrap gap-x-6 gap-y-1 text-ink-muted"
      >
        <span>
          <b className="text-ink">{finished.length}</b> merged
        </span>
        <span>
          <b className="text-ink">{attention.length}</b> need you
        </span>
        <span title="Model cost of card runs and agent reviews on all boards in the last 24 hours">
          <b className="text-ink">{formatCost(spent)}</b> last 24h
        </span>
      </p>
      {oldest && (
        <p className="mt-3 text-pen">
          {shortName(oldest)} has waited {days(reviewAgeDays(oldest) ?? 0)}.
          Approve it, or close it?
        </p>
      )}
      <Capture boards={boards} onCapture={onCapture} />
      {/* What needs you on the left; what is happening now and what landed on the right, or below on a narrow page. */}
      <div className="grid max-w-[1240px] gap-x-12 @min-[64rem]:grid-cols-[minmax(0,1fr)_minmax(16rem,22rem)]">
        <div className="min-w-0">
          {stale.length > 0 && (
            <Section title="Stale in review" count={stale.length}>
              <ul className="bg-paper">
                {stale.map((card, index) => (
                  <StaleRow
                    key={card.id}
                    card={card}
                    oldest={index === 0}
                    threshold={
                      boards.find((item) => item.repo === card.repo)
                        ?.staleReviewDays ?? defaultStaleReviewDays
                    }
                    onOpen={onOpen}
                    onApprove={onApprove}
                    onClose={onClose}
                  />
                ))}
              </ul>
            </Section>
          )}
          <Section title="Needs you" count={waiting.length}>
            {reviews > 0 && (
              <Button className="mt-2 mb-1" onClick={onReview}>
                <Eye aria-hidden /> Review {reviews}{" "}
                {reviews === 1 ? "card" : "cards"}
              </Button>
            )}
            {/* With no boards, setup stands in for Today, so an empty list here means a quiet day. */}
            {attention.length === 0 && (
              <EmptyState
                mark="tick"
                action={cards.length === 0 && "Add your first card above."}
              >
                Nothing needs you.
              </EmptyState>
            )}
            <CardList
              cards={waiting}
              onOpen={onOpen}
              label={(card) => needsYouLabels[card.status] ?? card.status}
            />
          </Section>
          {approved.length > 0 && (
            <Section title="Agent approved" count={approved.length}>
              <CardList
                cards={approved}
                onOpen={onOpen}
                label={() => "Approve"}
              />
            </Section>
          )}
        </div>
        <div className="min-w-0">
          <Section title="In progress" count={running.length}>
            {running.length === 0 && (
              <p className="py-2.5 text-sm text-ink-muted">Nothing running.</p>
            )}
            <CardList
              cards={running}
              onOpen={onOpen}
              label={(card) =>
                card.reviewWait ? reviewWaitText(card) : "Started"
              }
              mark={(card) =>
                card.status === "running" && <Grow offset={spread(card.id)} />
              }
            />
          </Section>
          <Loops />
          {finished.length > 0 && (
            <Section
              title="Finished since your last visit"
              count={finished.length}
            >
              <CardList cards={finished} onOpen={onOpen} label={() => "Done"} />
            </Section>
          )}
        </div>
      </div>
    </div>
  );
}

/** Recurring agent loops on the server's machine, when it lists them. Each opens its own page. */
function Loops() {
  const [loops, setLoops] = useState<LoopsView>();
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      // A failed request drops the rows: an old "finished" would pass for a healthy loop.
      const view = await api<RunningView>("/running/view", {
        // A stalled request fails too, before the next one is due.
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(9_000),
        ]),
      }).catch(() => undefined);
      if (controller.signal.aborted) return;
      setLoops(view?.loops);
      if (view && !view.loops) return; // This server lists none.
      timer = setTimeout(() => void poll(), 10_000);
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);
  if (!loops) return null;
  return (
    <Section title="Loops" count={loops.rows.length}>
      {loops.note && (
        <p className="py-2.5 text-sm text-ink-muted">{loops.note}</p>
      )}
      <ul className="bg-paper">
        {loops.rows.map((loop) => (
          <li key={loop.name} title={loop.detail.join("\n")}>
            <ListRow
              title={
                <span className="flex items-start gap-2">
                  {loop.kind === "running" && (
                    <Grow offset={spread(loop.name)} />
                  )}
                  <a
                    href={formatRoute({
                      view: "loop",
                      boardId: null,
                      cardId: null,
                      loop: loop.name,
                    })}
                    onClick={visit}
                    className="hover:underline"
                  >
                    {loop.name}
                  </a>
                </span>
              }
              meta={
                <span className="flex flex-wrap items-center gap-x-1.5">
                  {loop.tone === "wrong" ? (
                    <Badge tone="danger">{loop.state}</Badge>
                  ) : (
                    loop.state
                  )}
                  {loop.also && " · "}
                  {loop.tone === "you" ? (
                    <Badge tone="warning">{loop.also}</Badge>
                  ) : (
                    loop.also
                  )}
                </span>
              }
            />
          </li>
        ))}
      </ul>
    </Section>
  );
}

/** A small-print heading ruled across to its tally. */
export function Section({
  title,
  count,
  children,
}: {
  title: string;
  count: ReactNode;
  children: ReactNode;
}) {
  const id = `today-${title.toLowerCase().replace(/\W+/g, "-")}`;
  return (
    <section aria-labelledby={id} className="mt-9">
      <div className="small-print mb-1 flex items-center gap-3">
        <h2 id={id}>{title}</h2>
        <i aria-hidden="true" className="flex-1 border-t border-ink" />
        <span>{count}</span>
      </div>
      {children}
    </section>
  );
}

/** The row's title opens the card. */
function OpenTitle({ card, onOpen }: { card: Card; onOpen: Props["onOpen"] }) {
  return (
    <button
      onClick={() => onOpen(card)}
      className="cursor-pointer text-left hover:underline"
    >
      {card.title}
    </button>
  );
}

// A card's place in the grow loop, from its ID, so running cards side by side grow out of step.

function CardList({
  cards,
  onOpen,
  label,
  mark,
}: {
  cards: Card[];
  onOpen: Props["onOpen"];
  label: (card: Card) => string;
  /** Drawn before the title, such as the grow mark on a running card. */
  mark?: (card: Card) => ReactNode;
}) {
  if (!cards.length) return null;
  return (
    <ul className="bg-paper">
      {cards.map((card) => (
        <li key={card.id}>
          <ListRow
            title={
              <span className="flex items-start gap-2">
                {mark?.(card)}
                <OpenTitle card={card} onOpen={onOpen} />
              </span>
            }
            meta={
              <span className="flex flex-wrap items-center gap-x-1.5">
                {repoName(card.repo)} ·
                <Badge
                  tone={statusTone[card.status]}
                  hollow={card.status === "running"}
                >
                  {label(card)}
                </Badge>
                {date(card.updatedAt)}
              </span>
            }
          />
        </li>
      ))}
    </ul>
  );
}

function StaleRow({
  card,
  oldest,
  threshold,
  onOpen,
  onApprove,
  onClose,
}: {
  card: Card;
  /** The oldest card gets the pen circle round its age; Topiary's bubble names it. */
  oldest: boolean;
  threshold: number;
} & Pick<Props, "onOpen" | "onApprove" | "onClose">) {
  const age = reviewAgeDays(card) ?? 0;
  // Approve waits while an agent, CI or GitHub still has the card; Close never does.
  const waiting = card.reviewWait ? reviewWaitText(card) : "";
  return (
    // Two lines a card: the title over its age, with the actions at the right (below on a narrow column).
    <li className="relative flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-b border-hairline py-2">
      {/* A pen star marks a card twice past its board's stale threshold. */}
      {age >= threshold * 2 && (
        <PenMark mark="star" className="absolute top-2.5 -left-6 size-4" />
      )}
      <div className="min-w-0 flex-[1_1_16rem]">
        <div className="text-sm leading-snug font-medium">
          <OpenTitle card={card} onOpen={onOpen} />
        </div>
        <div className="small-print mt-1 text-ink-muted">
          {repoName(card.repo)} ·{" "}
          <Circled on={oldest}>
            <b className="text-ink">{age}d</b>
          </Circled>{" "}
          in review{waiting && ` · ${waiting}`}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Button
          variant="row"
          size="sm"
          disabled={!!waiting}
          title={waiting || "Open the review to approve it"}
          onClick={() => onApprove(card)}
        >
          Approve
        </Button>
        <Button
          variant="text"
          size="sm"
          title="Close without merging"
          onClick={() => onClose(card)}
        >
          Close
        </Button>
      </div>
    </li>
  );
}

const captureKey = "topiary-capture-board";

function Capture({
  boards,
  onCapture,
}: {
  boards: Board[];
  onCapture: Props["onCapture"];
}) {
  const [title, setTitle] = useState("");
  const [boardId, setBoardId] = useState(
    () => localStorage.getItem(captureKey) ?? "",
  );
  const [triage, setTriage] = useState(false);
  const [added, setAdded] = useState("");
  // A second Enter before the first reply would create a second card, and with pickup on a second paid run. The ref
  // blocks it at once; the state disables Add.
  const pending = useRef(false);
  const [adding, setAdding] = useState(false);
  // Keeps one key until a card is confirmed, so trying again after a failure can't make a second one.
  const [draft] = useState(() => new CardDraft());
  const board =
    boards.find((item) => item.id === boardId) ?? boards[0] ?? undefined;
  if (!board) return null;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim() || pending.current) return;
    pending.current = true;
    setAdding(true);
    const result = await onCapture(() =>
      draft.create(board.id, { title: title.trim(), body: "", triage }),
    ).finally(() => {
      pending.current = false;
      setAdding(false);
    });
    if (!result) return;
    const { card, earlier } = result;
    // The server decides the lane, so a confirmation names the one it reported.
    if (earlier) {
      // The capture was edited after a lost reply, and the try before the edits made a card. The edits stay for Add.
      setAdded(
        `"${card.title}" was added to ${repoName(card.repo)} before your edits and is in ${laneName(card.status)} now. Add again to add this one too.`,
      );
      return;
    }
    setTitle("");
    setTriage(false);
    setAdded(`Added to ${repoName(board.repo)} ${laneName(card.status)}`);
  };
  return (
    <form onSubmit={submit} className={cn(column, "mt-7")}>
      {/* The title keeps at least 16rem; on a narrow screen the other controls wrap below it instead of squeezing it. */}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label="Capture a card"
          placeholder="What needs doing?"
          value={title}
          onChange={(event) => {
            setTitle(event.target.value);
            setAdded("");
          }}
          className="flex-[1_1_16rem]"
        />
        <Select
          aria-label="Repository"
          value={board.id}
          onChange={(event) => {
            setBoardId(event.target.value);
            localStorage.setItem(captureKey, event.target.value);
          }}
          className="w-40 shrink-0"
        >
          {boards.map((item) => (
            <option key={item.id} value={item.id}>
              {repoName(item.repo)}
            </option>
          ))}
        </Select>
        <label
          title="Hold the card in Triage. Nothing starts until you move it to Ready."
          className="flex items-center gap-1.5 text-sm text-ink-muted"
        >
          <Checkbox
            checked={triage}
            onCheckedChange={(checked) => {
              setTriage(checked === true);
              setAdded("");
            }}
          />
          Triage
        </label>
        <Button variant="main" type="submit" disabled={!title.trim() || adding}>
          Add
        </Button>
      </div>
      <p
        role="status"
        className="absolute top-full left-0 mt-1 text-xs text-ink-muted"
      >
        {added}
      </p>
    </form>
  );
}
