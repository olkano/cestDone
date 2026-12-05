# cestDone

AI-orchestrated development CLI. Write a plain-text spec, and cestDone turns it into working code — planning, implementing, reviewing, and committing autonomously.

## Why

The bottleneck in AI-assisted development isn't the AI — it's the human sitting between the planner and the worker. You paste context, copy instructions, re-explain what was already decided, and babysit every step.

**cestDone removes that bottleneck.** A Director AI reads your spec, explores the codebase, creates a phased plan, and either implements it directly or delegates to a Worker AI. The human intervenes only when explicitly opted in.

There's a second, subtler problem: **context window exhaustion.** When you drive an AI agent manually through a large project, the conversation fills up — the model forgets earlier decisions, loses track of files, and quality degrades. cestDone sidesteps this by keeping the Director thin — it orchestrates via markdown files and never does deep code analysis itself. Workers get fresh sessions per task with only the relevant context. All handoffs happen through `.plan.md` and `.cestdone/reports/` files, so nothing is lost and everything is traceable.

## How It Works

```
spec.md ──► DIRECTOR                                        .plan.md
             │                                                  │
             └─ Planning Worker ──────────────────────────────► │
                (explores codebase, writes .plan.md)            │
                                                                │
             For each phase:                                    │
             ┌──────────────────────────────────────────────┐   │
             │                                              │   │
             │  WORKER (fresh session per phase)             │   │
             │  ├─ Reads phase spec from plan               │   │
             │  ├─ Implements: edit files, run tests        │   │
             │  └─ Writes report to .cestdone/reports/       │   │
             │         │                                    │   │
             │         ▼                                    │   │
             │  DIRECTOR (review)                           │   │
             │  ├─ Reads report + code diff                 │   │
             │  ├─ fix ──► retry Worker (max 3, then human)  │   │
             │  ├─ continue ──► Worker keeps going           │   │
             │  └─ done ──► commit, update plan ───────────►│   │
             │                                              │   │
             └──────────────────────────────────────────────┘   │
```

**Planning** (once per spec):
1. **Planning Worker** — A Worker explores the codebase and writes a structured `.plan.md` with numbered phases
2. **Validation** — The plan format is validated; if invalid, a revision Worker fixes it
3. **Approval** — If `--with-human-validation`, the plan is shown for approval before execution

**Execution** (per phase):
1. **Execute** — Worker implements the phase (or the Director, in director-only mode)
2. **Review** — Director reads the Worker's report and code diff to verify
3. **Complete** — Director updates `.plan.md`, commits verified work, moves to next phase

### File-Based Communication

The Director and Workers communicate exclusively through markdown files in `.cestdone/reports/`:

```
.cestdone/reports/
  phase-0-prompt.md      ← Planning Worker's prompt (what the Director asked)
  phase-1-prompt.md      ← Phase 1 Worker's instructions
  phase-1-report.md      ← Phase 1 Worker's report (status, summary, files changed)
  phase-2-prompt.md      ← Phase 2 Worker's instructions
  phase-2-report.md      ← Phase 2 Worker's report
  ...
```

Additionally:
- `spec.plan.md` — the plan file (written by Planning Worker, read by Director)
- `.cestdone/cestdone-diff.txt` — git diff of changes (written by Worker, read by Director during review)

This gives full traceability of every Director↔Worker interaction. You can inspect these files to understand exactly what was asked and what was delivered.

### Two Modes

- **Two-agent mode** (default): Director delegates planning and implementation to Workers. The Director is a thin orchestrator — it never reads code directly, only reviews through report files and diffs.
- **Director-only mode** (`--no-with-worker`): The Director does everything. Simpler, but the Director's context carries more weight.

### Agent providers and backends

- **Claude CLI** (default): Spawns `claude -p` under the hood. Uses your Claude Max or Pro subscription — no API key, no per-token billing. Authenticate with `claude auth login`.
- **Agent SDK** (`--backend agent-sdk`): Uses `@anthropic-ai/claude-agent-sdk` with per-token API billing. Requires `ANTHROPIC_API_KEY` in the environment.
- **Codex SDK** (configured profile): Uses the pinned local Codex client with saved ChatGPT authentication. It does not use an OpenAI API key. Calls consume the selected ChatGPT account's Codex allowance and may consume account credits under that account's plan.

