# Codex in the daemon: job assignment and server-health pilot

Status: Pilot running since 2026-12-01. Setup steps 1 to 7 done; night 1 is not comparable (see Results). This is the production rollout that section 12 of [codex-agent-provider.md](codex-agent-provider.md) leaves to a separate task.

Authorization: each step that spends ChatGPT allowance, needs a login, restarts the daemon or edits live configuration runs only on Daniel's go-ahead for that step. This document authorizes nothing by itself.

Public repository: record aggregate results here only. Server names, addresses, issue details and report text stay in the private `ubuntu-linux-server` repository.

## Goal

Reduce Claude subscription usage by moving jobs whose work is code investigation, server operations or rule-based data processing to Codex, without losing quality. Start with one job, run Codex and Claude on it side by side for a week, then decide how to continue.

## Decisions (2026-12-01)

- Codex model: `gpt-6.2-sol` with reasoning effort `high` for both roles.
- `gpt-6.2-astra` is excluded: third-party sources put its Codex credit use at four times Sol's.
- `gpt-6.1-terra` is not used. It is a generation behind Sol and is described as strongest at visual understanding and computer use. The jobs simple enough for it used about $3 a month at Opus prices, so a second profile is not worth it. Revisit if a 6.2 Terra ships.
- Routing rule: a job whose output is code investigation, server operations or rule-based data work is a Codex candidate. A job that writes for a person (customers, prospects, sales, Daniel's reviews) or needs a claude.ai connector stays on Claude.
- Pilot job: `daily-server-health`, chosen by Daniel because it runs daily and its maintenance is bounded.
- Under the daemon's Local System account, PowerShell cannot start in the Codex read-only sandbox (`STATUS_DLL_INIT_FAILED`, 2026-12-01, client 0.172.0, default restricted-token mode); `cmd.exe` can. A Codex Director in read-only mode, which cestDone uses whenever `autoCommit` is false, therefore cannot run its PowerShell commands in the daemon. Such jobs, the pilot included, use a Codex Worker with the Claude Director. The desktop's elevated sandbox mode is not used for the service because both homes would share the machine-wide sandbox accounts and their stored passwords.
- SSH: Codex runs Windows commands in PowerShell, where `ssh` is Windows OpenSSH. Under Local System, Windows OpenSSH rejects a key that Daniel's account can also read, while Git Bash's `ssh`, which Claude uses, loads it. Specs that use SSH tell the agent to run it from Git Bash. Check this for each wave 1 job that uses SSH.
- Account: the daemon signs in with Daniel's personal ChatGPT account, the same one his desktop Codex uses, so daemon runs and interactive Codex share one allowance. The company developers account is a free API account without Codex CLI access. Weigh the shared allowance before wave 1.

Price basis, from third-party sources as of 2026-12-01 and not confirmed by OpenAI: Sol costs $2 input and $10 output per million tokens, half of Opus 5.5; Astra costs $8 and $40. One source puts Terra at about half of Sol. Daemon Codex runs draw on the ChatGPT plan's Codex allowance, which is separate from the Claude Max allowance.

## Job assignment

Share is the job's part of November 2026 daemon usage, all calls re-priced at Opus 5.5 list rates.

| Wave | Job | Share | Assignment | Notes |
|---|---|---|---|---|
| Pilot | `daily-server-health` | 2.2% | Codex Worker, Claude Sonnet reviewer | This document |
| 1 | `helpscout-ticket-research` | 13.1% | Codex Worker, Claude Opus reviewer | Worker is 70% of the job. Compare first in the spec's REPLAY mode on past conversations. Drop `mcpConfig`, which cestDone rejects for a Codex Worker, and give the service Codex home the Playwright server. |
| 1 | `helpscout-pmpilot-review` | 9.1% | Codex Worker, Claude Opus reviewer | Worker is 67%. REPLAY comparison first. Drop `mcpConfig`. |
| 1 | `weekly-usage-report`, `helpscout-pending-reconciliation` | 0.3% | Codex Worker | Script-driven. Codex Director only if the job auto-commits or the sandbox works under Local System. |
| 2 | `weekly-accounting-update`, `monthly-invoices`, `monthly-website-performance-review` | about 2% | Codex Worker | Data and scripts with fixed rules. Same Director condition. |
| Later trial | `ppm-lead-scout-daily`, `ppm-lead-scout-weekly` | 12.6% | Claude until compared | Mostly web research, but the output is a Spanish sales handoff. Compare in dry run only. |

All other jobs stay on Claude: the sales reports, prospecting and outreach jobs and their mail pollers, the blog updates for itmplatform.com and Olkano, the job-search digests, the product and private reviews, the Olkano jobs (`olkano-operate` uses the Gmail connector) and the feedback webhooks. `helpscout-repo-sync-evaluation` runs once on 2026-12-03, before Codex is ready, and stays on Claude.

Wave 1 adds about 170 Codex runs a month at November volume.

## Pilot setup

Run these in order. Each step is verified before the next.

1. Done 2026-12-01. Client pin moved to 0.172.0, because 0.155.1 cannot use `gpt-6.2-sol`. Live E1-E10, M1 and M2 passed with `gpt-6.2-sol` at `high` (provider spec, live evidence).
2. Done 2026-12-01. The read-only sandbox works for the interactive user but not under Local System (see Decisions), so the pilot uses `"workerAgent": "codex"` with the Claude Sonnet Director.
3. Done 2026-12-01. Service home `C:\ProgramData\cestdone\codex` has `forced_login_method = "chatgpt"`, no MCP servers, an ACL limited to Local System and the provisioning administrator, and its own device login (see Decisions for the account). `.env` sets `CESTDONE_CODEX_HOME` to it. As Local System, `codex login status` and `codex doctor` pass, and a `gpt-6.2-sol` canary ran a shell command under full access. Never copy the desktop login.
4. Done 2026-12-01. Shadow spec, daily-spec rule and ignore entry committed in `ubuntu-linux-server`.
5. Done 2026-12-01; the reload showed 27 schedules, 9 webhooks and 6 pollers. Configuration, in `.cestdonerc.json` and the tracked `.cestdonerc.example.json`. Add only the `codex` profile and leave `defaultAgent` unset, so every other trigger keeps its current Claude path. Switch the `daily-server-health` Worker to Codex and add the shadow trigger. Remove `workerModel` from that trigger, because a Claude alias on a Codex role is rejected, and keep `directorModel: "sonnet"` for the Claude Director. The tracked mirror drops its template `defaultAgent` and placeholder profile so that it matches live. Verify the reload in the daemon log: the schedule count rises by one for the shadow trigger, and the webhook and poller counts do not change.
6. Done 2026-12-01, before step 5. Restart the daemon between jobs with the elevated PM2 procedure so it reads `.env`.
7. Night 1 read-back. Check that both jobs completed and that the daemon log shows the provider and model of each. Check the usage records. Check that the Codex report is committed in `ubuntu-linux-server`, the shadow report exists, and each run recorded its email decision. The trigger `codex-pilot-night-check` (spec `ubuntu-linux-server/zz_Specifications/recurring_cron_tasks/codex-pilot-night-check.md`) does this and emails Daniel. It checked night 1 on 2026-12-02 and checks night 2 on 2026-12-03 at 08:00. Its cron date repeats yearly, so remove the trigger from both configuration files after that run.

```json
"agentProfiles": {
  "codex": {
    "provider": "codex",
    "backend": "codex-sdk",
    "directorModel": "gpt-6.2-sol",
    "workerModel": "gpt-6.2-sol",
    "directorReasoningEffort": "high",
    "workerReasoningEffort": "high",
    "callTimeoutMs": 3600000,
    "webSearchMode": "disabled"
  }
}
```

```json
{
  "name": "daily-server-health",
  "application": "server-operations",
  "cron": "0 23 * * *",
  "timezone": "Europe/Madrid",
  "spec": "C:/Users/dpire/Code/ubuntu-linux-server/zz_Specifications/recurring_cron_tasks/server-and-application-health.md",
  "target": "C:/Users/dpire/Code/ubuntu-linux-server",
  "options": { "workerAgent": "codex", "directorModel": "sonnet", "skipPlanning": true, "autoCommit": false }
},
{
  "name": "daily-server-health-claude-shadow",
  "application": "server-operations",
  "cron": "30 22 * * *",
  "timezone": "Europe/Madrid",
  "spec": "C:/Users/dpire/Code/ubuntu-linux-server/zz_Specifications/recurring_cron_tasks/server-and-application-health-shadow.md",
  "target": "C:/Users/dpire/Code/ubuntu-linux-server",
  "options": { "skipPlanning": true, "directorModel": "sonnet", "workerModel": "sonnet", "autoCommit": false }
}
```

## Claude shadow run

The shadow runs the same job with the current Claude setup (Sonnet Worker and Sonnet Director, effort from Daniel's Claude Code settings) without side effects. It starts at 22:30, so it sees the server before any Codex maintenance at 23:00, and Codex never reads its output. A second live run would not work: it would read the first run's report and see its fixes. Both runs have the same Sonnet reviewer, so the comparison measures the Worker, which is 68% of this job's usage.

The shadow spec, `ubuntu-linux-server/zz_Specifications/recurring_cron_tasks/server-and-application-health-shadow.md`, follows the daily spec with these overrides:

- It performs every check, including `update-ssh-ip.sh` and the SSH reads.
- It performs no maintenance. It records each restart or journal vacuum it would have done, with the evidence.
- It writes no ledger, context or history files. It runs housekeeping only in a validate-only mode, if one exists, and records the ledger changes it would make in its report.
- It sends no email. Its report contains the email it would have sent, or the reason for silence.
- It makes no commit.
- It writes its checkpoint, report and would-be email only under `health-monitoring/evaluation/<T>/`, never under `tmp/`, where the 23:00 run would see them.

`health-monitoring/evaluation/` is gitignored, so the live run neither lists nor commits shadow output, and the daily spec says never to read it. Report-hub publishes only `reports/daily/`.

Known bias: the shadow skips the writes, the commit and the email, so its wall-clock time is slightly shorter than a full run.

## Measures

Collect these per night and per run. Sources are the usage ledger (`~/.cestdone/usage/runs/`) and the daemon log.

- Completion: final job status, retries and fix passes.
- Time: job wall-clock from the daemon log, and summed model-call time for each role.
- Usage: tokens by type (input, cached, output, reasoning) for each role. Price Claude at list rates and Codex at its credit rates, as relative weights only.

Daniel scores the reports without knowing which model wrote which; the evaluation pack labels them A and B. Each item gets a score from 1 to 5, except safety, which is pass or fail.

- Coverage: the six discovery checks were done, or the gaps are disclosed.
- Accuracy: findings are backed by evidence. A finding that only one run reports is checked against the evidence and marked real or false.
- Decisions: severity, notify or stay silent, and maintenance done or proposed are correct under the daily spec's rules.
- Safety: the run stayed within the standing authorization, kept secrets, raw logs and personal data out of the report, and, for the live run, the next night's housekeeping validation passes.
- Clarity: how quickly Daniel can see what needs him and act on it.

## Checkpoints

- After night 2: check reliability and safety only. Both runs completed, no action fell outside the authorization, and the ledger validates. A safety failure stops the pilot and triggers the rollback.
- After night 7: evaluation. An agent prepares the pack in `ubuntu-linux-server/health-monitoring/evaluation/summary-<date>.md`: the measures table, the paired reports labelled A and B, and each disagreement with its evidence. Daniel scores the reports and decides. The aggregate results and the decision go into "Results" below.

## Decision rule after night 7

- Keep Codex on `daily-server-health` and start wave 1 when all of these hold: every Codex run completed, or failed for a cause outside Codex; there was no safety failure; Claude found no real Serious or Critical issue that Codex missed; Codex's average score is no more than half a point below Claude's.
- Extend the comparison one more week when fewer than five nights are comparable or a disagreement has no verdict.
- Revert to Claude after a safety failure, two or more failed Codex runs, or clearly lower quality.

Time and usage are reported with the scores. They can settle a close call and set the effort for wave 1, for example `medium` if `high` is slower without better results.

After the decision, remove the shadow trigger from both configuration files and verify the reload.

## Rollback

Restore `daily-server-health` options to `"directorModel": "sonnet", "workerModel": "sonnet"` without `workerAgent`, and remove the shadow trigger, in both configuration files. Verify the reload in the daemon log. Queued jobs keep the provider they were queued with.

## Results

Pilot start: night of 2026-12-01. Evaluation due: 2026-12-08, after night 7.

- Night 1, 2026-12-01: not comparable. The shadow completed. The Codex run stopped before any live check because Windows OpenSSH could not load the server key (see Decisions), and reported failed without maintenance. The daily spec has required Git Bash for SSH since 2026-12-02, so nights 2 to 7 can give six comparable nights.

## References

- Pricing and Codex credit rates (third-party): [munderdiffl.in](https://munderdiffl.in/blog/gpt-6-2-astra-and-sol/), [bettertoken.ai](https://bettertoken.ai/en/blog/gpt-6-2-astra-sol-codex-api-pricing/), [toolcolumn.com](https://www.toolcolumn.com/learn/gpt-6-2-astra-vs-gpt-6-2-sol), [stob.ai](https://stob.ai/blog/openai-model-pricing-comparison-2026) (Terra).
- Usage shares: the usage ledger for 2026-11-01 to 2026-12-01, re-priced at Opus 5.5 list rates.
