// 渲染测试台：mock Psychoscript 宿主（ui.* 构造器 + services + task），
// 加载真实构建产物 gui/init.js，灌入真实目录数据，然后：
//   1. 渲染窗口/面板根树
//   2. 对 virtualList 的每一行调 renderRow —— 全量条目卡片渲染
//   3. 对每个条目渲染详情对话框 —— 「点击报错」的直接复现路径
//   4. 渲染设置页 / devlog 对话框
// 任何数据相关的 TypeError 在这里现形，不用等用户在宿主里点。
//
// 用法: node test/render-harness.mjs [index.json 路径]
//   无参数时实时拉取线上目录；给路径则用本地快照（离线/快速）。

import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'

const INDEX_LOCAL = process.argv[2]
const INDEX_URL = 'https://awesome-market.github.io/awesome-opencode-market/index.json'

if (!process.argv[2] && !process.env.SKIP_BUILD) {
  execSync('npm run build', { stdio: 'pipe' })
}

const index = INDEX_LOCAL
  ? JSON.parse(readFileSync(INDEX_LOCAL, 'utf8'))
  : JSON.parse(execSync(`curl -s --max-time 60 '${INDEX_URL}'`, { maxBuffer: 64 * 1024 * 1024 }).toString())
console.log(`· 目录数据: ${index.plugins?.length ?? 0} 条`)

// ── mock 宿主 ────────────────────────────────────────────────────────
const errors = []
const signals = []
function makeSignal() {
  let v = 0
  const s = { Fire: () => { v++ }, Version: () => v, Connect: () => {} }
  signals.push(s)
  return s
}
function makeStoreVal(d) {
  let val = d, ver = 0
  const cbs = []
  return {
    Get: () => val,
    Set: nv => { val = nv; ver++; cbs.forEach(f => f(nv)) },
    Version: () => ver,
    Changed: { Connect: fn => cbs.push(fn) },
  }
}
function makeEditor(initial = '') {
  let txt = initial, ver = 0
  return { Text: () => txt, SetText: s => { txt = s; ver++ }, Version: () => ver, Focus: () => {} }
}

const rpcLog = []
async function rpcAnswer(method, input) {
  rpcLog.push(method)
  const out = body => ({ ok: true, status: 200, json: { output: body } })
  switch (method) {
    case 'index': case 'refreshIndex': return out(index)
    case 'indexOutcome': return out('fresh')
    case 'installed': return out({ versions: {}, extras: [], features: {} })
    case 'skillSource': return out({ enabled: false })
    case 'verifyActivation': return out('not-loaded')
    case 'readDevlog': return out('')
    case 'pkgVersions': return out({ versions: [] })
    default: return out('ok')
  }
}

const services = {
  Server: {
    RpcAsync: (id, method, input) => rpcAnswer(method, input),
    OnEvent: () => ({ Connect: () => {} }),
    Version: () => '2.6.6',
  },
  Store: { Value: (n, d) => makeStoreVal(d) },
  Toast: { Success: () => {}, Error: () => {}, Info: () => {}, Show: () => {} },
  Dialog: {
    Open: () => {}, Close: () => {}, IsOpen: () => false, AnyOpen: () => false,
    ConfirmAsync: async () => true, AlertAsync: async () => {}, PromptAsync: async () => null, SelectAsync: async () => null,
  },
  Layout: { OpenSettings: () => {}, TogglePanel: () => {}, OpenPanel: () => {} },
  Windows: { Open: () => {}, Close: () => {}, IsOpen: () => false, List: () => [] },
  System: { OpenExternal: () => {}, CopyText: () => {} },
  I18n: { Locale: () => ({ id: 'zh', tag: 'zh-CN', name: '中文', direction: 'ltr' }), Changed: { Connect: () => {} } },
}

const contribs = { panels: new Map(), dialogs: new Map(), windows: new Map(), slots: new Map(), settings: new Map(), commands: new Map() }
let setupFn = null

const pluginMock = { defineWindow: setup => { setupFn = setup; return {} } }
// ui.* 构造器：记录结构就行 —— 返回值只是带类型的参数袋
const uiMock = new Proxy({}, {
  get: (t, name) => (...args) => ({ __node: String(name), args }),
})

