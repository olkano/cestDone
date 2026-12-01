// src/shared/types.ts
import type { SessionLogger } from './logger.js'

export type PhaseStatus = 'pending' | 'in-progress' | 'done'

export interface Phase {
  number: number
  name: string
  status: PhaseStatus
  spec: string
  applicableRules: string
  done: string
}


export type AgentProvider = 'claude' | 'codex'
export type BackendType = 'agent-sdk' | 'claude-cli' | 'codex-sdk'
export type ModelAlias = 'haiku' | 'sonnet' | 'opus' | 'fable'
export type CodexReasoningEffort =
  | 'minimal' | 'low' | 'medium' | 'high'
  | 'xhigh' | 'max' | 'ultra' | 'persistent'
export type WebSearchMode = 'disabled' | 'cached' | 'live'
export type AccessMode = 'read-only' | 'workspace-write' | 'unrestricted'
export type BillingMode = 'subscription' | 'metered' | 'unknown'
export type UsageStatus = 'reported' | 'unavailable'
export type BackendErrorCategory =
  | 'configuration_error' | 'runtime_missing' | 'authentication_failed'
  | 'model_unavailable' | 'rate_limited' | 'timeout' | 'schema_violation'
  | 'sandbox_denied' | 'mcp_initialization_failed' | 'process_failed'
  | 'cancellation_incomplete'

export interface AgentProfile {
  provider: AgentProvider
  backend: BackendType
  directorBackend?: BackendType
  workerBackend?: BackendType
  directorModel: string
  workerModel: string
  directorReasoningEffort?: CodexReasoningEffort
  workerReasoningEffort?: CodexReasoningEffort
  callTimeoutMs?: number
  webSearchMode?: WebSearchMode
  codexCliPath?: string
}

export interface AgentSelectionOptions {
  agent?: string
  directorAgent?: string
  workerAgent?: string
  backend?: string
  directorBackend?: string
  workerBackend?: string
  directorModel?: string
  workerModel?: string
}

export interface ResolvedAgentSelection {
  profileName: string | null
  provider: AgentProvider
  backend: BackendType
  model: string
  reasoningEffort?: CodexReasoningEffort
  callTimeoutMs?: number
  webSearchMode?: WebSearchMode
  codexCliPath?: string
}

export interface ResolvedRunAgents {
  director: Readonly<ResolvedAgentSelection>
  worker: Readonly<ResolvedAgentSelection>
}
export type InvocationType = 'direct' | 'schedule' | 'webhook' | 'poller'

export interface RunInvocationContext {
  type: InvocationType
  triggerName?: string
  daemonJobId?: string
  attempt?: number
  originalSpecPath?: string
}

export interface UsageCallContext {
  role: 'director' | 'worker'
  workflowStep: WorkflowStep
  phaseNumber?: number
}

export interface Config {
  targetRepoPath: string
  runDir: string // relative to targetRepoPath, e.g. ".cestdone/spec-name_2026-03-20_144513"
  maxTurns: number
  directorMaxTurns?: number
  maxBudgetUsd?: number
  directorModel?: string
  workerModel?: string
  withWorker?: boolean
  withReviews?: boolean
  withBashReviews?: boolean
  withHumanValidation?: boolean
  directorBackend?: BackendType
  workerBackend?: BackendType
  defaultAgent?: string
  agentProfiles?: Record<string, AgentProfile>
  resolvedAgents?: ResolvedRunAgents
  claudeCliPath?: string
  skipPlanning?: boolean
  nonInteractive?: boolean
  autoCommit?: boolean
  application?: string
  houseRules?: string       // Default path to house rules file (CLI --house-rules overrides)
  mcpConfig?: string        // MCP servers JSON for Workers, applied with --strict-mcp-config (Claude CLI backend)
  codexHome?: string        // resolved persistent Codex home; never credential contents
  centralLogDir?: string // e.g. ~/.cestdone/logs — dual-write all session logs here
  usageDir?: string // e.g. ~/.cestdone/usage — structured usage records and reports
  daemon?: import('../daemon/types.js').DaemonConfig
}


export enum WorkflowStep {
  Analyze = 1,
  Clarify = 2,
  CreatePlan = 3,
  Execute = 4,
  Review = 5,
  Complete = 6,
  Plan = 7,
}

export type DirectorActionType = 'analyze' | 'ask_human' | 'approve' | 'fix' | 'continue' | 'done' | 'escalate'

export interface DirectorResponse {
  action: DirectorActionType
  message: string
  questions?: string[]
}

export type Complexity = 'low' | 'high'

export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens: number
  cacheCreationInputTokens: number
}

export interface WorkerReport {
  status: 'success' | 'partial' | 'failed'
  summary: string
  filesChanged?: string[]
  testsRun?: { passed: number; failed: number; skipped: number }
  issues?: string[]
}

