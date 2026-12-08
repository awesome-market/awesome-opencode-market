// gui host-module stubs: the real @opencode/plugin/gui surface is far larger
// than the modeled contract — unmodeled exports must degrade to callable
// contrib stubs (ctx.add still registers) instead of dying 'cname of
// undefined', and '@opencode/plugin/rpc' / '@opencode/client/solid' are real
// host modules gui bundles legitimately require.
import { describe, it, expect } from 'vitest'
import { checkGuiBundle } from '../pipeline/verify/gui.ts'

const wrap = (body: string) => `module.exports = { default: { setup(ctx) { ${body} } } }`

describe('gui host-module fallback stubs', () => {
  it('an unmodeled @opencode/plugin/gui export registers via contribStub', async () => {
    const src = wrap(`
      const { Panel, FileTree } = require('@opencode/plugin/gui')
      ctx.add(Panel, () => ({ render: () => { const e = document.createElement('div'); e.textContent = 'p'; return e } }))
      ctx.add(FileTree, () => ({ render: () => { const e = document.createElement('div'); e.textContent = 't'; return e } }))
    `)
    const r = await checkGuiBundle(src)
    expect(r.ok).toBe(true)
    expect(r.registrations).toEqual(['Panel', 'FileTree'])
    expect(r.rendered).toBe(2)
  })

  it('@opencode/plugin/rpc provides Rpc.define identity', async () => {
    const src = wrap(`
      const { Rpc } = require('@opencode/plugin/rpc')
      const d = Rpc.define({ id: 'x.y' })
      if (!d || d.id !== 'x.y') throw new Error('Rpc.define did not return the descriptor')
      ctx.add({ cname: 'Cmd', name: 'Cmd' }, () => ({ render: () => { const e = document.createElement('div'); e.textContent = 'c'; return e } }))
    `)
    const r = await checkGuiBundle(src)
    expect(r.ok).toBe(true)
  })

  it('@opencode/client/solid resolves to callable stubs', async () => {
    const src = wrap(`
      const client = require('@opencode/client/solid')
      client.createOpencodeClient?.()
      client.anythingAtAll?.()
      ctx.add({ cname: 'Tab', name: 'Tab' }, () => ({ render: () => { const e = document.createElement('div'); e.textContent = 't'; return e } }))
    `)
    const r = await checkGuiBundle(src)
    expect(r.ok).toBe(true)
  })

  it('awaiting the host module does not hang (then stays undefined)', async () => {
    const src = `module.exports = { default: { async setup(ctx) {
      const gui = require('@opencode/plugin/gui')
      await gui
      ctx.add(gui.Command, () => ({ render: () => { const e = document.createElement('div'); e.textContent = 'c'; return e } }))
    } } }`
    const r = await checkGuiBundle(src)
    expect(r.ok).toBe(true)
  })

  it('ctx.add tolerates an undefined kind instead of crashing', async () => {
    const src = wrap(`
      ctx.add(undefined, () => ({ render: () => { const e = document.createElement('div'); e.textContent = 'u'; return e } }))
    `)
    const r = await checkGuiBundle(src)
    expect(r.ok).toBe(true)
    expect(r.registrations).toEqual(['unknown'])
  })

  it('contribStub survives every access shape a bundle might use', async () => {
    const src = wrap(`
      const { FileTree } = require('@opencode/plugin/gui')
      const kind = FileTree
      // property access paths that used to crash on undefined exports
      if (kind.cname !== 'FileTree') throw new Error('cname wrong: ' + kind.cname)
      if (kind.length !== 0) throw new Error('length wrong')
      for (const _ of kind) { throw new Error('must not iterate') }
      const inst = new kind()
      if (inst === undefined) throw new Error('construct returned undefined')
      if (!('anything' in kind)) throw new Error('has trap broken')
      String(kind) // toPrimitive → name
      kind()       // callable → deepStub
      kind.deep.chain.of.calls().everywhere // chained access
      ctx.add(kind, () => ({ render: () => { const e = document.createElement('div'); e.textContent = 't'; return e } }))
    `)
    const r = await checkGuiBundle(src)
    expect(r.ok).toBe(true)
    expect(r.registrations).toEqual(['FileTree'])
  })

  it('ctx.add accepts both object and factory forms (real overloaded signature)', async () => {
    const src = wrap(`
      const { Panel, Command } = require('@opencode/plugin/gui')
      // object form: ctx.add(Command, { id, title, run })
      ctx.add(Command, { id: 'c1', run: () => {} })
      // factory form: ctx.add(Panel, () => ({ render }))
      ctx.add(Panel, () => ({ render: () => { const e = document.createElement('div'); e.textContent = 'p'; return e } }))
      // factory returning undefined: conditional registration — must not crash
      ctx.add(Command, () => undefined)
      // returns a Cleanup like the host
      const cleanup = ctx.add(Command, () => ({ id: 'c2' }))
      cleanup()
    `)
    const r = await checkGuiBundle(src)
    expect(r.ok).toBe(true)
    expect(r.registrations).toEqual(['Command', 'Panel', 'Command', 'Command'])
  })

  it('@opencode/plugin root and deeper real subpaths resolve', async () => {
    const src = wrap(`
      const plugin = require('@opencode/plugin')
      const review = require('@opencode/plugin/gui/review')
      const runtime = require('@opencode/plugin/runtime')
      plugin.anything?.(); review.Anything?.(); runtime.whatever?.()
      ctx.add({ cname: 'P', name: 'P' }, () => ({ render: () => { const e = document.createElement('div'); e.textContent = 'p'; return e } }))
    `)
    const r = await checkGuiBundle(src)
    expect(r.ok).toBe(true)
  })

  it('@opencode/plugin/gui/* paths the host null-blocks still fail the whitelist', async () => {
    const src = `require('@opencode/plugin/gui/host')
module.exports = { default: { setup(ctx) { ctx.add({ cname: 'P', name: 'P' }, () => ({})) } } }`
    const r = await checkGuiBundle(src)
    expect(r.ok).toBe(false)
    expect(r.stage).toBe('whitelist')
    expect(r.error).toContain('@opencode/plugin/gui/host')
  })

  it('unmodeled ctx properties resolve as stubs instead of crashing setup', async () => {
    const src = wrap(`
      ctx.layout.open('panel:main')
      ctx.toasts.show('hi')
      const label = ctx.t('some.key')
      ctx.storage.get('k')
      ctx.add({ cname: 'P', name: 'P' }, () => ({ render: () => { const e = document.createElement('div'); e.textContent = 'p'; return e } }))
    `)
    const r = await checkGuiBundle(src)
    expect(r.ok).toBe(true)
  })

  it('host globals that ARE modeled still win over the fallback', async () => {
    const src = wrap(`
      const gui = require('@opencode/plugin/gui')
      if (typeof gui.Plugin.define !== 'function') throw new Error('Plugin.define missing')
      if (typeof gui.SettingsPage !== 'function') throw new Error('SettingsPage class missing')
      if (typeof gui.MenuItem !== 'function') throw new Error('MenuItem class missing')
      ctx.add(gui.SettingsPage, () => ({ render: () => { const e = document.createElement('div'); e.textContent = 's'; return e } }))
      ctx.add(gui.MenuItem, () => ({ render: () => { const e = document.createElement('div'); e.textContent = 'm'; return e } }))
    `)
    const r = await checkGuiBundle(src)
    expect(r.ok).toBe(true)
    expect(r.registrations).toEqual(['SettingsPage', 'MenuItem'])
  })
})

