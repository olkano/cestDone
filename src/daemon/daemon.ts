// src/daemon/daemon.ts
import fs from 'node:fs'
import path from 'node:path'
import type { Config } from '../shared/types.js'
import { prepareRun, type PreparedRun, type RunOptions } from '../cli/index.js'
import type { DaemonConfig } from './types.js'
import type { DaemonLogger } from './daemon-logger.js'
import type { TemplateContext } from './template.js'
import { validateConfig } from './config-validator.js'
import { createJobQueue, type Job } from './job-queue.js'
import { createScheduler, type Scheduler } from './scheduler.js'
import { createWebhookServer, type WebhookServer } from './webhook-server.js'
import { createPoller, pollerSourceFingerprints, type Poller } from './poller.js'
import { createPollerStateStore, type PollerStateStore } from './poller-state.js'
import { writePidFile, removePidFile, isDaemonRunning } from './pid.js'
import { renderTemplate } from './template.js'
import { cleanupOldRuns, cleanupCentralLogs } from './cleanup.js'
import { notifyJobFailure } from './notifications.js'
import { createLoginExpiryMonitor } from './login-expiry.js'

export interface DaemonDeps {
  executeRun: (specPath: string, options: RunOptions, prepared?: PreparedRun) => Promise<void>
  logger: DaemonLogger
  config: Config
  pollerStateStore?: PollerStateStore
}

export interface DaemonProcess {
  start(): Promise<void>
  stop(): Promise<void>
  reload(newConfig: Config): Promise<void>
}

const DEFAULT_LOG_DIR = 'logs/daemon'
const DEFAULT_PID_FILE = 'logs/daemon/daemon.pid'
const QUEUE_POLL_MS = 500
const SHUTDOWN_TIMEOUT_MS = 60_000