export interface WorkerResult {
  status: 'success' | 'partial' | 'failed'
  message: string
  filesChanged?: string[]
  cost: number
  actualCostUsd: number | null
  numTurns: number
  durationMs: number
  usage: TokenUsage
  billingMode?: BillingMode
  usageStatus?: UsageStatus
  reasoningOutputTokens?: number
  errorCategory?: BackendErrorCategory
  toolCalls?: Record<string, number>
  report: WorkerReport | null
}

export interface WorkerOptions {
  step: WorkflowStep
  phase: Phase
  model: string
  targetRepoPath: string
  runDir: string
  houseRulesContent: string
  instructions: string
  rawPrompt?: string
  maxTurns: number
  maxBudgetUsd?: number
  logger: SessionLogger
  completedSubPhases?: string[]
  writeArtifacts?: boolean
  mcpConfig?: string
  backend: Backend
  accessMode?: AccessMode
  reasoningEffort?: CodexReasoningEffort
  timeoutMs?: number
  profileName?: string | null
}

export interface FreeFormSpec {
  text: string
  houseRulesContent: string
  specFilePath: string
}

export interface Plan {
  title: string
  context: string
  techStack: string
  houseRules: string
  phases: Phase[]
}

const ZERO_TOKEN_USAGE: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }

/** Maps SDK snake_case usage to our camelCase TokenUsage. Handles both formats. */
export function mapSdkUsage(raw: unknown): TokenUsage {
  if (!raw || typeof raw !== 'object') return { ...ZERO_TOKEN_USAGE }
  const r = raw as Record<string, unknown>
  return {
    inputTokens: (r.input_tokens ?? r.inputTokens ?? 0) as number,
    outputTokens: (r.output_tokens ?? r.outputTokens ?? 0) as number,
    cacheReadInputTokens: (r.cache_read_input_tokens ?? r.cacheReadInputTokens ?? 0) as number,
    cacheCreationInputTokens: (r.cache_creation_input_tokens ?? r.cacheCreationInputTokens ?? 0) as number,
  }
}

/** Formats milliseconds into a human-readable duration (e.g. "200 ms", "45 s", "7m 45s", "1h 4m 42s"). */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`
  const totalSeconds = Math.floor(ms / 1000)
  const h = Math.floor(totalSeconds / 3600)
  const m = Math.floor((totalSeconds % 3600) / 60)
  const s = totalSeconds % 60
  if (h > 0) return `${h}h ${m}m ${s}s`
  if (m > 0) return `${m}m ${s}s`
  return `${s}s`
}

export interface BackendInvocation {
  prompt: string
  systemPrompt?: string
  model: string
  tools?: string[]
  outputSchema?: object
  cwd: string
  maxTurns?: number
  maxBudgetUsd?: number
  resumeSessionId?: string
  mcpConfig?: string
  env?: Record<string, string | undefined>
  usageContext?: UsageCallContext
  accessMode?: AccessMode
  reasoningEffort?: CodexReasoningEffort
  timeoutMs?: number
  profileName?: string | null
  logger: SessionLogger
}

export interface BackendResult {
  output: unknown
  rawText?: string
  sessionId?: string
  costUsd: number | null
  numTurns: number
  durationMs: number
  usage: TokenUsage
  billingMode: BillingMode
  usageStatus: UsageStatus
  reasoningOutputTokens?: number
  errorCategory?: BackendErrorCategory
  toolCalls?: Record<string, number>
  success: boolean
  errorMessage?: string
}

export interface Backend {
  invoke(params: BackendInvocation): Promise<BackendResult>
  preflight(context?: BackendPreflightContext): Promise<PreflightResult>
  name: BackendType
  readonly provider: AgentProvider
  readonly capabilities: BackendCapabilities
}

export interface BackendPreflightContext {
  cwd: string
  env?: NodeJS.ProcessEnv
}

export interface PreflightResult {
  ok: boolean
  error?: string
  errorCategory?: BackendErrorCategory
  billingMode?: BillingMode
  runtimeVersion?: string
}

export interface BackendCapabilities {
  resume: boolean
  structuredOutput: boolean
  exactToolAllowlist: boolean
  maxTurns: boolean
  maxBudgetUsd: boolean
  perInvocationMcpConfig: boolean
}

/** Formats a tool call for logging — shows meaningful details per tool type. */
export function formatToolCall(name: string, input: unknown): string {
  const params = input as Record<string, unknown> | undefined
  if (!params) return name
  switch (name) {
    case 'Bash':
      return `Bash: ${String(params.command ?? '').slice(0, 200)}`
    case 'Read':
      return `Read(${params.file_path ?? ''})`
    case 'Write':
      return `Write(${params.file_path ?? ''})`
    case 'Edit':
      return `Edit(${params.file_path ?? ''})`
    case 'Glob':
      return `Glob(${params.pattern ?? ''})`
    case 'Grep':
      return `Grep(${params.pattern ?? ''})`
    default:
      return `${name}(${Object.keys(params).join(', ')})`
  }
}