Use named agent profiles to assign Claude or Codex to the whole job, Director, or Worker. The legacy backend flags remain available for Claude only. Codex deliberately rejects `CODEX_API_KEY`, `OPENAI_API_KEY`, API access tokens, and base URL overrides in its child environment.

## Quick Start

### Install globally

```bash
# From the cestdone repo
npm install
npm run build
npm link
```

This creates a global `cestdone` command you can call from anywhere. On Windows, it's case-insensitive (`cestDone`, `CESTDONE`, etc. all work).

After code changes, run `npm run build` to update the global command.

### Usage

Write a spec file:

```
Add POST /api/auth/login with JWT tokens. Use bcrypt for passwords.
Include tests.
```

Run it from the target project directory:

```bash
cd ~/Code/my-app
cestdone run --spec ~/specs/auth.md

# Or specify the target explicitly
cestdone run --spec spec.md --target ./my-app

# Execute an already-structured operational spec without generating a plan
cestdone run --spec recurring-job.md --target ./my-app --skip-planning
```

With Agent SDK backend (requires `ANTHROPIC_API_KEY`):

```bash
cestdone run --spec spec.md --target ./my-app --backend agent-sdk
```

With a configured Codex profile and saved ChatGPT login:

```bash
cestdone run --spec spec.md --target ./my-app --agent codex

# Mixed providers
cestdone run --spec spec.md --target ./my-app \
  --director-agent claude --worker-agent codex
```

Resume a partially completed plan:

```bash
cestdone resume --spec spec.md --target ./my-app
```

## CLI Reference

```
Usage: cestdone [commands]

Commands:
  run [options]        Execute a spec, with a generated plan by default
  resume [options]     Resume execution from an existing .plan.md file
  daemon [options]     Start daemon with schedules and triggers from .cestdonerc.json
  daemon status        Show daemon status
  daemon stop          Stop running daemon
  send-email           Send an email (used by Worker agent via Bash)
```

### `run` options

```
  --spec <path>              Path to spec file (required)
  --house-rules <path>       Path to house rules file
  --skip-planning            Execute the complete specification as one Worker task without creating a plan
  --target <path>            Target repository path (default: ".")
  --application <name>       Logical application label for usage accounting
  --agent <profile>          Named agent profile for both Director and Worker
  --director-agent <profile> Override the Director agent profile
  --worker-agent <profile>   Override the Worker agent profile
  --director-model <model>   Director model: haiku | sonnet | opus (default: "opus")
  --worker-model <model>      Worker model: haiku | sonnet | opus (default: "opus")
  --with-worker               Two-agent mode: Director plans, Worker implements (default: true)
  --no-with-worker            Disable two-agent mode (director-only)
  --with-reviews             Director reviews after Worker execution (default: true)
  --no-with-reviews          Disable Director reviews
  --with-bash-reviews        Allow Bash in reviews, implies --with-reviews (default: true)
  --no-with-bash-reviews     Disable Bash in reviews
  --with-human-validation    Require human approval of plan (default: false)
  --non-interactive          Run without TTY — auto-approves plans, skips clarifications (default: false)
  --backend <type>           Legacy Claude backend for both agents: agent-sdk | claude-cli
  --director-backend <type>  Override Director backend: agent-sdk | claude-cli
  --worker-backend <type>     Override Worker backend: agent-sdk | claude-cli
  --claude-cli-path <path>   Path to claude binary (default: "claude")
  --mcp-config <path>        MCP servers JSON for Workers, applied with --strict-mcp-config
                             (Claude CLI backend); Workers see only these servers
```

`resume` accepts all the same options except `--house-rules`.

### Examples

