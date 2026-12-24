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
// 合成双态条目 —— dev-pick 链路的确定性测试对象（不依赖线上目录内容）
const DUAL = { name: 'a10dual-harness-x', slug: 'a10dual-harness-x', type: 'plugin', contains: ['plugin', 'skill'],
  approval: 'approved', latestVersion: '2.0.0', integrity: 'sha512-x', description: 'harness dual fixture', category: [] }
const PUREP = { name: 'a10purep-harness-x', slug: 'a10purep-harness-x', type: 'plugin', contains: ['plugin'],
  approval: 'approved', latestVersion: '1.0.0', integrity: 'sha512-x', description: 'harness pure-plugin fixture', category: [] }
const PURES = { name: 'a10pures-harness-x', slug: 'a10pures-harness-x', type: 'skill', contains: ['skill'],
  approval: 'approved', latestVersion: '1.0.0', integrity: 'sha512-x', description: 'harness pure-skill fixture', category: [] }
const PHANTOM = { name: 'a10phantom-harness-x', slug: 'a10phantom-harness-x', type: 'skill', contains: ['skill'],
  approval: 'approved', latestVersion: '1.0.0', integrity: 'sha512-x', description: 'phantom fixture', category: [],
  skillId: 'a10phantom-harness-x' }
const MANAGED = { name: 'a10managed-harness-x', slug: 'a10managed-harness-x', type: 'skill', contains: ['skill'],
  approval: 'approved', latestVersion: '1.0.0', integrity: 'sha512-x', description: 'managed fixture', category: [],
  skillId: 'a10managed-harness-x' }
// 专用「目录匹配且已装」夹具 —— 四象限/详情时间行的已装态载体。
// 与 DUAL 分离的原因：dev-pick 语义下「已装条目缺失的技能半边不复活」，
// DUAL 若在库存里，dev-pick 链路测试的对象状态就错了（回归 inv-phantom 教训：
// 四象限给 DUAL 加库存曾把 dev-pick 测试静默打破）
const CATINST = { name: 'a10catinst-harness-x', slug: 'a10catinst-harness-x', type: 'plugin', contains: ['plugin'],
  approval: 'approved', latestVersion: '1.0.0', integrity: 'sha512-x', description: 'installed catalog fixture', category: [] }
// 过期夹具：目录批 2.0.0、库存装 1.0.0 —— titlebar pill 计数器的确定性正样本
const OUTDATED = { name: 'a10outdated-harness-x', slug: 'a10outdated-harness-x', type: 'plugin', contains: ['plugin'],
  approval: 'approved', latestVersion: '2.0.0', integrity: 'sha512-x', description: 'outdated installed fixture', category: [] }
index.plugins = [DUAL, PUREP, PURES, PHANTOM, MANAGED, CATINST, OUTDATED, ...(index.plugins ?? [])]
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
  rpcLog.push([method, input])
  const out = body => ({ ok: true, status: 200, json: { output: body } })
  switch (method) {
    case 'index': case 'refreshIndex': return out(index)
    case 'indexOutcome': return out('fresh')
    case 'installed': return out({
      versions: {
        [CATINST.name]: '1.0.0',
        [OUTDATED.name]: '1.0.0',
        'opencode-market': 'local',
        // 幽灵碰撞：目录条目的技能 id 被用户自己的外国技能撞上——但它在
        // foreignSkills 里，guiv2 必须把它从已安装匹配中剔除
        [`__skill_${PHANTOM.skillId}`]: 'local',
        // 对照：受管技能（不在 foreign 清单）——目录条目必须正常显形
        [`__skill_${MANAGED.skillId}`]: 'local',
      },
      extras: [{ name: 'opencode-market', version: 'local' }],
      features: {},
      foreignSkills: [PHANTOM.skillId, 'ts-standards'],
      externalSkills: ['hindsight-coding-agent'],
      installTimes: {
        // 双态条目账本键是目录名；firstAt/lastAt 跨天分歧 → 两行都该显
        [CATINST.name]: { firstAt: '2026-01-10T08:00:00.000Z', lastAt: '2026-01-15T08:00:00.000Z' },
        // 受管技能键是 __skill_<id>；同日无更新 → 只有安装时间行
        [`__skill_${MANAGED.skillId}`]: { firstAt: '2026-01-12T08:00:00.000Z', lastAt: '2026-01-12T08:00:00.000Z' },
      },
    })
    case 'skillSource': return out({ enabled: false })
    case 'verifyActivation': return out('not-loaded')
    case 'readDevlog': return out('')
    case 'snapshots': return out({ snapshots: [
      { id: '2026-01-15T08-00-00-000Z-ab12-install', at: '2026-01-15T08:00:00.000Z', op: 'install', name: CATINST.name, configExisted: true },
      { id: '2026-01-14T08-00-00-000Z-cd34-uninstall', at: '2026-01-14T08:00:00.000Z', op: 'uninstall', name: 'old-pkg', configExisted: true },
    ] })
    case 'rollback': return out({ status: 'restored' })
    case 'presets': return out({ presets: [
      { name: 'work', at: '2026-01-15T08:00:00.000Z', plugins: ['pkg-a@1.0.0'], skills: ['skill-one'] },
      { name: 'demo', at: '2026-01-14T08:00:00.000Z', plugins: [], skills: [] },
    ] })
    case 'savePreset': return out({ status: 'saved' })
    case 'applyPreset': return out({ status: 'applied', missingSkills: [] })
    case 'deletePreset': return out({ status: 'deleted' })
    case 'pkgVersions': return out({ versions: [{ ver: '9.9.9', at: '2026-01-02T00:00:00Z' }, { ver: '2.0.0', at: '2026-01-01T00:00:00Z' }] })
    default: return out('ok')
  }
}