function requireMock(id) {
  if (id === '@opencode/plugin') return pluginMock
  if (id === '@opencode/ui') return uiMock
  throw new Error(`unexpected require('${id}') in bundle`)
}

// task 全局：立即执行（测试要快，不等帧钟）
const pending = []
const taskMock = {
  spawn: (fn, ...args) => {
    try {
      const r = fn(...args)
      if (r && typeof r.then === 'function') pending.push(r.catch(x => errors.push(`task.spawn async: ${x?.stack ?? x}`)))
      return r
    } catch (x) { errors.push(`task.spawn: ${x?.stack ?? x}`) }
  },
  delay: (secs, fn, ...args) => taskMock.spawn(fn, ...args),
  wait: async () => 0,
}

// ── 加载 bundle ─────────────────────────────────────────────────────
const bundleSrc = readFileSync(new URL('../gui/init.js', import.meta.url), 'utf8')
const moduleObj = { exports: {} }
const booted = new Function('require', 'module', 'exports', 'task', bundleSrc)
booted(requireMock, moduleObj, moduleObj.exports, taskMock)

if (typeof setupFn !== 'function') {
  console.error('✗ bundle 没有调 plugin.defineWindow')
  process.exit(1)
}

const ctx = {
  options: {},
  CreateSignal: makeSignal,
  CreateEditor: makeEditor,
  GetService: name => {
    const svc = services[name]
    if (!svc) throw new Error(`GetService('${name}') — harness 未 mock`)
    return svc
  },
  AddPanel: spec => contribs.panels.set(spec.id, spec),
  AddDialog: spec => contribs.dialogs.set(spec.id, spec),
  AddWindow: spec => contribs.windows.set(spec.id, spec),
  AddSlot: spec => contribs.slots.set(spec.id, spec),
  AddSettingsPage: spec => contribs.settings.set(spec.id, spec),
  AddCommand: spec => contribs.commands.set(spec.id, spec),
  Disposing: { Connect: () => {} },
}

const t0 = Date.now()
try {
  setupFn(ctx)
} catch (x) {
  console.error(`✗ setup 抛异常: ${x?.stack ?? x}`)
  process.exit(1)
}
console.log(`· setup 完成 — panel:${[...contribs.panels.keys()]} window:${[...contribs.windows.keys()]} dialog:${[...contribs.dialogs.keys()]} slot:${[...contribs.slots.keys()]} settings:${[...contribs.settings.keys()]} command:${[...contribs.commands.keys()]}`)

// 等 boot 的异步 RPC 全部落地
for (let i = 0; i < 200 && pending.length; i++) {
  await Promise.race([Promise.allSettled([...pending]), new Promise(r => setTimeout(r, 50))])
  await new Promise(r => setTimeout(r, 10))
  if (pending.every(p => p.settled)) break
  // pending 只能消费一次——boot 链路是顺序 await，几轮事件循环就够
  if (i > 30) break
}
await new Promise(r => setTimeout(r, 200))
console.log(`· boot 落地 (${Date.now() - t0}ms), rpc 调用: ${[...new Set(rpcLog)].join(',')}`)

// ── 渲染体操 ────────────────────────────────────────────────────────
const view = { dark: false, reducedMotion: false, Memo: (k, v, build) => build(), Handler: cb => cb }

function walk(node, fn) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) { node.forEach(n => walk(n, fn)); return }
  if (node.__node) fn(node)
  if (Array.isArray(node.args)) node.args.forEach(a => walk(a, fn))
}

let pass = 0, fail = 0
function check(label, fn) {
  try { fn(); pass++ } catch (x) { fail++; errors.push(`${label}: ${x?.stack ?? x}`) }
}

// 1. 窗口根渲染
let tree = null
check('window render', () => {
  const spec = contribs.windows.get('main')
  if (!spec) throw new Error('没有 window main 贡献')
  tree = spec.render(view, { width: 880, height: 640, focused: true, id: 'main', title: 'x' })
  if (!tree) throw new Error('render 返回空')
})

// 2. panel 根渲染
check('panel render', () => {
  const spec = contribs.panels.get('main')
  if (spec) spec.render(view, { width: 400, compact: false })
})

