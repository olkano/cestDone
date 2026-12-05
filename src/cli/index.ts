#!/usr/bin/env node
// src/cli/index.ts
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

// Load .env from the cestdone installation directory (not cwd),
// so SMTP credentials work even when invoked from a target repo.
const __cestdoneRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const __explicitEnvFile = process.env.CESTDONE_ENV_FILE
if (__explicitEnvFile) {
  if (!path.isAbsolute(__explicitEnvFile)) throw new Error('CESTDONE_ENV_FILE must be an absolute path')
  process.loadEnvFile(__explicitEnvFile)
} else {
  try { process.loadEnvFile(path.join(__cestdoneRoot, '.env')) } catch { /* installation .env is optional */ }
}
import { Command } from 'commander'
import { loadConfig, DEFAULTS } from '../shared/config.js'
import { parsePlan, getPlanPath } from '../shared/plan-parser.js'
import { createPlanFile, updatePhaseStatus, writePhaseCompletion } from '../shared/spec-writer.js'
import { runDirectExecution, runPlanningFlow, runPhase, type DirectorDeps } from '../director/director.js'
import { askApproval, askInput, ensureTTY } from './prompt.js'
import { executeWorker } from '../worker/worker.js'
import { ensureGitRepo } from '../shared/git.js'
import { createSessionLogger, type SessionLogger } from '../shared/logger.js'
import { CostTracker, formatFinalSummary } from '../shared/cost-tracker.js'
import type { FreeFormSpec, Config, BackendType, AgentSelectionOptions, ResolvedRunAgents, Backend } from '../shared/types.js'
import { createBackend } from '../backends/index.js'
import { NonInteractiveEscalationError } from '../daemon/errors.js'
import { acquireRunLock } from '../shared/run-lock.js'
import { UsageRecorder, UsageTrackingBackend, normalizeApplication } from '../usage/recorder.js'
import type { RunInvocationContext } from '../shared/types.js'
import { resolveRunAgents } from '../shared/agent-selection.js'
import { resolveCodexHome } from '../backends/codex-sdk.js'

export interface RunOptions extends AgentSelectionOptions {
  target?: string
  application?: string
  invocationContext?: RunInvocationContext
  houseRules?: string
  directorMaxTurns?: string
  maxTurns?: string
  withWorker?: boolean
  withReviews?: boolean
  withBashReviews?: boolean
  withHumanValidation?: boolean
  autoCommit?: boolean
  claudeCliPath?: string
  skipPlanning?: boolean
  nonInteractive?: boolean
  mcpConfig?: string
}

export interface ResumeOptions extends AgentSelectionOptions {
  target?: string
  application?: string
  invocationContext?: RunInvocationContext
  directorMaxTurns?: string
  maxTurns?: string
  withWorker?: boolean
  withReviews?: boolean
  withBashReviews?: boolean
  withHumanValidation?: boolean
  autoCommit?: boolean
  claudeCliPath?: string
  nonInteractive?: boolean
  mcpConfig?: string
}

export interface PreparedRun {
  readonly config: Config
  readonly configDir: string
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  }
  return value
}