const windowsOpened = []
// 事件总线捕获 —— data layer 与 main.ts 各自订阅的前缀都在这里登记，
// 测试用 fireMarketEvent 驱动「server 推事件 → 客户端状态」全链
const eventHandlers = {}
const fireMarketEvent = (type, data) => {
  for (const fn of eventHandlers['rpc.opencode-market'] ?? []) fn({ type, data })
  for (const fn of eventHandlers[type] ?? []) fn({ type, data })
}
const services = {
  Server: {
    RpcAsync: (id, method, input) => rpcAnswer(method, input),
    OnEvent: prefix => ({ Connect: fn => { (eventHandlers[prefix] ??= []).push(fn) } }),
    Version: () => '2.6.7',
  },
  Store: { Value: (n, d) => { const s = storesByName.get(n) ?? makeStoreVal(d); storesByName.set(n, s); return s } },
  Toast: { Success: () => {}, Error: () => {}, Info: () => {}, Show: () => {} },
  Dialog: {
    Open: () => {}, Close: () => {}, IsOpen: () => false, AnyOpen: () => false,
    ConfirmAsync: async () => true, AlertAsync: async () => {}, PromptAsync: async () => null,
    SelectAsync: async () => dialogScript.selectAnswer,
  },
  Layout: { OpenSettings: () => {}, TogglePanel: () => {}, OpenPanel: () => {} },
  Windows: { Open: id => windowsOpened.push(id), Close: () => {}, IsOpen: () => false, List: () => [] },
  System: { OpenExternal: () => {}, CopyText: () => {} },
  I18n: { Locale: () => ({ id: 'zh', tag: 'zh-CN', name: '中文', direction: 'ltr' }), Changed: { Connect: () => {} } },
}

const storesByName = new Map()
const dialogScript = { selectAnswer: null }
const contribs = { panels: new Map(), dialogs: new Map(), windows: new Map(), slots: new Map(), settings: new Map(), commands: new Map(), titlebar: new Map() }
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
  AddTitlebarItem: spec => contribs.titlebar.set(spec.id, spec),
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

// titlebar pill 空态契约：数据未落地时必须隐藏 —— 零可行动 ≠ 数据没来，
//  unloaded 状态下显形就是撒谎。setup 同步完成后 boot 还没落地，此时求值 deterministic
const pillSpecEarly = contribs.titlebar.get('updates')
if (!pillSpecEarly) {
  errors.push('没有 titlebar updates 贡献 —— AddTitlebarItem 未注册')
} else {
  const early = pillSpecEarly.show()
  if (early !== null && early !== undefined) errors.push(`pill 在数据未落地时显形了: ${JSON.stringify(early)} —— 违反空态隐藏契约`)
  else console.log('  ✓ pill 空态隐藏（boot 前）')
}

// 等 boot 的异步 RPC 全部落地
for (let i = 0; i < 200 && pending.length; i++) {
  await Promise.race([Promise.allSettled([...pending]), new Promise(r => setTimeout(r, 50))])
  await new Promise(r => setTimeout(r, 10))
  if (pending.every(p => p.settled)) break
  // pending 只能消费一次——boot 链路是顺序 await，几轮事件循环就够
  if (i > 30) break
}
await new Promise(r => setTimeout(r, 200))
console.log(`· boot 落地 (${Date.now() - t0}ms), rpc 调用: ${[...new Set(rpcLog.map(([m]) => m))].join(',')}`)

