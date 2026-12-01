import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { resolveCodexRuntime, SUPPORTED_CODEX_VERSION } from '../src/backends/codex-runtime.js'

describe('resolveCodexRuntime', () => {
  it('finds the pinned native executable and helper path from the SDK dependency', () => {
    const runtime = resolveCodexRuntime()
    expect(runtime.expectedVersion).toBe(SUPPORTED_CODEX_VERSION)
    expect(fs.existsSync(runtime.executablePath)).toBe(true)
    expect(runtime.helperPaths.length).toBeGreaterThan(0)
    expect(runtime.helperPaths.every(item => fs.existsSync(item))).toBe(true)
  })

  it('matches the SDK pin in package.json and the installed runtime package', () => {
    const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    expect(manifest.dependencies['@openai/codex-sdk']).toBe(SUPPORTED_CODEX_VERSION)
    const installed = JSON.parse(fs.readFileSync(new URL('../node_modules/@openai/codex/package.json', import.meta.url), 'utf8'))
    expect(installed.version).toBe(SUPPORTED_CODEX_VERSION)
  })

  it('rejects unsupported platform triples', () => {
    expect(() => resolveCodexRuntime('freebsd', 'x64')).toThrow(/unsupported/i)
  })
})