```bash
# Default: two-agent mode, reviews enabled, Claude CLI backend
cestdone run --spec spec.md --target ./my-app

# Director-only mode (no Worker)
cestdone run --spec spec.md --target ./my-app --no-with-worker

# Require human approval of the plan before execution
cestdone run --spec spec.md --target ./my-app --with-human-validation

# Non-interactive (CI/CD, scripts, daemon — no TTY required)
cestdone run --spec spec.md --target ./my-app --non-interactive

# Structured recurring job: one Worker call and at most one Director review
cestdone run --spec recurring-job.md --target ./my-app --skip-planning

# Use API backend with custom models
cestdone run --spec spec.md --target ./my-app \
  --backend agent-sdk --director-model sonnet --worker-model haiku

# Repository agent rules as the worker instruction file
cestdone run --spec spec.md --target ./my-app --house-rules AGENTS.md
```

## Configuration

Optional `.cestdonerc.json` in the target repo. CLI flags take precedence.

```json
{
  "targetRepoPath": ".",
  "defaultAgent": "claude",
  "agentProfiles": {
    "claude": {
      "provider": "claude",
      "backend": "claude-cli",
      "directorModel": "opus",
      "workerModel": "opus"
    },
    "codex": {
      "provider": "codex",
      "backend": "codex-sdk",
      "directorModel": "<exact-account-supported-model-id>",
      "workerModel": "<exact-account-supported-model-id>",
      "directorReasoningEffort": "medium",
      "workerReasoningEffort": "medium",
      "callTimeoutMs": 3600000,
      "webSearchMode": "cached"
    }
  },
  "maxTurns": 100,
  "directorModel": "opus",
  "workerModel": "opus",
  "withWorker": true,
  "withReviews": true,
  "withBashReviews": true,
  "withHumanValidation": false,
  "skipPlanning": false,
  "nonInteractive": false,
  "autoCommit": true,
  "application": "my-app",
  "houseRules": "AGENTS.md",
  "directorBackend": "claude-cli",
  "workerBackend": "claude-cli",
  "claudeCliPath": "claude"
}
```

Model aliases `haiku`, `sonnet`, `opus`, and `fable` resolve to the current full model IDs in `src/shared/agent-selection.ts`. Prefer an alias over a full ID such as `claude-fable-5-2`, so jobs move to a new version when the alias is updated.

Claude profiles accept `directorReasoningEffort` and `workerReasoningEffort` (`low` to `max`), passed to Claude Code as `--effort`. Without them, Claude runs use the effort from the invoking account's Claude Code `settings.json`, which for the daemon is Daniel's interactive configuration.

`defaultAgent` selects the profile used when no selector is supplied. `--agent` overrides it for one invocation, while `--director-agent` and `--worker-agent` override individual roles. A daemon trigger uses the same fields under `options`, for example `"options": { "agent": "codex" }`. A queued daemon job keeps its resolved provider, model, timeout, permissions, paths, and profile even if configuration reloads before execution.

Codex profiles require `provider: "codex"`, `backend: "codex-sdk"`, and exact model IDs. Authenticate the selected persistent home with the bundled client using ChatGPT login. Set `CESTDONE_CODEX_HOME` to an absolute existing directory outside the target repository when a service or test must use a home other than the invoking user's `~/.codex`. cestDone checks `codex login status`, requires `Logged in using ChatGPT`, and never initiates login or copies credentials.

The Codex adapter supports elapsed-time limits, reasoning effort, resumable threads, native structured output, and local sandbox modes. It does not support the Claude `maxBudgetUsd` or per-invocation `mcpConfig` options. Codex-home MCP servers have their own permissions and are not the same tools or connections available in an interactive Codex session.

### Codex end-to-end verification

The live suite is opt-in and is never part of `npm test`. It consumes the selected ChatGPT account's Codex allowance. Build first, then supply both an exact supported model and a persistent Codex home that is already logged in with ChatGPT. The normal invoking-user home is valid:

```powershell
npm run build
npm run test:e2e:codex -- --model <exact-model-id> --codex-home <absolute-test-home> --output <absolute-report-path>
```