describe('node builtins deep-stub — host-legal main halves measure instead of dying at load', () => {
  it('a bundle requiring node:fs/promises at module level evaluates and renders (the surfbird shape)', async () => {
    // surfbird false-positive regression: the official gui shape is
    // Plugin.define({ setup, main }) where main runs in Electron main with
    // full node access — the single-file bundle's top-level require used to
    // die in the whitelist before any render was measured
    const src = `
      const fsp = require('node:fs/promises')
      module.exports = { default: {
        async main() { await fsp.readFile('/x', 'utf8') },   // main half — never rendered, must not crash module load
        setup(ctx) {
          ctx.add({ cname: 'SettingsPage', name: 'SettingsPage' }, () => ({ render: () => { const e = document.createElement('div'); e.textContent = 's'; return e } }))
        } } }
    `
    const r = await checkGuiBundle(src)
    expect(r.ok).toBe(true)
    expect(r.registrations).toEqual(['SettingsPage'])
    expect(r.rendered).toBe(1)
  })

  it('bare builtin names (fs, fs/promises, path) deep-stub too', async () => {
    const src = wrap(`
      require('fs')
      require('fs/promises')
      require('path')
      ctx.add({ cname: 'Panel', name: 'Panel' }, () => ({ render: () => { const e = document.createElement('div'); e.textContent = 'p'; return e } }))
    `)
    const r = await checkGuiBundle(src)
    expect(r.ok).toBe(true)
  })

  it('builtin stubs yield empty data, never real fs access', async () => {
    // behavioral calls inside setup must not throw (deep stub chains) — and
    // must not return real file contents either: the measurement is the
    // render path, not the package's io
    const src = wrap(`
      const fsp = require('node:fs/promises')
      let threw = false
      try { await fsp.readFile('/etc/passwd', 'utf8') } catch { threw = true }
      if (threw) throw new Error('builtin stub threw on behavioral use')
      ctx.add({ cname: 'Panel', name: 'Panel' }, () => ({ render: () => { const e = document.createElement('div'); e.textContent = 'p'; return e } }))
    `)
    const src2 = `module.exports = { default: { async setup(ctx) { ${''}
      const fsp = require('node:fs/promises')
      let threw = false
      try { await fsp.readFile('/etc/passwd', 'utf8') } catch { threw = true }
      if (threw) throw new Error('builtin stub threw on behavioral use')
      ctx.add({ cname: 'Panel', name: 'Panel' }, () => ({ render: () => { const e = document.createElement('div'); e.textContent = 'p'; return e } }))
    } } }`
    const r = await checkGuiBundle(src2)
    expect(r.ok).toBe(true)
  })

  it('non-builtin unknown modules still fail the whitelist honestly', async () => {
    const src = wrap(`
      require('some-random-npm-package-that-is-not-bundled')
      ctx.add({ cname: 'Panel', name: 'Panel' }, () => ({ render: () => document.createElement('div') }))
    `)
    const r = await checkGuiBundle(src)
    expect(r.ok).toBe(false)
    expect(r.error).toContain('whitelist')
  })
})