function applyFlags(config: Config, options?: RunOptions | ResumeOptions): void {
  if (options?.application) config.application = normalizeApplication(options.application)
  if (options?.directorModel) config.directorModel = options.directorModel
  if (options?.workerModel) config.workerModel = options.workerModel
  if (options?.directorMaxTurns) config.directorMaxTurns = parseInt(options.directorMaxTurns, 10)
  if (options?.maxTurns) config.maxTurns = parseInt(options.maxTurns, 10)
  if (options?.mcpConfig) config.mcpConfig = options.mcpConfig

  // Only override booleans when CLI flag was explicitly passed
  if (options?.withWorker !== undefined) config.withWorker = options.withWorker
  else config.withWorker = config.withWorker ?? DEFAULTS.withWorker

  if (options?.withReviews !== undefined) config.withReviews = options.withReviews
  else config.withReviews = config.withReviews ?? DEFAULTS.withReviews

  if (options?.withBashReviews !== undefined) config.withBashReviews = options.withBashReviews
  else config.withBashReviews = config.withBashReviews ?? DEFAULTS.withBashReviews

  if (options?.withHumanValidation !== undefined) config.withHumanValidation = options.withHumanValidation
  else config.withHumanValidation = config.withHumanValidation ?? DEFAULTS.withHumanValidation

  // --with-bash-reviews implies --with-reviews
  if (config.withBashReviews) config.withReviews = true

  // --with-reviews without --with-worker is invalid
  if (config.withReviews && !config.withWorker) {
    console.warn('Warning: --with-reviews requires --with-worker. Reviews will be ignored.')
    config.withReviews = false
    config.withBashReviews = false
  }

  // Backend flags
  if (options && 'backend' in options && options.backend) {
    config.directorBackend = options.backend as BackendType
    config.workerBackend = options.backend as BackendType
  }
  if (options?.directorBackend) config.directorBackend = options.directorBackend as BackendType
  if (options?.workerBackend) config.workerBackend = options.workerBackend as BackendType
  if (options && 'claudeCliPath' in options && options.claudeCliPath) {
    config.claudeCliPath = options.claudeCliPath
  }

  if (options?.nonInteractive !== undefined) config.nonInteractive = options.nonInteractive
  else config.nonInteractive = config.nonInteractive ?? DEFAULTS.nonInteractive

  if (options?.autoCommit !== undefined) config.autoCommit = options.autoCommit
  else config.autoCommit = config.autoCommit ?? DEFAULTS.autoCommit

  if (options && 'skipPlanning' in options && options.skipPlanning !== undefined) {
    config.skipPlanning = options.skipPlanning
  } else {
    config.skipPlanning = config.skipPlanning ?? DEFAULTS.skipPlanning
  }
}

function applyResolvedAgents(config: Config, options?: RunOptions | ResumeOptions): ResolvedRunAgents {
  const resolved = resolveRunAgents(config, options ?? {}, process.env)
  config.resolvedAgents = resolved
  config.directorBackend = resolved.director.backend
  config.workerBackend = resolved.worker.backend
  config.directorModel = resolved.director.model
  config.workerModel = resolved.worker.model
  return resolved
}

function resolveConfigPath(value: string | undefined, configDir: string): string | undefined {
  return value ? path.resolve(configDir, value) : undefined
}

export function prepareRun(
  specPath: string,
  options: RunOptions | ResumeOptions = {},
  rootConfig: Config = loadConfig(),
  configDir: string = process.cwd(),
): PreparedRun {
  const config = structuredClone(rootConfig)
  delete config.daemon
  const resolvedSpecPath = path.resolve(configDir, specPath)
  config.targetRepoPath = resolveTargetDir(options.target, config.targetRepoPath, resolvedSpecPath, configDir)
  config.runDir = '.cestdone'
  applyFlags(config, options)
  const agents = applyResolvedAgents(config, options)
  config.houseRules = resolveConfigPath(options && 'houseRules' in options ? options.houseRules ?? config.houseRules : config.houseRules, configDir)
  config.mcpConfig = resolveConfigPath(config.mcpConfig, configDir)
  if (config.centralLogDir) config.centralLogDir = path.resolve(configDir, config.centralLogDir)
  if (config.usageDir) config.usageDir = path.resolve(configDir, config.usageDir)
  if (agents.director.provider === 'codex' || agents.worker.provider === 'codex') {
    config.codexHome = resolveCodexHome(process.env, config.targetRepoPath)
  }
  return deepFreeze({ config: structuredClone(config), configDir: path.resolve(configDir) })
}

interface RunBackends { director: Backend; worker: Backend }

function createRunBackends(config: Config): RunBackends {
  const agents = config.resolvedAgents ?? applyResolvedAgents(config)
  const bySelection = new Map<string, Backend>()
  const get = (selection: typeof agents.director): Backend => {
    const key = JSON.stringify(selection)
    const existing = bySelection.get(key)
    if (existing) return existing
    const backend = createBackend(selection, config)
    bySelection.set(key, backend)
    return backend
  }
  return { director: get(agents.director), worker: get(agents.worker) }
}

function logCodexCompatibility(config: Config, logger: SessionLogger): void {
  const agents = config.resolvedAgents
  if (agents && (agents.director.provider === 'codex' || agents.worker.provider === 'codex')) {
    logger.log('Config', 'Codex does not support maxTurns; callTimeoutMs is the provider call limit. Workflow retry and sub-phase caps still apply.')
  }
}

