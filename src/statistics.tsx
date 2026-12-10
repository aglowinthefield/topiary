import { useEffect, useState } from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  XAxis,
  YAxis,
} from "recharts";
import { api } from "./api.js";
import { repoName } from "./repo-appearance.js";
import { formatCost } from "./usage.js";
import { formatRoute } from "./route.js";
import { runKindLabels, runKindOrder } from "./run-kinds.js";
import type { Board } from "./model.js";
import type {
  ChurnRow,
  GroupRow,
  InterventionKind,
  InterventionRow,
  Stats,
} from "../shared/wire.js";
import { closeReasonLabels } from "./close-card.js";
import { Card } from "./components/ui/card";
import { Select } from "./components/ui/input";
import { PageHeader } from "./page-header.js";
import { cn } from "./lib/utils";
import {
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "./components/ui/chart";

const ranges = [
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "all", label: "All time" },
];
const compact = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
});
const percent = (value: number | null) =>
  value === null ? "—" : `${Math.round(value * 100)}%`;
const minutes = (value: number | null) => {
  if (value === null) return "—";
  return value < 1
    ? "<1m"
    : value < 60
      ? `${Math.round(value)}m`
      : `${(value / 60).toFixed(1)}h`;
};
const hours = (value: number | null) => {
  if (value === null) return "—";
  return value < 1
    ? `${Math.round(value * 60)}m`
    : value < 48
      ? `${value.toFixed(1)}h`
      : `${(value / 24).toFixed(1)}d`;
};
const day = (value: string) =>
  new Date(`${value}T00:00:00Z`).toLocaleDateString([], {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

const runsConfig = {
  succeeded: { label: "Succeeded", color: "var(--status-review)" },
  failed: { label: "Failed", color: "var(--status-failed)" },
  interrupted: { label: "Interrupted", color: "var(--status-interrupted)" },
} satisfies ChartConfig;
const spendConfig = {
  cost: { label: "Spend", color: "var(--status-running)" },
} satisfies ChartConfig;
const flowConfig = {
  created: { label: "Created", color: "var(--status-ready)" },
  done: { label: "Done", color: "var(--status-review)" },
} satisfies ChartConfig;
const tokenConfig = {
  tokens: { label: "Tokens", color: "var(--status-running)" },
} satisfies ChartConfig;
const agentConfig = {
  cost: { label: "Spend", color: "var(--status-running)" },
} satisfies ChartConfig;

function Tile({
  label,
  value,
  hint,
}: {
  label: string;
  value: string;
  hint?: string;
}) {
  return (
    <Card className="px-5 py-4">
      <div className="small-print text-ink-muted">{label}</div>
      <div className="mt-1.5 text-2xl font-semibold tracking-tight tabular-nums">
        {value}
      </div>
      {hint && <div className="mt-1 text-xs text-ink-muted">{hint}</div>}
    </Card>
  );
}

function Panel({
  title,
  description,
  children,
  className,
}: {
  title: string;
  description?: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <Card className={cn("p-5", className)}>
      <h3 className="text-sm font-medium">{title}</h3>
      {description && (
        <p className="mt-1 text-xs text-ink-muted">{description}</p>
      )}
      <div className="mt-4">{children}</div>
    </Card>
  );
}

function Breakdown({
  title,
  rows,
  label,
}: {
  title: string;
  rows: GroupRow[];
  label: (name: string) => string;
}) {
  return (
    <Panel
      title={title}
      description="Runs in the selected range, most expensive first."
    >
      {rows.length === 0 ? (
        <div className="py-6 text-center text-sm text-ink-muted">
          No runs in this range.
        </div>
      ) : (
        <>
          <ChartContainer
            config={agentConfig}
            className="aspect-auto"
            style={{ height: 40 + rows.slice(0, 8).length * 32 }}
          >
            <BarChart
              data={rows
                .slice(0, 8)
                .map((row) => ({ ...row, name: label(row.name) }))}
              layout="vertical"
              margin={{ left: 0, right: 12 }}
            >
              <CartesianGrid horizontal={false} />
              <YAxis
                dataKey="name"
                type="category"
                tickLine={false}
                axisLine={false}
                width={110}
                tickFormatter={(value: string) =>
                  value.length > 16 ? `${value.slice(0, 15)}…` : value
                }
              />
              <XAxis
                type="number"
                tickLine={false}
                axisLine={false}
                tickFormatter={(value: number) => formatCost(value)}
              />
              <ChartTooltip
                cursor={false}
                content={
                  <ChartTooltipContent
                    valueFormatter={(value) => formatCost(value)}
                  />
                }
              />
              <Bar dataKey="cost" fill="var(--color-cost)" radius={3} />
            </BarChart>
          </ChartContainer>
          <table className="mt-4 w-full text-xs">
            <thead className="small-print text-left text-ink-muted">
              <tr>
                <th className="py-1 font-normal">Name</th>
                <th className="py-1 text-right font-normal">Runs</th>
                <th className="py-1 text-right font-normal">Failed</th>
                <th className="py-1 text-right font-normal">Average run</th>
                <th className="py-1 text-right font-normal">Tokens</th>
                <th className="py-1 text-right font-normal">Spend</th>
              </tr>
            </thead>
            <tbody className="font-mono tabular-nums">
              {rows.map((row) => (
                <tr key={row.name} className="border-t border-hairline">
                  <td
                    className="max-w-40 truncate py-1.5 pr-2 font-sans"
                    title={row.name}
                  >
                    {label(row.name)}
                  </td>
                  <td className="py-1.5 text-right">{row.runs}</td>
                  <td className="py-1.5 text-right">{row.failed}</td>
                  <td className="py-1.5 text-right">
                    {minutes(row.avgMinutes)}
                  </td>
                  <td className="py-1.5 text-right">
                    {compact.format(row.tokens)}
                  </td>
                  <td className="py-1.5 text-right">{formatCost(row.cost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </Panel>
  );
}

const reasonColumns = [
  { key: "verification", label: "Verification" },
  { key: "visual", label: "Visual or device" },
  { key: "writeup", label: "PR write-up" },
  { key: "code", label: "Code" },
] as const;

// In-app navigation, as a notification click does: main.tsx follows popstate.
function openCard(event: React.MouseEvent<HTMLAnchorElement>) {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0)
    return;
  event.preventDefault();
  history.pushState(null, "", event.currentTarget.getAttribute("href"));
  window.dispatchEvent(new PopStateEvent("popstate"));
}

function Churn({ rows, boards }: { rows: ChurnRow[]; boards: Board[] }) {
  const boardIds = new Map(boards.map((item) => [item.repo, item.id]));
  const head = "py-1 pl-3 text-right font-normal";
  return (
    <Panel
      title="Churn"
      description="Per board and week. Rework is spend on runs after a card's first attempt, as a share of run and agent review spend. A send-back can match more than one reason."
    >
      {rows.length === 0 ? (
        <div className="py-6 text-center text-sm text-muted-foreground">
          No runs in this range.
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs" data-testid="churn">
            <thead className="text-left text-muted-foreground">
              <tr>
                <th className="py-1 font-normal">Week of</th>
                <th className="py-1 pl-3 font-normal">Board</th>
                <th className={head}>Runs</th>
                <th className={head}>Runs per card</th>
                <th className={head}>Rework</th>
                <th className={head}>Send-backs</th>
                {reasonColumns.map((column) => (
                  <th key={column.key} className={head}>
                    {column.label}
                  </th>
                ))}
                <th className={head}>Timeouts</th>
                <th className={head}>Stopped</th>
                <th className="py-1 pl-4 font-normal">Most attempts</th>
              </tr>
            </thead>
            <tbody className="font-mono tabular-nums">
              {rows.map((row) => {
                const boardId = boardIds.get(row.repo);
                const split = runKindOrder
                  .filter((kind) => row.reworkByKind[kind] !== undefined)
                  .map(
                    (kind) =>
                      `${runKindLabels[kind]}: ${formatCost(row.reworkByKind[kind]!)}`,
                  );
                return (
                  <tr
                    key={`${row.week}-${row.repo}`}
                    className="border-t border-border align-top"
                  >
                    <td className="py-1.5 whitespace-nowrap">
                      {day(row.week)}
                    </td>
                    <td
                      className="max-w-40 truncate py-1.5 pl-3 font-sans"
                      title={row.repo}
                    >
                      {repoName(row.repo)}
                    </td>
                    <td className="py-1.5 pl-3 text-right">{row.runs}</td>
                    <td className="py-1.5 pl-3 text-right">
                      {row.runsPerCard === null
                        ? "—"
                        : row.runsPerCard.toFixed(1)}
                    </td>
                    <td
                      className="py-1.5 pl-3 text-right"
                      title={`${formatCost(row.reworkCost)} of ${formatCost(row.cost)}${split.length ? `\n${split.join("\n")}` : ""}`}
                    >
                      {percent(row.reworkShare)}
                    </td>
                    <td className="py-1.5 pl-3 text-right">{row.sendBacks}</td>
                    {reasonColumns.map((column) => (
                      <td key={column.key} className="py-1.5 pl-3 text-right">
                        {row.sendBackReasons[column.key]}
                      </td>
                    ))}
                    <td className="py-1.5 pl-3 text-right">{row.timeouts}</td>
                    <td className="py-1.5 pl-3 text-right">{row.stops}</td>
                    <td className="py-1.5 pl-4 font-sans">
                      <ul className="space-y-0.5">
                        {row.topCards.map((card) => (
                          <li key={card.id} className="flex gap-2">
                            {boardId ? (
                              <a
                                className="max-w-64 truncate underline decoration-muted-foreground underline-offset-2 hover:decoration-current"
                                href={formatRoute({
                                  view: "board",
                                  boardId,
                                  cardId: card.id,
                                })}
                                title={card.title}
                                onClick={openCard}
                              >
                                {card.title}
                              </a>
                            ) : (
                              <span
                                className="max-w-64 truncate"
                                title={card.title}
                              >
                                {card.title}
                              </span>
                            )}
                            <span
                              className="shrink-0 font-mono text-muted-foreground"
                              title={`${card.runs} runs this week, ${card.attempts} attempts in all`}
                            >
                              {card.runs}/{card.attempts}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

/** Why work was thrown away: closes without merging by the reason picked when closing. */
function CloseReasons({ rows }: { rows: Stats["closeReasons"] }) {
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  return (
    <Panel
      title="Closed without merging"
      description="Closes in the selected range, by the reason picked."
    >
      {total === 0 ? (
        <div className="py-6 text-center text-sm text-ink-muted">
          No cards closed without merging in this range.
        </div>
      ) : (
        <table className="w-full text-xs" data-testid="close-reasons">
          <thead className="small-print text-left text-ink-muted">
            <tr>
              <th className="py-1 font-normal">Reason</th>
              <th className="py-1 text-right font-normal">Cards</th>
              <th className="py-1 text-right font-normal">Share</th>
            </tr>
          </thead>
          <tbody className="font-mono tabular-nums">
            {rows.map((row) => (
              <tr key={row.reason} className="border-t border-hairline">
                <td className="py-1.5 pr-2 font-sans">
                  {closeReasonLabels[
                    row.reason as keyof typeof closeReasonLabels
                  ] ?? "Not given"}
                </td>
                <td className="py-1.5 text-right">{row.count}</td>
                <td className="py-1.5 text-right">
                  {percent(row.count / total)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Panel>
  );
}

const interventionLabels: Record<InterventionKind, string> = {
  stuck_steer: "Stuck steer",
  wrap_up: "Wrap-up message",
  send_back: "Reviewer send-back",
  hook_send_back: "Hook send-back",
  ci_fix: "CI fix",
  conflict_repair: "Conflict repair",
  retry: "Automatic retry",
  kept_handoff: "Kept hand-off",
  known_gaps: "Moved to known gaps",
};

/** Each way Topiary steps into a run, and how the cards and runs it touched ended. */
function Interventions({ rows }: { rows: InterventionRow[] }) {
  const head = "py-1 pl-3 text-right font-normal";
  const cell = "py-1.5 pl-3 text-right";
  const count = (value: number | null) => (value === null ? "—" : value);
  return (
    <Panel
      title="Interventions"
      description="Times each happened in the selected range. Spend is the runs it started. Merged, closed and open count its cards by how they ended. Reached Review and timed out count the runs the stuck steer and wrap-up message steered."
    >
      <div className="overflow-x-auto">
        <table className="w-full text-xs" data-testid="interventions">
          <thead className="small-print text-left text-ink-muted">
            <tr>
              <th className="py-1 font-normal">Intervention</th>
              <th className={head}>Times</th>
              <th className={head}>Runs started</th>
              <th className={head}>Spend</th>
              <th className={head}>Merged</th>
              <th className={head}>Closed</th>
              <th className={head}>Open</th>
              <th className={head}>Reached Review</th>
              <th className={head}>Timed out</th>
            </tr>
          </thead>
          <tbody className="font-mono tabular-nums">
            {rows.map((row) => (
              <tr key={row.kind} className="border-t border-hairline">
                <td className="py-1.5 pr-2 font-sans">
                  {interventionLabels[row.kind]}
                </td>
                <td className={cell}>{row.count}</td>
                <td className={cell}>{row.runsStarted}</td>
                <td className={cell}>
                  {row.runsStarted ? formatCost(row.cost) : "—"}
                </td>
                <td className={cell}>{row.merged}</td>
                <td className={cell}>{row.closed}</td>
                <td className={cell}>{row.open}</td>
                <td className={cell}>{count(row.reachedReview)}</td>
                <td className={cell}>{count(row.timedOut)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

export function Statistics({ boards }: { boards: Board[] }) {
  const [range, setRange] = useState("30");
  const [repo, setRepo] = useState("");
  const [stats, setStats] = useState<Stats | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    const load = () =>
      api<Stats>(
        `/stats?days=${range}${repo ? `&repo=${encodeURIComponent(repo)}` : ""}`,
      )
        .then((next) => {
          if (current) {
            setStats(next);
            setError("");
          }
        })
        .catch((err) => {
          if (current) setError(String(err.message ?? err));
        });
    void load();
    const timer = setInterval(load, 30_000);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [range, repo]);

  const summary = stats?.summary;
  const tokenRows = stats
    ? [
        { kind: "Input", tokens: stats.tokens.input },
        { kind: "Output", tokens: stats.tokens.output },
        { kind: "Cache read", tokens: stats.tokens.cacheRead },
        { kind: "Cache write", tokens: stats.tokens.cacheWrite },
      ]
    : [];
  const tick = (value: string) => day(value);
  return (
    <>
      <PageHeader
        title="Statistics"
        actions={
          <>
            <Select
              aria-label="Repository"
              className="w-44"
              value={repo}
              onChange={(event) => setRepo(event.target.value)}
            >
              <option value="">All repositories</option>
              {boards.map((item) => (
                <option key={item.id} value={item.repo}>
                  {repoName(item.repo)}
                </option>
              ))}
            </Select>
            <Select
              aria-label="Time range"
              className="w-32"
              value={range}
              onChange={(event) => setRange(event.target.value)}
            >
              {ranges.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </Select>
          </>
        }
      />
      <div className="space-y-4 px-6 pb-10 lg:px-10">
        {error && (
          <Card tone="danger" role="alert" className="text-sm">
            {error}
          </Card>
        )}
        {!stats && !error && (
          <div className="text-sm text-ink-muted">Loading…</div>
        )}
        {stats && summary && (
          <>
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
              <Tile
                label="Spend"
                value={formatCost(summary.cost)}
                hint={`${compact.format(summary.tokens)} tokens`}
              />
              <Tile
                label="Runs"
                value={String(summary.runs)}
                hint={`${percent(summary.autoShare)} started automatically`}
              />
              <Tile
                label="Success rate"
                value={percent(summary.successRate)}
                hint="Runs that did not fail"
              />
              <Tile
                label="Average run time"
                value={minutes(summary.avgRunMinutes)}
              />
              <Tile
                label="Cards created"
                value={String(summary.cardsCreated)}
              />
              <Tile
                label="Cards done"
                value={String(summary.cardsDone)}
                hint={`${hours(summary.avgLeadHours)} average from creation`}
              />
              <Tile
                label="Review rounds"
                value={String(summary.reviewRounds)}
                hint={`${summary.ciReworks} sent back for CI`}
              />
              <Tile
                label="Build cache hits"
                value={percent(stats.buildCache.hitRate)}
                hint={
                  stats.buildCache.tasks
                    ? `${stats.buildCache.hits} of ${stats.buildCache.tasks} turbo tasks, ${minutes(stats.buildCache.savedMinutes)} saved`
                    : "No turbo runs recorded"
                }
              />
              <Tile
                label="Agent reviews"
                value={String(summary.agentReviews)}
                hint={`${summary.agentReviewsMerged} merged`}
              />
            </div>
            <div className="grid gap-4 xl:grid-cols-2">
              <Panel
                title="Runs per day"
                description="Outcome of each run, by the day it started."
              >
                <ChartContainer
                  config={runsConfig}
                  className="aspect-auto h-64 w-full"
                >
                  <BarChart data={stats.daily}>
                    <CartesianGrid vertical={false} />
                    <XAxis
                      dataKey="date"
                      tickLine={false}
                      axisLine={false}
                      tickFormatter={tick}
                      minTickGap={24}
                    />
                    <YAxis
                      tickLine={false}
                      axisLine={false}
                      allowDecimals={false}
                      width={28}
                    />
                    <ChartTooltip
                      cursor={false}
                      content={<ChartTooltipContent labelFormatter={tick} />}
                    />
                    <ChartLegend content={<ChartLegendContent />} />
                    <Bar
                      dataKey="succeeded"
                      stackId="runs"
                      fill="var(--color-succeeded)"
                    />
                    <Bar
                      dataKey="interrupted"
                      stackId="runs"
                      fill="var(--color-interrupted)"
                    />
                    <Bar
                      dataKey="failed"
                      stackId="runs"
                      fill="var(--color-failed)"
                      radius={[3, 3, 0, 0]}
                    />
                  </BarChart>
                </ChartContainer>
              </Panel>
              <Panel
                title="Spend per day"
                description="Run and agent review cost."
              >
                <ChartContainer
                  config={spendConfig}
                  className="aspect-auto h-64 w-full"
                >
                  <AreaChart data={stats.daily}>
                    <defs>
                      <linearGradient
                        id="spend-fill"
                        x1="0"
                        y1="0"
                        x2="0"
                        y2="1"
                      >
                        <stop
                          offset="5%"
                          stopColor="var(--color-cost)"
                          stopOpacity={0.5}
                        />
                        <stop
                          offset="95%"
                          stopColor="var(--color-cost)"
                          stopOpacity={0.05}
                        />
                      </linearGradient>
                    </defs>
                    <CartesianGrid vertical={false} />
                    <XAxis
                      dataKey="date"
                      tickLine={false}
                      axisLine={false}
                      tickFormatter={tick}
                      minTickGap={24}
                    />
                    <YAxis
                      tickLine={false}
                      axisLine={false}
                      width={44}
                      tickFormatter={(value: number) => formatCost(value)}
                    />
                    <ChartTooltip
                      cursor={false}
                      content={
                        <ChartTooltipContent
                          labelFormatter={tick}
                          valueFormatter={(value) => `$${value.toFixed(2)}`}
                        />
                      }
                    />
                    <Area
                      dataKey="cost"
                      type="monotone"
                      stroke="var(--color-cost)"
                      fill="url(#spend-fill)"
                      strokeWidth={2}
                    />
                  </AreaChart>
                </ChartContainer>
              </Panel>
              <Panel
                title="Cards created and done"
                description="Throughput by day. A card counts as done on its last update."
              >
                <ChartContainer
                  config={flowConfig}
                  className="aspect-auto h-64 w-full"
                >
                  <LineChart data={stats.daily}>
                    <CartesianGrid vertical={false} />
                    <XAxis
                      dataKey="date"
                      tickLine={false}
                      axisLine={false}
                      tickFormatter={tick}
                      minTickGap={24}
                    />
                    <YAxis
                      tickLine={false}
                      axisLine={false}
                      allowDecimals={false}
                      width={28}
                    />
                    <ChartTooltip
                      cursor={false}
                      content={<ChartTooltipContent labelFormatter={tick} />}
                    />
                    <ChartLegend content={<ChartLegendContent />} />
                    <Line
                      dataKey="created"
                      type="monotone"
                      stroke="var(--color-created)"
                      strokeWidth={2}
                      dot={false}
                    />
                    <Line
                      dataKey="done"
                      type="monotone"
                      stroke="var(--color-done)"
                      strokeWidth={2}
                      dot={false}
                    />
                  </LineChart>
                </ChartContainer>
              </Panel>
              <Panel
                title="Tokens"
                description="Where the tokens went in the selected range."
              >
                <ChartContainer
                  config={tokenConfig}
                  className="aspect-auto h-64 w-full"
                >
                  <BarChart data={tokenRows}>
                    <CartesianGrid vertical={false} />
                    <XAxis dataKey="kind" tickLine={false} axisLine={false} />
                    <YAxis
                      tickLine={false}
                      axisLine={false}
                      width={44}
                      tickFormatter={(value: number) => compact.format(value)}
                    />
                    <ChartTooltip
                      cursor={false}
                      content={
                        <ChartTooltipContent
                          valueFormatter={(value) =>
                            value.toLocaleString("en-US")
                          }
                        />
                      }
                    />
                    <Bar
                      dataKey="tokens"
                      fill="var(--color-tokens)"
                      radius={[3, 3, 0, 0]}
                    />
                  </BarChart>
                </ChartContainer>
              </Panel>
            </div>
            <div className="grid gap-4 xl:grid-cols-2">
              <Breakdown
                title="By agent"
                rows={stats.byAgent}
                label={(name) => name}
              />
              <Breakdown
                title="By repository"
                rows={stats.byRepo}
                label={repoName}
              />
              <CloseReasons rows={stats.closeReasons} />
            </div>
            <Churn rows={stats.churn} boards={boards} />
            <Interventions rows={stats.interventions} />
          </>
        )}
      </div>
    </>
  );
}