The supplied home may be the invoking user's normal interactive home. Its configured plugins, hooks, notifications, skills, and MCP servers remain available; cestDone does not suppress or rewrite them. The harness creates temporary Git fixtures, runs E1 through E10 serially, verifies artifacts, commits, usage, daemon cleanup, and read-only sandbox behavior, and deletes only its marker-verified temporary root after success. Add `--include-claude --claude-model <model-or-alias>` to run both mixed-provider directions; otherwise those checks are reported as `NOT RUN`.

If a later case fails after earlier cases passed, rerun with `--resume-evidence <failed-report-path>`. The harness reuses only matching PASS evidence for the same model and reasoning effort, then executes the failed and remaining cases without repeating successful model work.

E10 requires a working local Codex sandbox helper. On Windows, use the pinned client’s `doctor --json` output to diagnose `sandbox.helpers`. A provisioning failure is reported as `Prerequisite SANDBOX_HELPER`; do not count absence of the attempted sentinel as a sandbox pass when the helper could not start.

If a separate home is desired for operational reasons, provision it on Windows without using a global client by creating an empty persistent directory, resolving the pinned binary, and completing its interactive ChatGPT login:

```powershell
$env:CODEX_HOME = 'C:\path\outside\the\fixture\codex-e2e-home'
$codex = node --input-type=module -e "import('./dist/backends/codex-runtime.js').then(m => console.log(m.resolveCodexRuntime().executablePath))"
& $codex login
& $codex login status
```

Do not place an API key in that home or copy `auth.json` from another home. Login provisioning is a user action and is separate from the harness.

### Usage accounting

cestDone writes a versioned structured record for every run under
`~/.cestdone/usage/runs/YYYY/MM/`. The record is updated after each completed model
call, so usage already consumed remains available when a later call or the overall
run fails. Weekly analytical reports are saved under
`~/.cestdone/usage/reports/weekly/` and the configured daemon runs the report every
Friday at 20:00 `Europe/Madrid`.

Usage is attributed by:

- **application** — a stable logical label such as `sales` or `support`;
- **invocation type** — `direct`, `schedule`, `webhook`, or `poller`;
- Director/Worker role, workflow step, backend, and model.

Set `application` on daemon jobs that should roll up together. Direct calls may use
`--application <name>`; otherwise cestDone falls back to the target repository name
and logs a warning.

Token accounting preserves uncached input, cache creation, cache reads, and output
separately. `totalProcessedTokens` is the sum of all four categories and is an
activity measure, not a cost estimate. Agent SDK calls retain provider-reported USD
cost. Claude CLI and saved-login Codex subscription calls report subscription
billing separately from known metered cost. Missing cost is never rendered as zero.

The usage ledger stores execution metadata only. It never stores prompts, model
responses, tool inputs or outputs, webhook payloads, credentials, or environment
variables. Reporting is scheduled and agent-assisted; there is intentionally no
public usage-reporting CLI or dashboard.

### Skip planning for structured jobs

Use `--skip-planning`, or set `"skipPlanning": true`, when the specification already defines the complete ordered workflow. cestDone sends the full specification to one Worker and does not create or read a `.plan.md` file. If reviews are enabled, one final Director review runs after the Worker succeeds.

Direct execution is strict: a `partial` or `failed` Worker result fails the complete run, and a final review must return `done`. It requires Worker mode and cannot be combined with `--no-with-worker`. Planning remains the default for open-ended implementation specifications.

Workers can be given their own MCP servers with `--mcp-config <file>` or the `mcpConfig` option on a daemon trigger. The file is passed to the Claude CLI together with `--strict-mcp-config`, so the Worker sees exactly those servers and none of the interactive user's MCP set. The Director is not affected. The Help Scout ticket-research poller uses this for a pinned headless Playwright server.