async function preflightForRun(config: Config, active: { director: boolean; worker: boolean }, backends: RunBackends): Promise<void> {
  const agents = config.resolvedAgents ?? applyResolvedAgents(config)
  if (active.director && agents.director.provider === 'codex' && config.withReviews && config.withBashReviews === false) {
    throw new Error('Codex reviews cannot enforce --no-with-bash-reviews; use a Claude Director for that restriction')
  }
  if ((active.director && agents.director.provider === 'codex') || (active.worker && agents.worker.provider === 'codex')) {
    if (config.maxBudgetUsd !== undefined) throw new Error('maxBudgetUsd is unsupported for active Codex roles')
  }
  if (active.worker && agents.worker.provider === 'codex' && config.mcpConfig) throw new Error('mcpConfig is unsupported for a Codex Worker')
  const candidates = [active.director ? backends.director : undefined, active.worker ? backends.worker : undefined].filter(Boolean)
  const seen = new Set<Backend>()
  for (const backend of candidates) {
    if (!backend || seen.has(backend)) continue
    seen.add(backend)
    const result = await backend.preflight({ cwd: config.targetRepoPath })
    if (!result.ok) throw new Error(result.error ?? `${backend.provider ?? backend.name} preflight failed`)
  }
}

export async function handleRun(
  specPath: string,
  options?: RunOptions,
  prepared?: PreparedRun,
): Promise<void> {
  const startTime = Date.now()
  const specName = path.basename(specPath, path.extname(specPath))
  const resolvedSpecPath = path.resolve(prepared?.configDir ?? process.cwd(), specPath)

  const preparedRun = prepared ?? prepareRun(specPath, options)
  const config = structuredClone(preparedRun.config)
  const targetDir = config.targetRepoPath
  config.runDir = generateRunDir(specName)

  const absRunDir = path.join(targetDir, config.runDir)
  const centralLogDir = config.centralLogDir ?? DEFAULTS.centralLogDir

  if (!config.nonInteractive) ensureTTY()
  if (config.nonInteractive) {
    process.env.GIT_TERMINAL_PROMPT = '0'
    process.env.GCM_INTERACTIVE = 'never'
  }
  const backends = createRunBackends(config)
  await preflightForRun(config, {
    director: !config.skipPlanning || Boolean(config.withReviews),
    worker: true,
  }, backends)
  const logger = createSessionLogger({ specName, runDir: absRunDir, centralLogDir })
  logCodexCompatibility(config, logger)
  ensureGitRepo(targetDir)
  const releaseRunLock = acquireRunLock(targetDir, specName)
  const explicitApplication = options?.application ?? config.application
  const application = explicitApplication ?? normalizeApplication(path.basename(targetDir))
  if (!explicitApplication) {
    logger.log('Usage', `No explicit application label; using target fallback "${application}"`)
  }
  const invocation = options?.invocationContext ?? { type: 'direct' as const }
  const usageRecorder = new UsageRecorder({
    usageDir: config.usageDir ?? DEFAULTS.usageDir,
    application,
    invocation,
    originalSpecPath: invocation.originalSpecPath ?? resolvedSpecPath,
    targetRepoPath: targetDir,
    runDir: config.runDir,
    logger,
  })
  let runSucceeded = false
  let runError: unknown
  try {
    const specText = fs.readFileSync(resolvedSpecPath, 'utf-8')

    // Load house rules: CLI flag > config > none
    let houseRulesContent = ''
    const houseRulesSource = options?.houseRules ?? config.houseRules
    if (houseRulesSource) {
      const houseRulesPath = path.resolve(houseRulesSource)
      houseRulesContent = fs.readFileSync(houseRulesPath, 'utf-8')
    }

    const costTracker = new CostTracker()
    const deps = buildDeps(logger, costTracker, config, usageRecorder, backends)
    const freeFormSpec: FreeFormSpec = {
      text: specText,
      houseRulesContent,
      specFilePath: resolvedSpecPath,
    }

    if (config.skipPlanning) {
      await runDirectExecution(freeFormSpec, config, deps)
      logFinalSummary(logger, costTracker, startTime)
      runSucceeded = true
      return
    }

    const planPath = getPlanPath(resolvedSpecPath, targetDir)

    // In non-interactive mode, remove completed plans so recurring tasks start fresh
    if (fs.existsSync(planPath) && config.nonInteractive) {
      const planContent = fs.readFileSync(planPath, 'utf-8')
      const plan = parsePlan(planContent)
      if (plan.phases.every(p => p.status === 'done')) {
        deps.display('All phases already done - removing stale plan for fresh run.')
        fs.unlinkSync(planPath)
      }
    }

    // Check if plan already exists
    if (fs.existsSync(planPath)) {
      const planContent = fs.readFileSync(planPath, 'utf-8')
      const plan = parsePlan(planContent)

      const inProgress = plan.phases.find(p => p.status === 'in-progress')
      if (inProgress) {
        if (config.nonInteractive) {
          // Auto-continue in non-interactive mode
          deps.display(`Non-interactive: auto-continuing phase ${inProgress.number} (${inProgress.name})`)
        } else {
          const answer = await askInput(
            `Phase ${inProgress.number} (${inProgress.name}) is in-progress. ` +
            'Reset to pending or continue? (reset/continue): '
          )
          if (answer.trim().toLowerCase() === 'reset') {
            updatePhaseStatus(planPath, inProgress.number, 'pending')
          }
        }
      }

      await executeAllPhases(planPath, config, deps)
    } else {
      // No plan exists — run planning flow
      const { planPath: createdPlanPath } = await runPlanningFlow(freeFormSpec, config, deps)
      await executeAllPhases(createdPlanPath, config, deps)
    }

    logFinalSummary(logger, costTracker, startTime)
    runSucceeded = true
  } catch (error) {
    runError = error
    throw error
  } finally {
    usageRecorder.finalize(runSucceeded ? 'completed' : 'failed', runError)
    releaseRunLock()
  }
}