// 中段异步链排水 —— 按钮按下后 task.spawn 的 RPC/状态链在树外推进，
// 迭代几轮事件循环让其落地（mock RPC 即解，链长有限）
async function drain() {
  for (let i = 0; i < 30; i++) {
    await Promise.race([Promise.allSettled([...pending]), new Promise(r => setTimeout(r, 20))])
    await new Promise(r => setTimeout(r, 10))
    if (i > 8) break
  }
}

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

// titlebar pill 落地态：OUTDATED 夹具（目录 2.0.0 / 库存 1.0.0）是唯一正样本 ——
// 库存里其余条目要么版本对齐（CATINST）、要么 'local' 不可比、要么外国技能被剔除
check('titlebar pill 计数与点击路由', () => {
  const spec = contribs.titlebar.get('updates')
  if (!spec) throw new Error('没有 titlebar updates 贡献')
  const v = spec.show()
  if (!v) throw new Error('有过期条目时 pill 仍隐藏')
  if (!String(v.label).includes('1')) throw new Error(`pill 计数不含 1: ${JSON.stringify(v)}`)
  // 恰好 1：CATINST 已当前、'local' 版本不可比 —— 多算一个都是谓词泄漏
  const num = parseInt(String(v.label).match(/\d+/)?.[0] ?? '0', 10)
  if (num !== 1) throw new Error(`pill 计数应为 1，实为 ${num}: ${v.label}`)
  windowsOpened.length = 0
  spec.run()
  if (!windowsOpened.includes('main')) throw new Error(`run() 没开市场窗口: ${JSON.stringify(windowsOpened)}`)
})
// F1 全链：server 后台重验证推 index 事件 → 数据层换装 → pill 计数跟随。
// 场景：CATINST 目录版本原地升到 2.0.0（库存仍 1.0.0）——计数应从 1 涨到 2
check('index 事件驱动 pill 计数更新（后台更新发现链）', () => {
  const bumped = JSON.parse(JSON.stringify(index))
  bumped.plugins = bumped.plugins.map(e => e.name === CATINST.name ? { ...e, latestVersion: '2.0.0' } : e)
  fireMarketEvent('rpc.opencode-market.index', bumped)
  const spec = contribs.titlebar.get('updates')
  const v = spec.show()
  if (!v) throw new Error('index 事件后 pill 隐藏了')
  const num = parseInt(String(v.label).match(/\d+/)?.[0] ?? '0', 10)
  if (num !== 2) throw new Error(`事件后计数应为 2，实为 ${num}: ${v.label}`)
  // 回滚验证：目录回落后计数应回到 1 —— 证明不是静态残留
  fireMarketEvent('rpc.opencode-market.index', index)
  const v2 = spec.show()
  const num2 = parseInt(String(v2.label).match(/\d+/)?.[0] ?? '0', 10)
  if (num2 !== 1) throw new Error(`目录回落后计数应为 1，实为 ${num2}`)
})

check('回滚对话框渲染+快照列表进树', () => {
  const dlg = contribs.dialogs.get('snapshots')
  if (!dlg) throw new Error('没有 snapshots 对话框贡献')
  // 走真实路径：settings 行按钮 → loadSnapshots → RPC 回包进模块态 → 再行渲染。
  // 按钮在 settings tab 的树里，先切过去渲染出来
  let tabsNode = null
  walk(tree, n => { if (n.__node === 'tabs' && !tabsNode) tabsNode = n })
  tabsNode.args[0].onChange({ value: 'settings' })
  const wspec = contribs.windows.get('main')
  const stree = wspec.render(view, { width: 880, height: 640, focused: true, id: 'main', title: 'x' })
  let btn = null
  walk(stree, n => { if (n.args?.[0]?.key === 's-rollback') btn = n })
  if (!btn) throw new Error('settings 树里没有 s-rollback 按钮 —— 行注册丢了')
  btn.args[0].onPress()
  tabsNode.args[0].onChange({ value: 'discover' })
})
// onPress 的 task.spawn 异步链出树外 —— 等它落地再断言对话框内容
await drain()
check('回滚对话框快照行真实落地', () => {
  const dlg = contribs.dialogs.get('snapshots')
  const t = dlg.render(view, {})
  let hasRow = false
  walk(t, n => { if (String(n.args?.[0]?.key ?? '').startsWith('snap-')) hasRow = true })
  if (!hasRow) throw new Error('快照行没进对话框树 —— snapshots RPC 数据没接上')
})