A specification can define a **reviewer gate**: the Worker completes every step up to the gate (for example, drafting an external note without posting it), reports success, and the review returns `continue` with instructions for the remaining steps. The Worker then runs again with those instructions and the accepted sub-phase summary, and a further review must return `done`. `fix` still re-runs the Worker with corrections, and its retry budget resets after each accepted sub-phase. At most three sub-phases are accepted per direct run; a fourth `continue` fails the run so an unattended job cannot loop. The Help Scout ticket-research specification uses this gate to review a drafted note before it is posted.

For date-dependent jobs, direct mode prepends an authoritative UTC date and weekday to the Worker instructions. Each run also holds an atomic per-target, per-spec lock in `.cestdone/locks/`; a second invocation fails instead of overlapping. Locks are released after normal completion and expire after six hours to recover from abandoned wrapper processes.

Worker logs include authoritative counts of streamed tool calls, grouped by tool name (for example, `WebSearch:12`). These counts come from backend events rather than the model's self-report.

Claude CLI calls that declare an output schema pass it through the CLI's native `--json-schema` option. Human-facing files and reports may still use Markdown; only the internal Worker completion envelope and Director decision are JSON. Schema-free calls are unchanged.

Daemon schedules can enable it per job:

```json
{
  "options": {
    "skipPlanning": true,
    "workerModel": "sonnet",
    "directorModel": "sonnet"
  }
}
```

## Daemon Mode

The daemon is a long-running process that executes specs automatically based on schedules, webhooks, or polling triggers. It reuses the same `handleRun` execution engine — the daemon is just a "when to run" layer on top.

### Use Case: Auto-Fix GitHub Issues

You maintain an open-source library. When someone opens a bug report on GitHub, you want cestDone to automatically analyze the issue, find the root cause, write a fix, add tests, and push a branch — all without you touching the keyboard.

**Step 1 — Write a spec template** (`specs/fix-issue.md`):

```markdown
A user reported the following issue in our repository:

**Title**: {{payload.issue.title}}
**Description**: {{payload.issue.body}}
**Reporter**: {{payload.issue.user.login}}

Analyze the codebase, reproduce the bug, implement a fix, and add a regression test.
Create a new branch named fix/issue-{{payload.issue.number}} and commit the changes.
Do not modify unrelated code.
```

**Step 2 — Configure the daemon** (`.cestdonerc.json`):

```json
{
  "targetRepoPath": "./my-library",
  "daemon": {
    "webhooks": [
      {
        "name": "github-issues",
        "port": 9876,
        "path": "/github/issues",
        "spec": "specs/fix-issue.md",
        "target": "./my-library",
        "secret": "whsec_your_github_webhook_secret"
      }
    ]
  }
}
```

**Step 3 — Point GitHub at your daemon.** In your repo's Settings > Webhooks, add:
- **URL**: `http://your-server:9876/github/issues`
- **Content type**: `application/json`
- **Secret**: `whsec_your_github_webhook_secret`
- **Events**: "Issues" (opened)

**Step 4 — Start the daemon:**

```bash
cestdone daemon
```

Now, when someone opens an issue, GitHub POSTs the event to your daemon. The daemon injects the issue title, body, and number into the spec template, then runs the full Director + Worker flow — analyzing the codebase, writing a fix, running tests, and committing to a new branch. You wake up to a ready-to-review PR branch.

**Other examples of what you can automate:**

| Trigger | Use case |
|---|---|
| **Schedule** `0 9 * * 1` | Every Monday at 9am, scan for outdated dependencies and open upgrade PRs |
| **Schedule** `0 2 * * *` | Nightly: scrape industry articles, generate a summary, commit to a knowledge repo |
| **Webhook** GitHub PR review | When a PR gets "changes requested", auto-address the review comments |
| **Webhook** Linear/Jira ticket | When a ticket is moved to "Ready for Dev", auto-implement it |
| **Poller** `npm audit --json` | Every 6 hours, check for new vulnerabilities — if any appear, patch them |
| **Poller** curl an API | Monitor an endpoint; when the response changes, update internal documentation |

### How It Works

