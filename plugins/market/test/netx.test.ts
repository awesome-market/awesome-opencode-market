import { describe, it, expect, beforeEach } from 'vitest'
import { registryNow, userRegistry, isNetworkFailure, learnDirectFailure, learnDirectSuccess, resetNpmRoute, registryEnvOverlay, ensureNpmRoute, NPMJS, NPM_MIRROR } from '../src/netx.js'

const keep = { ...process.env }
const clearReg = () => { delete process.env.npm_config_registry; delete process.env.NPM_CONFIG_REGISTRY }

beforeEach(() => {
  Object.assign(process.env, keep)
  clearReg()
  resetNpmRoute()
})

describe('netx — registry routing', () => {
  it('default route is npmjs when unprobed and no user config', () => {
    expect(registryNow()).toBe(NPMJS)
  })

  it('user registry override always wins — https and loopback http only', () => {
    process.env.npm_config_registry = 'https://npm.corp.example/'
    expect(userRegistry()).toBe('https://npm.corp.example')   // trailing slash stripped
    expect(registryNow()).toBe('https://npm.corp.example')
    process.env.npm_config_registry = 'http://localhost:4873'
    expect(userRegistry()).toBe('http://localhost:4873')
    process.env.npm_config_registry = 'http://192.168.1.1:4873'   // non-loopback http never honored
    expect(userRegistry()).toBeNull()
  })

  it('learned mirror verdict applies only to the default route', () => {
    learnDirectFailure()
    expect(registryNow()).toBe(NPM_MIRROR)
    process.env.npm_config_registry = 'https://npm.corp.example'
    expect(registryNow()).toBe('https://npm.corp.example')   // user config never rerouted
  })

  it('isNetworkFailure — fetch throws count, HTTP answers do not', () => {
    expect(isNetworkFailure(new TypeError('fetch failed'))).toBe(true)
    expect(isNetworkFailure(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }))).toBe(true)
    expect(isNetworkFailure(Object.assign(new Error('x'), { code: 'ETIMEDOUT' }))).toBe(true)
    expect(isNetworkFailure(new Error('packument fetch failed: 404'))).toBe(false)
    expect(isNetworkFailure('string')).toBe(false)
  })

  it('learnDirectFailure never engages with user config present', () => {
    process.env.npm_config_registry = 'https://npm.corp.example'
    expect(learnDirectFailure()).toBe(false)
    expect(registryNow()).toBe('https://npm.corp.example')
  })

  it('registryEnvOverlay — empty unless mirror active and no user config', () => {
    expect(registryEnvOverlay()).toEqual({})
    learnDirectFailure()
    expect(registryEnvOverlay().npm_config_registry).toBe(NPM_MIRROR)
    process.env.npm_config_registry = 'https://npm.corp.example'
    expect(registryEnvOverlay()).toEqual({})   // user's own registry, no injection
  })

  it('ensureNpmRoute probes once and memoizes', async () => {
    let calls = 0
    const okFetch = async () => { calls++; return new Response('{}') }
    expect(await ensureNpmRoute(okFetch as typeof fetch)).toBe('direct')
    expect(await ensureNpmRoute(okFetch as typeof fetch)).toBe('direct')
    expect(calls).toBe(1)   // memoized — no second probe
  })

  it('ensureNpmRoute — network death learns mirror', async () => {
    const deadFetch = async () => { throw new TypeError('fetch failed') }
    expect(await ensureNpmRoute(deadFetch as typeof fetch)).toBe('mirror')
    expect(registryNow()).toBe(NPM_MIRROR)
  })

  it('user override short-circuits the probe entirely', async () => {
    process.env.npm_config_registry = 'https://npm.corp.example'
    let calls = 0
    const counting = async () => { calls++; return new Response('{}') }
    expect(await ensureNpmRoute(counting as typeof fetch)).toBe('direct')
    expect(calls).toBe(0)
  })

  it('learnDirectSuccess pins direct only while unprobed', () => {
    learnDirectFailure()
    learnDirectSuccess()   // mirror verdict is sticky — a later success must not flip mid-process
    expect(registryNow()).toBe(NPM_MIRROR)
    resetNpmRoute()
    learnDirectSuccess()
    expect(registryNow()).toBe(NPMJS)
  })
})