check('预设对话框行注册+按钮路径', () => {
  const dlg = contribs.dialogs.get('presets')
  if (!dlg) throw new Error('没有 presets 对话框贡献')
  // 同回滚——走真实路径：settings tab → s-presets 按钮 → loadPresets → RPC
  let tabsNode = null
  walk(tree, n => { if (n.__node === 'tabs' && !tabsNode) tabsNode = n })
  tabsNode.args[0].onChange({ value: 'settings' })
  const wspec = contribs.windows.get('main')
  const stree = wspec.render(view, { width: 880, height: 640, focused: true, id: 'main', title: 'x' })
  let btn = null
  walk(stree, n => { if (n.args?.[0]?.key === 's-presets') btn = n })
  if (!btn) throw new Error('settings 树里没有 s-presets 按钮 —— 预设行注册丢了')
  btn.args[0].onPress()
  tabsNode.args[0].onChange({ value: 'discover' })
})
await drain()
check('预设对话框数据真实落地+保存输入行在树里', () => {
  const dlg = contribs.dialogs.get('presets')
  const t = dlg.render(view, {})
  let rows = 0, hasSaveInput = false
  walk(t, n => {
    if (String(n.args?.[0]?.key ?? '').startsWith('preset-work')) rows++
    if (n.args?.[0]?.key === 'preset-name') hasSaveInput = true
  })
  if (!rows) throw new Error('预设行没进对话框树 —— presets RPC 数据没接上')
  if (!hasSaveInput) throw new Error('保存输入行不在树里 —— presetEd 接线丢了')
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

// 6. dev-pick 链路 —— 真实驱动详情对话框的版本选择按钮
//    历史 bug：双态条目 dev-pick 只装插件半边、静默跳过技能半边
try {
  storesByName.get('dev-verpick')?.Set(true)
  const dlg = contribs.dialogs.get('detail')
  const dtree = dlg.render(view, { data: { name: DUAL.name } })
  let pickBtn = null
  walk(dtree, n => { if (n.args?.[0]?.key === 'd-vpick') pickBtn = n })
  if (!pickBtn) {
    const keys = []
    walk(dtree, n => { if (n.args?.[0]?.key) keys.push(`${n.__node}:${n.args[0].key}`) })
    const st = storesByName.get('dev-verpick')
    throw new Error(`详情里没有 dev-pick 按钮 — store存在:${!!st} 值:${st?.Get()} keys:[${keys.join(',')}]`)
  }

  dialogScript.selectAnswer = '9.9.9'
  const preLen = rpcLog.length
  await pickBtn.args[0].onPress()
  await new Promise(r => setTimeout(r, 80))   // act() fire-and-forget 的 rpc 落地
  const calls = rpcLog.slice(preLen)
  const inst = calls.find(([m]) => m === 'install')
  const ws = calls.find(([m]) => m === 'writeSkill')
  if (!inst) throw new Error('dev-pick 没有触发 install')
  if (inst[1]?.spec !== `${DUAL.name}@9.9.9` || inst[1]?.dev !== true)
    throw new Error(`install 载荷错误: ${JSON.stringify(inst[1])}`)
  if (!ws) throw new Error('dev-pick 跳过了技能半边 —— 历史 bug 复现')
  if (ws[1]?.ver !== '9.9.9') throw new Error(`writeSkill 没带 pick 版本: ${JSON.stringify(ws[1])}`)
  pass++
  console.log('  ✓ dev-pick 双态同步 —— install(dev+pin) 与 writeSkill(ver) 双双正确')

  // 对照组：pick == latestVersion 不是 dev 安装（usePick 门控）
  dialogScript.selectAnswer = '2.0.0'
  const preLen2 = rpcLog.length
  await pickBtn.args[0].onPress()
  await new Promise(r => setTimeout(r, 80))
  const calls2 = rpcLog.slice(preLen2)
  const inst2 = calls2.find(([m]) => m === 'install')
  const ws2 = calls2.find(([m]) => m === 'writeSkill')
  if (!inst2) throw new Error('对照组没有触发 install')
  if (inst2[1]?.dev) throw new Error(`latest 版本不应是 dev 安装: ${JSON.stringify(inst2[1])}`)
  if (ws2?.[1]?.ver !== undefined) throw new Error(`writeSkill 不应带 ver: ${JSON.stringify(ws2?.[1])}`)
  pass++
  console.log('  ✓ pick==latest 对照 —— 按普通安装走（无 dev 标记、无 pick 版本）')
} catch (x) {
  fail++; errors.push(`dev-pick 链路: ${x?.stack ?? x}`)
}

// 7. 网格卡安装按钮文案随安装计划走（纯插件/纯技能/双态）
try {
  if (!vl) throw new Error('没有 virtualList')
  const props = vl.args[0]
  const want = { [DUAL.name]: '安装插件+技能', [PUREP.name]: '安装插件', [PURES.name]: '安装技能' }
  const found = {}
  for (let i = 0; i < props.count; i++) {
    walk(props.renderRow(i), n => {
      const k = n.args?.[0]?.key
      if (n.__node === 'button' && typeof k === 'string' && k.startsWith('act-')) {
        const nm = k.slice(4)
        if (want[nm]) found[nm] = n.args[0].text
      }
    })
    if (Object.keys(found).length === 3) break
  }
  for (const [nm, label] of Object.entries(want)) {
    if (found[nm] !== label) throw new Error(`${nm} 按钮文案: 期望「${label}」实际「${found[nm]}」`)
  }
  pass++
  console.log('  ✓ 网格按钮文案 —— 安装插件/安装技能/安装插件+技能 分型正确')
} catch (x) {
  fail++; errors.push(`网格按钮文案: ${x?.stack ?? x}`)
}

// 8. installed tab —— 目录匹配/extras 可见性 + 幽灵过滤（foreign 不算已安装、受管算）
//    历史 bug：用户自己的外国技能撞目录条目技能 id → 幽灵卡片混进已安装
try {
  let tabsNode = null
  walk(tree, n => { if (n.__node === 'tabs' && !tabsNode) tabsNode = n })
  if (!tabsNode) throw new Error('树里没找到 tabs')
  tabsNode.args[0].onChange({ value: 'installed' })
  const spec = contribs.windows.get('main')
  const t2 = spec.render(view, { width: 880, height: 640, focused: true, id: 'main', title: 'x' })
  let vl2 = null
  walk(t2, n => { if (n.__node === 'virtualList' && !vl2) vl2 = n })
  if (!vl2) throw new Error('installed tab 没有 virtualList（stateView 顶替？）')
  const cards = []
  for (let i = 0; i < vl2.args[0].count; i++) {
    walk(vl2.args[0].renderRow(i), n => {
      const k = String(n.args?.[0]?.key ?? '')
      if (n.__node === 'frame' && k.startsWith('card-')) cards.push(k.slice(5))
    })
  }
  const expectIn = [CATINST.name, MANAGED.name, 'opencode-market']
  for (const nm of expectIn) {
    if (!cards.includes(nm)) throw new Error(`应显形而未显形: ${nm} —— 实际 [${cards.join(',')}]`)
  }
  if (cards.includes(PHANTOM.name)) throw new Error('幽灵显形：foreign 技能碰撞的目录条目出现在了已安装')
  pass++
  console.log(`  ✓ installed tab 四象限 —— 目录匹配/受管技能/extras 显形、幽灵剔除 [${cards.length} 卡]`)
  tabsNode.args[0].onChange({ value: 'discover' })
} catch (x) {
  fail++; errors.push(`installed tab 四象限: ${x?.stack ?? x}`)
}

// 9. 详情弹层安装时间 —— firstAt 恒显；lastAt 仅在与 firstAt 跨天分歧时自成一行
try {
  const dlg = contribs.dialogs.get('detail')
  const texts = (dt) => {
    const out = []
    walk(dt, n => { if (n.__node === 'text' && typeof n.args?.[0] === 'string') out.push(n.args[0]) })
    return out
  }
  const d1 = texts(dlg.render(view, { data: { name: CATINST.name } }))
  if (!d1.some(s => s.includes('2026-01-10'))) throw new Error(`CATINST 详情缺安装时间行 —— [${d1.join('|').slice(0, 300)}]`)
  if (!d1.some(s => s.includes('2026-01-15'))) throw new Error('CATINST 详情缺最近更新行（lastAt 跨天分歧应显形）')
  const d2 = texts(dlg.render(view, { data: { name: MANAGED.name } }))
  if (!d2.some(s => s.includes('2026-01-12'))) throw new Error('MANAGED 详情缺技能半边的安装时间（__skill_ 键 lookup 失败）')
  if (d2.some(s => s === '最近更新' || s === 'last updated')) throw new Error('无更新时不该有最近更新行')
  pass++
  console.log('  ✓ 详情安装时间 —— firstAt 恒显/分歧才显最近更新/技能键 lookup 正确')
} catch (x) {
  fail++; errors.push(`详情安装时间: ${x?.stack ?? x}`)
}

// ── 汇总 ────────────────────────────────────────────────────────────
if (errors.length) {
  console.log('\n✗ 错误明细:')
  errors.forEach(e => console.log(`  ${e}\n`))
}
console.log(fail || errors.length ? `\n✗ ${fail} 处失败` : `\n✓ 渲染测试台全过 (${pass} 项)`)
process.exit(fail || errors.length ? 1 : 0)