```
.cestdonerc.json
      │
      ├── schedules[]  ──► cron fires ──────────────────────┐
      ├── webhooks[]   ──► POST /path arrives ──────────────┤──► Job Queue (FIFO)
      └── pollers[]    ──► output changes ──────────────────┘        │
                                                                     ▼
                                                              handleRun()
                                                           (non-interactive)
                                                                     │
                                                              Director + Worker
                                                              plan → execute
```

1. **You configure triggers** in the `daemon` section of `.cestdonerc.json`
2. **You start the daemon**: `cestdone daemon` — it runs in the foreground, listening for events
3. **When a trigger fires**, it creates a job in an in-memory FIFO queue
4. **The run loop** processes jobs one at a time, calling `handleRun` with `--non-interactive` (auto-approves plans, skips clarifications)
5. **Results are logged** to `logs/daemon/` — one daemon log + one log per job

The daemon stays running until you stop it (`cestdone daemon stop` or Ctrl+C). It is not a background service by itself -- use systemd, pm2, or similar to daemonize it if needed.

### Hot Reload

The daemon watches `.cestdonerc.json` for changes. When you save a structurally different, valid configuration, it reloads all triggers (schedules, webhooks, pollers) without restarting. No rebuild, no `pm2 restart` -- just edit and save.

- **What reloads**: schedules, webhooks, pollers (all trigger sources are torn down and recreated)
- **What persists**: the job queue, any currently running job, and accepted poller observations continue uninterrupted
- **Semantic no-ops**: identical and formatting-only JSON writes are logged and skipped, so they do not recreate triggers
- **Invalid config**: if the new config has errors (bad JSON, invalid cron, missing fields), the reload is skipped and a warning is logged. The daemon continues with the previous config
- **Debounce**: changes are debounced (500ms) to handle editors that write to temp files then rename

On Windows, an atomic temp-file rename can still emit only an `fs.watch` `rename` event, which the current watcher ignores. After editing `.cestdonerc.json`, verify the daemon log shows the new trigger counts. If it retained stale configuration, rewrite the same validated JSON in place to produce a `change` event and verify again.

### Daemon Configuration

Add a `daemon` section to `.cestdonerc.json`:

```json
{
  "targetRepoPath": "./my-app",
  "daemon": {
    "logDir": "logs/daemon",
    "pidFile": "logs/daemon/daemon.pid",
    "schedules": [
      {
        "name": "nightly-report",
        "cron": "0 2 * * *",
        "spec": "specs/generate-report.md",
        "target": "./my-app"
      }
    ],
    "webhooks": [
      {
        "name": "github-issues",
        "port": 9876,
        "path": "/github/issues",
        "spec": "specs/triage-issue.md",
        "target": "./my-app",
        "secret": "whsec_your_secret_here"
      }
    ],
    "pollers": [
      {
        "name": "check-deps",
        "cron": "0 */6 * * *",
        "command": "npm outdated --json",
        "spec": "specs/update-deps.md",
        "target": "./my-app"
      }
    ]
  }
}
```

### Schedules

Run a spec on a cron schedule. **Always triggers** — every time the cron fires, a run is enqueued regardless of external state. Use for periodic tasks that should happen no matter what (reports, cleanups, recurring scans). Uses standard cron syntax (5-field).

| Field | Required | Description |
|---|---|---|
| `name` | yes | Unique name for this schedule |
| `cron` | yes | Cron expression (e.g. `0 2 * * *` = daily at 2am) |
| `spec` | yes | Path to spec file |
| `target` | no | Target repository path |
| `application` | no | Logical application label for usage accounting |
| `houseRules` | no | Path to house rules file |
| `options` | no | Any `run` options to override |

### Webhooks

Listen for HTTP POST requests and trigger a spec run with the payload injected via templates.

The installed server-health integration uses the existing report-hub relay and a sibling-owned processor; see [its configuration contract](docs/server-health-channel.md). Runtime `.cestdonerc.json` is ignored because it contains secrets; tracked integration documentation keeps values out of Git.

