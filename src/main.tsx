import { BrandIcon } from "./brand-icon";
import { WindowControls } from "./window-controls";
import { sharedCaches, type SharedCache } from "../shared/shared-caches.js";
import { mergeMethods } from "../shared/merge-method.js";
import { Fragment, useEffect, useRef, useState, type FormEvent } from "react";
import {
  Archive,
  CircleCheck,
  CircleX,
  Eye,
  Inbox,
  ListTodo,
  LoaderCircle,
  ChevronDown,
  ChevronRight,
  Bot,
  GitMerge,
  FlaskConical,
  GitPullRequest,
  Pencil,
  Plus,
  Search,
  Settings2,
  Sun,
  Sprout,
  BarChart3,
  ScrollText,
  Globe2,
  ExternalLink,
  Github,
  Gitlab,
  XCircle,
  X,
  Kanban,
  Workflow,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  Palette,
  FolderGit2,
  Keyboard,
  type LucideIcon,
} from "lucide-react";
import { Button } from "./components/ui/button";
import { Badge } from "./components/ui/badge";
import { Card as HouseCard } from "./components/ui/card";
import { Checkbox } from "./components/ui/checkbox";
import { Input, Select } from "./components/ui/input";
import { SidebarItem } from "./components/ui/navigation";
import { PageHeader } from "./page-header.js";
import { cn } from "./lib/utils";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "./dialog.js";
import "highlight.js/styles/github-dark.css";
import "./style.css";
import { FilePicker, formatSize, stageUpload } from "./attachments.js";
import {
  ago,
  api,
  CardDraft,
  date,
  listModels,
  newIdempotencyKey,
  type Created,
} from "./api.js";
import { applyOrder, laneName, moveId } from "./model.js";
import type { CardsSeen, RepositoryRoot, ServerStatus } from "../shared/api.js";
import {
  agentPhases,
  emptyAgentModels,
  thinkingLevels,
  type AgentModel,
  type AgentModels,
  type AgentPhase,
  type BoardAgentModels,
  type ThinkingLevel,
} from "../shared/agent-models.js";
import { AgentBadge, reworkSummary, SendBackBadge } from "./attempts.js";
import { Grow, spread } from "./grow.js";
import { reworkHeavy } from "./run-kinds.js";
import { formatCost } from "./usage.js";
import { CardDetails } from "./card-details.js";
import { openPullRequestNote } from "./close-card.js";
import { PullRequests, mergeMethodLabels } from "./pull-requests.js";
import { Sandbox, useSandboxNames } from "./sandbox.js";
import { Visualizer } from "./visualizer/visualizer.js";
import { ChatView } from "./chat.js";
import { Statistics } from "./statistics.js";
import { LocalMerges } from "./local-merges.js";
import { RepoBadge } from "./repo-badge.js";
import { Timelapse } from "./timelapse/timelapse.js";
import { LoopPage } from "./loop-page.js";
import { Nursery } from "./nursery.js";
import { Today } from "./today.js";
import { Setup } from "./setup.js";
import {
  defaultStaleReviewDays,
  isStaleReview,
  maxStaleReviewDays,
  reviewAgeDays,
} from "./stale-review.js";
import {
  runTimeoutMinutes,
  validateRunCostLimit,
  validateRunTimeoutMinutes,
} from "../shared/run-limits.js";
import { reviewerSendBackLimit } from "../shared/card-state.js";
import {
  repoColors,
  repoColorVar,
  repoIcons,
  repoTint,
  repoName,
  type RepoColor,
  type RepoIcon,
} from "./repo-appearance.js";
import {
  describeRemote,
  supportsPullRequests as hasGithubRemote,
  type RemoteHost,
} from "./remote-link.js";
import {
  cardSorts,
  isCardSort,
  sortCards,
  type CardSort,
  PRIORITY_MAX,
  PRIORITY_MIN,
  parsePriorityInput,
  priorityLabel,
  priorityTone,
  cardActivity,
  countKey,
  dropTargets,
  sharedDropTargets,
  readyCompanions,
  needsYourReview,
  needsYouStatuses,
  agentApproved,
  approveAllOrder,
  approveInOrder,
  mergesLocally,
  reviewActionText,
  reviewOrder,
  reviewWaitText,
  type TopiarySettings,
  type ApproveAllResult,
  type Board,
  statusTone,
  type Card,
  type CountKey,
  type MergeConflict,
  type Priority,
  type Status,
  waitingOn,
} from "./model.js";
import {
  formatRoute,
  parseRoute,
  type RouteView,
  type SettingsSection,
} from "./route.js";
import { SettingsPage } from "./settings.js";
import { Logs } from "./logs.js";
import { applyTheme } from "./apply-theme.js";
import { UpdateNotice } from "./update-notice.js";
import { ConfirmHost, confirmAction, confirmRun } from "./confirm.js";
import { ApproveAllReport } from "./approve-all.js";
import {
  CommandPalette,
  modKey,
  type PaletteGroup,
  type PaletteItem,
} from "./command-palette.js";
import { themeNames, themes } from "./themes.js";
import {
  ReadyCheckHost,
  checkBeforeReady,
  turnIntoPlans,
} from "./ready-check.js";

// The database is authoritative. Storage only avoids a palette flash on repeat visits.
// Case-insensitive match on title, description, or card ID prefix.
// The machine the server runs on: repositories and merges live on its disk.
// Most polls return what the screen already shows. Keeping the previous value skips a
// re-render of every card, which stalls scrolling on boards with a few hundred cards.
const unlessSame =
  <T,>(next: T) =>
  (previous: T): T =>
    JSON.stringify(previous) === JSON.stringify(next) ? previous : next;

function ServerHost() {
  const [host, setHost] = useState("");
  useEffect(() => {
    void api<Partial<Pick<ServerStatus, "hostname">>>("/status")
      .then((status) => setHost(status.hostname ?? ""))
      .catch(() => {});
  }, []);
  return (
    <span
      data-testid="server-host"
      className="truncate text-[length:var(--text-sidebar-meta)] text-muted-foreground"
    >
      {host ? `${host} · v0.1` : "v0.1"}
    </span>
  );
}

/** Count of cards created outside this UI that the operator has not seen yet. */
function NewCardsBadge({ count }: { count: number }) {
  const label = `${count} new ${count === 1 ? "card" : "cards"}`;
  return (
    <span
      role="status"
      aria-label={label}
      title={label}
      className="ml-auto shrink-0 rounded-sm bg-primary/15 px-2 font-mono text-[length:var(--text-sidebar-meta)] text-primary"
    >
      {count}
    </span>
  );
}
function filterCards(cards: Card[], query: string) {
  const needle = query.trim().toLowerCase();
  if (!needle) return cards;
  return cards.filter(
    (card) =>
      card.id.toLowerCase().startsWith(needle) ||
      card.title.toLowerCase().includes(needle) ||
      card.body.toLowerCase().includes(needle),
  );
}

// Per-tab state in sessionStorage survives a page reload, such as Vite reloading
// after Topiary merges a card into its own checkout, without leaking into other tabs.
function readTab(key: string) {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeTab(key: string, value: string | null) {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch {
    // Without storage, a reload opens the last viewed repo with no card open.
  }
}

// Older servers send no density; anything unknown renders as Default.
function applyDensity(value: TopiarySettings["density"] | undefined) {
  const density = value === "compact" || value === "cozy" ? value : "default";
  const root = document.documentElement;
  if (density === "default") delete root.dataset.density;
  else root.dataset.density = density;
  try {
    localStorage.setItem("topiary-density", density);
  } catch {
    // Private or full storage must not prevent settings from loading or saving.
  }
}

function cacheTheme(theme: TopiarySettings["theme"]) {
  try {
    localStorage.setItem("topiary-theme", theme);
  } catch {
    // Private or full storage must not prevent settings from loading or saving.
  }
}

type Lane = {
  id: Status | "agent" | "waiting";
  status: Status;
  label: string;
  icon: LucideIcon;
  /** What the lane holds, for someone who hasn't used it yet. */
  hint: string;
};
const columns: Lane[] = [
  {
    id: "triage",
    status: "triage",
    label: "Triage",
    icon: Inbox,
    hint: "Cards on hold. Nothing starts until you move them to Ready.",
  },
  {
    id: "ready",
    status: "ready",
    label: "Ready",
    icon: ListTodo,
    hint: "Cards waiting to start. Start one yourself, or turn on auto pickup.",
  },
  {
    id: "running",
    status: "running",
    label: "Running",
    icon: LoaderCircle,
    hint: "Pi is working on these in their own worktrees.",
  },
  {
    id: "review",
    status: "review",
    label: "Review",
    icon: Eye,
    hint: "Finished runs. Read the diff, then approve or request changes.",
  },
  {
    id: "failed",
    status: "failed",
    label: "Failed",
    icon: CircleX,
    hint: "Runs that failed or were interrupted. Open one to see why and retry.",
  },
  {
    id: "done",
    status: "done",
    label: "Done",
    icon: CircleCheck,
    hint: "Merged, or closed without merging.",
  },
  {
    id: "archived",
    status: "archived",
    label: "Archive",
    icon: Archive,
    hint: "Done cards moved out of the way. Restore one to bring it back.",
  },
];
/**
 * On a pull request board the Review lane holds only cards that need you. Cards an agent still has (a review, a CI
 * fix) and cards waiting on GitHub get lanes of their own, still Review underneath.
 */
const pullRequestLanes: Lane[] = columns.flatMap((lane) =>
  lane.id === "review"
    ? [
        lane,
        {
          id: "agent",
          status: "review",
          label: "Agent reviewing",
          icon: Bot,
          hint: "An agent reviewer or a CI fix still has these.",
        },
        {
          id: "waiting",
          status: "review",
          label: "Waiting on GitHub",
          icon: GitPullRequest,
          hint: "Pull requests waiting on CI or a merge on GitHub.",
        },
      ]
    : [lane],
);
const laneOf = (card: Card, split: boolean): Lane["id"] =>
  card.status === "interrupted"
    ? "failed"
    : split && card.status === "review" && card.reviewWait
      ? card.reviewWait === "github"
        ? "waiting"
        : "agent"
      : card.status;

// The sidebar condenses the lanes into the stages you scan for. Done and Archive are left out;
// Failed only appears when something failed or was interrupted.
const sidebarCounts: {
  id: string;
  label: string;
  icon: LucideIcon;
  /** Supplies the lane color. */
  color: Status;
  statuses: CountKey[];
  hideEmpty?: boolean;
}[] = [
  {
    id: "backlog",
    label: "Backlog",
    icon: ListTodo,
    color: "ready",
    statuses: ["triage", "ready"],
  },
  {
    id: "in-progress",
    label: "In progress",
    icon: LoaderCircle,
    color: "running",
    // Review cards an agent, CI or GitHub still has are in progress, not waiting on you.
    statuses: ["running", "reviewWaiting"],
  },
  {
    id: "review",
    label: "Review",
    icon: Eye,
    color: "review",
    statuses: ["review"],
  },
  {
    id: "failed",
    label: "Failed",
    icon: CircleX,
    color: "failed",
    statuses: ["failed", "interrupted"],
    hideEmpty: true,
  },
];
const remoteIcons: Record<RemoteHost, LucideIcon> = {
  github: Github,
  gitlab: Gitlab,
  other: Globe2,
};

/** A board's chat turns that finished while nobody was looking, summed over its chats. */
function ChatUnreadBadge({
  count,
  className = "",
}: {
  count: number;
  className?: string;
}) {
  return (
    <span
      data-chat-unread={count}
      aria-label={`${count} unread chat ${count === 1 ? "reply" : "replies"}`}
      title={`${count} unread chat ${count === 1 ? "reply" : "replies"}`}
      className={`flex shrink-0 items-center gap-1 rounded-sm bg-primary/15 px-2 font-mono text-[length:var(--text-sidebar-meta)] text-primary ${className}`}
    >
      <MessageSquare size={10} aria-hidden="true" />
      {count}
    </span>
  );
}

/** A sidebar link's click: a plain click changes page in place, a modified one opens a tab as links do. */
const navClick = (go: () => void) => (event: React.MouseEvent) => {
  if (
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  )
    return;
  event.preventDefault();
  go();
};
/** A sidebar link's icon and label; a badge after it sits at the right. */
const navLabel = (Icon: LucideIcon, label: string, size = 16) => (
  <span className="flex items-center gap-2.5">
    <Icon size={size} aria-hidden="true" />
    {label}
  </span>
);
/** Pull request screens and links need a GitHub remote for `gh`. */
const supportsPullRequests = (board: { remoteUrl?: string }) =>
  hasGithubRemote(board);

function RemoteLink({ url }: { url: string }) {
  const remote = describeRemote(url);
  const Icon = remoteIcons[remote.host];
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      title={url}
      aria-label={`Remote repository: ${remote.label}`}
      className="group inline-flex max-w-full items-center gap-1.5 text-ink-muted hover:text-ink"
    >
      <Icon size={12} className="shrink-0" aria-hidden="true" />
      <span className="truncate">{remote.label}</span>
      <ExternalLink
        size={12}
        className="shrink-0 opacity-60 group-hover:opacity-100"
        aria-hidden="true"
      />
    </a>
  );
}

