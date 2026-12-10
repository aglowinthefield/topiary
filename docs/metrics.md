# Prometheus metrics

With `TOPIARY_METRICS=1`, Topiary serves Prometheus metrics on `GET /metrics` for a scraper you run. Unlike [usage telemetry](telemetry.md), Topiary sends nothing anywhere.

These metrics carry repository paths and model names. Anyone who can reach Topiary's address can read them, the same as the rest of its API.

## Turning it on

1. Start the server with `TOPIARY_METRICS=1`. Without it, `/metrics` answers 404.
2. Point a Prometheus scrape job at Topiary's address, for example:

```yaml
scrape_configs:
  - job_name: topiary
    scrape_interval: 30s
    static_configs:
      - targets: [127.0.0.1:4317]
```

If Topiary binds to another address with `TOPIARY_HOST`, scrape that address. Its host must be `127.0.0.1`, `localhost` or listed in `TOPIARY_ALLOWED_HOSTS`.

## How it is counted

Each scrape reads the runs, agent reviews and cards in Topiary's database, so the totals survive restarts. A run counts once it finishes, with its cost, tokens and duration.

Deleting a card removes its runs from the totals, which Prometheus reads as a counter reset.

The blocking-call and event-loop metrics come from the server process instead, and start empty on every restart. They show whether synchronous Git calls stall the server:

- `topiary_blocking_call_duration_seconds` times every synchronous child process the server runs, mostly Git, while it holds the event loop. `site` names one call in the source as `<file>.<function>.<step>`, for example `integration.snapshot.add` or `worker.worktreeFingerprint.hash-object`. Each call has its own label, so two Git commands in one function are two series.
- `topiary_async_call_duration_seconds` times the call sites moved off the event loop, under the same `site` labels. A site that moves leaves `topiary_blocking_call_duration_seconds` and shows up here, so the two side by side show what the move saved.
- `topiary_event_loop_delay_seconds` is how late a 10 ms timer fired, over the time since the previous scrape. A stall that ends as a scrape arrives counts in that scrape. Two scrapers split the window between them. An idle server reads under 1 ms.
- A single synchronous call that blocks for more than 250 ms also logs a warning, such as `Blocking call at integration.snapshot.add took 412 ms`, in the Logs view and the journal.

## Every metric

Labels: `repo` is the board's repository path. `agent` is the run's models as Topiary records them, comma-separated when a run used more than one, or `unknown`.

| Metric | Type | Labels | Value |
| --- | --- | --- | --- |
| `topiary_info` | gauge | `version` | Always 1 |
| `topiary_runs_total` | counter | `repo`, `agent`, `status`, `started_by` | Finished runs. `status` is `review`, `failed` or `interrupted`; `started_by` is `manual` or `auto` |
| `topiary_run_duration_seconds` | histogram | `repo`, `agent`, `status` | Wall time of finished runs. Buckets at 1, 2, 5, 10, 15, 30 and 60 minutes, then 2 and 4 hours |
| `topiary_run_cost_dollars_total` | counter | `repo`, `agent` | Model spend of finished runs |
| `topiary_run_tokens_total` | counter | `repo`, `agent`, `type` | Tokens, with `type` one of `input`, `output`, `cache_read` or `cache_write` |
| `topiary_build_cache_tasks_total` | counter | `repo` | Turbo tasks in finished runs |
| `topiary_build_cache_hits_total` | counter | `repo` | Turbo tasks served from cache |
| `topiary_build_cache_saved_seconds_total` | counter | `repo` | Build time the Turbo cache saved |
| `topiary_agent_reviews_total` | counter | `repo`, `state` | Finished agent reviews, by outcome |
| `topiary_agent_review_cost_dollars_total` | counter | `repo` | Model spend of finished agent reviews |
| `topiary_card_review_rounds_total` | counter | `repo` | Times you requested changes on a card's run |
| `topiary_card_ci_reworks_total` | counter | `repo` | Times a card went back to its agent to fix CI |
| `topiary_cards` | gauge | `repo`, `status` | Cards per lane |
| `topiary_active_runs` | gauge | none | Agent runs going now |
| `topiary_active_agent_reviews` | gauge | none | Agent reviews going now |
| `topiary_active_pull_request_drafts` | gauge | none | Automatic pull requests being drafted or pushed now |
| `topiary_active_run_started_seconds` | gauge | `repo`, `card`, `title`, `kind` | Start time in Unix seconds, one series per run, agent review or pull request draft going now. `card` is the card id, `title` its first 80 characters, `kind` is `run`, `agent_review` or `pr_draft`. A `pr_draft` series lasts while Pi writes the title and body, for any card, and not while a draft waits for a slot or is pushed |
| `topiary_event_loop_delay_seconds` | gauge | `quantile` | Event-loop delay since the last scrape. `quantile` is `0.5`, `0.99`, or `1` for the maximum |
| `topiary_blocking_call_duration_seconds` | histogram | `site` | Time one synchronous child process blocked the server. Buckets from 5 ms to 2 minutes |
| `topiary_async_call_duration_seconds` | histogram | `site` | Wall time of one asynchronous child process, which does not block the server. Same buckets |

## Example queries

```promql
# Run spend per repository over the last day
sum by (repo) (increase(topiary_run_cost_dollars_total[1d]))

# Failure rate per model over the last week
sum by (agent) (increase(topiary_runs_total{status="failed"}[7d])) / sum by (agent) (increase(topiary_runs_total[7d]))

# What is running now, and for how long
time() - topiary_active_run_started_seconds

# p95 run time per repository
histogram_quantile(0.95, sum by (repo, le) (rate(topiary_run_duration_seconds_bucket[1d])))

# Seconds per minute each call site held the event loop
sum by (site) (rate(topiary_blocking_call_duration_seconds_sum[5m])) * 60

# Worst event-loop stall in the last hour
max_over_time(topiary_event_loop_delay_seconds{quantile="1"}[1h])
```