| Field | Required | Description |
|---|---|---|
| `name` | yes | Unique name for this webhook |
| `port` | yes | HTTP port to listen on |
| `path` | no | URL path to match (default: `/`) |
| `spec` | yes | Path to spec file (may contain `{{variables}}`) |
| `secret` | no | HMAC secret for `X-Hub-Signature-256` validation |
| `coalesceQueued` | no | When `true`, combine up to 10 compatible webhook payloads already waiting behind running work; compatibility is the same webhook and `payload.email` |
| `target` | no | Target repository path |
| `application` | no | Logical application label for usage accounting |
| `options` | no | Any `run` options to override |

Multiple webhooks can share the same port if they have different paths.

Queued coalescing is opt-in and adds no debounce. The first payload starts as soon as the queue is free. Payloads accepted while work is running remain individually tracked, and compatible waiting payloads are presented to the next run in arrival order. The template context preserves the first payload's scalar fields and adds `payload.messages` plus the JSON-safe `payload.messagesJson`. Different webhook names or sender emails never share a batch, and messages above the 10-item cap remain queued for the next batch. With the setting absent or `false`, behavior is unchanged.

### Pollers

Like a schedule, but with a **"only if changed" gate**. Periodically runs a command or fetches a URL, and **only triggers a run when the output changes** compared to the last successfully accepted poll. Use when you want to react to changes rather than run blindly, for example, "check `npm audit` every 6 hours, but only trigger a fix if new vulnerabilities appeared." If you used a schedule for this, cestDone would re-run every 6 hours even when nothing changed, wasting tokens and creating duplicate work.

Accepted output hashes survive configuration reloads and daemon restarts in the ignored `logs/daemon/poller-state.json` file. The versioned state stores only each poller name, a hash of its command or URL identity, an output hash, and an observation timestamp; it never stores poll output. A missing or invalid state file keeps the safe cold-start behavior: the first successful observation triggers once and establishes the baseline. Changing a poller's command or URL also establishes a new baseline. State for removed pollers is pruned after a successful configuration reload.

| Field | Required | Description |
|---|---|---|
| `name` | yes | Unique name for this poller |
| `cron` | yes | How often to poll (cron expression) |
| `command` | one of | Shell command to run |
| `url` | one of | URL to fetch |
| `spec` | yes | Path to spec file (may contain `{{variables}}`) |
| `target` | no | Target repository path |
| `application` | no | Logical application label for usage accounting |
| `options` | no | Any `run` options to override |

### Spec Templating

Webhook payloads and poller outputs can be injected into spec files using `{{variable}}` syntax. The template context provides:

- `{{trigger.name}}` — name of the trigger that fired
- `{{trigger.type}}` — `webhook` or `poller`
- `{{timestamp}}` — ISO 8601 timestamp
- `{{payload.*}}` — webhook JSON body or `{{payload.output}}` for pollers

Example spec template for a GitHub issue webhook:

```markdown
Triage and fix the following issue:

**Title**: {{payload.issue.title}}
**Body**: {{payload.issue.body}}
**Labels**: {{payload.issue.labels}}

Analyze the issue, find the root cause, implement a fix, and add tests.
```

### Daemon Commands

```bash
# Start the daemon (foreground — Ctrl+C to stop)
cestdone daemon

# Check if daemon is running
cestdone daemon status

# Stop a running daemon
cestdone daemon stop
```

### Running as a Background Service

The daemon runs in the foreground by default. To run it as a persistent background service:

**With pm2:**
```bash
pm2 start "cestdone daemon" --name cestdone-daemon
```