// 3. virtualList 全行渲染 —— 在树里找 virtualList 节点
let vl = null
walk(tree, n => { if (n.__node === 'virtualList' && !vl) vl = n })
if (!vl) {
  fail++
  errors.push('窗口树里没找到 virtualList —— 目录数据没进到渲染（boot 失败？）')
} else {
  const props = vl.args[0]
  console.log(`· virtualList count=${props.count} — 全行渲染…`)
  let rowErr = 0
  const errSamples = []
  for (let i = 0; i < props.count; i++) {
    try {
      const row = props.renderRow(i)
      if (!row) throw new Error('renderRow 返回空')
    } catch (x) {
      rowErr++
      if (errSamples.length < 5) errSamples.push(`row ${i}: ${x?.message ?? x}\n  ${(x?.stack ?? '').split('\n')[1]?.trim() ?? ''}`)
    }
  }
  if (rowErr) { fail++; errors.push(`renderRow 失败 ${rowErr}/${props.count}\n${errSamples.join('\n')}`) }
  else { pass++; console.log(`  ✓ ${props.count} 行全部渲染`) }

  // 4. 详情对话框全条目渲染
  const dlg = contribs.dialogs.get('detail')
  if (!dlg) { fail++; errors.push('没有 detail 对话框贡献') }
  else {
    console.log('· 详情对话框全条目渲染…')
    const names = index.plugins.map(e => e.name)
    let dErr = 0
    const dSamples = []
    for (const name of names) {
      try {
        dlg.render(view, { data: { name } })
      } catch (x) {
        dErr++
        if (dSamples.length < 5) dSamples.push(`${name}: ${x?.message ?? x}\n  ${(x?.stack ?? '').split('\n')[1]?.trim() ?? ''}`)
      }
    }
    if (dErr) { fail++; errors.push(`详情渲染失败 ${dErr}/${names.length}\n${dSamples.join('\n')}`) }
    else { pass++; console.log(`  ✓ ${names.length} 个详情全部渲染`) }
  }
}

// 5. devlog + 侧边栏 slot + settings tab（经 tabs 的 onChange 真实切换）
check('devlog render', () => contribs.dialogs.get('devlog')?.render(view, {}))
check('settings page render (fixed-height viewport)', () => {
  const t3 = contribs.settings.get('market')?.render(view, {})
  if (!t3) throw new Error('设置页渲染为空')
  // 根 col 必须是数值固定高度 —— 'full' 在宿主设置滚动页里会塌
  if (typeof t3.args[0]?.h !== 'number') throw new Error(`设置页根高度不是数值: ${t3.args[0]?.h}`)
  let hasVl = false
  walk(t3, n => { if (n.__node === 'virtualList') hasVl = true })
  if (!hasVl) throw new Error('设置页里没有 virtualList')
})
check('sidebar slot render', () => contribs.slots.get('sidebar-entry')?.render(view, {}))
check('settings tab render', () => {
  // 从渲染树里挖出 tabs 的 onChange 并真实触发 —— 测的是切换接线本身
  let tabsNode = null
  walk(tree, n => { if (n.__node === 'tabs' && !tabsNode) tabsNode = n })
  if (!tabsNode) throw new Error('树里没找到 tabs 节点')
  const onChange = tabsNode.args[0]?.onChange
  if (typeof onChange !== 'function') throw new Error('tabs 没有 onChange')
  onChange({ value: 'settings' })
  const spec = contribs.windows.get('main')
  const t2 = spec.render(view, { width: 880, height: 640, focused: true, id: 'main', title: 'x' })
  let hasSettingsRow = false
  walk(t2, n => { if (n.__node === 'settingsList' || n.__node === 'settingsRow') hasSettingsRow = true })
  if (!hasSettingsRow) throw new Error('切到 settings 后没有出现设置内容')
  onChange({ value: 'discover' })
})

// ── 汇总 ────────────────────────────────────────────────────────────
if (errors.length) {
  console.log('\n✗ 错误明细:')
  errors.forEach(e => console.log(`  ${e}\n`))
}
console.log(fail || errors.length ? `\n✗ ${fail + errors.length} 处失败` : `\n✓ 渲染测试台全过 (${pass} 项)`)
process.exit(fail || errors.length ? 1 : 0)
