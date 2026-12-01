// tests/login-expiry.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import type { DaemonLogger } from '../src/daemon/daemon-logger.js'

vi.mock('../src/email/index.js', () => ({
  sendEmail: vi.fn().mockResolvedValue({ success: true, messageId: '<test@msg>' }),
}))

import { createLoginExpiryMonitor, defaultCredentialsPath, type LoginExpiryMonitor } from '../src/daemon/login-expiry.js'
import { sendEmail } from '../src/email/index.js'

const DAY_MS = 24 * 60 * 60 * 1000
const EXPIRES_AT = Date.parse('2026-11-28T05:41:36.984Z')
const SECRET = 'sk-ant-oat01-do-not-leak-this-value'

let tempDir: string
let credentialsPath: string
let statePath: string
let currentTime: number
let monitors: LoginExpiryMonitor[]

function makeLogger(): DaemonLogger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    jobStart: vi.fn(),
    jobEnd: vi.fn(),
    logDir: '.cestdone/test-daemon',
  }
}

function writeCredentials(refreshTokenExpiresAt: unknown): void {
  fs.writeFileSync(credentialsPath, JSON.stringify({
    claudeAiOauth: { accessToken: SECRET, refreshToken: SECRET, expiresAt: 1, refreshTokenExpiresAt },
  }))
}

function makeMonitor(
  recipients: string | string[] | null = 'user@example.com',
  logger: DaemonLogger = makeLogger(),
): LoginExpiryMonitor {
  const monitor = createLoginExpiryMonitor({
    getRecipients: () => recipients ?? undefined,
    statePath,
    logger,
    credentialsPath,
    now: () => new Date(currentTime),
  })
  monitors.push(monitor)
  return monitor
}

function sentEmail(call = 0): { to: string | string[]; subject: string; body: string; html?: string } {
  return vi.mocked(sendEmail).mock.calls[call][0] as { to: string | string[]; subject: string; body: string; html?: string }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(sendEmail).mockResolvedValue({ success: true, messageId: '<test@msg>' })
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'login-expiry-'))
  credentialsPath = path.join(tempDir, '.credentials.json')
  statePath = path.join(tempDir, 'state', 'login-expiry-state.json')
  currentTime = EXPIRES_AT - 20 * DAY_MS
  monitors = []
  writeCredentials(EXPIRES_AT)
})

afterEach(() => {
  for (const monitor of monitors) monitor.stop()
  fs.rmSync(tempDir, { recursive: true, force: true })
})