export function createDaemon(deps: DaemonDeps): DaemonProcess {
  if (!deps.config.daemon) {
    throw new Error('No daemon configuration found in .cestdonerc.json')
  }
  let rootConfig: Config = structuredClone(deps.config)
  let daemonConfig: DaemonConfig = rootConfig.daemon as DaemonConfig

  const validation = validateConfig(rootConfig)
  if (!validation.valid) {
    throw new Error(`Invalid daemon config:\n${validation.errors.join('\n')}`)
  }

  const logDir = daemonConfig.logDir ?? DEFAULT_LOG_DIR
  const pidFile = daemonConfig.pidFile ?? DEFAULT_PID_FILE

  const queue = createJobQueue()
  let scheduler: Scheduler | undefined
  let webhookServers: WebhookServer[] = []
  let poller: Poller | undefined
  let pollerStateStore: PollerStateStore | undefined
  let stopped = false
  let stopping = false
  let runLoopPromise: Promise<void> | undefined
  let reloadPromise: Promise<void> = Promise.resolve()
  const configDir = process.cwd()
  const loginExpiryMonitor = createLoginExpiryMonitor({
    getRecipients: () => daemonConfig.notifications?.email?.recipients,
    statePath: path.join(logDir, 'login-expiry-state.json'),
    logger: deps.logger,
  })

  function getPollerStateStore(): PollerStateStore {
    if (!pollerStateStore) {
      pollerStateStore = deps.pollerStateStore ?? createPollerStateStore(
        path.join(logDir, 'poller-state.json'),
        { warn: message => deps.logger.warn(message) },
      )
    }
    return pollerStateStore
  }

  function snapshot(specPath: string, options: RunOptions): PreparedRun {
    return prepareRun(specPath, options, rootConfig, configDir)
  }

  function enqueueFromSchedule(name: string, specPath: string, application?: string, options?: Partial<RunOptions>, retry?: { retries?: number; retryDelayMs?: number }): void {
    const runOptions: RunOptions = { ...(options ?? {}), ...(application ? { application } : {}), nonInteractive: true }
    queue.enqueue({
      trigger: name,
      sourceType: 'schedule',
      application,
      specPath,
      options: options ?? {},
      preparedRun: snapshot(specPath, runOptions),
      maxRetries: retry?.retries ?? 0,
      retryDelayMs: retry?.retryDelayMs ?? 60_000,
    })
    deps.logger.info(`Enqueued job from schedule "${name}": ${specPath}`)
  }

  function enqueueFromWebhook(
    name: string,
    specPath: string,
    application: string | undefined,
    payload: Record<string, unknown>,
    options?: Partial<RunOptions>,
    retry?: { retries?: number; retryDelayMs?: number },
    coalesceQueued = false,
  ): void {
    const originalPayload = structuredClone(payload)
    const normalizedPayload = coalesceQueued
      ? { ...payload, messages: [originalPayload], messagesJson: JSON.stringify([originalPayload]) }
      : payload
    const context: TemplateContext = {
      trigger: { name, type: 'webhook' },
      payload: normalizedPayload,
      timestamp: new Date().toISOString(),
    }
    const runOptions: RunOptions = { ...(options ?? {}), ...(application ? { application } : {}), nonInteractive: true }
    queue.enqueue({
      trigger: name,
      sourceType: 'webhook',
      application,
      specPath,
      options: options ?? {},
      preparedRun: snapshot(specPath, runOptions),
      templateContext: context,
      maxRetries: retry?.retries ?? 0,
      retryDelayMs: retry?.retryDelayMs ?? 60_000,
      ...(coalesceQueued && typeof payload.email === 'string' && payload.email.trim()
        ? { coalescing: {
            key: `${name}:${payload.email.trim().toLowerCase()}`,
            eligible: Boolean(queue.getRunning()),
            maxMessages: 10,
            originalPayload,
          } }
        : {}),
    })
    deps.logger.info(`Enqueued job from webhook "${name}": ${specPath}`)
  }

  function enqueueFromPoller(
    name: string,
    specPath: string,
    application: string | undefined,
    output: string,
    options?: Partial<RunOptions>,
    retry?: { retries?: number; retryDelayMs?: number },
  ): void {
    const context: TemplateContext = {
      trigger: { name, type: 'poller' },
      payload: { output },
      timestamp: new Date().toISOString(),
    }
    const runOptions: RunOptions = { ...(options ?? {}), ...(application ? { application } : {}), nonInteractive: true }
    queue.enqueue({
      trigger: name,
      sourceType: 'poller',
      application,
      specPath,
      options: options ?? {},
      preparedRun: snapshot(specPath, runOptions),
      templateContext: context,
      maxRetries: retry?.retries ?? 0,
      retryDelayMs: retry?.retryDelayMs ?? 60_000,
    })
    deps.logger.info(`Enqueued job from poller "${name}": ${specPath}`)
  }

  async function processJob(job: Job): Promise<void> {
    queue.markRunning(job.id)
    deps.logger.jobStart(job)

    const maxAttempts = job.maxRetries + 1

    for (let attempt = job.attempt; attempt <= maxAttempts; attempt++) {
      try {
        if (attempt > 1) {
          deps.logger.info(`Job "${job.trigger}" retry ${attempt - 1}/${job.maxRetries}`)
        }

        let effectiveSpecPath = job.specPath

        // Apply template if context is present
        if (job.templateContext) {
          const specContent = fs.readFileSync(job.specPath, 'utf-8')
          const rendered = renderTemplate(specContent, job.templateContext as TemplateContext)
          const renderedDir = path.join(logDir, 'rendered')
          fs.mkdirSync(renderedDir, { recursive: true })
          effectiveSpecPath = path.join(renderedDir, `${job.id}.md`)
          fs.writeFileSync(effectiveSpecPath, rendered, 'utf-8')
        }

        const runOptions: RunOptions = {
          ...(job.options as Partial<RunOptions>),
          ...(job.application ? { application: job.application } : {}),
          invocationContext: {
            type: job.sourceType,
            triggerName: job.trigger,
            daemonJobId: job.id,
            attempt,
            originalSpecPath: job.specPath,
          },
          nonInteractive: true,
        }

        await deps.executeRun(effectiveSpecPath, runOptions, job.preparedRun)
        queue.markCompleted(job.id)
        deps.logger.jobEnd(job)
        break // success
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err))

        if (attempt < maxAttempts) {
          deps.logger.warn(
            `Job "${job.trigger}" attempt ${attempt}/${maxAttempts} failed: ${error.message}. ` +
            `Retrying in ${job.retryDelayMs}ms...`
          )
          await new Promise((resolve) => setTimeout(resolve, job.retryDelayMs))
          continue
        }

        // Final attempt failed
        queue.markFailed(job.id, error.message)
        deps.logger.jobEnd(job, error)
        const targetDir = (job.options as Partial<RunOptions>).target ?? deps.config.targetRepoPath
        await notifyJobFailure(job, error.message, daemonConfig, deps.logger, targetDir)
      }
    }

    // Cleanup old run dirs and central logs (best-effort, runs after success or failure)
    if (daemonConfig.cleanup) {
      try {
        const targetDir = (job.options as Partial<RunOptions>).target ?? deps.config.targetRepoPath
        const removed = cleanupOldRuns(targetDir, daemonConfig.cleanup.maxRuns)
        if (removed.length > 0) {
          deps.logger.info(`Cleanup: removed ${removed.length} old run dir(s) from ${targetDir}`)
        }
      } catch (err) {
        deps.logger.warn(`Cleanup failed: ${(err as Error).message}`)
      }

      if (deps.config.centralLogDir) {
        try {
          const maxLogs = daemonConfig.cleanup.maxCentralLogs ?? daemonConfig.cleanup.maxRuns
          const removed = cleanupCentralLogs(deps.config.centralLogDir, maxLogs)
          if (removed.length > 0) {
            deps.logger.info(`Cleanup: removed ${removed.length} old central log(s)`)
          }
        } catch (err) {
          deps.logger.warn(`Central log cleanup failed: ${(err as Error).message}`)
        }
      }
    }
  }

  async function runLoop(): Promise<void> {
    while (!stopped) {
      const job = queue.dequeue()
      if (job) {
        await processJob(job)
      } else if (stopping) {
        stopped = true
      } else {
        await new Promise((resolve) => setTimeout(resolve, QUEUE_POLL_MS))
      }
    }
  }

  async function startTriggers(config: DaemonConfig): Promise<void> {
    // Create scheduler
    if (config.schedules?.length) {
      scheduler = createScheduler(config.schedules, (schedule) => {
        enqueueFromSchedule(schedule.name, schedule.spec, schedule.application, {
          ...schedule.options,
          ...(schedule.target !== undefined ? { target: schedule.target } : {}),
          ...(schedule.houseRules !== undefined ? { houseRules: schedule.houseRules } : {}),
        }, { retries: schedule.retries, retryDelayMs: schedule.retryDelayMs })
      })
      scheduler.start()
      deps.logger.info(`Scheduler started with ${config.schedules.length} schedule(s)`)

      for (const run of scheduler.getNextRuns()) {
        deps.logger.info(`  "${run.name}" next run: ${run.next?.toISOString() ?? 'never'}`)
      }
    }

    // Create webhook servers grouped by bind endpoint.
    if (config.webhooks?.length) {
      const byEndpoint = new Map<string, typeof config.webhooks>()
      for (const wh of config.webhooks) {
        const key = `${wh.host ?? '*'}:${wh.port}`
        const existing = byEndpoint.get(key) ?? []
        existing.push(wh)
        byEndpoint.set(key, existing)
      }

      for (const [, webhooks] of byEndpoint) {
        const server = createWebhookServer(webhooks, (webhook, payload) => {
          enqueueFromWebhook(webhook.name, webhook.spec, webhook.application, payload, {
            ...webhook.options,
            ...(webhook.target !== undefined ? { target: webhook.target } : {}),
          }, { retries: webhook.retries, retryDelayMs: webhook.retryDelayMs }, webhook.coalesceQueued === true)
        })
        await server.start()
        webhookServers.push(server)
        deps.logger.info(`Webhook server listening on port ${server.port} (${webhooks.length} hook(s))`)
      }
    }

    // Create pollers
    if (config.pollers?.length) {
      poller = createPoller(config.pollers, (pollerConfig, output) => {
        enqueueFromPoller(pollerConfig.name, pollerConfig.spec, pollerConfig.application, output, {
          ...pollerConfig.options,
          ...(pollerConfig.target !== undefined ? { target: pollerConfig.target } : {}),
        }, { retries: pollerConfig.retries, retryDelayMs: pollerConfig.retryDelayMs })
      }, getPollerStateStore())
      poller.start()
      deps.logger.info(`Poller started with ${config.pollers.length} poller(s)`)
    }
  }

  async function stopTriggers(): Promise<void> {
    scheduler?.stop()
    scheduler = undefined
    poller?.stop()
    poller = undefined
    for (const server of webhookServers) {
      await server.stop()
    }
    webhookServers = []
  }

  return {
    async start(): Promise<void> {
      if (isDaemonRunning(pidFile)) {
        throw new Error(`Daemon is already running (PID file: ${pidFile})`)
      }

      writePidFile(pidFile)
      deps.logger.info('Daemon starting')

      await startTriggers(daemonConfig)
      getPollerStateStore().retain(pollerSourceFingerprints(daemonConfig.pollers ?? []))

      loginExpiryMonitor.start()

      deps.logger.info('Daemon started')

      // Start the run loop
      runLoopPromise = runLoop()
    },

    async stop(): Promise<void> {
      deps.logger.info('Daemon stopping')
      loginExpiryMonitor.stop()
      await stopTriggers()
      stopping = true

      // Drain every payload accepted before trigger shutdown, with a timeout.
      if (runLoopPromise) {
        await Promise.race([
          runLoopPromise,
          new Promise((resolve) => setTimeout(resolve, SHUTDOWN_TIMEOUT_MS)),
        ])
      }

      removePidFile(pidFile)
      deps.logger.info('Daemon stopped')
    },

    reload(newConfig: Config): Promise<void> {
      const operation = reloadPromise.then(async () => {
        deps.logger.info('Reloading daemon configuration...')
        const nextValidation = validateConfig(newConfig)
        if (!newConfig.daemon || !nextValidation.valid) {
          throw new Error(`Invalid daemon config:\n${nextValidation.errors.join('\n') || 'No daemon section found'}`)
        }
        const previousRoot = rootConfig
        const previousDaemon = daemonConfig
        await stopTriggers()
        try {
          await startTriggers(newConfig.daemon)
          getPollerStateStore().retain(pollerSourceFingerprints(newConfig.daemon.pollers ?? []))
          rootConfig = structuredClone(newConfig)
          daemonConfig = rootConfig.daemon as DaemonConfig
          for (const key of Object.keys(deps.config)) delete (deps.config as unknown as Record<string, unknown>)[key]
          Object.assign(deps.config, structuredClone(newConfig))
          deps.logger.info('Daemon configuration reloaded')
        } catch (error) {
          await stopTriggers()
          await startTriggers(previousDaemon)
          getPollerStateStore().retain(pollerSourceFingerprints(previousDaemon.pollers ?? []))
          rootConfig = previousRoot
          daemonConfig = previousDaemon
          throw error
        }
      })
      reloadPromise = operation.catch(() => undefined)
      return operation
    },
  }
}