**With systemd (Linux):**
```ini
[Unit]
Description=cestDone Daemon

[Service]
WorkingDirectory=/path/to/project
ExecStart=cestdone daemon
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

### Error Handling

| Scenario | Behavior |
|---|---|
| Spec run fails | Logged, marked as failed, queue continues |
| Invalid webhook JSON | Returns 400, not enqueued |
| HMAC validation fails | Returns 403, not enqueued |
| Poll command fails | Logged, skipped, keeps polling next interval |
| Escalation needed | `NonInteractiveEscalationError` caught, job marked failed |
| Daemon already running | Prints error with PID, exits |

### Claude login expiry reminder

The `/login` session has a hard end date about 28 to 30 days out, and refreshes do not extend it. Claude Code warns about it only when an interactive session starts, so unattended jobs otherwise fail without notice once it passes. While it runs, the daemon checks `refreshTokenExpiresAt` in `.credentials.json` every hour, without a model call, and emails `notifications.email.recipients` at 7 days, at 2 days and on expiry. Running `/login` sets a new date and starts the cycle again.

`logs/daemon/login-expiry-state.json` records the last notice so a restart does not repeat it, and a failed send retries on the next check. The field is undocumented, so if the date stays unreadable for two checks the daemon sends one notice saying it can no longer warn you. No reminder goes out while the daemon is down; it checks again on start. The daemon reads only that field and never logs or emails anything else from the file.

## Email Notifications

cestDone can send emails via the `send-email` CLI command. This is designed for the Worker agent to invoke via Bash when a spec says "send an email when finished."

### Configuration

Set these environment variables (or add to `.env`):

| Variable | Required | Default | Description |
|---|---|---|---|
| `MAIL_PROVIDER` | No | `smtp` | Mail provider (`smtp` or `sendgrid`) |
| `MAIL_FROM` | Yes | — | Sender email address |
| `SENDGRID_API_KEY` | For SendGrid | n/a | Dedicated Mail Send-only credential |
| `SENDGRID_SANDBOX_MODE` | No | `true` outside Production | Adds SendGrid sandbox mode so the provider validates without delivery |
| `SENDGRID_ALLOW_LIVE_SEND` | For non-Production live SendGrid | `false` | Explicit approval guard for unattended or controlled real delivery |
| `SMTP_HOST` | Yes | — | SMTP server hostname |
| `SMTP_PORT` | No | `587` | SMTP port (587 for STARTTLS, 465 for SSL) |
| `SMTP_USER` | Yes | — | SMTP username |
| `SMTP_PASS` | Yes | — | SMTP password or app password |
| `SMTP_SECURE` | No | auto | `true` for SSL (port 465), `false` for STARTTLS |

The Windows daemon uses a dedicated automation key stored in the
`ITM-SendGrid-cestdone-send` item in the operational 1Password vault. Its
ignored `.env` sets sandbox mode to false and the live-send approval flag to
true. Ordinary interactive testing keeps sandbox mode enabled.

### Example: Zoho Mail

```bash
MAIL_FROM=you@yourdomain.com
SMTP_HOST=smtp.zoho.com
SMTP_PORT=587
SMTP_USER=you@yourdomain.com
SMTP_PASS=your-app-password
```

### Usage

```bash
cestdone send-email \
  --to recipient@example.com \
  --subject "Build complete" \
  --body "All phases finished successfully."
```

`--reply-to <address>` sets the one address replies go to, so an answer to a notification from `MAIL_FROM` reaches a monitored mailbox. The client billing jobs use `--reply-to accounting@itmplatform.com`.

In a spec file, you can instruct the Worker to send an email:

```markdown
When all tasks are complete, send a notification email:
cestdone send-email --to team@example.com --subject "Deploy done" --body "All phases completed."
```

The provider abstraction supports adding new providers (SendGrid, SES, etc.) by implementing the `MailProvider` interface.

## Spec File Format

Just plain text. Describe what you want:

```
Build a dashboard that shows project metrics.
Scrape data from ITM Platform and render charts with Chart.js.
Add a refresh button and auto-update every 5 minutes.
```

By default, the Director turns this into a structured `.plan.md` with phases, which becomes the source of truth for tracking progress. The original spec is never modified. For an operational specification that already contains its complete workflow, `--skip-planning` executes it directly as one Worker task.

Optionally provide a `--house-rules` file with coding standards, conventions, or constraints that apply across all phases.

## Made by

If you find cestDone useful, check out [Olkano](https://www.olkano.com) — a daily check-in app for people who live or spend time alone. One tap to say you're OK; your trusted contacts only hear from us if you don't. Because the best safety net is the one you never notice until you need it.

## License

ISC