describe('login expiry monitor', () => {
  // LE-1
  it('sends nothing while more than 7 days remain', async () => {
    await makeMonitor().check()
    expect(sendEmail).not.toHaveBeenCalled()
  })

  // LE-2
  it('sends one reminder when 7 days remain, naming the date and /login', async () => {
    currentTime = EXPIRES_AT - 7 * DAY_MS
    const monitor = makeMonitor()
    await monitor.check()
    await monitor.check()

    expect(sendEmail).toHaveBeenCalledTimes(1)
    const email = sentEmail()
    expect(email.to).toBe('user@example.com')
    expect(email.subject).toContain('28 November')
    expect(email.subject).toContain('/login')
    expect(email.body).toContain('Saturday, 28 November 2026 at 06:41')
    expect(email.body).toContain('in 7 days')
    expect(email.body).toContain('/login')
    expect(email.html).toBeTruthy()
  })

  // LE-3
  it('sends a second reminder when 2 days remain', async () => {
    const monitor = makeMonitor()
    currentTime = EXPIRES_AT - 6 * DAY_MS
    await monitor.check()
    currentTime = EXPIRES_AT - 3 * DAY_MS
    await monitor.check()
    expect(sendEmail).toHaveBeenCalledTimes(1)

    currentTime = EXPIRES_AT - 2 * DAY_MS
    await monitor.check()
    expect(sendEmail).toHaveBeenCalledTimes(2)
    expect(sentEmail(1).body).toContain('in 2 days')
  })

  // LE-4
  it('uses the singular when under a day remains', async () => {
    currentTime = EXPIRES_AT - DAY_MS / 2
    await makeMonitor().check()
    expect(sentEmail().body).toContain('in 1 day.')
  })

  // LE-5
  it('sends one expired notice once the date has passed', async () => {
    currentTime = EXPIRES_AT + 1000
    const monitor = makeMonitor()
    await monitor.check()
    await monitor.check()

    expect(sendEmail).toHaveBeenCalledTimes(1)
    const email = sentEmail()
    expect(email.subject).toContain('expired')
    expect(email.body).toContain('/login')
    expect(email.body).toContain('fail')
  })

  // LE-6
  it('does not repeat a reminder after a daemon restart', async () => {
    currentTime = EXPIRES_AT - 5 * DAY_MS
    await makeMonitor().check()
    await makeMonitor().check()
    expect(sendEmail).toHaveBeenCalledTimes(1)
  })

  // LE-7
  it('starts over for the new date after a new login', async () => {
    const monitor = makeMonitor()
    currentTime = EXPIRES_AT - 5 * DAY_MS
    await monitor.check()
    expect(sendEmail).toHaveBeenCalledTimes(1)

    const renewedExpiry = EXPIRES_AT + 28 * DAY_MS
    writeCredentials(renewedExpiry)
    await monitor.check()
    expect(sendEmail).toHaveBeenCalledTimes(1)

    currentTime = renewedExpiry - 7 * DAY_MS
    await monitor.check()
    expect(sendEmail).toHaveBeenCalledTimes(2)
  })

  // LE-8
  it('retries on the next check when sending fails', async () => {
    const logger = makeLogger()
    vi.mocked(sendEmail).mockResolvedValueOnce({ success: false, error: 'provider down' })
    currentTime = EXPIRES_AT - 5 * DAY_MS
    const monitor = makeMonitor('user@example.com', logger)

    await monitor.check()
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('provider down'))
    await monitor.check()
    expect(sendEmail).toHaveBeenCalledTimes(2)

    await monitor.check()
    expect(sendEmail).toHaveBeenCalledTimes(2)
  })

  // LE-9
  it('retries on the next check when sending throws', async () => {
    vi.mocked(sendEmail).mockRejectedValueOnce(new Error('network down'))
    currentTime = EXPIRES_AT - 5 * DAY_MS
    const monitor = makeMonitor()

    await expect(monitor.check()).resolves.toBeUndefined()
    await monitor.check()
    expect(sendEmail).toHaveBeenCalledTimes(2)
  })

  // LE-10
  it('emails once when the date stays unreadable, but not on the first failed read', async () => {
    fs.rmSync(credentialsPath)
    const monitor = makeMonitor()

    await monitor.check()
    expect(sendEmail).not.toHaveBeenCalled()

    await monitor.check()
    await monitor.check()
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sentEmail().body).toContain(credentialsPath)
    expect(sentEmail().body).toContain('not found')
  })

  // LE-11
  it('recovers silently when a failed read is followed by a good one', async () => {
    const monitor = makeMonitor()
    fs.writeFileSync(credentialsPath, '{ partial write')
    await monitor.check()

    writeCredentials(EXPIRES_AT)
    await monitor.check()

    fs.writeFileSync(credentialsPath, '{ partial write')
    await monitor.check()
    expect(sendEmail).not.toHaveBeenCalled()
  })

  // LE-12
  it.each([
    ['invalid JSON', `{ "accessToken": "${SECRET}"`],
    ['a missing date', JSON.stringify({ claudeAiOauth: { accessToken: SECRET } })],
    ['a date of the wrong type', JSON.stringify({ claudeAiOauth: { accessToken: SECRET, refreshTokenExpiresAt: 'soon' } })],
  ])('never includes file contents in the notice or log for %s', async (_label, contents) => {
    fs.writeFileSync(credentialsPath, contents)
    const logger = makeLogger()
    const monitor = makeMonitor('user@example.com', logger)
    await monitor.check()
    await monitor.check()

    const logged = JSON.stringify([vi.mocked(logger.info).mock.calls, vi.mocked(logger.warn).mock.calls])
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(sentEmail())).not.toContain(SECRET)
    expect(logged).not.toContain(SECRET)
  })

  // LE-13
  it('never includes tokens in the reminder, log or state file', async () => {
    const logger = makeLogger()
    currentTime = EXPIRES_AT - 5 * DAY_MS
    await makeMonitor('user@example.com', logger).check()

    const logged = JSON.stringify(vi.mocked(logger.info).mock.calls)
    expect(JSON.stringify(sentEmail())).not.toContain(SECRET)
    expect(logged).not.toContain(SECRET)
    expect(fs.readFileSync(statePath, 'utf-8')).not.toContain(SECRET)
  })

  // LE-14
  it('sends nothing when no recipients are configured', async () => {
    currentTime = EXPIRES_AT - 5 * DAY_MS
    await makeMonitor(null).check()
    expect(sendEmail).not.toHaveBeenCalled()
    expect(fs.existsSync(statePath)).toBe(false)
  })

  // LE-15
  it('treats a corrupt state file as no state', async () => {
    fs.mkdirSync(path.dirname(statePath), { recursive: true })
    fs.writeFileSync(statePath, 'not json')
    currentTime = EXPIRES_AT - 5 * DAY_MS
    await makeMonitor().check()
    expect(sendEmail).toHaveBeenCalledTimes(1)
  })

  // LE-16
  it('logs the login end date once per date', async () => {
    const logger = makeLogger()
    const monitor = makeMonitor('user@example.com', logger)
    await monitor.check()
    await monitor.check()
    const lines = vi.mocked(logger.info).mock.calls.map(call => call[0])
    expect(lines.filter(line => line.includes('2026-11-28T05:41:36.984Z'))).toHaveLength(1)
  })

  // LE-17
  it('checks immediately on start', async () => {
    currentTime = EXPIRES_AT - 5 * DAY_MS
    makeMonitor().start()
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(1))
  })
})

describe('defaultCredentialsPath', () => {
  // LE-18
  it('uses .claude under the home directory', () => {
    expect(defaultCredentialsPath({}, 'C:\\Users\\someone'))
      .toBe(path.join('C:\\Users\\someone', '.claude', '.credentials.json'))
  })

  // LE-19
  it('honours CLAUDE_CONFIG_DIR', () => {
    expect(defaultCredentialsPath({ CLAUDE_CONFIG_DIR: 'D:\\claude' }, 'C:\\Users\\someone'))
      .toBe(path.join('D:\\claude', '.credentials.json'))
  })
})
