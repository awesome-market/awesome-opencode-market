// 桌面端真实冒烟（Rune 时代）— OpenCode ≥ 2.6 把 GUI 插件换成了 Psychoscript，
// 宿主不再是 Chromium，playwright/CDP 方案整体失效。新的可断言表面是宿主自带的
// `--plugin-dir <dir> --plugin-index` 无头模式：它会真实加载插件、执行 init.js、
// 列出注册的贡献。本脚本断言三件事：
//   1. 插件到达 On（init.js 在沙盒里评估+setup 无异常 —— solid-js 这类含
//      Symbol() 调用的依赖会在这一步爆炸，曾是真实踩过的坑）
//   2. panel 与 command 贡献注册成功
//   3. bundle 卫生：无 Symbol( 调用、无 node: 内置模块残留（沙盒不存在这些）
// 用法: node test/e2e/desktop-smoke.mjs   （需要先跑过 npm run build）
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const GUI = fileURLToPath(new URL('../../gui', import.meta.url))
const APP = '/Applications/OpenCode.app/Contents/MacOS/OpenCode'
const results = []
const t = (name, ok, hint) => {
  results.push([name, ok])
  console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : hint ? ` — ${hint}` : ''}`)
}

// ── 静态 bundle 卫生（便宜且确定的失败先行）─────────────────────────
let bundle = ''
try { bundle = readFileSync(`${GUI}/init.js`, 'utf8') } catch { /* missing */ }
t('gui/init.js exists (run npm run build first)', bundle.length > 1000, 'run: npm run build')
if (bundle) {
  // Psychoscript 引擎只允许 4 个 well-known symbol —— solid-js 模块体在
  // 求值时就调 Symbol()，整个库在沙盒里根本活不了（详见 langsig-plain.ts）
  t('bundle has no Symbol() calls', !bundle.includes('Symbol('),
    'a dependency pulls in solid-js or Symbol-keyed code — it cannot run in Psychoscript')
  t('bundle has no node: builtins', !/require\("node:/.test(bundle),
    'node: import leaked into the browser-platform bundle — check esbuild externals/tree-shaking')
  t('bundle is CJS with module.exports', /module\.exports\s*=/.test(bundle),
    'host evaluates the bundle as CommonJS — esbuild format must stay cjs')
}

// ── 宿主无头加载 ────────────────────────────────────────────────────
if (process.platform !== 'darwin') {
  console.log('· 跳过宿主加载实测（非 macOS，无 OpenCode.app）')
} else {
  const proc = spawn(APP, ['--plugin-dir', GUI, '--plugin-index'], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  proc.stdout.on('data', d => { out += d })
  proc.stderr.on('data', d => { out += d })
  const deadline = Date.now() + 12_000
  await new Promise(res => {
    const tick = setInterval(() => {
      // index 输出是启动后一次性快照 —— 等到我们自己的插件行出现或超时
      if (out.includes('opencode-market') || Date.now() > deadline) { clearInterval(tick); res() }
    }, 300)
  })
  proc.kill('SIGTERM')
  await new Promise(r => setTimeout(r, 400))
  if (!proc.killed) proc.kill('SIGKILL')

  const stateLine = out.split('\n').find(l => l.includes('plugin: opencode-market'))
  t('host discovers the plugin', !!stateLine, 'no `plugin: opencode-market` line in --plugin-index output')
  if (stateLine) {
    const errHint = out.split('\n').find(l => l.includes('error: opencode-market'))?.trim() ?? stateLine.trim()
    t('plugin reaches On (eval + setup clean)', stateLine.includes(', On)'), errHint
    )
    if (stateLine.includes(', Loading)')) {
      console.log('  · 停在 Loading 的常见原因：plugin.toml 里声明了 [[stores]] —— 宿主加载器')
      console.log('    在无头 harness 下会为声明的 store 挂起（上游官方 sample 同样挂）。声明仅是')
      console.log('    文档作用（api.md 原话），Store.Value 不需要它 —— 删掉 [[stores]] 块。')
    }
  }
  t('panel contribution registered', out.includes('panel: opencode-market.main'),
    'setup did not complete AddPanel — check for a thrown error above')
  t('command contribution registered', out.includes('command: opencode-market.open'),
    'AddCommand did not register')
  t('sidebar slot registered', out.includes('slot: opencode-market.sidebar-entry sidebar.section'),
    'AddSlot did not register — the sidebar entry is the primary market entry point')
  // note: window/dialog contributions exist but print_index does not list them
  // (host contrib.rs gap) — On state + capability enforcement is the signal there
  const errLine = out.split('\n').find(l => l.includes('error: opencode-market') || /plugin opencode-market: (TypeError|ReferenceError)/.test(l))
  t('no plugin errors in host log', !errLine, errLine?.trim())
}

const failed = results.filter(([, ok]) => !ok)
console.log(failed.length ? `\n✗ ${failed.length} 项失败` : '\n✓ desktop smoke 全过')
process.exit(failed.length ? 1 : 0)