export async function handleResume(
  specPath: string,
  options?: ResumeOptions,
  prepared?: PreparedRun,
): Promise<void> {
  const startTime = Date.now()
  const specName = path.basename(specPath, path.extname(specPath))
  const resolvedSpecPath = path.resolve(prepared?.configDir ?? process.cwd(), specPath)

  const preparedRun = prepared ?? prepareRun(specPath, options)
  const config = structuredClone(preparedRun.config)
  const targetDir = config.targetRepoPath
  config.runDir = generateRunDir(specName)

  const absRunDir = path.join(targetDir, config.runDir)
  const centralLogDir = config.centralLogDir ?? DEFAULTS.centralLogDir

  if (!config.nonInteractive) ensureTTY()
  if (config.nonInteractive) {
    process.env.GIT_TERMINAL_PROMPT = '0'
    process.env.GCM_INTERACTIVE = 'never'
  }
  const backends = createRunBackends(config)
  await preflightForRun(config, { director: true, worker: Boolean(config.withWorker) }, backends)
  const logger = createSessionLogger({ specName, runDir: absRunDir, centralLogDir })
  logCodexCompatibility(config, logger)
  ensureGitRepo(targetDir)
  const releaseRunLock = acquireRunLock(targetDir, specName)
  const explicitApplication = options?.application ?? config.application
  const application = explicitApplication ?? normalizeApplication(path.basename(targetDir))
  if (!explicitApplication) {
    logger.log('Usage', `No explicit application label; using target fallback "${application}"`)
  }
  const invocation = options?.invocationContext ?? { type: 'direct' as const }
  const usageRecorder = new UsageRecorder({
    usageDir: config.usageDir ?? DEFAULTS.usageDir,
    application,
    invocation,
    originalSpecPath: invocation.originalSpecPath ?? resolvedSpecPath,
    targetRepoPath: targetDir,
    runDir: config.runDir,
    logger,
  })
  let runSucceeded = false
  let runError: unknown
  try {
    const planPath = getPlanPath(resolvedSpecPath, targetDir)

    if (!fs.existsSync(planPath)) {
      throw new Error(`No plan file found at ${planPath}. Run 'cestdone run' first to create a plan.`)
    }

    const costTracker = new CostTracker()
    const deps = buildDeps(logger, costTracker, config, usageRecorder, backends)
    await executeAllPhases(planPath, config, deps)
    logFinalSummary(logger, costTracker, startTime)
    runSucceeded = true
  } catch (error) {
    runError = error
    throw error
  } finally {
    usageRecorder.finalize(runSucceeded ? 'completed' : 'failed', runError)
    releaseRunLock()
  }
}

