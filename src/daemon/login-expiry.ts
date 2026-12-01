// src/daemon/login-expiry.ts
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Cron } from 'croner'
import type { DaemonLogger } from './daemon-logger.js'
import { notifyLoginExpiry, type LoginExpiryNotice } from './notifications.js'

const CHECK_CRON = '0 * * * *'
const DAY_MS = 24 * 60 * 60 * 1000
const REMINDER_DAYS = [2, 7]
const UNREADABLE_CHECKS_BEFORE_NOTICE = 2

export interface LoginExpiryMonitor {
  start(): void
  stop(): void
  check(): Promise<void>
}

export interface LoginExpiryMonitorOptions {
  getRecipients: () => string | string[] | undefined
  statePath: string
  logger: DaemonLogger
  credentialsPath?: string
  now?: () => Date
}

export function defaultCredentialsPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), '.credentials.json')
}

/**
 * Reads only the login end date. The file also holds live tokens, so nothing else
 * leaves this function and JSON parse errors, which can quote the input, are dropped.
 */
function readLoginExpiry(credentialsPath: string): { expiresAt: number } | { reason: string } {
  let raw: string
  try {
    raw = fs.readFileSync(credentialsPath, 'utf-8')
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException).code === 'ENOENT'
    return { reason: missing ? 'file not found' : 'file could not be read' }
  }

  let parsed: { claudeAiOauth?: { refreshTokenExpiresAt?: unknown } } | null
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { reason: 'file is not valid JSON' }
  }

  const expiresAt = parsed?.claudeAiOauth?.refreshTokenExpiresAt
  if (typeof expiresAt !== 'number' || Number.isNaN(new Date(expiresAt).getTime())) {
    return { reason: 'refreshTokenExpiresAt is missing or not a date' }
  }
  return { expiresAt }
}

function noticeFor(expiresAt: number, nowMs: number): { key: string; notice: LoginExpiryNotice } | undefined {
  const remainingMs = expiresAt - nowMs
  if (remainingMs <= 0) {
    return { key: `${expiresAt}:expired`, notice: { kind: 'expired', expiresAt } }
  }
  const threshold = REMINDER_DAYS.find(days => remainingMs <= days * DAY_MS)
  if (threshold === undefined) return undefined
  return {
    key: `${expiresAt}:${threshold}`,
    notice: { kind: 'expiring', expiresAt, daysLeft: Math.ceil(remainingMs / DAY_MS) },
  }
}

function loadLastNotice(statePath: string): string | undefined {
  try {
    const { lastNotice } = JSON.parse(fs.readFileSync(statePath, 'utf-8')) as { lastNotice?: unknown }
    return typeof lastNotice === 'string' ? lastNotice : undefined
  } catch {
    return undefined
  }
}

export function createLoginExpiryMonitor(options: LoginExpiryMonitorOptions): LoginExpiryMonitor {
  const { getRecipients, statePath, logger } = options
  const credentialsPath = options.credentialsPath ?? defaultCredentialsPath()
  const now = options.now ?? (() => new Date())

  let lastNotice = loadLastNotice(statePath)
  let loggedExpiry: number | undefined
  let unreadableChecks = 0
  let cronJob: Cron | undefined

  function persist(): void {
    const temporaryPath = `${statePath}.${process.pid}.tmp`
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true })
      fs.writeFileSync(temporaryPath, `${JSON.stringify({ lastNotice })}\n`, 'utf-8')
      fs.renameSync(temporaryPath, statePath)
    } catch {
      logger.warn(`Login expiry state at ${statePath} could not be persisted; a restart may repeat a reminder`)
    }
  }

  async function send(key: string, notice: LoginExpiryNotice): Promise<void> {
    if (key === lastNotice) return
    const recipients = getRecipients()
    if (!recipients) return
    if (await notifyLoginExpiry(notice, recipients, logger)) {
      lastNotice = key
      persist()
    }
  }

  async function check(): Promise<void> {
    const reading = readLoginExpiry(credentialsPath)
    if ('reason' in reading) {
      unreadableChecks++
      logger.warn(`Claude login date unavailable at ${credentialsPath}: ${reading.reason}`)
      // A single failure may just be the CLI rewriting the file.
      if (unreadableChecks >= UNREADABLE_CHECKS_BEFORE_NOTICE) {
        await send('unreadable', { kind: 'unreadable', credentialsPath, reason: reading.reason })
      }
      return
    }

    unreadableChecks = 0
    const { expiresAt } = reading
    if (expiresAt !== loggedExpiry) {
      logger.info(`Claude login ends ${new Date(expiresAt).toISOString()}`)
      loggedExpiry = expiresAt
    }

    const due = noticeFor(expiresAt, now().getTime())
    if (due) await send(due.key, due.notice)
  }

  return {
    start() {
      void check()
      cronJob = new Cron(CHECK_CRON, () => { void check() })
    },
    stop() {
      cronJob?.stop()
      cronJob = undefined
    },
    check,
  }
}