function RepositoryPathInput({
  value,
  onChange,
}: {
  value: string;
  onChange: (path: string) => void;
}) {
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [active, setActive] = useState(-1);
  useEffect(() => {
    if (!focused || !/^(\/|~[\\/]|[A-Za-z]:[\\/])/.test(value)) {
      setSuggestions([]);
      return;
    }
    let current = true;
    const timer = setTimeout(() => {
      void api<string[]>(`/path-suggestions?path=${encodeURIComponent(value)}`)
        .then((paths) => {
          if (current) setSuggestions(paths);
        })
        .catch(() => {
          if (current) setSuggestions([]);
        });
    }, 150);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [value, focused]);
  const visible = focused && !dismissed && suggestions.length > 0;
  const choose = (path: string) => {
    onChange(path);
    setSuggestions([]);
    setActive(-1);
    setDismissed(false);
  };
  return (
    <div className="min-w-0 flex-1">
      <input
        required
        role="combobox"
        aria-label="Repository root"
        aria-autocomplete="list"
        aria-controls="repository-path-options"
        aria-expanded={visible}
        aria-activedescendant={
          visible && active >= 0
            ? `repository-path-option-${active}`
            : undefined
        }
        autoComplete="off"
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
          setSuggestions([]);
          setActive(-1);
          setDismissed(false);
        }}
        onFocus={() => {
          setFocused(true);
          setDismissed(false);
        }}
        onBlur={() => {
          setFocused(false);
          setActive(-1);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && visible) {
            event.preventDefault();
            event.stopPropagation();
            setDismissed(true);
            setActive(-1);
          }
          if (event.key === "ArrowDown" && visible) {
            event.preventDefault();
            setActive((index) => (index + 1) % suggestions.length);
          }
          if (event.key === "ArrowUp" && visible) {
            event.preventDefault();
            setActive((index) =>
              index <= 0 ? suggestions.length - 1 : index - 1,
            );
          }
          if (event.key === "Enter" && visible && active >= 0) {
            event.preventDefault();
            choose(suggestions[active]);
          }
        }}
        placeholder="~/code/project"
        className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
      />
      {visible && (
        <div
          id="repository-path-options"
          role="listbox"
          aria-label="Directory suggestions"
          className="mt-1 max-h-48 w-full overflow-y-auto rounded-md border border-border bg-popover p-1 shadow-lg"
        >
          {suggestions.map((path, index) => (
            <button
              key={path}
              id={`repository-path-option-${index}`}
              role="option"
              aria-selected={index === active}
              tabIndex={-1}
              type="button"
              className={`block w-full truncate rounded px-2 py-1.5 text-left text-sm hover:bg-accent ${index === active ? "bg-accent" : ""}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(path)}
            >
              {path}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
type ModelRow = AgentPhase | "retry";
const phaseLabels: Record<ModelRow, string> = {
  work: "Card runs",
  retry: "Card retries",
  conflict: "Conflict fixes",
  review: "Agent review",
  draft: "PR drafts",
};
const blankModel: AgentModel = { model: "", thinking: "" };
// Trimmed, with an all-blank retry rung dropped, so it matches what the server stores.
function normalizeModels(models: BoardAgentModels): BoardAgentModels {
  const { retry, ...phases } = models;
  const result: BoardAgentModels = { ...phases };
  for (const phase of agentPhases)
    result[phase] = { ...phases[phase], model: phases[phase].model.trim() };
  const rung = retry && { ...retry, model: retry.model.trim() };
  return rung && (rung.model || rung.thinking)
    ? { ...result, retry: rung }
    : result;
}
function AgentModelFields({
  scope,
  value,
  inherited,
  disabled,
  onSave,
}: {
  scope: string;
  value: BoardAgentModels;
  /** Set for a repository; also offers the retry rung of the model ladder. */
  inherited?: AgentModels;
  disabled: boolean;
  onSave: (next: BoardAgentModels) => void;
}) {
  const [draft, setDraft] = useState(value);
  const [models, setModels] = useState<string[]>([]);
  const [modelError, setModelError] = useState("");
  const loadModels = () => {
    void listModels().then((result) => {
      setModels(result.models);
      setModelError(result.error ?? "");
    });
  };
  const inheritedLabel = (text: string) =>
    inherited ? `Global: ${text || "Pi default"}` : "Pi default";
  const changed =
    JSON.stringify(normalizeModels(draft)) !==
    JSON.stringify(normalizeModels(value));
  const rows: ModelRow[] = inherited
    ? ["work", "retry", ...agentPhases.filter((phase) => phase !== "work")]
    : [...agentPhases];
  const field = (row: ModelRow) =>
    row === "retry" ? (draft.retry ?? blankModel) : draft[row];
  const placeholder = (row: ModelRow) =>
    row === "retry"
      ? "Off: retries use the Card runs model"
      : inheritedLabel(inherited?.[row].model ?? "");
  const inheritOption = (row: ModelRow) =>
    row === "retry"
      ? "Inherit (Card runs)"
      : inherited
        ? `Inherit (${inheritedLabel(inherited[row].thinking)})`
        : "Inherit (Pi default)";
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSave(normalizeModels(draft));
      }}
    >
      <datalist id={`${scope}-models`}>
        {models.map((model) => (
          <option key={model} value={model} />
        ))}
      </datalist>
      {rows.map((row) => (
        <div
          key={row}
          className="mt-3 grid grid-cols-[7rem_minmax(0,1fr)_auto] items-center gap-2 text-xs"
        >
          <span>{phaseLabels[row]}</span>
          <Input
            aria-label={`${phaseLabels[row]} model`}
            list={`${scope}-models`}
            value={field(row).model}
            onFocus={loadModels}
            onChange={(event) =>
              setDraft({
                ...draft,
                [row]: { ...field(row), model: event.target.value },
              })
            }
            disabled={disabled}
            placeholder={placeholder(row)}
            className="font-mono text-xs"
          />
          <Select
            className="w-auto"
            aria-label={`${phaseLabels[row]} thinking`}
            value={field(row).thinking}
            onChange={(event) =>
              setDraft({
                ...draft,
                [row]: {
                  ...field(row),
                  thinking: event.target.value as ThinkingLevel | "",
                },
              })
            }
            disabled={disabled}
          >
            <option value="">{inheritOption(row)}</option>
            {thinkingLevels.map((level) => (
              <option key={level} value={level}>
                {level}
              </option>
            ))}
          </Select>
        </div>
      ))}
      {modelError && (
        <p className="mt-2 text-xs text-muted-foreground">
          Model suggestions unavailable. {modelError}
        </p>
      )}
      <Button
        type="submit"
        variant="secondary"
        className="mt-3"
        disabled={disabled || !changed}
      >
        Save models
      </Button>
    </form>
  );
}
// The entry module renders App, so edits here hot-swap instead of reloading the page.
export function App() {
  const [initialRoute] = useState(() => parseRoute(location.pathname));
  const [boards, setBoards] = useState<Board[]>([]);
  /** True once `/api/boards` has answered (first load or a poll), so an empty `boards` means no repositories rather than still loading. */
  const [boardsLoaded, setBoardsLoaded] = useState(false);
  /** A board added from the setup screen, which stays up to offer it a first card. */
  const [setupBoard, setSetupBoard] = useState<Board | null>(null);
  const [boardId, setBoardId] = useState<string | null>(null);
  const [settings, setSettings] = useState<TopiarySettings | null>(null);
  const [nursery, setNursery] = useState<{
    runId?: string;
    timeLapse?: boolean;
  }>({ runId: initialRoute?.runId, timeLapse: initialRoute?.timeLapse });
  const [loopName, setLoopName] = useState(initialRoute?.loop);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>(
    () => initialRoute?.section ?? "general",
  );
  const [addingRepo, setAddingRepo] = useState(false);
  const [editingBoard, setEditingBoard] = useState<Board | null>(null);
  // Closing hides the dialog first and clears its state once the exit animation is done, so the
  // Edit form doesn't flip to the Add form while it fades out.
  const [repoDialogClosing, setRepoDialogClosing] = useState(false);
  const closeRepoDialog = () => {
    setRepoDialogClosing(true);
    setTimeout(() => {
      setAddingRepo(false);
      setEditingBoard(null);
      setRepoPath("");
      setRepoDialogClosing(false);
    }, 150);
  };
  const [repoPath, setRepoPath] = useState("");
  const [iconDraft, setIconDraft] = useState<RepoIcon>(repoIcons[0]);
  const [colorDraft, setColorDraft] = useState<RepoColor>("violet");
  const [repoRetry, setRepoRetry] = useState(0);
  const [repoCheck, setRepoCheck] = useState<{
    path: string;
    error?: string;
  } | null>(null);
  useEffect(() => {
    const settingUp = boardsLoaded && !boards.length;
    if ((!addingRepo && !editingBoard && !settingUp) || !repoPath.trim())
      return;
    let current = true;
    const timer = setTimeout(() => {
      // Older servers answer without `hasCommit`.
      void api<
        Pick<RepositoryRoot, "root"> &
          Partial<Pick<RepositoryRoot, "hasCommit">>
      >(`/repository-root?path=${encodeURIComponent(repoPath)}`)
        .then(({ root, hasCommit }) => {
          if (!current) return;
          // Card worktrees start from HEAD, so a repository needs its first commit before it gets a board.
          setRepoCheck(
            hasCommit === false
              ? {
                  path: repoPath,
                  error: `${root} has no commits yet, and cards run from the latest one. In a terminal inside that repository, make the first commit, for example with git commit --allow-empty -m "First commit", then check again.`,
                }
              : { path: repoPath },
          );
        })
        .catch((err) => {
          if (current) setRepoCheck({ path: repoPath, error: String(err) });
        });
    }, 150);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [
    repoPath,
    repoRetry,
    addingRepo,
    editingBoard,
    boardsLoaded,
    boards.length,
  ]);
  const [cards, setCards] = useState<Card[]>([]);
  /** The board whose cards `cards` holds; null until its first fetch lands, so an unloaded board is not shown as empty. */
  const [loadedBoard, setLoadedBoard] = useState<string | null>(null);
  // Today is the landing page until you pick a board; the last choice persists.
  const [view, setView] = useState<RouteView>(() => {
    if (initialRoute) return initialRoute.view;
    const saved =
      readTab("topiary-view") ?? localStorage.getItem("topiary-view");
    return saved === "board" ||
      saved === "pulls" ||
      saved === "visualizer" ||
      saved === "chat" ||
      saved === "sandbox" ||
      saved === "nursery" ||
      saved === "stats" ||
      saved === "logs" ||
      saved === "settings"
      ? saved
      : "today";
  });
  // Repos start collapsed except the open one; the user's toggles persist. Opening one closes the rest.
  const [repoOpen, setRepoOpen] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem("topiary-repo-open") ?? "{}");
    } catch {
      return {};
    }
  });
  const toggleRepoOpen = (id: string, open: boolean) =>
    setRepoOpen((previous) => {
      const next = open
        ? { ...previous, [id]: false }
        : {
            ...Object.fromEntries(boards.map((board) => [board.id, false])),
            [id]: true,
          };
      localStorage.setItem("topiary-repo-open", JSON.stringify(next));
      return next;
    });
  const [repoOrder, setRepoOrder] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem("topiary-repo-order") ?? "[]");
    } catch {
      return [];
    }
  });
  const [dragRepo, setDragRepo] = useState<string | null>(null);
  const [dropRepo, setDropRepo] = useState<string | null>(null);
  const sortedBoards = applyOrder(boards, repoOrder);
  const dropRepoBefore = (before: string | null) => {
    if (dragRepo && dragRepo !== before) {
      const next = moveId(sortedBoards, dragRepo, before);
      setRepoOrder(next);
      localStorage.setItem("topiary-repo-order", JSON.stringify(next));
    }
    setDragRepo(null);
    setDropRepo(null);
  };
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    Math.min(
      480,
      Math.max(
        180,
        Number(localStorage.getItem("topiary-sidebar-width")) || 228,
      ),
    ),
  );
  const [sidebarHidden, setSidebarHidden] = useState(
    () => localStorage.getItem("topiary-sidebar-hidden") === "true",
  );
  const toggleSidebar = () => {
    const next = !sidebarHidden;
    setSidebarHidden(next);
    localStorage.setItem("topiary-sidebar-hidden", String(next));
  };
  const startSidebarResize = (event: React.PointerEvent) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = sidebarWidth;
    let width = startWidth;
    const move = (e: PointerEvent) => {
      width = Math.min(480, Math.max(180, startWidth + e.clientX - startX));
      setSidebarWidth(width);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      localStorage.setItem("topiary-sidebar-width", String(width));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const [allCards, setAllCards] = useState<Card[]>([]);
  const [since] = useState(
    () =>
      localStorage.getItem("topiary-last-visit") ??
      new Date(Date.now() - 86_400_000).toISOString(),
  );
  useEffect(() => {
    try {
      localStorage.setItem("topiary-last-visit", new Date().toISOString());
    } catch {
      // Without storage, "since your last visit" falls back to the last 24 hours.
    }
  }, []);
  // A snapshot of Review card IDs, walked one at a time from Today.
  const [reviewQueue, setReviewQueue] = useState<string[] | null>(null);
  const [query, setQuery] = useState("");
  const [cardSort, setCardSort] = useState<CardSort>(() => {
    try {
      const saved = localStorage.getItem("topiary-card-sort");
      return isCardSort(saved) ? saved : "priority";
    } catch {
      return "priority";
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem("topiary-card-sort", cardSort);
    } catch {
      // Private or full storage must not break the board.
    }
  }, [cardSort]);
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => setQuery(""), [boardId]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "/" ||
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      )
        return;
      const target = event.target as HTMLElement | null;
      if (
        target?.closest(
          "input, textarea, select, [contenteditable=''], [contenteditable='true'], [role='dialog']",
        )
      )
        return;
      if (!searchRef.current) return;
      event.preventDefault();
      searchRef.current.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  const [showShortcuts, setShowShortcuts] = useState(false);
  // The palette opens over anything, inputs and dialogs included. It remembers the card tile that had focus so
  // Move to Ready and Start act on it.
  const [palette, setPalette] = useState<{ open: boolean; cardId?: string }>({
    open: false,
  });
  // The Windows desktop app has no menu bar, so the page takes Ctrl+, for Settings the way the macOS menu does.
  useEffect(() => {
    if (document.documentElement.dataset.desktop !== "windows") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "," ||
        !event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        location.pathname.startsWith("/settings")
      )
        return;
      event.preventDefault();
      history.pushState(null, "", "/settings/general");
      dispatchEvent(new PopStateEvent("popstate"));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key.toLowerCase() !== "k" ||
        !(event.metaKey || event.ctrlKey) ||
        event.altKey ||
        event.shiftKey
      )
        return;
      event.preventDefault();
      const tile = (
        document.activeElement as HTMLElement | null
      )?.closest<HTMLElement>("[data-card-id]");
      setPalette((current) => ({
        open: !current.open,
        cardId: tile?.dataset.cardId,
      }));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  const shortcutState = useRef({
    canCreate: false,
    open: (_view: RouteView) => {},
    create: () => {},
  });
  const [leaderPending, setLeaderPending] = useState(false);
  useEffect(() => {
    let pendingG = 0;
    let leaderTimer: ReturnType<typeof setTimeout> | undefined;
    const setPendingG = (on: boolean) => {
      clearTimeout(leaderTimer);
      pendingG = on ? Date.now() : 0;
      setLeaderPending(on);
      if (on) leaderTimer = setTimeout(() => setPendingG(false), 1200);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      )
        return;
      const target = event.target as HTMLElement | null;
      if (
        target?.closest(
          "input, textarea, select, [contenteditable=''], [contenteditable='true']",
        )
      )
        return;
      const key = event.key;
      if (key === "?") {
        event.preventDefault();
        setShowShortcuts((open) => !open);
        return;
      }
      if (target?.closest("[role='dialog']")) return;
      const state = shortcutState.current;
      if (pendingG && Date.now() - pendingG < 1200) {
        setPendingG(false);
        const views = {
          t: "today",
          n: "nursery",
          b: "board",
          p: "pulls",
          s: "stats",
          l: "logs",
        } as const;
        if (key in views) {
          event.preventDefault();
          state.open(views[key as keyof typeof views]);
          return;
        }
      }
      setPendingG(false);
      if (key === "g") {
        setPendingG(true);
      } else if (key === "n") {
        if (!state.canCreate) return;
        event.preventDefault();
        state.create();
      } else if ("jkhl".includes(key) && key.length === 1) {
        const tiles = Array.from(
          document.querySelectorAll<HTMLElement>("[data-card-tile]"),
        );
        if (!tiles.length) return;
        event.preventDefault();
        const current = tiles.indexOf(document.activeElement as HTMLElement);
        if (key === "j" || key === "k") {
          const step = key === "j" ? 1 : -1;
          const next =
            current < 0
              ? step > 0
                ? 0
                : tiles.length - 1
              : Math.min(tiles.length - 1, Math.max(0, current + step));
          tiles[next].focus();
          return;
        }
        const lanes: HTMLElement[][] = [];
        for (const tile of tiles) {
          const last = lanes[lanes.length - 1];
          if (last && last[0].dataset.cardTile === tile.dataset.cardTile)
            last.push(tile);
          else lanes.push([tile]);
        }
        if (current < 0) {
          tiles[0].focus();
          return;
        }
        const lane = lanes.findIndex((group) => group.includes(tiles[current]));
        const row = lanes[lane].indexOf(tiles[current]);
        const nextLane = lanes[lane + (key === "l" ? 1 : -1)];
        if (nextLane) nextLane[Math.min(row, nextLane.length - 1)].focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      clearTimeout(leaderTimer);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);
  const [selected, setSelected] = useState<string | null>(null);
  // The card this tab had open before a reload; reopened once the first poll finds it.
  const restoreCard = useRef(
    initialRoute ? initialRoute.cardId : readTab("topiary-card"),
  );
  const routeReady = useRef(false);
  const firstSync = useRef(true);
  const previousView = useRef<RouteView>(view);
  const [routeTick, setRouteTick] = useState(0);
  useEffect(() => {
    if (selected === null && restoreCard.current) return;
    writeTab("topiary-card", selected);
  }, [selected]);
  const reopenCard = (scope: Card[]) => {
    const id = restoreCard.current;
    if (!id) return;
    restoreCard.current = null;
    if (scope.some((item) => item.id === id)) setSelected(id);
    else writeTab("topiary-card", null);
  };
  const [remoteUrlDraft, setRemoteUrlDraft] = useState("");
  const [budgetDraft, setBudgetDraft] = useState("");
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Card | null>(null);
  const [error, setError] = useState("");
  const [mergeConflicts, setMergeConflicts] = useState<MergeConflict[]>([]);
  const [approveAllReport, setApproveAllReport] =
    useState<ApproveAllResult | null>(null);
  const [busy, setBusy] = useState(false);
  // The card being dragged and the lanes it may drop on; see dropTargets.
  const [dragging, setDragging] = useState<{
    card: Card;
    targets: Status[];
    // Triage cards that come along if the card is dropped on Ready.
    along: Card[];
  } | null>(null);
  // What the last drop moved, shown until dismissed or replaced.
  const [moveNotice, setMoveNotice] = useState("");
  const [dropLane, setDropLane] = useState<Status | null>(null);
  // The lane being multi-selected, and the cards ticked in it.
  const [selectingLane, setSelectingLane] = useState<Lane["id"] | null>(null);
  const [laneSelection, setLaneSelection] = useState<Set<string>>(new Set());
  const [bulkTarget, setBulkTarget] = useState<Status | "">("");
  const stopSelecting = () => {
    setSelectingLane(null);
    setLaneSelection(new Set());
    setBulkTarget("");
  };
  useEffect(stopSelecting, [boardId]);
  const [manualCollapse, setManualCollapse] = useState<
    Record<string, Partial<Record<Lane["id"], boolean>>>
  >({});
  useEffect(() => {
    void api<Board[]>("/boards")
      .then((items) => {
        setBoards(items);
        setBoardsLoaded(true);
        setBoardId(
          items.find((item) => item.id === initialRoute?.boardId)?.id ??
            items.find((item) => item.id === readTab("topiary-board"))?.id ??
            items.find(
              (item) => item.id === localStorage.getItem("topiary-board"),
            )?.id ??
            items[0]?.id ??
            null,
        );
        routeReady.current = true;
        setRouteTick((n) => n + 1);
      })
      .catch((err) => setError(String(err)));
    void api<TopiarySettings>("/settings")
      .then((next) => {
        applyTheme(next.theme);
        cacheTheme(next.theme);
        applyDensity(next.density);
        setSettings(next);
      })
      .catch((err) => setError(String(err)));
  }, []);
  // A new tab opens what you last looked at, so the tab you return to re-records its view and repo.
  useEffect(() => {
    const remember = () => {
      if (document.visibilityState !== "visible") return;
      try {
        localStorage.setItem("topiary-view", view);
        if (boardId) localStorage.setItem("topiary-board", boardId);
      } catch {
        // Without storage, a new tab opens Today and the first repo.
      }
    };
    remember();
    window.addEventListener("focus", remember);
    document.addEventListener("visibilitychange", remember);
    return () => {
      window.removeEventListener("focus", remember);
      document.removeEventListener("visibilitychange", remember);
    };
  }, [view, boardId]);
  useEffect(() => {
    writeTab("topiary-view", view);
    if (boardId) writeTab("topiary-board", boardId);
  }, [view, boardId]);
  // Keep the URL in step with the screen so the browser's back/forward buttons walk between screens.
  useEffect(() => {
    if (!routeReady.current) return;
    if (selected === null && restoreCard.current) return;
    const path = formatRoute({
      view,
      boardId,
      cardId: selected,
      section: settingsSection,
      ...nursery,
      loop: loopName,
    });
    if (path === location.pathname) {
      // Already canonical, so the next change is a real navigation and gets its own history entry.
      firstSync.current = false;
      return;
    }
    // The first sync only canonicalises the landing URL, so back doesn't return to it.
    // Switching categories inside Settings replaces the entry, so back leaves Settings in one step.
    if (
      firstSync.current ||
      (view === "nursery" && previousView.current === "nursery") ||
      (view === "settings" && previousView.current === "settings")
    )
      history.replaceState(null, "", path);
    else history.pushState(null, "", path);
    firstSync.current = false;
  }, [view, boardId, selected, routeTick, settingsSection, nursery, loopName]);
  useEffect(() => {
    previousView.current = view;
  }, [view]);
  useEffect(() => {
    const onPopState = () => {
      const route = parseRoute(location.pathname);
      if (!route) return;
      setView(route.view);
      setNursery({ runId: route.runId, timeLapse: route.timeLapse });
      setLoopName(route.loop);
      if (route.section) setSettingsSection(route.section);
      if (route.boardId && route.boardId !== boardId) {
        if (!boards.some((item) => item.id === route.boardId)) return;
        setBoardId(route.boardId);
        setCards([]);
        setMergeConflicts([]);
        setSelected(null);
        restoreCard.current = route.cardId;
      } else {
        restoreCard.current = null;
        setSelected(route.cardId);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [boardId, boards]);
  const [refreshKey, setRefreshKey] = useState(0);
  const refresh = () => setRefreshKey((value) => value + 1);
  const openBoard = (id: string) => {
    setView("board");
    localStorage.setItem("topiary-view", "board");
    restoreCard.current = null;
    if (boardId === id) return;
    setBoardId(id);
    localStorage.setItem("topiary-board", id);
    setSelected(null);
    setCards([]);
    setMergeConflicts([]);
  };
  shortcutState.current = {
    canCreate: !!boardId && view === "board",
    open: (next) => {
      if (next === "today") openToday();
      else if (next === "nursery" || next === "stats" || next === "logs")
        openPage(next);
      else if (boardId && next === "pulls") openPulls(boardId);
      else if (boardId) openBoard(boardId);
    },
    create: () => setCreating(true),
  };
  const [pullHighlight, setPullHighlight] = useState<number | null>(null);
  const openPulls = (id: string, highlight: number | null = null) => {
    setPullHighlight(highlight);
    openBoard(id);
    setView("pulls");
    localStorage.setItem("topiary-view", "pulls");
  };
  const openVisualizer = (id: string) => {
    openBoard(id);
    setView("visualizer");
    localStorage.setItem("topiary-view", "visualizer");
  };
  const openChat = (id: string) => {
    openBoard(id);
    setView("chat");
    localStorage.setItem("topiary-view", "chat");
  };
  const openSandbox = (id: string) => {
    openBoard(id);
    setView("sandbox");
    localStorage.setItem("topiary-view", "sandbox");
    // Opens on the list, not the entry the URL may still name.
    if (location.hash) {
      const path = formatRoute({
        view: "sandbox",
        boardId: id,
        cardId: null,
      });
      history.pushState(null, "", path);
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    }
  };
  /** Whether the sidebar shows a repository's pages: as last toggled, else when one of them is on screen. */
  const sidebarOpen = (id: string) =>
    repoOpen[id] ??
    (id === boardId &&
      ["board", "pulls", "visualizer", "chat", "sandbox"].includes(view));
  const sandboxNames = useSandboxNames(
    boards.map((board) => board.id).filter(sidebarOpen),
  );
  const openPage = (page: "nursery" | "stats" | "logs" | "settings") => {
    setView(page);
    setNursery({});
    localStorage.setItem("topiary-view", page);
    restoreCard.current = null;
    setSelected(null);
  };
  const openToday = () => {
    setView("today");
    localStorage.setItem("topiary-view", "today");
    restoreCard.current = null;
    setSelected(null);
  };
  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        // Any board list that arrives settles whether setup shows, even after the first load failed.
        const listBoards = async () => {
          const nextBoards = await api<Board[]>("/boards");
          if (current) {
            setBoards(unlessSame(nextBoards));
            setBoardsLoaded(true);
          }
          return nextBoards;
        };
        if (view === "today") {
          const nextBoards = await listBoards();
          const [next, ...conflicts] = await Promise.all([
            api<Card[]>("/cards"),
            ...nextBoards.map((item) =>
              api<MergeConflict[]>(`/boards/${item.id}/conflicts`),
            ),
          ]);
          if (!current) return;
          setAllCards(unlessSame(next as Card[]));
          setMergeConflicts(
            unlessSame((conflicts as MergeConflict[][]).flat()),
          );
          reopenCard(next as Card[]);
          return;
        }
        if (!boardId || view === "nursery" || view === "loop") {
          await listBoards();
          return;
        }
        const [next, conflicts, nextBoards] = await Promise.all([
          api<Card[]>(`/boards/${boardId}/cards`),
          api<MergeConflict[]>(`/boards/${boardId}/conflicts`),
          api<Board[]>("/boards"),
        ]);
        if (!current) return;
        setCards(unlessSame(next));
        setLoadedBoard(boardId);
        setMergeConflicts(unlessSame(conflicts));
        setBoards(unlessSame(nextBoards));
        setBoardsLoaded(true);
        reopenCard(next);
      } catch (err) {
        if (current) setError(String(err));
      } finally {
        if (current) timer = setTimeout(() => void poll(), 2000);
      }
    };
    void poll();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [view, boardId, refreshKey]);
  // Opening the Kanban view marks the board's new cards seen and highlights just those cards for this visit. Only
  // cards this screen has loaded are acknowledged, so a card that appears later stays new until a later pass. The
  // request belongs to the visit (view + board), not to the count that triggered it: a poll that already reads zero
  // must not drop the answer. A failed request retries, and keeps failing visibly.
  const [newCardIds, setNewCardIds] = useState<Set<string>>(new Set());
  const [ackRetry, setAckRetry] = useState(0);
  const boardHasNew =
    (boards.find((item) => item.id === boardId)?.newCards ?? 0) > 0;
  const boardLoaded = loadedBoard === boardId;
  // Fade the visible page in whenever the page identity changes: the view, plus the repository for
  // repository-scoped views. Polling, card interactions and re-selecting the current page leave the
  // identity alone. The first repository resolving (null -> id) is not a navigation.
  //
  // The page itself is never animated. A background-coloured veil over the content area fades from
  // 12% to nothing, which looks like the page going from 88% to full opacity. Animating the page's
  // <main> gives all of it its own compositor layer, and the operator saw that fade reveal from a
  // corner (suspected tile-by-tile layer painting in the webview; not reproduced in Chromium).
  const pageKey = `${view}:${view === "loop" ? loopName : view === "settings" || view === "today" || view === "nursery" || view === "stats" || view === "logs" ? "" : (boardId ?? "")}`;
  const shownPageKey = useRef<string | null>(null);
  const pageFadeVeil = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = shownPageKey.current;
    shownPageKey.current = pageKey;
    if (previous === null || previous === pageKey) return;
    if (previous.split(":")[0] === view && previous.endsWith(":")) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const page = Array.from(
      document.querySelectorAll<HTMLElement>("main.page-fade"),
    ).find((el) => !el.hidden);
    const veil = pageFadeVeil.current;
    if (!page || !veil) return;
    const { left, top } = page.getBoundingClientRect();
    veil.style.left = `${Math.max(0, left)}px`;
    veil.style.top = `${Math.max(0, top)}px`;
    veil.animate([{ opacity: 0.12 }, { opacity: 0 }], {
      duration: 120,
      easing: "ease-out",
    });
  }, [pageKey, view]);
  const visit = view === "board" && boardId ? boardId : null;
  const visitRef = useRef<string | null>(null);
  const loadedCards = useRef<Card[]>([]);
  const selectedRef = useRef<string | null>(null);
  const ackInFlight = useRef(false);
  const ackFailures = useRef(0);
  loadedCards.current = cards;
  selectedRef.current = selected;
  useEffect(() => {
    visitRef.current = visit;
    ackFailures.current = 0;
    setNewCardIds(new Set());
  }, [visit]);
  // Opening a card by any route (a tile, a deep link, a reload) ends its highlight.
  useEffect(() => {
    if (selected)
      setNewCardIds((previous) => {
        if (!previous.has(selected)) return previous;
        const next = new Set(previous);
        next.delete(selected);
        return next;
      });
  }, [selected]);
  useEffect(() => {
    if (!visit || !boardLoaded || !boardHasNew || ackInFlight.current) return;
    ackInFlight.current = true;
    const target = visit;
    api<CardsSeen>(`/boards/${target}/cards-seen`, {
      method: "POST",
      body: JSON.stringify({ cardIds: loadedCards.current.map((c) => c.id) }),
    })
      .then(
        ({ cardIds }) => {
          if (visitRef.current !== target) return;
          ackFailures.current = 0;
          setBoards((previous) =>
            previous.map((item) =>
              item.id === target ? { ...item, newCards: 0 } : item,
            ),
          );
          const fresh = cardIds.filter((id) => id !== selectedRef.current);
          if (fresh.length)
            setNewCardIds((previous) => new Set([...previous, ...fresh]));
        },
        (failure) => {
          if (visitRef.current !== target) return;
          ackFailures.current += 1;
          if (ackFailures.current >= 3)
            setError(`Could not mark new cards as seen: ${String(failure)}`);
          setTimeout(() => {
            if (visitRef.current === target) setAckRetry((n) => n + 1);
          }, 2000);
        },
      )
      .finally(() => {
        ackInFlight.current = false;
        // A visit that began while this request ran never got its own pass.
        if (visitRef.current !== target) setAckRetry((n) => n + 1);
      });
  }, [visit, boardLoaded, boardHasNew, ackRetry]);
  // An error belongs to the board it happened on, so switching board or view dismisses it.
  useEffect(() => setError(""), [view, boardId]);
  const currentBoard = boards.find((item) => item.id === boardId);
  // A board-level action, so it counts every agent-approved card, not only those a search shows.
  const approvedOnBoard = cards.filter(
    (card) => card.repo === currentBoard?.repo && agentApproved(card),
  );
  function editBoard(item: Board) {
    setError("");
    setRepoPath(item.repo);
    setIconDraft(item.icon);
    setColorDraft(item.color);
    setRemoteUrlDraft(item.remoteUrl ?? "");
    setEditingBoard(item);
  }
  const scopeCards = view === "today" ? allCards : cards;
  const card = scopeCards.find((item) => item.id === selected);
  // Today opens cards from any repository, so details use the card's own board.
  const detailBoardId =
    view === "today"
      ? boards.find((item) => item.repo === card?.repo)?.id
      : boardId;
  const nextInQueue = (queue: string[], after: string | null) =>
    queue
      .slice(after === null ? 0 : queue.indexOf(after) + 1)
      .find(
        (id) => allCards.find((item) => item.id === id)?.status === "review",
      ) ?? null;
  const advanceQueue = () => {
    if (!reviewQueue) return;
    const next = nextInQueue(reviewQueue, selected);
    if (!next) setReviewQueue(null);
    setSelected(next);
  };
  // A queued card that leaves Review (approved, or moved to Ready) hands over to the next one.
  useEffect(() => {
    if (reviewQueue && card && card.status !== "review") advanceQueue();
  }, [reviewQueue, card?.id, card?.status]);
  // An open card that reaches a terminal state (done, archived) while you watch closes its
  // window. Opening an already-finished card keeps it open: only a change of status closes it.
  const watchedStatus = useRef<{ id: string; status: string } | null>(null);
  useEffect(() => {
    const previous = watchedStatus.current;
    watchedStatus.current = card ? { id: card.id, status: card.status } : null;
    // A review queue hands over to its next card instead (see advanceQueue above).
    if (
      card &&
      !reviewQueue &&
      previous?.id === card.id &&
      previous.status !== card.status &&
      (card.status === "done" || card.status === "archived")
    )
      setSelected(null);
  }, [card?.id, card?.status]);
  // Auto pickup is configured per repository in its edit dialog. Read the
  // polled board so start counts and pauses stay current while it is open.
  const pickupBoard = editingBoard
    ? (boards.find((item) => item.id === editingBoard.id) ?? editingBoard)
    : null;
  const savedBudget = pickupBoard?.pickupCostBudget ?? null;
  useEffect(() => {
    setBudgetDraft(savedBudget === null ? "" : String(savedBudget));
  }, [pickupBoard?.id, savedBudget]);
  const updateBoard = (updated: Board) => {
    setBoards((previous) =>
      previous.map((item) => (item.id === updated.id ? updated : item)),
    );
    setEditingBoard((editing) =>
      editing?.id === updated.id ? updated : editing,
    );
  };
  const saveSettings = (patch: Partial<TopiarySettings>) => {
    if (!settings) return;
    const previous = settings;
    setSettings({ ...settings, ...patch });
    if (patch.theme) applyTheme(patch.theme);
    if (patch.density) applyDensity(patch.density);
    void action(async () => {
      try {
        const saved = await api<TopiarySettings>("/settings", {
          method: "PATCH",
          body: JSON.stringify(patch),
        });
        setSettings(saved);
        applyTheme(saved.theme);
        cacheTheme(saved.theme);
        applyDensity(saved.density);
      } catch (error) {
        setSettings(previous);
        applyTheme(previous.theme);
        applyDensity(previous.density);
        throw error;
      }
    });
  };
  const action = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await fn();
      refresh();
      return true;
    } catch (err) {
      const conflict =
        err instanceof Error && "conflict" in err
          ? (err.conflict as MergeConflict | undefined)
          : undefined;
      if (conflict)
        setMergeConflicts((previous) => [
          ...previous.filter((item) => item.cardId !== conflict.cardId),
          conflict,
        ]);
      else setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };
  // Approve all: merges the agent-approved cards you confirmed, oldest first, and stops at the first that cannot merge.
  const approveAgentApproved = async (target: Board, cards: Card[]) => {
    const approved = approveAllOrder(cards);
    const count = `${approved.length} agent-approved card${approved.length === 1 ? "" : "s"}`;
    if (
      !(await confirmAction(
        `Merge ${count} into local main, oldest first: ${approved.map((card) => `"${card.title}"`).join(", ")}? Topiary stops at the first card that conflicts, fails or changed since the agent reviewed it, and leaves it and the rest in Review.`,
        {
          title: `Approve ${count}?`,
          confirmLabel: `Approve ${approved.length}`,
        },
      ))
    )
      return;
    setBusy(true);
    setError("");
    try {
      // Each card goes through the single-card Approve; the server checks it is still the work the agent approved.
      const result = await approveInOrder(approved, async (card) => {
        try {
          await api<Card>(`/boards/${target.id}/cards/${card.id}/approve`, {
            method: "POST",
            body: JSON.stringify({ agentApproved: true }),
          });
        } catch (err) {
          const conflict = (err as { conflict?: MergeConflict }).conflict;
          if (!conflict) throw err;
          setMergeConflicts((previous) => [
            ...previous.filter((item) => item.cardId !== conflict.cardId),
            conflict,
          ]);
          throw new Error(
            `${(err as Error).message}: ${conflict.files.join(", ")}`,
          );
        }
      });
      setApproveAllReport(result);
    } finally {
      setBusy(false);
      refresh();
    }
  };
  const resetPickupLimit = async (target: Board) => {
    if (!target.autoPickupEnabled) return;
    if (
      !(await confirmAction(
        `Reset the ${target.pickupDailyLimit}-start rolling limit for ${target.repo}? This may start Ready cards immediately and spend model tokens. Earlier runs stay in history.`,
      ))
    )
      return;
    void action(async () => {
      const updated = await api<Board>(
        `/boards/${target.id}/auto-pickup/reset-limit`,
        { method: "POST" },
      );
      updateBoard(updated);
    });
  };
  // The budget is optional (blank means off). Raising or clearing a reached budget can start runs at once.
  const saveCostBudget = async (event: FormEvent, target: Board) => {
    event.preventDefault();
    const text = budgetDraft.trim().replace(/^\$/, "");
    const budget = text ? Number(text) : null;
    if (
      budget !== null &&
      (!Number.isFinite(budget) || budget < 0.01 || budget > 10000)
    ) {
      setError(
        "Daily cost budget must be blank (off) or between $0.01 and $10,000",
      );
      return;
    }
    if (
      target.autoPickupEnabled &&
      target.autoPickupBudgetReached &&
      (budget === null || budget > (target.cost24h ?? 0)) &&
      !(await confirmAction(
        `${budget === null ? "Turn off" : "Raise"} the daily cost budget for ${target.repo}? Ready cards may start immediately and spend model tokens.`,
      ))
    )
      return;
    void action(async () => {
      const updated = await api<Board>(`/boards/${target.id}/settings`, {
        method: "PATCH",
        body: JSON.stringify({ pickupCostBudget: budget }),
      });
      updateBoard(updated);
    });
  };
  const removeBoard = async (item: Board) => {
    if (
      !(await confirmAction(
        `Remove the board for ${item.repo}? Cards and worktrees remain on disk. Add this repository again to restore the board.`,
      ))
    )
      return;
    void action(async () => {
      await api(`/boards/${item.id}`, { method: "DELETE" });
      const remaining = boards.filter((board) => board.id !== item.id);
      setBoards(remaining);
      if (setupBoard?.id === item.id) setSetupBoard(null);
      if (boardId === item.id) {
        const next = remaining[0]?.id ?? null;
        setBoardId(next);
        if (next) localStorage.setItem("topiary-board", next);
        else localStorage.removeItem("topiary-board");
        setSelected(null);
        setCards([]);
        setMergeConflicts([]);
      }
      setEditingBoard(null);
      setRepoPath("");
    });
  };
  // The Add repository dialog and the setup screen share this form; `saved` says where the new board opens.
  const repositoryForm = (label: string, saved: (item: Board) => void) => (
    <>
      {repoCheck?.path === repoPath && repoCheck.error && (
        <div className="mt-3 flex items-start gap-3">
          <p role="alert" className="text-sm text-destructive">
            {repoCheck.error}
          </p>
          {/* After a fix outside Topiary (a first commit, a created folder), the same path can pass. */}
          <Button
            type="button"
            variant="text"
            className="shrink-0"
            onClick={() => setRepoRetry((n) => n + 1)}
          >
            Check again
          </Button>
        </div>
      )}
      <form
        className="mt-5 flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void action(async () => {
            let item = await api<Board>(
              editingBoard ? `/boards/${editingBoard.id}` : "/boards",
              {
                method: editingBoard ? "PATCH" : "POST",
                body: JSON.stringify({ repo: repoPath }),
              },
            );
            if (
              editingBoard &&
              (iconDraft !== editingBoard.icon ||
                colorDraft !== editingBoard.color)
            ) {
              item = await api<Board>(`/boards/${item.id}/settings`, {
                method: "PATCH",
                body: JSON.stringify({
                  icon: iconDraft,
                  color: colorDraft,
                }),
              });
            }
            setBoards((previous) =>
              [...previous.filter((board) => board.id !== item.id), item].sort(
                (a, b) => a.repo.localeCompare(b.repo),
              ),
            );
            saved(item);
          });
        }}
      >
        <RepositoryPathInput value={repoPath} onChange={setRepoPath} />
        <Button
          variant="main"
          disabled={busy || repoCheck?.path !== repoPath || !!repoCheck.error}
          type="submit"
        >
          {label}
        </Button>
      </form>
    </>
  );
  // The board added from setup keeps offering its first card on its own Kanban page until the card or a skip. A board
  // that has since gone (removed here or elsewhere) offers nothing.
  const sampleBoard =
    setupBoard && boards.some((item) => item.id === setupBoard.id)
      ? setupBoard
      : null;
  // With no boards, setup stands in for Today and the empty board.
  const setup =
    boardsLoaded &&
    (!boards.length
      ? view === "today" || view === "board"
      : view === "board" && !!sampleBoard && boardId === sampleBoard.id);
  const needsYouCount = boards.reduce(
    (sum, item) =>
      sum +
      needsYouStatuses.reduce(
        (count, status) => count + (item.cardCounts?.[status] ?? 0),
        0,
      ),
    0,
  );
  const visibleCards = filterCards(cards, query);
  const splitReview = currentBoard?.integration === "github-pr";
  // Bulk selection only covers cards the search leaves visible. Polling can
  // move cards out of the lane; only act on cards still there.
  const selectedCards = selectingLane
    ? visibleCards.filter(
        (item) =>
          laneOf(item, splitReview) === selectingLane &&
          laneSelection.has(item.id),
      )
    : [];
  const bulkTargets = sharedDropTargets(selectedCards);
  const toggleLaneSelection = (id: string) =>
    setLaneSelection((previous) => {
      const next = new Set(previous);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  // Flags Triage cards that may churn before they move to Ready; Edit opens the first flagged one instead, and Turn into
  // a plan rewrites the wide ones as planning cards before the move.
  const readyAfterCheck = async (moving: Card[]) => {
    const check = await checkBeforeReady(moving);
    if (check.choice === "edit") setEditing(check.card);
    if (check.choice === "plan")
      return (
        !!boardId && (await action(() => turnIntoPlans(boardId, check.cards)))
      );
    return check.choice === "ready";
  };
  const moveSelected = async () => {
    if (
      !boardId ||
      selectedCards.length === 0 ||
      !bulkTargets.includes(bulkTarget as Status)
    )
      return;
    const to = bulkTarget as Status;
    const path = `/boards/${boardId}/cards`;
    const ids = selectedCards.map((item) => item.id);
    if (to === "ready" && !(await readyAfterCheck(selectedCards))) return;
    if (
      to === "running" &&
      settings?.confirmRunStart &&
      !(await confirmRun(
        `Start Pi on ${ids.length} ${ids.length === 1 ? "card" : "cards"}? These runs may use paid model tokens.`,
        ids.length === 1 ? "Start run" : "Start runs",
      ))
    )
      return;
    void action(async () => {
      if (to === "archived" || selectedCards[0].status === "archived")
        await api(`${path}/${to === "archived" ? "archive" : "unarchive"}`, {
          method: "POST",
          body: JSON.stringify({ cardIds: ids }),
        });
      else
        for (const id of ids)
          await api(`${path}/${id}/${to === "running" ? "start" : "status"}`, {
            method: "POST",
            ...(to === "running"
              ? {}
              : { body: JSON.stringify({ status: to }) }),
          });
      stopSelecting();
    });
  };
  // Each drop calls the same endpoint as the matching button in the card's details.
  const moveCard = async (
    card: Card,
    to: Status,
    along: Card[] = [],
    board = boardId,
  ) => {
    if (!board || !dropTargets(card).includes(to)) return;
    const path = `/boards/${board}/cards`;
    if (to === "ready" && !(await readyAfterCheck([card, ...along]))) return;
    if (to === "ready" && along.length > 0) {
      const total = along.length + 1;
      if (
        boards.find((item) => item.id === board)?.autoPickupEnabled &&
        settings?.confirmRunStart &&
        !(await confirmRun(
          `Move ${total} cards to Ready ("${card.title}" and the ${along.length} ${along.length === 1 ? "card" : "cards"} it waits on)? Auto pickup is on, so they may start and use paid model tokens. Cards that wait on others start after them.`,
          "Move to Ready",
        ))
      )
        return;
      void action(async () => {
        const moved = await api<Card[]>(`${path}/${card.id}/status`, {
          method: "POST",
          body: JSON.stringify({ status: "ready", withDependencies: true }),
        });
        const extra = moved.length - 1;
        setMoveNotice(
          extra > 0
            ? `Moved ${moved.length} cards to Ready: ${card.title} and the ${extra} ${extra === 1 ? "card" : "cards"} it waits on`
            : `Moved ${card.title} to Ready`,
        );
      });
      return;
    }
    if (to === "running") {
      if (
        settings?.confirmRunStart &&
        !(await confirmRun(
          `Start Pi on "${card.title}"? This run may use paid model tokens.`,
        ))
      )
        return;
      void action(() => api(`${path}/${card.id}/start`, { method: "POST" }));
    } else if (to === "archived" || card.status === "archived")
      void action(() =>
        api(`${path}/${to === "archived" ? "archive" : "unarchive"}`, {
          method: "POST",
          body: JSON.stringify({ cardIds: [card.id] }),
        }),
      );
    else
      void action(() =>
        api(`${path}/${card.id}/status`, {
          method: "POST",
          body: JSON.stringify({ status: to }),
        }),
      );
  };
  useEffect(() => setMoveNotice(""), [boardId]);
  const endDrag = () => {
    setDragging(null);
    setDropLane(null);
  };
  const toggleLane = (lane: Lane["id"], collapsed: boolean) => {
    if (!boardId) return;
    setManualCollapse((previous) => ({
      ...previous,
      [boardId]: { ...previous[boardId], [lane]: !collapsed },
    }));
  };
  // Commands for the palette. Card actions use the same moves as dragging, on the focused or open card when
  // there is one, otherwise through a list of the cards that can make that move.
  const paletteGroups = ((): PaletteGroup[] => {
    if (!palette.open) return [];
    const ownBoard = (item: Card) =>
      view === "today"
        ? boards.find((board) => board.repo === item.repo)?.id
        : boardId;
    const target =
      scopeCards.find((item) => item.id === palette.cardId) ?? card;
    const lane = (item: Card) =>
      columns.find((column) => column.status === item.status)?.label ?? "";
    const cardMove = (
      id: string,
      label: string,
      icon: LucideIcon,
      to: Status,
      placeholder: string,
    ): PaletteItem[] => {
      const run = (item: Card) =>
        void moveCard(
          item,
          to,
          to === "ready" ? readyCompanions(item, scopeCards) : [],
          ownBoard(item),
        );
      if (target && dropTargets(target).includes(to))
        return [
          { id, label, icon, detail: target.title, run: () => run(target) },
        ];
      const eligible = scopeCards.filter((item) =>
        dropTargets(item).includes(to),
      );
      if (!eligible.length) return [];
      return [
        {
          id,
          label: `${label}…`,
          icon,
          page: {
            placeholder,
            items: eligible.map((item) => ({
              id: `${id}-${item.id}`,
              label: item.title,
              detail: lane(item),
              keywords: item.id,
              run: () => run(item),
            })),
          },
        },
      ];
    };
    const goTo: PaletteItem[] = [
      {
        id: "go-today",
        label: "Go to Today",
        icon: Sun,
        keys: ["g", "t"],
        run: openToday,
      },
      {
        id: "go-nursery",
        label: "Go to Nursery",
        icon: Sprout,
        keys: ["g", "n"],
        run: () => openPage("nursery"),
      },
      ...(boardId
        ? [
            {
              id: "go-board",
              label: "Go to Board",
              icon: Kanban,
              keys: ["g", "b"],
              run: () => openBoard(boardId),
            },
          ]
        : []),
      ...(boardId && currentBoard && supportsPullRequests(currentBoard)
        ? [
            {
              id: "go-pulls",
              label: "Go to Pull requests",
              icon: GitPullRequest,
              keys: ["g", "p"],
              run: () => openPulls(boardId),
            },
          ]
        : []),
      {
        id: "go-stats",
        label: "Go to Statistics",
        icon: BarChart3,
        keys: ["g", "s"],
        run: () => openPage("stats"),
      },
      {
        id: "go-logs",
        label: "Go to Logs",
        icon: ScrollText,
        keys: ["g", "l"],
        run: () => openPage("logs"),
      },
    ];
    const commands: PaletteItem[] = [
      ...(boardId
        ? [
            {
              id: "new-card",
              label: "New card",
              icon: Plus,
              keys: ["n"],
              run: () => {
                if (view !== "board" && view !== "today") openBoard(boardId);
                setCreating(true);
              },
            },
          ]
        : []),
      ...cardMove(
        "ready",
        "Move to Ready",
        ListTodo,
        "ready",
        "Move which card to Ready?",
      ),
      ...cardMove("start", "Start", Play, "running", "Start which card?"),
      ...(boards.length > 1
        ? [
            {
              id: "board",
              label: "Switch board…",
              icon: FolderGit2,
              page: {
                placeholder: "Switch to which board?",
                items: boards.map((item) => ({
                  id: `board-${item.id}`,
                  label: repoName(item.repo),
                  detail: item.repo,
                  keywords: item.repo,
                  current: item.id === boardId,
                  run: () => openBoard(item.id),
                })),
              },
            },
          ]
        : []),
      {
        id: "theme",
        label: "Switch theme…",
        icon: Palette,
        page: {
          placeholder: "Switch to which theme?",
          items: themeNames.map((name) => ({
            id: `theme-${name}`,
            label: themes[name].label,
            current: name === settings?.theme,
            run: () => saveSettings({ theme: name }),
          })),
        },
      },
      {
        id: "settings",
        label: "Open settings",
        icon: Settings2,
        // The desktop app takes Cmd/Ctrl+, for this; the web app has no shortcut.
        keys: document.documentElement.dataset.desktop
          ? [modKey, ","]
          : undefined,
        run: () => openPage("settings"),
      },
      ...goTo,
      {
        id: "shortcuts",
        label: "Show keyboard shortcuts",
        icon: Keyboard,
        keys: ["?"],
        run: () => setShowShortcuts(true),
      },
    ];
    const openCard = (item: Card) => {
      if (view !== "board" && view !== "today" && boardId) openBoard(boardId);
      setSelected(item.id);
    };
    return [
      { heading: "Commands", items: commands },
      {
        heading: "Cards",
        whenSearching: true,
        items: scopeCards.map((item) => ({
          id: `card-${item.id}`,
          label: item.title,
          detail:
            view === "today"
              ? `${lane(item)} · ${repoName(item.repo)}`
              : lane(item),
          keywords: item.id,
          run: () => openCard(item),
        })),
      },
    ];
  })();
  if (!settings && !error) return null;
  return (
    <div className="min-h-[calc(100vh_-_var(--titlebar-h))] lg:flex">
      <UpdateNotice
        onOpenSettings={() => {
          setSettingsSection("updates");
          openPage("settings");
        }}
        onOpenCard={(card) => {
          const target = boards.find((item) => item.repo === card.repo);
          if (target) openBoard(target.id);
          setSelected(card.id);
        }}
      />
      <div
        data-tauri-drag-region
        aria-hidden="true"
        className="desktop-titlebar"
      />
      <WindowControls />
      <div ref={pageFadeVeil} aria-hidden="true" className="page-fade-veil" />
      <ConfirmHost />
      <ApproveAllReport
        result={approveAllReport}
        onClose={() => setApproveAllReport(null)}
      />
      <ReadyCheckHost />
      {sidebarHidden && (
        <button
          aria-label="Show sidebar"
          title="Show sidebar"
          onClick={toggleSidebar}
          className="desktop-sidebar-toggle fixed left-3 top-3 z-30 hidden rounded-md border border-border bg-sidebar p-1.5 text-muted-foreground hover:text-foreground lg:block"
        >
          <PanelLeftOpen size={15} />
        </button>
      )}
      <aside
        hidden={sidebarHidden}
        style={{ "--sidebar-w": `${sidebarWidth}px` } as React.CSSProperties}
        className="relative flex flex-col border-b border-border bg-sidebar lg:sticky lg:top-[var(--titlebar-h)] lg:h-[calc(100vh_-_var(--titlebar-h))] lg:w-[var(--sidebar-w)] lg:shrink-0 lg:border-r lg:border-b-0"
      >
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          onPointerDown={startSidebarResize}
          onDoubleClick={() => {
            setSidebarWidth(228);
            localStorage.setItem("topiary-sidebar-width", "228");
          }}
          className="absolute -right-1 top-0 z-20 hidden h-full w-2 cursor-col-resize hover:bg-primary/30 lg:block"
        />
        <div className="desktop-sidebar-head flex items-center gap-3 px-5 py-5">
          <BrandIcon />
          <span className="flex min-w-0 flex-col leading-tight">
            <span className="text-[length:var(--text-sidebar)] font-medium">
              Topiary
            </span>
            <ServerHost />
          </span>
          <button
            aria-label="Hide sidebar"
            title="Hide sidebar"
            onClick={toggleSidebar}
            className="ml-auto hidden p-1 text-muted-foreground hover:text-foreground lg:block"
          >
            <PanelLeftClose size={15} />
          </button>
        </div>
        <div className="px-2 pt-1 lg:min-h-0 lg:flex-1 lg:overflow-y-auto">
          <SidebarItem
            asChild
            active={view === "today"}
            count={needsYouCount > 0 ? needsYouCount : undefined}
            className="mx-1 mt-1.5"
          >
            <a
              href={formatRoute({ view: "today", boardId: null, cardId: null })}
              onClick={navClick(openToday)}
            >
              {navLabel(Sun, "Today")}
            </a>
          </SidebarItem>
          <SidebarItem
            asChild
            active={view === "nursery"}
            className="mx-1 mb-4 max-lg:mr-4"
          >
            <a
              href={formatRoute({
                view: "nursery",
                boardId: null,
                cardId: null,
              })}
              onClick={(event) => navClick(() => openPage("nursery"))(event)}
            >
              {navLabel(Sprout, "Nursery")}
            </a>
          </SidebarItem>
          <div>
            {sortedBoards.map((item) => {
              const active = view === "board" && boardId === item.id;
              const pullsActive = view === "pulls" && boardId === item.id;
              const visualizerActive =
                view === "visualizer" && boardId === item.id;
              const chatActive = view === "chat" && boardId === item.id;
              const sandboxActive = view === "sandbox" && boardId === item.id;
              const sandboxName = sandboxNames[item.id];
              const open = sidebarOpen(item.id);
              return (
                <div
                  key={item.id}
                  draggable
                  data-repo-id={item.id}
                  onDragStart={(event) => {
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("text/plain", item.id);
                    setDragRepo(item.id);
                  }}
                  onDragOver={(event) => {
                    if (!dragRepo) return;
                    event.preventDefault();
                    setDropRepo(item.id);
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    dropRepoBefore(item.id);
                  }}
                  onDragEnd={() => {
                    setDragRepo(null);
                    setDropRepo(null);
                  }}
                  className={`rounded-md ${dragRepo === item.id ? "opacity-50" : ""} ${dropRepo === item.id && dragRepo && dragRepo !== item.id ? "border-t-2 border-primary" : ""}`}
                >
                  {/* The whole row toggles; keyboard clicks on the button bubble up to it. */}
                  <div
                    className="cursor-pointer rounded-md pb-1.5 hover:bg-accent/30"
                    onClick={() => {
                      toggleRepoOpen(item.id, open);
                      if (!open) openBoard(item.id);
                    }}
                  >
                    <button
                      aria-expanded={open}
                      className="flex w-full min-w-0 items-start gap-2.5 px-3 pb-0 pt-1.5 text-left text-[length:var(--text-sidebar)] text-muted-foreground hover:text-foreground"
                      title={item.repo}
                    >
                      <span className="truncate text-[14px] font-medium leading-4 text-foreground">
                        {repoName(item.repo)}
                      </span>
                      {!open && !!item.chatUnread && (
                        <ChatUnreadBadge count={item.chatUnread} />
                      )}
                      {!open && !!item.newCards && (
                        <NewCardsBadge count={item.newCards} />
                      )}
                    </button>
                    <ul
                      aria-label="Card counts"
                      className="mt-1 flex h-4 items-center gap-3 pb-0 pl-3 pr-3"
                    >
                      {sidebarCounts.map((group) => {
                        const Icon = group.icon;
                        const live =
                          view === "board" &&
                          boardId === item.id &&
                          (cards.length || !item.cardCounts);
                        const count = group.statuses.reduce(
                          (sum, status) =>
                            sum +
                            (live
                              ? cards.filter((c) => countKey(c) === status)
                                  .length
                              : (item.cardCounts?.[status] ?? 0)),
                          0,
                        );
                        if (group.hideEmpty && !count) return null;
                        return (
                          <li
                            key={group.id}
                            data-group={group.id}
                            data-status={group.color}
                            title={`${count} ${group.label.toLowerCase()}`}
                            aria-label={`${group.label}: ${count}`}
                            className={`flex items-center gap-1 text-[length:var(--text-sidebar-meta)] ${count ? "" : "opacity-40"}`}
                          >
                            <Icon
                              size={10}
                              aria-hidden="true"
                              className="lane-status-icon shrink-0"
                            />
                            <span className="font-mono">{count}</span>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                  <div className="repo-subnav ml-4" data-open={open}>
                    <div>
                      {/* Room for the pen circle, which the subnav's clip would cut. */}
                      <div className="space-y-0.5 px-3 py-1.5">
                        <SidebarItem asChild active={active}>
                          <a
                            href={formatRoute({
                              view: "board",
                              boardId: item.id,
                              cardId: null,
                            })}
                            onClick={navClick(() => openBoard(item.id))}
                          >
                            {navLabel(Kanban, "Kanban", 13)}
                            {!!item.newCards && (
                              <NewCardsBadge count={item.newCards} />
                            )}
                          </a>
                        </SidebarItem>
                        {supportsPullRequests(item) && (
                          <SidebarItem asChild active={pullsActive}>
                            <a
                              href={formatRoute({
                                view: "pulls",
                                boardId: item.id,
                                cardId: null,
                              })}
                              onClick={navClick(() => openPulls(item.id))}
                            >
                              {navLabel(GitPullRequest, "Pull requests", 13)}
                            </a>
                          </SidebarItem>
                        )}
                        <SidebarItem asChild active={visualizerActive}>
                          <a
                            href={formatRoute({
                              view: "visualizer",
                              boardId: item.id,
                              cardId: null,
                            })}
                            onClick={navClick(() => openVisualizer(item.id))}
                          >
                            {navLabel(Workflow, "Visualizer", 13)}
                          </a>
                        </SidebarItem>
                        <SidebarItem asChild active={chatActive}>
                          <a
                            href={formatRoute({
                              view: "chat",
                              boardId: item.id,
                              cardId: null,
                            })}
                            onClick={navClick(() => openChat(item.id))}
                          >
                            {navLabel(MessageSquare, "Chat", 13)}
                            {!!item.chatUnread && (
                              <ChatUnreadBadge count={item.chatUnread} />
                            )}
                          </a>
                        </SidebarItem>
                        {sandboxName && (
                          <SidebarItem asChild active={sandboxActive}>
                            <a
                              href={formatRoute({
                                view: "sandbox",
                                boardId: item.id,
                                cardId: null,
                              })}
                              title={sandboxName}
                              onClick={navClick(() => openSandbox(item.id))}
                            >
                              <span className="flex min-w-0 items-center gap-2.5">
                                <FlaskConical
                                  size={13}
                                  aria-hidden="true"
                                  className="shrink-0"
                                />
                                <span className="truncate">{sandboxName}</span>
                              </span>
                            </a>
                          </SidebarItem>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
            {dragRepo && (
              <div
                data-repo-end
                className={`h-3 rounded-md ${dropRepo === "" ? "border-t-2 border-primary" : ""}`}
                onDragOver={(event) => {
                  event.preventDefault();
                  setDropRepo("");
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  dropRepoBefore(null);
                }}
              />
            )}
            <Button
              variant="text"
              className="mt-1 w-full justify-start text-[length:var(--text-sidebar)] font-normal text-muted-foreground hover:text-foreground"
              onClick={() => {
                setError("");
                // The first repository is added from setup, under the checks it should pass first.
                if (boards.length) setAddingRepo(true);
                else openToday();
              }}
            >
              <Plus size={15} /> Add repository
            </Button>
          </div>
          <div className="mx-1 mt-4 mb-3 space-y-0.5">
            <SidebarItem asChild active={view === "stats"}>
              <a
                href={formatRoute({
                  view: "stats",
                  boardId: null,
                  cardId: null,
                })}
                onClick={navClick(() => openPage("stats"))}
              >
                {navLabel(BarChart3, "Statistics")}
              </a>
            </SidebarItem>
            <SidebarItem asChild active={view === "logs"}>
              <a
                href={formatRoute({
                  view: "logs",
                  boardId: null,
                  cardId: null,
                })}
                onClick={navClick(() => openPage("logs"))}
              >
                {navLabel(ScrollText, "Logs")}
              </a>
            </SidebarItem>
            <SidebarItem asChild active={view === "settings"}>
              <a
                href={formatRoute({
                  view: "settings",
                  boardId: null,
                  cardId: null,
                })}
                onClick={navClick(() => {
                  setError("");
                  openPage("settings");
                })}
              >
                {navLabel(Settings2, "Settings")}
              </a>
            </SidebarItem>
          </div>
        </div>
      </aside>
      {setup && (
        <main className="page-fade min-w-0 flex-1">
          <Setup
            board={sampleBoard}
            busy={busy}
            repository={repositoryForm("Add", (item) => {
              setRepoPath("");
              setSetupBoard(item);
              openBoard(item.id);
            })}
            onCreate={(card) => {
              const target = sampleBoard;
              if (!target) return;
              void action(async () => {
                const created = await api<Card>(`/boards/${target.id}/cards`, {
                  method: "POST",
                  body: JSON.stringify({
                    ...card,
                    origin: "ui",
                    // Triage, so auto pickup (which a restored board keeps) never starts it before you do.
                    triage: true,
                    idempotencyKey: newIdempotencyKey(),
                  }),
                });
                setSetupBoard(null);
                setSelected(created.id);
              });
            }}
            onSkip={() => setSetupBoard(null)}
          />
        </main>
      )}
      {view === "today" && !setup && (
        <main className="page-fade min-w-0 flex-1">
          <Today
            boards={boards}
            cards={allCards}
            since={since}
            onOpen={(item) => setSelected(item.id)}
            onReview={() => {
              const queue = reviewOrder(allCards).map((item) => item.id);
              setReviewQueue(queue);
              setSelected(queue[0] ?? null);
            }}
            onApprove={(item) => {
              setReviewQueue([item.id]);
              setSelected(item.id);
            }}
            onClose={async (item) => {
              const target = boards.find((entry) => entry.repo === item.repo);
              if (
                !target ||
                !(await confirmAction(
                  `Close "${item.title}" without merging? ${openPullRequestNote(item)}The card's worktree and branch stay, and Reopen brings it back.`,
                  { confirmLabel: "Close without merging" },
                ))
              )
                return;
              void action(() =>
                api(`/boards/${target.id}/cards/${item.id}/close`, {
                  method: "POST",
                  body: "{}",
                }),
              );
            }}
            onCapture={async (attempt) => {
              let created = null as Created | null;
              const ok = await action(async () => {
                created = await attempt();
              });
              return ok ? created : null;
            }}
          />
        </main>
      )}
      {view === "nursery" && (
        <main className="page-fade min-w-0 flex-1">
          {nursery.timeLapse && nursery.runId ? (
            <Timelapse key={nursery.runId} run={nursery.runId} />
          ) : (
            <Nursery
              selection={nursery.runId}
              select={(runId) => setNursery({ runId })}
            />
          )}
        </main>
      )}
      {view === "loop" && loopName && (
        <main className="page-fade min-w-0 flex-1">
          <LoopPage key={loopName} name={loopName} />
        </main>
      )}
      {view === "stats" && (
        <main className="page-fade min-w-0 flex-1">
          <Statistics boards={boards} />
        </main>
      )}
      {view === "logs" && (
        <main className="page-fade min-w-0 flex-1">
          <Logs />
        </main>
      )}
      {view === "settings" && (
        <SettingsPage
          section={settingsSection}
          onSection={setSettingsSection}
          settings={settings}
          busy={busy}
          error={error}
          saveSettings={saveSettings}
          setError={setError}
          modelFields={
            settings && (
              <AgentModelFields
                key={JSON.stringify(settings.agentModels)}
                scope="global"
                value={settings.agentModels ?? emptyAgentModels()}
                disabled={busy}
                onSave={(agentModels) => saveSettings({ agentModels })}
              />
            )
          }
        />
      )}
      {view === "pulls" &&
        boardId &&
        currentBoard &&
        supportsPullRequests(currentBoard) && (
          <main className="page-fade min-w-0 flex-1">
            <header className="border-b border-border px-6 py-6 lg:px-10">
              <h1 className="text-[27px] font-semibold tracking-[-.05em]">
                Pull requests
              </h1>
              <p className="mt-1 text-sm text-muted-foreground">
                {currentBoard?.repo}
              </p>
            </header>
            <PullRequests
              boardId={boardId}
              mergeMethod={currentBoard?.mergeMethod ?? null}
              onBoardChanged={refresh}
              highlight={pullHighlight}
              onOpenCard={(id) => {
                openBoard(boardId);
                setSelected(id);
              }}
            />
          </main>
        )}
      {view === "visualizer" && boardId && currentBoard && (
        <main className="page-fade min-w-0 flex-1">
          <header className="border-b border-border px-6 py-6 lg:px-10">
            <h1 className="text-[27px] font-semibold tracking-[-.05em]">
              Visualizer
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {currentBoard.repo}
            </p>
          </header>
          <Visualizer
            cards={cards}
            loaded={loadedBoard === boardId}
            onOpenCard={setSelected}
          />
        </main>
      )}
      {view === "chat" && boardId && currentBoard && (
        <main className="page-fade min-w-0 flex-1">
          <header className="border-b border-border px-6 py-6 lg:px-10">
            <h1 className="text-[27px] font-semibold tracking-[-.05em]">
              Chat
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {currentBoard.repo}
            </p>
          </header>
          <ChatView
            boardId={boardId}
            cards={cards}
            onOpenCard={setSelected}
            onError={setError}
            boardUnread={currentBoard.chatUnread ?? 0}
            onUnreadChange={(total) =>
              setBoards((previous) =>
                previous.some(
                  (item) =>
                    item.id === boardId && (item.chatUnread ?? 0) !== total,
                )
                  ? previous.map((item) =>
                      item.id === boardId
                        ? { ...item, chatUnread: total }
                        : item,
                    )
                  : previous,
              )
            }
          />
        </main>
      )}
      {view === "sandbox" && boardId && currentBoard && (
        <main className="page-fade min-w-0 flex-1">
          <Sandbox key={boardId} board={boardId} repo={currentBoard.repo} />
        </main>
      )}
      {/* Outside the board's main, which is hidden on Today and other pages, so a failed action shows on them too.
          Settings shows the error in its own form instead. */}
      {error && view !== "settings" && (
        <div
          role="alert"
          className="fixed bottom-6 right-6 z-50 flex max-w-md items-start gap-3 rounded-md border border-destructive/30 bg-background px-4 py-3 text-sm text-destructive shadow-lg"
        >
          <XCircle size={16} className="mt-0.5 shrink-0" />
          <div className="min-w-0 break-words">
            <strong className="block">Action failed</strong>
            {error}
          </div>
          <button
            className="ml-auto"
            onClick={() => setError("")}
            aria-label="Dismiss error"
          >
            ×
          </button>
        </div>
      )}
      <main
        className="page-fade min-w-0 flex-1"
        hidden={
          setup ||
          view === "today" ||
          (view === "visualizer" && !!currentBoard) ||
          (view === "chat" && !!currentBoard) ||
          (view === "sandbox" && !!currentBoard) ||
          view === "nursery" ||
          view === "loop" ||
          view === "stats" ||
          view === "logs" ||
          view === "settings" ||
          (view === "pulls" &&
            !!currentBoard &&
            supportsPullRequests(currentBoard))
        }
      >
        <PageHeader
          above={
            currentBoard ? (
              <>
                <span
                  data-testid="integration-mode"
                  tabIndex={0}
                  aria-describedby="integration-mode-tip"
                  className="group relative inline-flex cursor-help items-center gap-1.5 hover:text-ink"
                >
                  <span
                    id="integration-mode-tip"
                    role="tooltip"
                    className="pointer-events-none absolute top-full left-0 z-50 mt-2 w-64 rounded-house bg-ink px-2 py-1 font-sans text-xs tracking-normal normal-case text-paper opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100 motion-reduce:transition-none"
                  >
                    {currentBoard.integration === "github-pr"
                      ? "Approve opens a GitHub pull request. The card is Done once the PR merges."
                      : "Approve merges into local main. Topiary does not push to the remote."}
                  </span>
                  {currentBoard.integration === "github-pr" ? (
                    <GitPullRequest size={12} aria-hidden="true" />
                  ) : (
                    <GitMerge size={12} aria-hidden="true" />
                  )}
                  {currentBoard.integration === "github-pr"
                    ? "GitHub pull requests"
                    : "Local main"}
                </span>
                {currentBoard.remoteUrl && (
                  <RemoteLink url={currentBoard.remoteUrl} />
                )}
                {currentBoard.autoPickupEnabled && (
                  <span className="text-pen">
                    Auto pickup · {currentBoard.pickupConcurrency} at a time
                  </span>
                )}
                <span
                  title={`Model cost of this board's runs and reviews in the last 24 hours. ${
                    currentBoard.limitsEnabled &&
                    typeof currentBoard.pickupCostBudget === "number"
                      ? "At the budget, automatic starts pause. You can still start a card yourself."
                      : "No daily spending cap is active. Set one under Limits in repository settings."
                  }`}
                  className={
                    currentBoard.autoPickupBudgetReached
                      ? "text-status-warning"
                      : ""
                  }
                >
                  Last 24 hours: {formatCost(currentBoard.cost24h ?? 0)}
                  {currentBoard.limitsEnabled &&
                    typeof currentBoard.pickupCostBudget === "number" &&
                    ` of ${formatCost(currentBoard.pickupCostBudget)} budget`}
                </span>
              </>
            ) : undefined
          }
          title={
            <>
              {currentBoard && <RepoBadge board={currentBoard} />}
              {currentBoard
                ? repoName(currentBoard.repo)
                : "Choose a repository"}
              {currentBoard && (
                <Button
                  variant="text"
                  aria-label={`Edit ${currentBoard.repo}`}
                  title="Edit repository"
                  className="self-center"
                  onClick={() => editBoard(currentBoard)}
                >
                  <Pencil />
                </Button>
              )}
            </>
          }
          below={
            !currentBoard && (
              <span>Add a Git repository to create its board.</span>
            )
          }
          actions={
            <>
              <div className="relative">
                <Search
                  size={14}
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-muted"
                />
                <Input
                  ref={searchRef}
                  type="search"
                  aria-label="Search cards"
                  placeholder="Search cards  /"
                  disabled={!boardId}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Escape") return;
                    event.preventDefault();
                    if (query) setQuery("");
                    else event.currentTarget.blur();
                  }}
                  className="w-56 pr-8 pl-8 [&::-webkit-search-cancel-button]:hidden"
                />
                {query && (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => {
                      setQuery("");
                      searchRef.current?.focus();
                    }}
                    className="absolute top-1/2 right-1.5 -translate-y-1/2 cursor-pointer rounded-house p-1 text-ink-muted hover:text-ink"
                  >
                    <X size={14} />
                  </button>
                )}
                {query.trim() && (
                  <span
                    role="status"
                    aria-label="Search results"
                    className="absolute top-full right-0 mt-1 text-xs whitespace-nowrap text-ink-muted"
                  >
                    {visibleCards.length} of {cards.length} cards
                  </span>
                )}
              </div>
              <Select
                aria-label="Sort cards"
                disabled={!boardId}
                value={cardSort}
                onChange={(event) => {
                  if (isCardSort(event.target.value))
                    setCardSort(event.target.value);
                }}
                className="w-44"
              >
                {Object.entries(cardSorts).map(([value, label]) => (
                  <option key={value} value={value}>
                    Sort: {label}
                  </option>
                ))}
              </Select>
              <Button
                variant="main"
                disabled={!boardId}
                onClick={() => setCreating(true)}
              >
                <Plus /> New card
              </Button>
            </>
          }
        />
        {currentBoard?.autoPickupEnabled &&
          currentBoard.limitsEnabled &&
          currentBoard.pickupDailyLimit > 0 &&
          currentBoard.autoPickupStarts >= currentBoard.pickupDailyLimit && (
            <HouseCard
              tone="warning"
              role="alert"
              className="mx-6 mb-4 text-sm lg:mx-10"
            >
              <strong>
                Auto pickup waiting: {currentBoard.autoPickupStarts} /{" "}
                {currentBoard.pickupDailyLimit} automatic starts in the last 24
                hours.
              </strong>{" "}
              {currentBoard.autoPickupNextAt && (
                <>Next slot around {date(currentBoard.autoPickupNextAt)}.</>
              )}
              <Button
                variant="text"
                size="sm"
                className="ml-2"
                disabled={busy}
                onClick={() => currentBoard && resetPickupLimit(currentBoard)}
              >
                Reset start limit
              </Button>
            </HouseCard>
          )}
        {currentBoard?.autoPickupEnabled &&
          currentBoard.autoPickupBudgetReached && (
            <HouseCard
              tone="warning"
              role="alert"
              className="mx-6 mb-4 text-sm lg:mx-10"
            >
              <strong>
                Auto pickup waiting: daily cost budget reached (
                {formatCost(currentBoard.cost24h ?? 0)} of{" "}
                {formatCost(currentBoard.pickupCostBudget)} in the last 24
                hours).
              </strong>{" "}
              Auto pickup starts again when older spend leaves the 24-hour
              window. To start sooner, raise the budget in this repository's
              settings. Manual starts still work.
            </HouseCard>
          )}
        {currentBoard?.autoPickupError && (
          <HouseCard
            tone="danger"
            role="alert"
            className="mx-6 mb-4 flex items-center justify-between gap-4 text-sm lg:mx-10"
          >
            <span>Auto pickup paused: {currentBoard.autoPickupError}.</span>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => {
                const target = currentBoard;
                void action(async () => {
                  const updated = await api<Board>(
                    `/boards/${target.id}/settings`,
                    {
                      method: "PATCH",
                      body: JSON.stringify({ autoPickupEnabled: true }),
                    },
                  );
                  updateBoard(updated);
                });
              }}
            >
              Resume auto pickup
            </Button>
          </HouseCard>
        )}
        {currentBoard?.integration === "github-pr" &&
          (currentBoard.integrationError ||
            currentBoard.integrationWarning) && (
            <HouseCard
              tone={currentBoard.integrationError ? "danger" : "warning"}
              role="alert"
              className="mx-6 mb-4 flex items-center justify-between gap-4 text-sm lg:mx-10"
            >
              <span className="min-w-0 break-words">
                <strong>
                  {currentBoard.integrationError
                    ? "GitHub sync stopped and auto pickup is waiting:"
                    : "Topiary cannot reach GitHub and tries again every minute:"}
                </strong>{" "}
                {currentBoard.integrationError ||
                  currentBoard.integrationWarning}
                {currentBoard.integrationSyncedAt && (
                  <> Last synced {date(currentBoard.integrationSyncedAt)}.</>
                )}
              </span>
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => {
                  const target = currentBoard;
                  void action(async () => {
                    updateBoard(
                      await api<Board>(`/boards/${target.id}/sync`, {
                        method: "POST",
                      }),
                    );
                  });
                }}
              >
                Retry now
              </Button>
            </HouseCard>
          )}
        {currentBoard?.integration === "github-pr" &&
          currentBoard.autoMergeEnabled &&
          currentBoard.autoMergePausedSha && (
            <HouseCard
              tone="warning"
              role="status"
              className="mx-6 mb-4 text-sm lg:mx-10"
            >
              Automatic merging is paused because main&apos;s commit{" "}
              {currentBoard.autoMergePausedSha.slice(0, 12)} failed its checks.
              It resumes when that commit passes on a rerun, or a newer commit
              on main passes.
            </HouseCard>
          )}
        {!selected && mergeConflicts.length > 0 && (
          <HouseCard
            tone="danger"
            role="alert"
            className="mx-6 mb-4 flex flex-wrap items-center gap-3 text-sm lg:mx-10"
          >
            <span>
              {mergeConflicts.length}{" "}
              {mergeConflicts.length === 1 ? "card has" : "cards have"} merge
              conflicts. The card worktrees are still available.
            </span>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setSelected(mergeConflicts[0].cardId)}
            >
              View conflicts
            </Button>
          </HouseCard>
        )}
        {moveNotice && (
          <HouseCard
            role="status"
            aria-label="Move notice"
            className="mx-6 mb-4 flex items-center gap-2 text-sm lg:mx-10"
          >
            <span>{moveNotice}</span>
            <button
              type="button"
              aria-label="Dismiss move notice"
              onClick={() => setMoveNotice("")}
              className="ml-auto cursor-pointer rounded-house p-1 text-ink-muted hover:text-ink"
            >
              <X size={14} />
            </button>
          </HouseCard>
        )}
        {boardId && loadedBoard !== boardId && (
          <p role="status" className="px-6 text-sm text-ink-muted lg:px-10">
            Loading cards…
          </p>
        )}
        {boardId && loadedBoard === boardId && cards.length === 0 && (
          <p className="px-6 text-sm text-ink-muted lg:px-10">
            No cards yet. Click <strong>New card</strong> or press{" "}
            <kbd className="rounded border bg-muted px-1 font-mono text-[11px]">
              n
            </kbd>
            .{" "}
            {currentBoard?.autoPickupEnabled
              ? "Auto pickup is on, so a Ready card may start a paid run soon."
              : "A card waits in Ready until you start it."}{" "}
            Hover a lane to see what it holds.
          </p>
        )}
        <div
          className={`overflow-x-auto px-6 pt-2 pb-6 lg:px-10 lg:pb-10 ${boardId && loadedBoard !== boardId ? "hidden" : ""}`}
        >
          <div className="flex min-h-[500px] min-w-max gap-4">
            {(splitReview ? pullRequestLanes : columns).map((column) => {
              const sorted = sortCards(
                visibleCards.filter(
                  (c) => laneOf(c, splitReview) === column.id,
                ),
                cardSort,
              );
              // Review splits into cards that need you, then cards an agent, CI or GitHub still has.
              const waitingCards = sorted.filter((c) => c.reviewWait);
              const laneCards =
                column.id === "review" && !splitReview
                  ? [...sorted.filter((c) => !c.reviewWait), ...waitingCards]
                  : sorted;
              const firstWaiting =
                column.id === "review" && !splitReview
                  ? waitingCards[0]?.id
                  : undefined;
              const yourTurnCount = laneCards.filter(needsYourReview).length;
              const firstYourTurn = splitReview
                ? undefined
                : laneCards.find(needsYourReview)?.id;
              // Collapse state follows the whole lane so typing a search
              // doesn't fold or unfold lanes.
              const wholeLane = cards.filter(
                (c) => laneOf(c, splitReview) === column.id,
              );
              const empty = wholeLane.length === 0;
              const idle = wholeLane.every(
                (c) => c.status === "done" || c.status === "archived",
              );
              const override = boardId
                ? manualCollapse[boardId]?.[column.id]
                : undefined;
              const droppable =
                !!dragging?.targets.includes(column.status) &&
                column.id === column.status;
              // An empty lane is collapsed and can't be expanded, except that it
              // opens as a drop zone while a card that can move there is held
              // over it. A lane with only Done or archived cards starts
              // collapsed, and any lane can be collapsed by hand.
              const folded =
                empty && !(droppable && dropLane === column.status);
              const collapsed = folded || (!empty && (override ?? idle));
              const selecting =
                selectingLane === column.id && laneCards.length > 0;
              const laneIds = laneCards.map((item) => item.id);
              const selectedInLane = laneIds.filter((id) =>
                laneSelection.has(id),
              );
              const canSelect = laneCards.some(
                (item) => dropTargets(item).length > 0,
              );
              return (
                <section
                  key={column.id}
                  aria-label={`${column.label} lane`}
                  data-status={column.status}
                  data-drop={
                    dragging
                      ? droppable
                        ? dropLane === column.id
                          ? "over"
                          : "valid"
                        : "invalid"
                      : undefined
                  }
                  onDragOver={(event) => {
                    if (!droppable) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "move";
                    if (dropLane !== column.status) setDropLane(column.status);
                  }}
                  onDragLeave={(event) => {
                    if (
                      dropLane === column.status &&
                      !event.currentTarget.contains(
                        event.relatedTarget as Node | null,
                      )
                    )
                      setDropLane(null);
                  }}
                  onDrop={(event) => {
                    if (!dragging || !droppable) return;
                    event.preventDefault();
                    const { card, along } = dragging;
                    endDrag();
                    moveCard(card, column.status, along);
                  }}
                  className={`${collapsed ? "flex w-12" : "w-[280px]"} lane-drop shrink-0 rounded-house transition-opacity`}
                >
                  {folded ? (
                    <div
                      title={column.hint}
                      className="flex min-h-48 w-full flex-col items-center gap-3 rounded-house border border-dashed border-hairline px-2 py-3 text-ink-muted"
                    >
                      <h2 className="mt-7">
                        <Badge
                          tone={statusTone[column.status]}
                          className="[writing-mode:vertical-rl]"
                        >
                          {column.label}
                        </Badge>
                      </h2>
                      <span className="small-print">0</span>
                    </div>
                  ) : collapsed ? (
                    <button
                      type="button"
                      aria-label={`Expand ${column.label} lane`}
                      title={column.hint}
                      aria-expanded={false}
                      onClick={() => toggleLane(column.id, true)}
                      className="flex min-h-48 w-full cursor-pointer flex-col items-center gap-3 rounded-house border border-dashed border-hairline px-2 py-3 hover:border-ink"
                    >
                      <ChevronRight size={16} />
                      <Badge
                        tone={statusTone[column.status]}
                        className="[writing-mode:vertical-rl]"
                      >
                        {column.label}
                      </Badge>
                      <span className="small-print text-ink-muted">
                        {laneCards.length}
                      </span>
                    </button>
                  ) : (
                    <>
                      <div
                        className={`mb-2 flex min-h-6 items-center gap-3 ${idle ? "cursor-pointer" : ""}`}
                        onClick={(event) => {
                          if (
                            idle &&
                            !(event.target as HTMLElement).closest("button")
                          )
                            toggleLane(column.id, false);
                        }}
                      >
                        <h2 title={column.hint}>
                          <Badge tone={statusTone[column.status]}>
                            {column.label}
                          </Badge>
                        </h2>
                        <i
                          aria-hidden="true"
                          className="flex-1 border-t border-ink"
                        />
                        <span className="small-print">{laneCards.length}</span>
                        {column.id === "review" &&
                          currentBoard &&
                          mergesLocally(currentBoard) &&
                          approvedOnBoard.length > 0 && (
                            <button
                              type="button"
                              disabled={busy}
                              title="Merge every agent-approved card, oldest first"
                              onClick={() =>
                                void approveAgentApproved(
                                  currentBoard,
                                  approvedOnBoard,
                                )
                              }
                              className="cursor-pointer rounded-house text-xs text-ink-muted underline decoration-ink-faint underline-offset-3 hover:text-ink disabled:cursor-default disabled:opacity-50"
                            >
                              Approve {approvedOnBoard.length}
                            </button>
                          )}
                        {canSelect && !selecting && (
                          <button
                            type="button"
                            aria-label={`Select in ${column.label}`}
                            onClick={() => {
                              setSelectingLane(column.id);
                              setLaneSelection(new Set());
                              setBulkTarget("");
                            }}
                            className="cursor-pointer rounded-house text-xs text-ink-muted underline decoration-ink-faint underline-offset-3 hover:text-ink"
                          >
                            Select
                          </button>
                        )}
                        <button
                          type="button"
                          aria-label={`Collapse ${column.label} lane`}
                          aria-expanded={true}
                          onClick={() => toggleLane(column.id, false)}
                          className="-mr-1 cursor-pointer rounded-house p-0.5 text-ink-muted hover:text-ink"
                        >
                          <ChevronDown size={16} />
                        </button>
                      </div>
                      {column.id === "ready" &&
                        dropLane === "ready" &&
                        dragging &&
                        dragging.along.length > 0 && (
                          <p
                            role="status"
                            className="mb-2 rounded-house border border-dashed border-[var(--lane-status-color)] px-2 py-1 text-xs"
                          >
                            +{dragging.along.length}{" "}
                            {dragging.along.length === 1 ? "card" : "cards"} it
                            waits on
                          </p>
                        )}
                      {selecting && (
                        <HouseCard
                          role="toolbar"
                          aria-label={`${column.label} card selection`}
                          className="mb-3 flex flex-wrap items-center gap-2 text-xs"
                        >
                          <label className="flex items-center gap-2">
                            <Checkbox
                              checked={
                                selectedInLane.length === laneIds.length
                                  ? true
                                  : selectedInLane.length > 0
                                    ? "indeterminate"
                                    : false
                              }
                              onCheckedChange={(checked) =>
                                setLaneSelection(
                                  new Set(checked === true ? laneIds : []),
                                )
                              }
                            />
                            Select all
                          </label>
                          <span className="small-print text-ink-muted">
                            {selectedInLane.length} selected
                          </span>
                          <Select
                            aria-label="Move selected cards to"
                            className="min-w-0 flex-1"
                            disabled={busy || selectedCards.length === 0}
                            value={
                              bulkTargets.includes(bulkTarget as Status)
                                ? bulkTarget
                                : ""
                            }
                            onChange={(event) =>
                              setBulkTarget(event.target.value as Status | "")
                            }
                          >
                            <option value="">
                              {selectedCards.length > 0 &&
                              bulkTargets.length === 0
                                ? "No shared move"
                                : "Move to…"}
                            </option>
                            {bulkTargets.map((status) => (
                              <option key={status} value={status}>
                                {columns.find((lane) => lane.status === status)
                                  ?.label ?? status}
                              </option>
                            ))}
                          </Select>
                          <div className="ml-auto flex gap-1">
                            <Button
                              size="sm"
                              variant="text"
                              disabled={busy}
                              onClick={stopSelecting}
                            >
                              Cancel
                            </Button>
                            <Button
                              variant="main"
                              size="sm"
                              disabled={
                                busy ||
                                selectedCards.length === 0 ||
                                !bulkTargets.includes(bulkTarget as Status)
                              }
                              onClick={moveSelected}
                            >
                              Move
                            </Button>
                          </div>
                        </HouseCard>
                      )}
                      <div className="space-y-2">
                        {laneCards.map((item) => {
                          const activity = cardActivity(item);
                          const content = (
                            <>
                              <div className="mb-1.5 flex items-start justify-between gap-2 empty:hidden [&:has(>span:empty)]:hidden">
                                <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                                  {item.blocked && (
                                    <WaitingBadge
                                      waiting={waitingOn(item, cards)}
                                    />
                                  )}
                                  {item.status === "done" &&
                                    item.originMain && (
                                      <OriginMainBadge
                                        state={item.originMain}
                                      />
                                    )}
                                  <ActivityBadge
                                    card={item}
                                    activity={activity}
                                    split={splitReview}
                                  />
                                  {isStaleReview(
                                    item,
                                    currentBoard?.staleReviewDays ??
                                      defaultStaleReviewDays,
                                  ) && <StaleBadge card={item} />}
                                  {item.status === "failed" &&
                                    item.failureSummary && (
                                      <span
                                        data-testid="failure-summary"
                                        title="Why the latest attempt failed. Open the card for the full error."
                                        className="basis-full text-xs text-status-danger"
                                      >
                                        {item.failureSummary}
                                      </span>
                                    )}
                                  {!!item.autoRetries && (
                                    <Badge
                                      tone="warning"
                                      data-testid="auto-retry"
                                      title="Auto pickup retries a run that failed on a temporary provider or network error, at most 3 times"
                                    >
                                      Retry {item.autoRetries}/3
                                      {item.autoRetryAt &&
                                        item.status === "ready" &&
                                        ` · next ${new Date(item.autoRetryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`}
                                    </Badge>
                                  )}
                                </span>
                              </div>
                              <div className="line-clamp-2 text-[13px] leading-[1.3] font-medium text-ink">
                                {item.title}
                              </div>
                              {item.status === "running" &&
                                item.live?.detail && (
                                  <p
                                    data-testid="live-detail"
                                    title={item.live.detail}
                                    className="mt-1 truncate font-mono text-[11px] text-ink-muted"
                                  >
                                    {item.live.detail}
                                  </p>
                                )}
                              {((settings?.showCardModels &&
                                (item.runAgent || item.reviewAgent)) ||
                                item.planOnly) && (
                                <div className="mt-2 flex flex-wrap gap-1">
                                  {item.planOnly && (
                                    <Badge
                                      tone="other"
                                      title="This run produced a plan, not code"
                                    >
                                      Plan
                                    </Badge>
                                  )}
                                  {settings?.showCardModels &&
                                    item.runAgent && (
                                      <AgentBadge
                                        phase="Run"
                                        agent={item.runAgent}
                                      />
                                    )}
                                  {settings?.showCardModels &&
                                    item.reviewAgent && (
                                      <AgentBadge
                                        phase="Review"
                                        agent={item.reviewAgent}
                                      />
                                    )}
                                </div>
                              )}
                              <footer
                                data-testid="card-footer"
                                className="small-print mt-2 flex items-start justify-between gap-2 text-ink-muted tabular-nums"
                              >
                                <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                                  {item.prNumber && (
                                    <PullRequestBadge
                                      card={item}
                                      onOpen={
                                        currentBoard &&
                                        supportsPullRequests(currentBoard) &&
                                        item.prState === "OPEN"
                                          ? () =>
                                              openPulls(
                                                currentBoard.id,
                                                item.prNumber ?? null,
                                              )
                                          : undefined
                                      }
                                    />
                                  )}
                                  {item.attempts > 1 && (
                                    <span
                                      data-testid="attempt-count"
                                      title={
                                        reworkHeavy(item)
                                          ? `${reworkSummary(item)}\nRework cost ${formatCost(item.reworkCost)} of ${formatCost(item.cost)}: runs after the first attempt`
                                          : reworkSummary(item)
                                      }
                                      className={cn(
                                        reworkHeavy(item) &&
                                          "text-status-warning",
                                      )}
                                    >
                                      {item.attempts} attempts
                                    </span>
                                  )}
                                  <SendBackBadge card={item} short />
                                </span>
                                <span className="flex shrink-0 items-center gap-2">
                                  {(item.priority ?? 0) !== 0 && (
                                    <PriorityNumber priority={item.priority} />
                                  )}
                                  <span title={date(item.createdAt)}>
                                    {ago(item.createdAt)}
                                  </span>
                                </span>
                              </footer>
                            </>
                          );
                          // Your review and failures carry a status stripe; the lane already says every other status.
                          const tone = needsYourReview(item)
                            ? "success"
                            : item.status === "failed"
                              ? "danger"
                              : undefined;
                          const surface =
                            "transition-colors group-hover:bg-pen-wash motion-reduce:transition-none";
                          if (selecting) {
                            const checked = laneSelection.has(item.id);
                            return (
                              <label
                                key={item.id}
                                className="group relative block cursor-pointer rounded-house text-left"
                              >
                                <HouseCard
                                  tone={tone}
                                  className={cn(
                                    surface,
                                    "pr-9",
                                    checked && "bg-pen-wash",
                                  )}
                                >
                                  <Checkbox
                                    className="absolute top-3 right-3"
                                    aria-label={`Select ${item.title}`}
                                    checked={checked}
                                    onCheckedChange={() =>
                                      toggleLaneSelection(item.id)
                                    }
                                  />
                                  {content}
                                </HouseCard>
                              </label>
                            );
                          }
                          const targets = dropTargets(item);
                          const tile = (
                            <button
                              key={item.id}
                              onClick={() => {
                                setSelected(item.id);
                              }}
                              draggable={!busy && targets.length > 0}
                              onDragStart={(event) => {
                                event.dataTransfer.effectAllowed = "move";
                                event.dataTransfer.setData(
                                  "text/plain",
                                  item.id,
                                );
                                setDragging({
                                  card: item,
                                  targets,
                                  along: readyCompanions(item, cards),
                                });
                              }}
                              onDragEnd={endDrag}
                              data-card-tile={item.status}
                              data-card-id={item.id}
                              data-new={newCardIds.has(item.id) || undefined}
                              data-activity={activity ?? undefined}
                              data-turn={
                                needsYourReview(item) ? "yours" : undefined
                              }
                              data-dragging={
                                dragging?.card.id === item.id || undefined
                              }
                              data-comes-along={
                                dropLane === "ready" &&
                                dragging?.along.some(
                                  (other) => other.id === item.id,
                                )
                                  ? true
                                  : undefined
                              }
                              className={`card-activity group block w-full rounded-house text-left ${targets.length > 0 ? "cursor-grab active:cursor-grabbing" : "cursor-pointer"} data-[dragging]:opacity-50 data-[new]:outline-2 data-[new]:outline-offset-2 data-[new]:outline-pen`}
                            >
                              <HouseCard tone={tone} className={surface}>
                                {newCardIds.has(item.id) && (
                                  <span className="small-print mb-1 block text-pen">
                                    New
                                  </span>
                                )}
                                {content}
                              </HouseCard>
                            </button>
                          );
                          if (item.id === firstYourTurn)
                            return (
                              <Fragment key={item.id}>
                                <div
                                  role="separator"
                                  aria-label="Your turn"
                                  className="small-print flex items-center gap-3 text-ink"
                                >
                                  Your turn
                                  <span className="flex-1 border-t border-status-success" />
                                  <span>{yourTurnCount}</span>
                                </div>
                                {tile}
                              </Fragment>
                            );
                          if (item.id !== firstWaiting) return tile;
                          return (
                            <Fragment key={item.id}>
                              <div
                                role="separator"
                                aria-label="Not your turn yet"
                                className="small-print flex items-center gap-3 pt-2 text-ink-muted"
                              >
                                Not your turn yet
                                <span className="flex-1 border-t border-hairline" />
                                <span>{waitingCards.length}</span>
                              </div>
                              {tile}
                            </Fragment>
                          );
                        })}
                        {laneCards.length === 0 && (
                          <div className="rounded-house border border-dashed border-hairline px-4 py-10 text-center text-xs text-ink-muted">
                            {query.trim() ? "No matching cards." : "Drop here."}
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </section>
              );
            })}
          </div>
        </div>
      </main>
      <Dialog
        open={(addingRepo || !!editingBoard) && !repoDialogClosing}
        onOpenChange={(open) => {
          if (!open) closeRepoDialog();
        }}
      >
        <DialogContent
          onOpenAutoFocus={(event) => {
            if (!editingBoard) return;
            event.preventDefault();
            (event.target as HTMLElement | null)?.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (
              document.activeElement?.getAttribute("aria-expanded") === "true"
            )
              event.preventDefault();
          }}
        >
          <DialogTitle>
            {editingBoard ? "Edit repository" : "Add repository"}
          </DialogTitle>
          <DialogDescription>
            {editingBoard
              ? "Cards can move to a different root only before their first run."
              : "Enter an existing Git repository root. Paths starting with ~/ are supported."}
          </DialogDescription>
          {error && (
            <p role="alert" className="mt-3 text-sm text-destructive">
              {error}
            </p>
          )}
          {repositoryForm(editingBoard ? "Save repository" : "Add", (item) => {
            openBoard(item.id);
            closeRepoDialog();
          })}
          {editingBoard && (
            <div className="mt-8 border-t border-border pt-5">
              <div className="text-sm font-medium">Appearance</div>
              <p className="mt-1 text-xs text-muted-foreground">
                Choose an icon and color for this repository.
              </p>
              <div
                className="mt-4 grid grid-cols-8 gap-2"
                role="group"
                aria-label="Repository icon"
              >
                {repoIcons.map((name) => {
                  // Each tile previews the icon on the chosen color's badge background.
                  const color = repoColorVar(colorDraft);
                  return (
                    <button
                      key={name}
                      type="button"
                      title={name.replaceAll("_", " ")}
                      aria-label={`Icon: ${name.replaceAll("_", " ")}`}
                      aria-pressed={iconDraft === name}
                      onClick={() => setIconDraft(name)}
                      style={{
                        backgroundColor: repoTint(color),
                        borderColor: iconDraft === name ? color : "transparent",
                        boxShadow:
                          iconDraft === name ? `0 0 0 1px ${color}` : undefined,
                      }}
                      className={`grid size-9 place-items-center rounded-md border cursor-pointer ${iconDraft === name ? "" : "opacity-70 hover:opacity-100"}`}
                    >
                      <img
                        src={`/icons/${name}.png`}
                        width={26}
                        height={26}
                        alt=""
                        className="object-contain"
                      />
                    </button>
                  );
                })}
              </div>
              <div
                className="mt-5 flex flex-wrap gap-2"
                role="group"
                aria-label="Repository color"
              >
                {(Object.entries(repoColors) as [RepoColor, string][]).map(
                  ([name, hex]) => (
                    <button
                      key={name}
                      type="button"
                      title={name}
                      aria-label={`Color: ${name}`}
                      aria-pressed={colorDraft === name}
                      onClick={() => setColorDraft(name)}
                      className={`size-8 rounded-full border-2 cursor-pointer ${colorDraft === name ? "border-foreground" : "border-transparent"}`}
                    >
                      <span
                        className="block size-full rounded-full border-2 border-background"
                        style={{
                          backgroundColor: `var(--repo-${name}, ${hex})`,
                        }}
                      />
                    </button>
                  ),
                )}
              </div>
              <Button
                variant="main"
                className="mt-5"
                disabled={
                  busy ||
                  (iconDraft === editingBoard.icon &&
                    colorDraft === editingBoard.color)
                }
                onClick={() =>
                  void action(async () => {
                    const updated = await api<Board>(
                      `/boards/${editingBoard.id}/settings`,
                      {
                        method: "PATCH",
                        body: JSON.stringify({
                          icon: iconDraft,
                          color: colorDraft,
                        }),
                      },
                    );
                    setBoards((previous) =>
                      previous.map((item) =>
                        item.id === updated.id ? updated : item,
                      ),
                    );
                    setEditingBoard(updated);
                  })
                }
              >
                Save appearance
              </Button>
            </div>
          )}
          {editingBoard && (
            <form
              className="mt-8 border-t border-border pt-5"
              onSubmit={(event) => {
                event.preventDefault();
                void action(async () => {
                  const updated = await api<Board>(
                    `/boards/${editingBoard.id}/settings`,
                    {
                      method: "PATCH",
                      body: JSON.stringify({ remoteUrl: remoteUrlDraft }),
                    },
                  );
                  setBoards((previous) =>
                    previous.map((item) =>
                      item.id === updated.id ? updated : item,
                    ),
                  );
                  setEditingBoard(updated);
                  setRemoteUrlDraft(updated.remoteUrl ?? "");
                });
              }}
            >
              <div className="text-sm font-medium">Remote repository</div>
              <p className="mt-1 text-xs text-muted-foreground">
                Optional link to the remote this repository tracks, such as its
                GitHub page. It appears below the board heading. Topiary never
                pushes to it.
              </p>
              <div className="mt-4 flex gap-2">
                <input
                  type="url"
                  aria-label="Remote repository link"
                  value={remoteUrlDraft}
                  onChange={(event) => setRemoteUrlDraft(event.target.value)}
                  disabled={busy}
                  placeholder="https://github.com/owner/repo"
                  className="min-w-0 flex-1 rounded-md border border-border bg-background px-3 py-2 font-mono text-xs"
                />
                <Button
                  type="submit"
                  variant="secondary"
                  disabled={
                    busy ||
                    remoteUrlDraft.trim() === (editingBoard.remoteUrl ?? "")
                  }
                >
                  {remoteUrlDraft.trim() || !editingBoard.remoteUrl
                    ? "Save link"
                    : "Remove link"}
                </Button>
              </div>
            </form>
          )}
          {editingBoard && (
            <div className="mt-8 border-t border-border pt-5 text-sm">
              <div className="font-medium">Integration</div>
              <p className="mt-2 text-xs text-muted-foreground">
                Local merge: Approve merges the card into local main. GitHub
                pull requests: Approve pushes topiary/&lt;card&gt; and opens a
                pull request with gh. The card is Done when the pull request
                merges and the merge is on origin/main. Topiary then only
                fast-forwards local main to origin/main. This mode needs gh
                signed in and a GitHub remote link. If a GitHub remote is set
                and main accepts only pull requests, Topiary selects GitHub pull
                requests.
              </p>

              <label className="mt-4 block text-xs">
                Integration mode
                <Select
                  aria-label="Integration mode"
                  value={editingBoard.integration ?? "local"}
                  disabled={busy}
                  onChange={(event) => {
                    const integration = event.target.value;
                    void action(async () => {
                      const updated = await api<Board>(
                        `/boards/${editingBoard.id}/settings`,
                        {
                          method: "PATCH",
                          body: JSON.stringify({ integration }),
                        },
                      );
                      setBoards((previous) =>
                        previous.map((item) =>
                          item.id === updated.id ? updated : item,
                        ),
                      );
                      setEditingBoard(updated);
                    });
                  }}
                  className="mt-2 w-full"
                >
                  <option value="local">Local merge</option>
                  <option value="github-pr">GitHub pull requests</option>
                </Select>
              </label>

              {editingBoard.integrationNote && (
                <p className="mt-2 text-xs text-muted-foreground">
                  {editingBoard.integrationNote}
                </p>
              )}
              {editingBoard.githubMainProtected &&
                !editingBoard.integrationChosen &&
                (editingBoard.integration ?? "local") === "local" && (
                  <Button
                    type="button"
                    variant="secondary"
                    className="mt-2"
                    disabled={busy}
                    onClick={() =>
                      void action(async () => {
                        const updated = await api<Board>(
                          `/boards/${editingBoard.id}/settings`,
                          {
                            method: "PATCH",
                            body: JSON.stringify({ integration: "local" }),
                          },
                        );
                        setBoards((previous) =>
                          previous.map((item) =>
                            item.id === updated.id ? updated : item,
                          ),
                        );
                        setEditingBoard(updated);
                      })
                    }
                  >
                    Keep Local merge
                  </Button>
                )}
              {editingBoard.integrationError && (
                <p role="alert" className="mt-2 text-xs text-destructive">
                  {editingBoard.integrationError}
                </p>
              )}
              {(editingBoard.integration ?? "local") === "local" && (
                <label className="mt-4 flex items-start gap-2 text-xs">
                  <input
                    type="checkbox"
                    aria-label="Push main to origin after merging"
                    checked={editingBoard.pushMainAfterMerge ?? false}
                    disabled={busy}
                    onChange={(event) => {
                      const pushMainAfterMerge = event.target.checked;
                      void action(async () => {
                        const updated = await api<Board>(
                          `/boards/${editingBoard.id}/settings`,
                          {
                            method: "PATCH",
                            body: JSON.stringify({ pushMainAfterMerge }),
                          },
                        );
                        setBoards((previous) =>
                          previous.map((item) =>
                            item.id === updated.id ? updated : item,
                          ),
                        );
                        setEditingBoard(updated);
                      });
                    }}
                    className="mt-0.5 accent-primary"
                  />
                  <span>
                    Push main to origin after merging
                    <span className="block text-muted-foreground">
                      Runs git push origin main after each local merge,
                      including merges made by the agent reviewer. If the push
                      fails, the merge stays and the card&apos;s History says
                      why.
                    </span>
                  </span>
                </label>
              )}
              <label className="mt-4 flex items-start gap-2 text-xs">
                <input
                  key={`${editingBoard.id}-${editingBoard.staleReviewDays}`}
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={maxStaleReviewDays}
                  aria-label="Days in Review before a card is stale"
                  defaultValue={
                    editingBoard.staleReviewDays ?? defaultStaleReviewDays
                  }
                  disabled={busy}
                  onBlur={(event) => {
                    const staleReviewDays = Number(event.target.value);
                    const current =
                      editingBoard.staleReviewDays ?? defaultStaleReviewDays;
                    if (
                      event.target.value.trim() === "" ||
                      !Number.isSafeInteger(staleReviewDays) ||
                      staleReviewDays < 0 ||
                      staleReviewDays > maxStaleReviewDays ||
                      staleReviewDays === current
                    ) {
                      event.target.value = String(current);
                      return;
                    }
                    void action(async () => {
                      const updated = await api<Board>(
                        `/boards/${editingBoard.id}/settings`,
                        {
                          method: "PATCH",
                          body: JSON.stringify({ staleReviewDays }),
                        },
                      );
                      setBoards((previous) =>
                        previous.map((item) =>
                          item.id === updated.id ? updated : item,
                        ),
                      );
                      setEditingBoard(updated);
                    });
                  }}
                  step={1}
                  className="w-16 rounded-md border border-border bg-background px-2 py-1 tabular-nums"
                />
                <span>
                  Days in Review before a card is stale
                  <span className="block text-muted-foreground">
                    Topiary marks stale cards on the board and sends a daily
                    push digest. Enter 0 to turn this off.
                  </span>
                </span>
              </label>
              {(
                Object.entries(sharedCaches) as [
                  SharedCache,
                  (typeof sharedCaches)[SharedCache],
                ][]
              ).map(([name, cache]) => (
                <label
                  key={name}
                  className="mt-4 flex items-start gap-2 text-xs"
                >
                  <input
                    type="checkbox"
                    aria-label={`Share the ${cache.label} cache`}
                    checked={editingBoard.sharedCaches?.includes(name) ?? false}
                    disabled={busy}
                    onChange={(event) => {
                      const current = editingBoard.sharedCaches ?? [];
                      const next = event.target.checked
                        ? [...current, name]
                        : current.filter((item) => item !== name);
                      void action(async () => {
                        const updated = await api<Board>(
                          `/boards/${editingBoard.id}/settings`,
                          {
                            method: "PATCH",
                            body: JSON.stringify({ sharedCaches: next }),
                          },
                        );
                        setBoards((previous) =>
                          previous.map((item) =>
                            item.id === updated.id ? updated : item,
                          ),
                        );
                        setEditingBoard(updated);
                      });
                    }}
                    className="mt-0.5 accent-primary"
                  />
                  <span>
                    Share the {cache.label} cache
                    <span className="block text-muted-foreground">
                      Card runs, reviews and verification use the main
                      checkout&apos;s {cache.dir} instead of starting empty (
                      {cache.env}).
                    </span>
                  </span>
                </label>
              ))}
              {(editingBoard.integration ?? "local") === "github-pr" && (
                <label className="mt-4 flex items-start gap-2 text-xs">
                  <input
                    type="checkbox"
                    aria-label="Open pull requests automatically"
                    checked={editingBoard.autoPullRequestEnabled ?? false}
                    disabled={busy}
                    onChange={(event) => {
                      const autoPullRequestEnabled = event.target.checked;
                      void action(async () => {
                        const updated = await api<Board>(
                          `/boards/${editingBoard.id}/settings`,
                          {
                            method: "PATCH",
                            body: JSON.stringify({ autoPullRequestEnabled }),
                          },
                        );
                        setBoards((previous) =>
                          previous.map((item) =>
                            item.id === updated.id ? updated : item,
                          ),
                        );
                        setEditingBoard(updated);
                      });
                    }}
                    className="mt-0.5 accent-primary"
                  />
                  <span>
                    Open pull requests automatically
                    <span className="block text-muted-foreground">
                      When a run reaches Review, Topiary pushes the card branch
                      and opens its pull request without waiting for Approve.
                      This applies only to runs that finish after you turn it
                      on. If unattended review is on, the agent reviewer goes
                      first. Its approval opens the pull request, and a card it
                      sends back runs again. A card it hands to a person, or a
                      card with no reruns left, gets a pull request with its
                      findings.
                    </span>
                  </span>
                </label>
              )}
              {supportsPullRequests(editingBoard) && (
                <label className="mt-4 block text-xs">
                  How pull requests merge
                  <Select
                    aria-label="How pull requests merge"
                    value={
                      (editingBoard.mergeMethodChosen &&
                        editingBoard.mergeMethod) ||
                      "detect"
                    }
                    disabled={busy}
                    onChange={(event) => {
                      const value = event.target.value;
                      const mergeMethod = value === "detect" ? null : value;
                      void action(async () => {
                        const updated = await api<Board>(
                          `/boards/${editingBoard.id}/settings`,
                          {
                            method: "PATCH",
                            body: JSON.stringify({ mergeMethod }),
                          },
                        );
                        setBoards((previous) =>
                          previous.map((item) =>
                            item.id === updated.id ? updated : item,
                          ),
                        );
                        setEditingBoard(updated);
                      });
                    }}
                    className="mt-2 w-full"
                  >
                    <option value="detect">
                      From main&apos;s config
                      {editingBoard.mergeMethodChosen
                        ? ""
                        : editingBoard.mergeMethod
                          ? ` (${mergeMethodLabels[editingBoard.mergeMethod]})`
                          : " (not read yet)"}
                    </option>
                    {mergeMethods.map((method) => (
                      <option key={method} value={method}>
                        {mergeMethodLabels[method]}
                      </option>
                    ))}
                  </Select>
                  <span className="mt-1 block text-muted-foreground">
                    The Merge button and automatic merging use this. Topiary
                    reads it from main on GitHub: .mergify.yml means @mergifyio
                    queue, a Trunk merge queue config means /trunk merge, and
                    anything else merges directly. Until it can read main,
                    nothing merges. Before it pushes to a pull request it
                    queued, Topiary takes it out of the queue.
                  </span>
                </label>
              )}
              {(editingBoard.integration ?? "local") === "github-pr" && (
                <label className="mt-4 flex items-start gap-2 text-xs">
                  <input
                    type="checkbox"
                    aria-label="Merge automatically"
                    checked={editingBoard.autoMergeEnabled ?? false}
                    disabled={busy}
                    onChange={(event) => {
                      const autoMergeEnabled = event.target.checked;
                      void action(async () => {
                        const updated = await api<Board>(
                          `/boards/${editingBoard.id}/settings`,
                          {
                            method: "PATCH",
                            body: JSON.stringify({ autoMergeEnabled }),
                          },
                        );
                        setBoards((previous) =>
                          previous.map((item) =>
                            item.id === updated.id ? updated : item,
                          ),
                        );
                        setEditingBoard(updated);
                      });
                    }}
                    className="mt-0.5 accent-primary"
                  />
                  <span>
                    Merge automatically
                    <span className="block text-muted-foreground">
                      Topiary merges a card&apos;s pull request, or queues it,
                      once the agent reviewer approved its latest attempt, you
                      ticked every check it left for you, the head is the commit
                      Topiary pushed, GitHub reports no conflict and its checks
                      pass. It pauses while main&apos;s latest commit fails its
                      checks.
                    </span>
                  </span>
                </label>
              )}
              <LocalMerges
                boardId={editingBoard.id}
                integration={editingBoard.integration ?? "local"}
                onChanged={refresh}
              />
            </div>
          )}
          {pickupBoard && (
            <div className="mt-8 border-t border-border pt-5 text-sm">
              <div className="font-medium">Limits</div>
              <p className="mt-2 text-xs text-muted-foreground">
                {pickupBoard.limitsEnabled
                  ? "On: the daily start limit, the daily cost budget, the per-run cost limit and the agent reviewer's diff caps below apply."
                  : "Off: no daily start limit, cost budget, per-run cost limit or review diff caps. Concurrency, the run time limit and loop guards (send-back, CI-fix and retry caps) always apply."}
              </p>
              <Button
                className="mt-3"
                variant={pickupBoard.limitsEnabled ? "secondary" : "main"}
                disabled={busy}
                onClick={() =>
                  void action(async () => {
                    updateBoard(
                      await api<Board>(`/boards/${pickupBoard.id}/settings`, {
                        method: "PATCH",
                        body: JSON.stringify({
                          limitsEnabled: !pickupBoard.limitsEnabled,
                        }),
                      }),
                    );
                  })
                }
              >
                {pickupBoard.limitsEnabled
                  ? "Turn limits off"
                  : "Turn limits on"}
              </Button>
              <label className="mt-3 flex items-center gap-2 text-xs">
                Run time limit (minutes)
                <input
                  type="number"
                  inputMode="numeric"
                  min={runTimeoutMinutes.min}
                  max={runTimeoutMinutes.max}
                  step={1}
                  aria-label="Run time limit (minutes)"
                  key={`runTimeoutMinutes-${pickupBoard.id}-${pickupBoard.runTimeoutMinutes ?? runTimeoutMinutes.default}`}
                  defaultValue={
                    pickupBoard.runTimeoutMinutes ?? runTimeoutMinutes.default
                  }
                  disabled={busy}
                  onBlur={(event) => {
                    const saved =
                      pickupBoard.runTimeoutMinutes ??
                      runTimeoutMinutes.default;
                    const value = Number(event.target.value);
                    if (event.target.value.trim() === "" || value === saved) {
                      event.target.value = String(saved);
                      return;
                    }
                    try {
                      validateRunTimeoutMinutes(value);
                    } catch (error) {
                      event.target.value = String(saved);
                      setError(
                        error instanceof Error ? error.message : String(error),
                      );
                      return;
                    }
                    // A refused save puts the stored value back, so the field never shows a limit that isn't in force.
                    const input = event.target;
                    void action(async () => {
                      updateBoard(
                        await api<Board>(`/boards/${pickupBoard.id}/settings`, {
                          method: "PATCH",
                          body: JSON.stringify({ runTimeoutMinutes: value }),
                        }),
                      );
                    }).then((stored) => {
                      if (!stored) input.value = String(saved);
                    });
                  }}
                  className="w-20 rounded-md border border-border bg-background px-2 py-1 tabular-nums"
                />
                <span className="text-muted-foreground">
                  Always applies. Ten minutes before, the agent is asked for its
                  report.
                </span>
              </label>
              <label className="mt-3 flex items-center gap-2 text-xs">
                Reviewer send-backs
                <input
                  type="number"
                  inputMode="numeric"
                  min={reviewerSendBackLimit.min}
                  max={reviewerSendBackLimit.max}
                  step={1}
                  aria-label="Reviewer send-backs"
                  key={`reviewerSendBackLimit-${pickupBoard.id}-${pickupBoard.reviewerSendBackLimit}`}
                  defaultValue={pickupBoard.reviewerSendBackLimit}
                  disabled={busy}
                  onBlur={(event) => {
                    const saved = pickupBoard.reviewerSendBackLimit;
                    const value = Number(event.target.value);
                    if (
                      event.target.value.trim() === "" ||
                      !Number.isSafeInteger(value) ||
                      value < reviewerSendBackLimit.min ||
                      value > reviewerSendBackLimit.max ||
                      value === saved
                    ) {
                      event.target.value = String(saved);
                      return;
                    }
                    const input = event.target;
                    void action(async () => {
                      updateBoard(
                        await api<Board>(`/boards/${pickupBoard.id}/settings`, {
                          method: "PATCH",
                          body: JSON.stringify({
                            reviewerSendBackLimit: value,
                          }),
                        }),
                      );
                    }).then((stored) => {
                      if (!stored) input.value = String(saved);
                    });
                  }}
                  className="w-20 rounded-md border border-border bg-background px-2 py-1 tabular-nums"
                />
                <span className="text-muted-foreground">
                  Always applies. After this many, the agent reviewer's next
                  request for changes comes to you.
                </span>
              </label>
              {pickupBoard.limitsEnabled && (
                <>
                  <label className="mt-3 flex items-center gap-2 text-xs">
                    Automatic starts per 24 hours{" "}
                    <Select
                      className="w-auto"
                      aria-label="Auto pickup daily start limit"
                      value={pickupBoard.pickupDailyLimit}
                      disabled={busy}
                      onChange={async (event) => {
                        const limit = Number(event.target.value);
                        if (
                          (limit === 0 ||
                            limit > pickupBoard.pickupDailyLimit) &&
                          pickupBoard.autoPickupEnabled &&
                          !(await confirmAction(
                            `Raise automatic starts to ${limit === 0 ? "no limit" : `${limit} per 24 hours`} for ${pickupBoard.repo}? Ready cards may start immediately and spend model tokens.`,
                          ))
                        )
                          return;
                        void action(async () => {
                          const updated = await api<Board>(
                            `/boards/${pickupBoard.id}/settings`,
                            {
                              method: "PATCH",
                              body: JSON.stringify({
                                pickupDailyLimit: limit,
                              }),
                            },
                          );
                          updateBoard(updated);
                        });
                      }}
                    >
                      <option value={0}>No limit</option>
                      {Array.from({ length: 99 }, (_, index) => index + 1).map(
                        (limit) => (
                          <option key={limit} value={limit}>
                            {limit}
                          </option>
                        ),
                      )}
                    </Select>
                  </label>
                  <p className="mt-2 text-xs text-muted-foreground">
                    {pickupBoard.pickupDailyLimit === 0
                      ? `${pickupBoard.autoPickupStarts} starts in the rolling day (no limit).`
                      : `${pickupBoard.autoPickupStarts} / ${pickupBoard.pickupDailyLimit} starts in the rolling day.`}
                    {pickupBoard.autoPickupNextAt &&
                      ` Next slot around ${date(pickupBoard.autoPickupNextAt)}.`}
                  </p>
                  <form
                    className="mt-3 flex flex-wrap items-center gap-2 text-xs"
                    onSubmit={(event) => saveCostBudget(event, pickupBoard)}
                  >
                    <label className="flex items-center gap-2">
                      Daily cost budget (USD){" "}
                      <input
                        aria-label="Auto pickup daily cost budget"
                        inputMode="decimal"
                        placeholder="Off"
                        value={budgetDraft}
                        disabled={busy}
                        onChange={(event) => setBudgetDraft(event.target.value)}
                        className="w-24 rounded-md border border-border bg-background px-2 py-1"
                      />
                    </label>
                    <Button
                      type="submit"
                      variant="secondary"
                      size="sm"
                      disabled={
                        busy ||
                        budgetDraft.trim() ===
                          (savedBudget === null ? "" : String(savedBudget))
                      }
                    >
                      Save budget
                    </Button>
                  </form>
                  <p className="mt-2 text-xs text-muted-foreground">
                    {formatCost(pickupBoard.cost24h ?? 0)} spent in the last 24
                    hours
                    {typeof pickupBoard.pickupCostBudget === "number"
                      ? ` of ${formatCost(pickupBoard.pickupCostBudget)}.`
                      : "."}{" "}
                    Leave blank for no budget. When spend reaches the budget,
                    auto pickup waits. Running work and manual starts continue.
                  </p>
                  <label className="mt-3 flex items-center gap-2 text-xs">
                    Cost limit per run (USD)
                    <input
                      inputMode="decimal"
                      placeholder="Off"
                      aria-label="Cost limit per run (USD)"
                      key={`runCostLimit-${pickupBoard.id}-${pickupBoard.runCostLimit ?? ""}`}
                      defaultValue={pickupBoard.runCostLimit ?? ""}
                      disabled={busy}
                      onBlur={(event) => {
                        const saved = pickupBoard.runCostLimit ?? null;
                        const text = event.target.value
                          .trim()
                          .replace(/^\$/, "");
                        const value = text ? Number(text) : null;
                        if (value === saved) return;
                        let limit: number | null;
                        try {
                          limit = validateRunCostLimit(value);
                        } catch (error) {
                          event.target.value =
                            saved === null ? "" : String(saved);
                          setError(
                            error instanceof Error
                              ? error.message
                              : String(error),
                          );
                          return;
                        }
                        const input = event.target;
                        void action(async () => {
                          updateBoard(
                            await api<Board>(
                              `/boards/${pickupBoard.id}/settings`,
                              {
                                method: "PATCH",
                                body: JSON.stringify({ runCostLimit: limit }),
                              },
                            ),
                          );
                        }).then((stored) => {
                          if (!stored)
                            input.value = saved === null ? "" : String(saved);
                        });
                      }}
                      className="w-24 rounded-md border border-border bg-background px-2 py-1"
                    />
                    <span className="text-muted-foreground">
                      Leave blank for no limit. A run that spends more is
                      stopped and marked Failed.
                    </span>
                  </label>
                  {pickupBoard.autoPickupEnabled &&
                    pickupBoard.pickupDailyLimit > 0 &&
                    pickupBoard.autoPickupStarts >=
                      pickupBoard.pickupDailyLimit && (
                      <Button
                        className="mt-2"
                        variant="secondary"
                        disabled={busy}
                        onClick={() => resetPickupLimit(pickupBoard)}
                      >
                        Reset start limit
                      </Button>
                    )}
                  <label className="mt-3 flex items-center gap-2 text-xs">
                    Largest diff the agent reviewer takes (files)
                    <input
                      type="number"
                      min={0}
                      step={1}
                      aria-label="Largest diff the agent reviewer takes (files)"
                      key={`autoReviewMaxFiles-${pickupBoard.id}-${pickupBoard.autoReviewMaxFiles ?? 40}`}
                      defaultValue={pickupBoard.autoReviewMaxFiles ?? 40}
                      disabled={busy}
                      onBlur={(event) => {
                        const value = Number(event.target.value);
                        if (
                          event.target.value.trim() === "" ||
                          !Number.isSafeInteger(value) ||
                          value < 0 ||
                          value === (pickupBoard.autoReviewMaxFiles ?? 40)
                        ) {
                          event.target.value = String(
                            pickupBoard.autoReviewMaxFiles ?? 40,
                          );
                          return;
                        }
                        void action(async () => {
                          updateBoard(
                            await api<Board>(
                              `/boards/${pickupBoard.id}/settings`,
                              {
                                method: "PATCH",
                                body: JSON.stringify({
                                  autoReviewMaxFiles: value,
                                }),
                              },
                            ),
                          );
                        });
                      }}
                      className="w-28 rounded-md border border-border bg-background px-2 py-1"
                    />
                    <span className="text-muted-foreground">
                      Changed files; 0 means no limit. Larger diffs go to a
                      person.
                    </span>
                  </label>
                  <label className="mt-3 flex items-center gap-2 text-xs">
                    Largest diff the agent reviewer takes (characters)
                    <input
                      type="number"
                      min={0}
                      step={1}
                      aria-label="Largest diff the agent reviewer takes (characters)"
                      key={`autoReviewMaxPatchChars-${pickupBoard.id}-${pickupBoard.autoReviewMaxPatchChars ?? 100000}`}
                      defaultValue={
                        pickupBoard.autoReviewMaxPatchChars ?? 100000
                      }
                      disabled={busy}
                      onBlur={(event) => {
                        const value = Number(event.target.value);
                        if (
                          event.target.value.trim() === "" ||
                          !Number.isSafeInteger(value) ||
                          value < 0 ||
                          value ===
                            (pickupBoard.autoReviewMaxPatchChars ?? 100000)
                        ) {
                          event.target.value = String(
                            pickupBoard.autoReviewMaxPatchChars ?? 100000,
                          );
                          return;
                        }
                        void action(async () => {
                          updateBoard(
                            await api<Board>(
                              `/boards/${pickupBoard.id}/settings`,
                              {
                                method: "PATCH",
                                body: JSON.stringify({
                                  autoReviewMaxPatchChars: value,
                                }),
                              },
                            ),
                          );
                        });
                      }}
                      className="w-28 rounded-md border border-border bg-background px-2 py-1"
                    />
                    <span className="text-muted-foreground">
                      Patch characters; 0 means no limit. Larger diffs go to a
                      person.
                    </span>
                  </label>
                </>
              )}
            </div>
          )}
          {pickupBoard && (
            <div className="mt-8 border-t border-border pt-5 text-sm">
              <div className="font-medium">Auto pickup</div>
              <p className="mt-2 text-xs text-muted-foreground">
                Topiary starts Ready cards in priority order, up to the
                concurrent run limit. Manual runs count toward that limit. A
                failed card waits in Failed, and an interrupted run pauses auto
                pickup. Each run can spend model tokens. To cap daily starts and
                spend, turn on Limits above. To stop new starts, turn off auto
                pickup. Runs in progress continue.
              </p>
              <label className="mt-4 flex items-center gap-2 text-xs">
                Concurrent runs{" "}
                <Select
                  className="w-auto"
                  aria-label="Auto pickup concurrency"
                  value={pickupBoard.pickupConcurrency}
                  disabled={busy}
                  onChange={(event) => {
                    const limit = Number(event.target.value);
                    void action(async () => {
                      const updated = await api<Board>(
                        `/boards/${pickupBoard.id}/settings`,
                        {
                          method: "PATCH",
                          body: JSON.stringify({ pickupConcurrency: limit }),
                        },
                      );
                      updateBoard(updated);
                    });
                  }}
                >
                  {[1, 2, 3, 4].map((limit) => (
                    <option key={limit} value={limit}>
                      {limit}
                    </option>
                  ))}
                </Select>
              </label>
              <Button
                className="mt-3"
                variant={pickupBoard.autoPickupEnabled ? "secondary" : "main"}
                disabled={busy}
                onClick={async () => {
                  const enable = !pickupBoard.autoPickupEnabled;
                  if (
                    enable &&
                    !(await confirmAction(
                      `Turn on auto pickup for ${pickupBoard.repo}? Paid Pi runs can start without another click, and Ready cards may start immediately. Pickup follows this board's settings on the server. With Limits on, each limit that is set applies on its own: the daily start limit caps automatic starts, and the cost budget stops new starts once spend reaches it, without stopping runs already in progress. With Limits off, nothing caps automatic starts or spend.`,
                    ))
                  )
                    return;
                  void action(async () => {
                    const updated = await api<Board>(
                      `/boards/${pickupBoard.id}/settings`,
                      {
                        method: "PATCH",
                        body: JSON.stringify({ autoPickupEnabled: enable }),
                      },
                    );
                    updateBoard(updated);
                  });
                }}
              >
                {pickupBoard.autoPickupEnabled
                  ? "Turn off auto pickup"
                  : "Turn on auto pickup"}
              </Button>
              {pickupBoard.autoPickupError && (
                <p role="alert" className="mt-2 text-xs text-destructive">
                  Paused: {pickupBoard.autoPickupError}
                </p>
              )}
            </div>
          )}
          {editingBoard && (
            <div className="mt-8 border-t border-border pt-5 text-sm">
              <div className="font-medium">Unattended review</div>
              <p className="mt-2 text-xs text-muted-foreground">
                A Pi reviewer with full tools checks new Review cards in their
                worktrees and runs the repository's checks. It can send a card
                back to its implementer. When it approves, a pull request board
                opens the pull request, and a local board waits for your
                Approve. Nothing merges into main without you. With automatic
                pull requests on, a card the reviewer hands to a person still
                gets a pull request with its findings. Unattended review does
                not start Ready cards. To start them, turn on Auto pickup above.
              </p>
              <label className="mt-3 flex items-center gap-2 text-xs">
                Agent reviews at the same time
                <Select
                  className="w-auto"
                  aria-label="Agent review concurrency"
                  value={editingBoard.autoReviewConcurrency ?? 1}
                  disabled={busy}
                  onChange={(event) =>
                    void action(async () => {
                      updateBoard(
                        await api<Board>(
                          `/boards/${editingBoard.id}/settings`,
                          {
                            method: "PATCH",
                            body: JSON.stringify({
                              autoReviewConcurrency: Number(event.target.value),
                            }),
                          },
                        ),
                      );
                    })
                  }
                >
                  {[1, 2, 3, 4].map((count) => (
                    <option key={count} value={count}>
                      {count}
                    </option>
                  ))}
                </Select>
              </label>
              <Button
                className="mt-3"
                variant={editingBoard.autoReviewEnabled ? "secondary" : "main"}
                disabled={busy}
                onClick={async () => {
                  const enable = !editingBoard.autoReviewEnabled;
                  if (
                    enable &&
                    !(await confirmAction(
                      `Turn on unattended review for ${editingBoard.repo}? This may spend model tokens. It reviews only runs that finish after you turn it on.`,
                    ))
                  )
                    return;
                  void action(async () => {
                    updateBoard(
                      await api<Board>(`/boards/${editingBoard.id}/settings`, {
                        method: "PATCH",
                        body: JSON.stringify({ autoReviewEnabled: enable }),
                      }),
                    );
                  });
                }}
              >
                {editingBoard.autoReviewEnabled
                  ? "Turn off unattended review"
                  : "Turn on unattended review"}
              </Button>
              {editingBoard.autoReviewEnabled && (
                <p className="mt-2 text-xs text-primary">
                  On since{" "}
                  {editingBoard.autoReviewEnabledAt &&
                    date(editingBoard.autoReviewEnabledAt)}
                  .
                </p>
              )}
            </div>
          )}
          {editingBoard && (
            <div className="mt-8 border-t border-border pt-5 text-sm">
              <div className="font-medium">Pi models</div>
              <p className="mt-2 text-xs text-muted-foreground">
                Overrides for this repository's Pi runs. Blank fields inherit
                the global setting from Settings. Card retries sets the model
                for a card's second and later attempts, after a failure,
                send-back or CI fix. Leave it blank to use Card runs for every
                attempt.
              </p>
              <AgentModelFields
                key={`${editingBoard.id}-${JSON.stringify(editingBoard.agentModels)}`}
                scope="repository"
                value={editingBoard.agentModels ?? emptyAgentModels()}
                inherited={settings?.agentModels ?? emptyAgentModels()}
                disabled={busy}
                onSave={(agentModels) =>
                  void action(async () => {
                    const updated = await api<Board>(
                      `/boards/${editingBoard.id}/settings`,
                      {
                        method: "PATCH",
                        body: JSON.stringify({ agentModels }),
                      },
                    );
                    setBoards((previous) =>
                      previous.map((item) =>
                        item.id === updated.id ? updated : item,
                      ),
                    );
                    setEditingBoard(updated);
                  })
                }
              />
            </div>
          )}
          {editingBoard && (
            <div className="mt-8 border-t border-border pt-5">
              <div className="text-sm font-medium">Remove repository</div>
              <p className="mt-1 text-xs text-muted-foreground">
                Hides this board. Cards, runs, and worktrees stay on disk. Add
                the repository again to restore them.
              </p>
              <Button
                variant="main"
                className="mt-4"
                disabled={busy}
                onClick={() => removeBoard(editingBoard)}
              >
                Remove repository from Topiary
              </Button>
            </div>
          )}
        </DialogContent>
      </Dialog>
      <Dialog
        open={creating || !!editing}
        onOpenChange={(open) => {
          if (!open) {
            setCreating(false);
            setEditing(null);
          }
        }}
      >
        <DialogContent>
          <DialogTitle className="text-lg font-semibold tracking-tight">
            {editing ? "Edit card" : "New card"}
          </DialogTitle>
          <DialogDescription className="mt-1 text-sm text-muted-foreground">
            Work in {editing?.repo ?? currentBoard?.repo}.
          </DialogDescription>
          <CardForm
            key={editing?.id ?? "new"}
            initial={editing ?? undefined}
            autoPickup={!!currentBoard?.autoPickupEnabled}
            onSubmit={async ({ files, triage, draft, ...value }) => {
              // A failure goes back to the form, which shows it inside the dialog: the page's alert is hidden from
              // screen readers while the dialog is open.
              setBusy(true);
              try {
                if (editing) {
                  const owner = boards.find(
                    (item) => item.repo === editing.repo,
                  )?.id;
                  const saved = await api<Card>(
                    `/boards/${owner}/cards/${editing.id}`,
                    { method: "PATCH", body: JSON.stringify(value) },
                  );
                  setEditing(null);
                  setSelected(saved.id);
                  refresh();
                  return;
                }
                // Files go up first and one keyed create makes the card with them, in its lane. No half-made card
                // exists while uploads run, and a retry after a lost reply gets back the card the first try made.
                const { cards, signal } = draft;
                try {
                  // The board is read now, not when the dialog opened: browser Back can change it while it is open.
                  const { card, earlier } = await cards.create(
                    boardId!,
                    { ...value, triage, files },
                    signal,
                  );
                  if (earlier) {
                    // The draft was edited after a lost reply, and the try before the edits made a card. The dialog
                    // stays open with the edits.
                    refresh();
                    // The status is where the card is now: pickup may have started it since.
                    return `"${card.title}" was created before your edits and is in ${laneName(card.status)} now. Create card again to add this draft as another card.`;
                  }
                  setCreating(false);
                  setSelected(card.id);
                  refresh();
                } catch (error) {
                  // Closing the dialog cancelled this create; its late result must not touch the next dialog.
                  if (!signal.aborted) throw error;
                }
              } finally {
                setBusy(false);
              }
            }}
            busy={busy}
          />
        </DialogContent>
      </Dialog>
      {!showShortcuts && leaderPending && (
        <div
          role="status"
          aria-label="Go to"
          className="fixed right-3 bottom-3 z-40 rounded-md border bg-card/60 px-3 py-2 text-xs backdrop-blur-md"
        >
          <div className="mb-1 text-muted-foreground">
            <kbd className="rounded border bg-muted px-1 font-mono text-[11px]">
              g
            </kbd>{" "}
            then…
          </div>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
            {shortcutList
              .filter(([keys]) => keys.startsWith("g "))
              .map(([keys, label]) => (
                <Fragment key={keys}>
                  <dt>
                    <kbd className="rounded border bg-muted px-1 font-mono text-[11px]">
                      {keys.split(" ").at(-1)}
                    </kbd>
                  </dt>
                  <dd>{label.replace(/^Go to /, "")}</dd>
                </Fragment>
              ))}
          </dl>
        </div>
      )}
      {!showShortcuts && !leaderPending && (
        <button
          type="button"
          onClick={() => setShowShortcuts(true)}
          className={cn(
            "fixed right-3 bottom-3 z-40 flex items-center gap-1.5 rounded-md border bg-card/60 px-2 py-1 text-xs text-muted-foreground opacity-60 backdrop-blur-md transition-opacity hover:opacity-100",
            view === "nursery" && "max-lg:hidden",
          )}
        >
          Press
          <kbd className="rounded border bg-muted px-1 font-mono text-[11px]">
            ?
          </kbd>
          for shortcuts
        </button>
      )}
      <CommandPalette
        open={palette.open}
        onOpenChange={(open) => setPalette((current) => ({ ...current, open }))}
        groups={paletteGroups}
      />
      <Dialog open={showShortcuts} onOpenChange={setShowShortcuts}>
        <DialogContent aria-label="Keyboard shortcuts">
          <DialogTitle className="text-lg font-semibold tracking-tight">
            Keyboard shortcuts
          </DialogTitle>
          <DialogDescription className="mt-1 text-sm text-muted-foreground">
            Shortcuts are off while you type in a field.
          </DialogDescription>
          <dl className="mt-5 grid grid-cols-[auto_1fr] items-center gap-x-6 gap-y-2 text-sm">
            {shortcutList.map(([keys, label]) => (
              <Fragment key={label}>
                <dt className="flex gap-1">
                  {keys.split(" ").map((part, index) =>
                    shortcutJoiners.has(part) ? (
                      <span
                        key={index}
                        className="self-center text-xs text-muted-foreground"
                      >
                        {part}
                      </span>
                    ) : (
                      <kbd
                        key={index}
                        className="rounded border border-border bg-background/70 px-1.5 py-0.5 font-mono text-xs"
                      >
                        {part}
                      </kbd>
                    ),
                  )}
                </dt>
                <dd>{label}</dd>
              </Fragment>
            ))}
          </dl>
        </DialogContent>
      </Dialog>
      {detailBoardId && selected && (
        <CardDetails
          key={selected}
          boardId={detailBoardId}
          board={boards.find((item) => item.id === detailBoardId)}
          card={card}
          boardCards={scopeCards.filter((item) => item.repo === card?.repo)}
          onOpenCard={setSelected}
          onOpenPullRequest={(() => {
            const owner = boards.find((item) => item.id === detailBoardId);
            return owner && card?.prNumber && supportsPullRequests(owner)
              ? () => {
                  setSelected(null);
                  openPulls(owner.id, card.prNumber ?? null);
                }
              : undefined;
          })()}
          settings={settings}
          conflict={mergeConflicts.find((item) => item.cardId === selected)}
          queue={
            reviewQueue && selected
              ? {
                  position: reviewQueue.indexOf(selected) + 1,
                  total: reviewQueue.length,
                  onNext: advanceQueue,
                }
              : undefined
          }
          onClose={() => {
            setSelected(null);
            setReviewQueue(null);
          }}
          onEdit={(item) => {
            setEditing(item);
            setSelected(null);
          }}
          onRefresh={refresh}
          onCardUpdated={(next) =>
            setCards((previous) =>
              previous.map((item) => (item.id === next.id ? next : item)),
            )
          }
          onError={setError}
          onConflict={(conflict) =>
            setMergeConflicts((previous) =>
              conflict
                ? [
                    ...previous.filter(
                      (item) => item.cardId !== conflict.cardId,
                    ),
                    conflict,
                  ]
                : previous.filter((item) => item.cardId !== selected),
            )
          }
        />
      )}
    </div>
  );
}
function PullRequestBadge({
  card,
  onOpen,
}: {
  card: Card;
  onOpen?: () => void;
}) {
  return (
    <Badge
      tone={
        card.prState === "MERGED"
          ? "success"
          : card.prState === "CLOSED" || card.prChecks === "failing"
            ? "danger"
            : "neutral"
      }
      hollow={card.prState === "OPEN" && card.prChecks === "pending"}
      data-testid="pr-badge"
      role={onOpen ? "link" : undefined}
      onClick={
        onOpen
          ? (event) => {
              event.stopPropagation();
              onOpen();
            }
          : undefined
      }
      title={[
        card.prUrl,
        card.prState?.toLowerCase(),
        card.prChecks && `checks ${card.prChecks}`,
        card.prError,
      ]
        .filter(Boolean)
        .join(" \u00b7 ")}
    >
      PR #{card.prNumber}
      {card.prChecks && card.prState === "OPEN"
        ? ` \u00b7 ${card.prChecks}`
        : ""}
    </Badge>
  );
}
function OriginMainBadge({ state }: { state: "pushed" | "local" }) {
  return (
    <Badge
      tone={state === "pushed" ? "success" : "warning"}
      data-testid="origin-main-badge"
      title={
        state === "pushed"
          ? "The merge commit is on origin/main, as of the last fetch"
          : "Merged into local main only; origin/main did not have it at the last fetch. Push main to publish it"
      }
    >
      {state === "pushed" ? "On origin/main" : "Merged locally, not pushed"}
    </Badge>
  );
}
/** Says a Review card is your turn, who has it if not, or that a running agent may be stuck or has been quiet. */
function ActivityBadge({
  card,
  activity,
  split,
}: {
  card: Card;
  activity: ReturnType<typeof cardActivity>;
  /** The board splits Review into lanes named for the wait, so a tile skips a badge its lane already says. */
  split: boolean;
}) {
  if (card.status === "interrupted")
    return (
      <Badge tone="warning" data-testid="activity-badge">
        Interrupted
      </Badge>
    );
  if (card.status === "review" && card.reviewWait && split) {
    if (card.reviewWait === "agent_review" && card.reviewQueue)
      return (
        <Badge
          tone="neutral"
          data-testid="activity-badge"
          title={reviewWaitText(card)}
        >
          Queued {card.reviewQueue.position} of {card.reviewQueue.of}
        </Badge>
      );
    if (card.reviewWait === "agent_review" || card.reviewWait === "github")
      return null;
  }
  if (card.status === "review" && card.reviewWait)
    return (
      <Badge
        tone="neutral"
        hollow={activity === "working"}
        data-testid="activity-badge"
      >
        {reviewWaitText(card)}
      </Badge>
    );
  if (agentApproved(card))
    return (
      <Badge
        tone="success"
        data-testid="activity-badge"
        title="The agent reviewer approved this attempt; Approve merges it"
      >
        {reviewActionText(card)}
      </Badge>
    );
  if (needsYourReview(card))
    return (
      <Badge
        tone="success"
        data-testid="activity-badge"
        title={
          card.reviewAction === "accept_findings"
            ? "The run changed no files; accept its findings to finish the card"
            : card.reviewAction === "pr_ready"
              ? "The run's changes are ready for you to review and approve"
              : card.reviewAction === "changes_requested"
                ? "The agent reviewer asked for changes and the card is out of reruns; see its Reviews tab"
                : card.reviewAction === "review_stopped"
                  ? "The agent review stopped before a verdict; Review again may be all it needs"
                  : card.reviewAction === "needs_you"
                    ? "The agent reviewer left this attempt for you; see its Reviews tab"
                    : card.reviewAction === "resolve_threads"
                      ? "Checks pass, and only unresolved review threads stop the pull request merging; resolve them on GitHub"
                      : "Ready for your review"
        }
      >
        {reviewActionText(card) || "Your turn"}
      </Badge>
    );
  if (card.status === "running" && card.stuck)
    return (
      <Badge
        tone="warning"
        data-testid="activity-badge"
        title={`The run ${card.stuck}. Topiary told the agent to try a different approach. Check the attempt log, and stop the run if it repeats the same steps.`}
      >
        May be stuck
      </Badge>
    );
  if (activity === "working")
    return (
      <span
        data-testid="activity-badge"
        className="small-print inline-flex items-center gap-1.5 text-ink"
        title={
          card.live
            ? `Turn ${card.live.turn}: the agent's latest tool call, started ${date(card.live.since)}`
            : "The agent is starting"
        }
      >
        <Grow offset={spread(card.id)} />
        {card.live
          ? // Under a minute the age would read "0m"; the tool alone says enough.
            Date.now() - Date.parse(card.live.since) < 60_000
            ? card.live.tool
            : `${card.live.tool} · ${ago(card.live.since)}`
          : "Starting"}
      </span>
    );
  if (activity !== "quiet" || !card.lastActivityAt) return null;
  const minutes = Math.round(
    (Date.now() - Date.parse(card.lastActivityAt)) / 60_000,
  );
  return (
    <Badge
      tone="warning"
      hollow
      data-testid="activity-badge"
      title="The agent has not reported anything for a while. A long command can be quiet. If it stays quiet, check the attempt log."
    >
      Quiet {minutes}m
    </Badge>
  );
}

/** A Review card that has sat past its board's threshold, so its work has likely drifted from main. */
function StaleBadge({ card }: { card: Card }) {
  const days = reviewAgeDays(card) ?? 0;
  return (
    <Badge
      tone="warning"
      data-testid="stale-badge"
      title={`In Review for ${days} ${days === 1 ? "day" : "days"}, so main has probably changed. Approve it, move it to Ready for a new attempt on current main, or close it.`}
    >
      Stale {days}d
    </Badge>
  );
}

/** Names the first unfinished card this one waits on, so you can see what has to finish before it starts. */
function WaitingBadge({ waiting }: { waiting: Card[] }) {
  return (
    <Badge
      tone="info"
      hollow
      data-testid="waiting-badge"
      className="max-w-full min-w-0 [&>span:first-child]:shrink-0"
      title={
        waiting.length
          ? `Starts after ${waiting.map((item) => item.title).join(", ")} ${waiting.length === 1 ? "is" : "are"} Done`
          : "Starts after the cards it depends on are Done"
      }
    >
      {waiting.length ? (
        <>
          After{" "}
          <span className="truncate font-sans text-xs tracking-normal text-ink-muted normal-case">
            {waiting[0].title}
          </span>
          {waiting.length > 1 && (
            <span className="shrink-0">+{waiting.length - 1}</span>
          )}
        </>
      ) : (
        "Waiting"
      )}
    </Badge>
  );
}
function PriorityNumber({ priority }: { priority: Priority }) {
  return (
    <span
      data-testid="priority-badge"
      title={priorityLabel(priority)}
      className={`font-mono text-[11px] font-medium ${priorityTone(priority)}`}
    >
      {priority > 0 ? `↑${priority}` : `↓${-priority}`}
    </span>
  );
}
/** Keys are space-separated; "or", "then" and "+" between them read as words, so a sequence, a choice and a chord look different. */
const shortcutJoiners = new Set(["or", "then", "+"]);
const shortcutList: [string, string][] = [
  ["n", "New card"],
  ["j or k", "Next / previous card"],
  ["h or l", "Card in previous / next lane"],
  ["Enter", "Open focused card"],
  ["/", "Search cards"],
  ["g then t", "Go to Today"],
  ["g then n", "Go to Nursery"],
  ["g then b", "Go to Board"],
  ["g then p", "Go to Pull requests"],
  ["g then s", "Go to Statistics"],
  ["g then l", "Go to Logs"],
  [`${modKey} + K`, "Command palette"],
  [`${modKey} + Enter`, "Create or save card in the form"],
  ["?", "Show or hide keyboard shortcuts"],
];
/**
 * The images on a paste. Office apps put a rendered image next to copied text; when the paste has text, the text
 * wins and nothing is attached.
 */
function pastedImages(data: DataTransfer): File[] {
  if (data.getData("text/plain")) return [];
  return [...data.files].filter((file) => file.type.startsWith("image/"));
}
/**
 * `pasted` with each generic clipboard name ("image.png") replaced by `pasted-image-N`, taking the lowest N that no
 * file in `pending` or earlier in this paste uses, so removing one and pasting again never repeats a name.
 */
function namePastedImages(pasted: File[], pending: File[]): File[] {
  const taken = new Set(pending.map((file) => file.name));
  return pasted.map((file) => {
    if (file.name && !/^image\.\w+$/i.test(file.name)) return file;
    const extension = file.type.split("/")[1]?.split("+")[0] || "png";
    let number = 1;
    while (taken.has(`pasted-image-${number}.${extension}`)) number++;
    const name = `pasted-image-${number}.${extension}`;
    taken.add(name);
    return new File([file], name, {
      type: file.type,
      lastModified: file.lastModified,
    });
  });
}
// A pending file's list key. An index key would hand a removed file's focused Remove button to the next file.
const fileKeys = new WeakMap<File, number>();
let nextFileKey = 0;
const fileKey = (file: File) => {
  if (!fileKeys.has(file)) fileKeys.set(file, ++nextFileKey);
  return fileKeys.get(file)!;
};
/** What one opening of the new-card dialog keeps across retries of Create. */
type Draft = {
  /** Uploads each file once per board and keys the create (see `CardDraft`). */
  cards: CardDraft;
  /** Aborted when the dialog closes. */
  signal: AbortSignal;
};

function CardForm({
  onSubmit,
  busy,
  initial,
  autoPickup,
}: {
  /** Resolves with a note to show in the still-open form, such as which card an earlier try made. */
  onSubmit: (value: {
    title: string;
    body: string;
    priority: Priority;
    files: File[];
    /** Start the new card in Triage instead of Ready. */
    triage: boolean;
    draft: Draft;
  }) => Promise<string | void>;
  busy: boolean;
  initial?: Card;
  autoPickup: boolean;
}) {
  const [title, setTitle] = useState(initial?.title ?? "");
  const [body, setBody] = useState(initial?.body ?? "");
  const [priority, setPriority] = useState<Priority>(initial?.priority ?? 0);
  const [files, setFiles] = useState<File[]>([]);
  const [triage, setTriage] = useState(false);
  // One create and one upload per file for each time the dialog opens, however often Create is retried. Closing the
  // dialog aborts what it still has in flight.
  const [cards] = useState(() => new CardDraft(stageUpload));
  const open = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    open.current = controller;
    return () => controller.abort();
  }, []);
  // Cmd/Ctrl+Enter submits even while the button is disabled, so a ref refuses a second submit until the first settles:
  // a duplicate create is a duplicate card, and with pickup on a duplicate paid run.
  const pending = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState("");
  const [note, setNote] = useState("");
  // A new card takes a pasted image wherever focus is while its modal dialog is open, not only inside the form:
  // after Remove, focus is on the dialog, or on the page body in Safari, which doesn't focus a clicked button.
  useEffect(() => {
    if (initial) return;
    const paste = (event: ClipboardEvent) => {
      const pasted = event.clipboardData
        ? pastedImages(event.clipboardData)
        : [];
      // The form is locked while it submits, and the request already holds the files.
      if (!pasted.length || pending.current) return;
      event.preventDefault();
      setFiles((previous) => [
        ...previous,
        ...namePastedImages(pasted, previous),
      ]);
    };
    document.addEventListener("paste", paste);
    return () => document.removeEventListener("paste", paste);
  }, [initial]);
  function submit(event: FormEvent) {
    event.preventDefault();
    if (pending.current) return;
    pending.current = true;
    setSubmitting(true);
    setFailure("");
    setNote("");
    const draft = { cards, signal: open.current!.signal };
    void onSubmit({ title, body, priority, files, triage, draft })
      .then((note) => setNote(note ?? ""))
      .catch((error: unknown) =>
        setFailure(error instanceof Error ? error.message : String(error)),
      )
      .finally(() => {
        pending.current = false;
        setSubmitting(false);
      });
  }
  const input =
    "w-full rounded-md border border-border bg-background px-3 py-2.5 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-primary";
  return (
    <form
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          event.currentTarget.requestSubmit();
        }
      }}
      className="mt-6 space-y-5"
    >
      {/* Locked while submitting: the request already holds these values, so a change now would not be saved. */}
      <fieldset disabled={submitting} className="min-w-0 space-y-5">
        <label className="block text-xs font-medium">
          Title
          <input
            required
            maxLength={200}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="What needs doing?"
            className={`mt-2 ${input}`}
          />
        </label>
        <label className="block text-xs font-medium">
          Description
          <textarea
            value={body}
            maxLength={16000}
            onChange={(e) => setBody(e.target.value)}
            placeholder="Context, acceptance criteria, and anything the agent should know…"
            rows={5}
            className={`mt-2 resize-y ${input}`}
          />
        </label>
        <label className="block text-xs font-medium">
          Priority
          <input
            type="number"
            min={PRIORITY_MIN}
            max={PRIORITY_MAX}
            step={1}
            value={priority}
            onChange={(e) => {
              const next = parsePriorityInput(e.target.value);
              if (next !== null) setPriority(next);
            }}
            className={`mt-2 ${input}`}
          />
          <span className="mt-1 block font-normal text-muted-foreground">
            From {PRIORITY_MIN} to {PRIORITY_MAX}. Higher cards sort first, and
            auto pickup starts them first.
          </span>
        </label>
        {!initial && (
          <div className="text-xs font-medium">
            Attachments
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <FilePicker
                onPick={(picked) =>
                  setFiles((previous) => [...previous, ...picked])
                }
              />
              {files.map((file, index) => (
                <span
                  key={fileKey(file)}
                  className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 font-normal"
                >
                  {file.name} ({formatSize(file.size)})
                  <button
                    type="button"
                    aria-label={`Remove ${file.name}`}
                    onClick={() =>
                      setFiles((previous) =>
                        previous.filter((_, i) => i !== index),
                      )
                    }
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
            <p className="mt-1.5 font-normal text-muted-foreground">
              Or paste an image into the form.
            </p>
          </div>
        )}
        {!initial && (
          <>
            <label className="flex items-center gap-2 text-xs font-medium">
              <input
                type="checkbox"
                className="accent-primary"
                checked={triage}
                onChange={(e) => setTriage(e.target.checked)}
              />
              Start in Triage
            </label>
            <p className="text-xs leading-5 text-muted-foreground">
              {triage
                ? "The card waits in Triage until you move it to Ready."
                : autoPickup
                  ? "The card starts in Ready, and auto pickup may start a run on it soon."
                  : "The card starts in Ready. Creating a card does not start an agent."}
            </p>
          </>
        )}
      </fieldset>
      {failure && (
        <p role="alert" className="text-sm text-destructive">
          {failure}
        </p>
      )}
      {note && (
        <p role="status" className="text-sm">
          {note}
        </p>
      )}
      <div className="flex justify-end">
        <Button variant="main" disabled={busy || submitting} type="submit">
          {initial ? "Save changes" : "Create card"} <Plus size={15} />
        </Button>
      </div>
    </form>
  );
}