async function executeAllPhases(
  planPath: string,
  config: Config,
  deps: DirectorDeps,
): Promise<void> {
  let currentSessionId: string | undefined
  let phasesExecuted = 0
  while (true) {
    const planContent = fs.readFileSync(planPath, 'utf-8')
    const plan = parsePlan(planContent)
    const next = plan.phases.find(p => p.status === 'pending' || p.status === 'in-progress')
    if (!next) {
      if (phasesExecuted === 0 && plan.phases.length > 0) {
        throw new Error(
          `Plan at ${planPath} has ${plan.phases.length} phase(s) but no runnable phases ` +
          `(none are pending or in-progress). This usually indicates a plan format issue.`
        )
      }
      break
    }
    deps.display(`\n=== Phase ${next.number}: ${next.name} ===`)
    currentSessionId = await runPhase(plan, next, config, planPath, deps, currentSessionId)
    phasesExecuted++
  }
  deps.display('\nAll phases complete.')
}

function buildDeps(logger: SessionLogger, costTracker?: CostTracker, config?: Config, usageRecorder?: UsageRecorder, preparedBackends?: RunBackends): DirectorDeps {
  const effectiveConfig = config ?? { targetRepoPath: DEFAULTS.targetRepoPath, runDir: '.cestdone', maxTurns: DEFAULTS.maxTurns }
  const ni = effectiveConfig.nonInteractive ?? false

  const directorBackend = preparedBackends?.director ?? createBackend(
    config?.resolvedAgents?.director ?? config?.directorBackend ?? DEFAULTS.backend,
    effectiveConfig
  )
  const workerBackend = preparedBackends?.worker ?? createBackend(
    config?.resolvedAgents?.worker ?? config?.workerBackend ?? DEFAULTS.backend,
    effectiveConfig
  )

  return {
    askApproval: ni
      ? async () => ({ approved: true })
      : askApproval,
    askInput: ni
      ? async (prompt: string) => {
          // Clarification questions get empty answer (skip); escalations throw
          if (prompt.includes('guidance') || prompt.includes('stuck')) {
            throw new NonInteractiveEscalationError(prompt)
          }
          return ''
        }
      : askInput,
    createPlanFile: (p, c) => createPlanFile(p, c),
    readFile: (p) => fs.readFileSync(p, 'utf-8'),
    writeFile: (p, c) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, c, 'utf-8') },
    updatePhaseStatus: (fp, pn, st) => updatePhaseStatus(fp, pn, st),
    writePhaseCompletion: (fp, pn, ds) => writePhaseCompletion(fp, pn, ds),
    workerExecute: executeWorker,
    display: (text: string) => console.log(text),
    logger,
    costTracker: costTracker ?? new CostTracker(),
    backend: usageRecorder ? new UsageTrackingBackend(directorBackend, usageRecorder) : directorBackend,
    workerBackend: usageRecorder ? new UsageTrackingBackend(workerBackend, usageRecorder) : workerBackend,
  }
}

export interface SendEmailOptions {
  to: string
  subject: string
  /** One address replies go to, when it differs from the sender. */
  replyTo?: string
  body?: string
  /** Path of a file whose content becomes the body (alternative to body). */
  bodyFile?: string
  html?: string
  /** Path of a file whose content becomes the HTML body (alternative to html; skips Markdown rendering). */
  htmlFile?: string
  /** Default true: render the body from Markdown into an HTML alternative. */
  markdown?: boolean
  attach?: string[]
  /** Image files embedded inline; the HTML references each as cid:<file name>. */
  inline?: string[]
}