describe('deep-stub trap matrix (valStub/objStub/deepStub access shapes)', () => {
  it('every access shape a real bundle can hit resolves without crashing', async () => {
    const src = `module.exports = { default: { async setup(ctx) {
      const gui = require('@opencode/plugin/gui')
      const kind = gui.UnmodeledThing          // contribStub
      kind.then                                 // contrib then-trap stays undefined
      const d = kind.deep.chain                 // deepStub via property chain
      for (const _ of d) { throw new Error('deep must not iterate') }
      if (d.length !== 0) throw new Error('deep length')
      String(d); d.toString?.(); d.valueOf?.()  // toPrimitive/toString/valueOf traps
      d.then(v => v)                            // deep then-trap: function res
      d.then(0)                                 // deep then-trap: non-function res
      const o = d()                             // apply → objStub
      for (const _ of o) { throw new Error('obj must not iterate') }
      if (o.length !== 0) throw new Error('obj length')
      if (o.size !== 0) throw new Error('obj size')
      String(o)                                 // obj toPrimitive
      if (o.nodeType !== undefined) throw new Error('obj nodeType must stay undefined')
      o.then(0)                                 // obj then-trap: non-function res
      let sawVal = false
      o.then(v => {                             // obj then-trap: function res → valStub
        sawVal = true
        for (const _ of v) { throw new Error('val must not iterate') }
        if (v.length !== 0) throw new Error('val length')
        String(v)                               // val toPrimitive
        if (v.then !== undefined) throw new Error('val then must stay undefined')
        if (v.nodeType !== undefined) throw new Error('val nodeType must stay undefined')
        v.anything.at.all                       // val fallthrough → deepStub
        const vv = v()                          // val apply → objStub again
        if (!vv) throw new Error('val apply empty')
      })
      ctx.add(kind, () => ({ render: () => { const e = document.createElement('div'); e.textContent = 'x'; return e } }))
    } } }`
    const r = await checkGuiBundle(src)
    expect(r.ok).toBe(true)
  })
})

describe('gui ctx.storage.memory host semantics', () => {
  it('models the real tuple store so destructuring cannot false-fail setup', async () => {
    const src = wrap(`
      const [pendingUpdate, setPendingUpdate] = ctx.storage.memory('package-update', { initial: {} })
      if (!pendingUpdate) throw new Error('memory tuple state is undefined')
      setPendingUpdate(draft => { draft.fromVersion = '1.0.0' })
      if (pendingUpdate.fromVersion !== '1.0.0') throw new Error('memory setter did not mutate state')
      ctx.add({ cname: 'SettingsPage', name: 'SettingsPage' }, () => ({ render: () => { const e = document.createElement('div'); e.textContent = String(pendingUpdate.fromVersion); return e } }))
    `)
    const r = await checkGuiBundle(src)
    expect(r.ok).toBe(true)
    expect(r.error).toBeUndefined()
  })
})