export async function handleSendEmail(opts: SendEmailOptions): Promise<void> {
  // --to takes one address or a comma-separated list; a list goes out as one message to every address.
  const recipients = opts.to.split(',').map((a) => a.trim())
  if (recipients.some((a) => a === '')) {
    throw new Error(`Empty recipient in --to: "${opts.to}"`)
  }
  const malformed = recipients.filter((a) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a))
  if (malformed.length > 0) {
    throw new Error(`Invalid recipient address(es) in --to: ${malformed.join(', ')}`)
  }
  if (opts.replyTo != null && !/^[^s@,]+@[^s@,]+.[^s@,]+$/.test(opts.replyTo.trim())) {
    throw new Error(`--reply-to takes one valid address: "${opts.replyTo}"`)
  }
  if ((opts.body == null) === (opts.bodyFile == null)) {
    throw new Error('Provide exactly one of either --body or --body-file')
  }
  if (opts.html != null && opts.htmlFile != null) {
    throw new Error('Provide at most one of --html or --html-file')
  }
  let body: string
  if (opts.bodyFile != null) {
    if (!fs.existsSync(opts.bodyFile)) {
      throw new Error(`Body file not found: ${opts.bodyFile}`)
    }
    body = fs.readFileSync(opts.bodyFile, 'utf-8')
  } else {
    body = opts.body as string
  }
  let explicitHtml = opts.html
  if (opts.htmlFile != null) {
    if (!fs.existsSync(opts.htmlFile)) {
      throw new Error(`HTML file not found: ${opts.htmlFile}`)
    }
    explicitHtml = fs.readFileSync(opts.htmlFile, 'utf-8')
  }
  const missing = [...(opts.attach ?? []), ...(opts.inline ?? [])].filter((p) => !fs.existsSync(p))
  if (missing.length > 0) {
    throw new Error(`Attachment file(s) not found: ${missing.join(', ')}`)
  }
  const { sendEmail } = await import('../email/index.js')
  const { renderEmailHtml } = await import('../email/markdown.js')
  const html = explicitHtml ?? (opts.markdown === false ? undefined : renderEmailHtml(body))
  const inlineImages = (opts.inline ?? []).map((p) => ({ path: p, cid: path.basename(p) }))
  const result = await sendEmail({
    to: recipients.length === 1 ? recipients[0] : recipients,
    subject: opts.subject,
    body,
    html,
    ...(opts.replyTo != null ? { replyTo: opts.replyTo.trim() } : {}),
    ...(opts.attach && opts.attach.length > 0 ? { attachments: opts.attach } : {}),
    ...(inlineImages.length > 0 ? { inlineImages } : {}),
  })
  if (!result.success) {
    throw new Error(result.error ?? 'Failed to send email')
  }
  console.log(`Email sent successfully (messageId: ${result.messageId ?? 'N/A'})`)
}

/**
 * Resolves the target directory. Priority:
 * 1. Explicit --target flag
 * 2. Non-default targetRepoPath from .cestdonerc.json
 * 3. Spec file's parent directory (so specs inside a repo "just work")
 */
function resolveTargetDir(explicitTarget: string | undefined, configTarget: string, specPath: string, baseDir = process.cwd()): string {
  if (explicitTarget) return path.resolve(baseDir, explicitTarget)
  if (configTarget !== DEFAULTS.targetRepoPath) return path.resolve(baseDir, configTarget)
  return path.dirname(specPath)
}

function generateRunDir(specName: string): string {
  const now = new Date()
  const dateStr = now.toISOString().slice(0, 10)
  const timeStr = now.toISOString().slice(11, 19).replace(/:/g, '')
  const safeName = specName.replace(/[^a-zA-Z0-9_-]/g, '-')
  return `.cestdone/${safeName}_${dateStr}_${timeStr}`
}

function logFinalSummary(
  logger: SessionLogger,
  costTracker: CostTracker,
  startTime: number,
): void {
  const elapsed = Date.now() - startTime
  const summary = formatFinalSummary(costTracker, elapsed)
  logger.log('Session', summary)
}

// Helper to add common options to both run and resume commands
function addCommonOptions(cmd: Command): Command {
  return cmd
    .option('--target <path>', 'Target repository path (default: spec file\'s parent directory)')
    .option('--application <name>', 'Logical application label for usage accounting')
    .option('--agent <profile>', 'Agent profile for both Director and Worker')
    .option('--director-agent <profile>', 'Override the Director agent profile')
    .option('--worker-agent <profile>', 'Override the Worker agent profile')
    .option('--director-model <model>', `Director model: haiku | sonnet | opus (default: "${DEFAULTS.directorModel}")`)
    .option('--worker-model <model>', `Worker model: haiku | sonnet | opus (default: "${DEFAULTS.workerModel}")`)
    .option('--director-max-turns <n>', `Max turns for Director steps (default: ${DEFAULTS.directorMaxTurnsDefault})`)
    .option('--max-turns <n>', `Max turns for Worker (default: ${DEFAULTS.maxTurns})`)
    .option('--with-worker', `Two-agent mode: Director plans, Worker implements (default: ${DEFAULTS.withWorker})`)
    .option('--no-with-worker', 'Disable two-agent mode (director-only)')
    .option('--with-reviews', `Director reviews after Worker execution (default: ${DEFAULTS.withReviews})`)
    .option('--no-with-reviews', 'Disable Director reviews')
    .option('--with-bash-reviews', `Allow Bash in reviews, implies --with-reviews (default: ${DEFAULTS.withBashReviews})`)
    .option('--no-with-bash-reviews', 'Disable Bash in reviews')
    .option('--with-human-validation', `Require human approval of plan (default: ${DEFAULTS.withHumanValidation})`)
    .option('--backend <type>', `Legacy Claude backend for both agents: agent-sdk | claude-cli (default: "${DEFAULTS.backend}")`)
    .option('--director-backend <type>', 'Override Director backend: agent-sdk | claude-cli')
    .option('--worker-backend <type>', 'Override Worker backend: agent-sdk | claude-cli')
    .option('--claude-cli-path <path>', `Path to claude binary (default: "${DEFAULTS.claudeCliPath}")`)
    .option('--non-interactive', `Run without TTY, auto-approve plans (default: ${DEFAULTS.nonInteractive})`)
    .option('--mcp-config <path>', 'MCP servers JSON for Workers, applied with --strict-mcp-config (Claude CLI backend)')
    .option('--auto-commit', `Auto-commit after each phase review (default: ${DEFAULTS.autoCommit})`)
    .option('--no-auto-commit', 'Disable auto-commit — user commits manually')
}

// Commander setup — only when executed as CLI entry point
// realpathSync resolves symlinks (e.g. npm link) so the guard works globally
const __filename = fileURLToPath(import.meta.url)
function isCliEntryPoint(): boolean {
  if (!process.argv[1] || process.env.VITEST) return false
  const argv1 = path.resolve(process.argv[1])
  if (argv1 === __filename) return true
  try {
    return fs.realpathSync(argv1) === fs.realpathSync(__filename)
  } catch {
    return false
  }
}
if (isCliEntryPoint()) {
  const program = new Command()
  program
    .name('cestdone')
    .description('AI-orchestrated development CLI')
    .showHelpAfterError(true)

  const runCmd = program.command('run')
    .description('Execute a spec, with a generated plan by default')
    .requiredOption('--spec <path>', 'Path to spec file (required)')
    .option('--house-rules <path>', 'Path to house rules file')
    .option('--skip-planning', 'Execute the complete specification as one Worker task without creating a plan')
  addCommonOptions(runCmd)
    .action(async (opts: RunOptions & { spec: string }) => {
      const { spec, ...options } = opts
      await handleRun(spec, options)
    })

  const resumeCmd = program.command('resume')
    .description('Resume execution from an existing .plan.md file')
    .requiredOption('--spec <path>', 'Path to spec file (required)')
  addCommonOptions(resumeCmd)
    .action(async (opts: ResumeOptions & { spec: string }) => {
      const { spec, ...options } = opts
      await handleResume(spec, options)
    })

  const daemonCmd = program.command('daemon')
    .description('Start daemon with schedules and triggers from .cestdonerc.json')
    .option('--log-dir <path>', 'Log directory (default: logs/daemon)')
    .action(async (opts: { logDir?: string }) => {
      console.log(`[cestdone-daemon] Starting (pid: ${process.pid}, cwd: ${process.cwd()})`)

      const { createDaemon } = await import('../daemon/daemon.js')
      const { createDaemonLogger } = await import('../daemon/daemon-logger.js')
      const { createConfigWatcher } = await import('../daemon/config-watcher.js')

      const config = loadConfig()
      if (!config.daemon) {
        console.error('[cestdone-daemon] No "daemon" section found in .cestdonerc.json')
        process.exit(1)
      }

      console.log(`[cestdone-daemon] Config loaded: ${config.daemon.schedules?.length ?? 0} schedule(s), ${config.daemon.webhooks?.length ?? 0} webhook(s), ${config.daemon.pollers?.length ?? 0} poller(s)`)

      if (opts.logDir) config.daemon.logDir = opts.logDir
      const logDir = config.daemon.logDir ?? 'logs/daemon'
      const logger = createDaemonLogger(logDir)
      console.log(`[cestdone-daemon] Log file: ${path.resolve(logDir, 'daemon.log')}`)

      const daemon = createDaemon({
        executeRun: handleRun,
        logger,
        config,
      })

      // Watch .cestdonerc.json for changes and reload triggers
      const configPath = path.resolve(process.cwd(), '.cestdonerc.json')
      const watcher = createConfigWatcher({
        configPath,
        onReload: (newConfig) => daemon.reload(newConfig),
        onError: (err) => {
          logger.warn(`Config watch error (ignored): ${err.message}`)
        },
        onInfo: message => logger.info(message),
      })
      watcher.start()
      logger.info(`Watching ${configPath} for changes`)

      // Graceful shutdown
      const shutdown = async () => {
        watcher.stop()
        await daemon.stop()
        process.exit(0)
      }
      process.on('SIGINT', shutdown)
      process.on('SIGTERM', shutdown)

      await daemon.start()
    })

  daemonCmd.command('status')
    .description('Show daemon status')
    .action(async () => {
      const { readPidFile, isDaemonRunning } = await import('../daemon/pid.js')
      const config = loadConfig()
      const pidFile = config.daemon?.pidFile ?? 'logs/daemon/daemon.pid'
      const pid = readPidFile(pidFile)

      if (pid !== null && isDaemonRunning(pidFile)) {
        console.log(`Daemon is running (PID: ${pid})`)
      } else {
        console.log('Daemon is not running')
      }
    })

  daemonCmd.command('stop')
    .description('Stop running daemon')
    .action(async () => {
      const { readPidFile, isDaemonRunning } = await import('../daemon/pid.js')
      const config = loadConfig()
      const pidFile = config.daemon?.pidFile ?? 'logs/daemon/daemon.pid'
      const pid = readPidFile(pidFile)

      if (pid === null || !isDaemonRunning(pidFile)) {
        console.log('Daemon is not running')
        process.exit(1)
      }

      try {
        process.kill(pid, 'SIGTERM')
        console.log(`Sent SIGTERM to daemon (PID: ${pid})`)
      } catch (err) {
        console.error(`Failed to stop daemon: ${(err as Error).message}`)
        process.exit(1)
      }
    })

  program.command('send-email')
    .description('Send an email (used by Worker agent via Bash)')
    .requiredOption('--to <address>', 'Recipient email address, or a comma-separated list for one message to several')
    .requiredOption('--subject <subject>', 'Email subject line')
    .option('--body <body>', 'Email body (Markdown or plain text; rendered to HTML unless --no-markdown)')
    .option('--body-file <path>', 'Read the body from a file instead of --body (safer for long content)')
    .option('--html <html>', 'Explicit HTML body (skips Markdown rendering)')
    .option('--html-file <path>', 'Read the HTML body from a file (for large pages; skips Markdown rendering)')
    .option('--no-markdown', 'Send plain text only, without the rendered HTML alternative')
    .option('--attach <path>', 'Attach a file (repeatable)', (v: string, prev: string[]) => prev.concat(v), [] as string[])
    .option('--reply-to <address>', 'The one address replies go to (for example a monitored mailbox)')
    .option('--inline <path>', 'Embed an image inline; reference it in the HTML as cid:<file name> (repeatable)', (v: string, prev: string[]) => prev.concat(v), [] as string[])
    .action(async (opts: { to: string; subject: string; replyTo?: string; body?: string; bodyFile?: string; html?: string; htmlFile?: string; markdown?: boolean; attach?: string[]; inline?: string[] }) => {
      await handleSendEmail(opts)
    })

  program.parseAsync().catch((err: Error) => {
    const errorLogger = createSessionLogger()
    errorLogger.log('FATAL', `Unhandled error: ${err.message}`)
    errorLogger.log('FATAL', `Stack: ${err.stack ?? 'N/A'}`)
    console.error(err.message)
    process.exit(1)
  })
}
