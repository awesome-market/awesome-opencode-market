/** Build: server/tui → ESM dist/*.js; gui → single-file CJS bundle (host whitelist requires all deps inlined). */
import { build } from 'esbuild'
import { solidPlugin } from 'esbuild-plugin-solid'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// header version stamp — compiled in so the UI label can't drift from the
// published package.json (was a hardcoded 'v0.0.3' that went stale at 0.0.4)
const pkgVersion = (JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string }).version

const shared = {
  bundle: true,
  external: ['@opencode/plugin', '@opencode/plugin/*', '@opentui/*', 'effect', 'effect/*', 'solid-js', 'solid-js/*', 'node:*'],
  target: 'es2022',
  logLevel: 'warning' as const,
  define: { __PKG_VERSION__: JSON.stringify(pkgVersion) },
}

await Promise.all([
  // server bundles solid-js IN: catalog.ts's langMode signal rides along via
  // rpc.ts, and the server runtime — unlike the TUI host — provides no
  // solid-js module for an external require to resolve
  build({
    ...shared,
    external: shared.external.filter(x => !x.startsWith('solid-js')),
    entryPoints: ['src/server.ts'],
    outfile: 'dist/server.js',
    format: 'esm',
    platform: 'node',
  }),
  build({
    ...shared,
    entryPoints: ['src/tui.tsx'],
    outfile: 'dist/tui.js',
    format: 'esm',
    platform: 'node',
    // Solid needs its own transform: props must compile to getters or
    // Show/For children and signal reads are eagerly evaluated (wrong + crashes)
    plugins: [solidPlugin({ solid: { generate: 'universal', moduleName: '@opentui/solid' } })],
  }),
  // Psychoscript GUI (opencode ≥ 2.6.4): a single CJS bundle the Rune host
  // compiles/loads from the gui/ plugin folder. Only @opencode/* stays
  // external (host-provided). solid-js must be entirely ABSENT: the sandbox
  // engine rejects `Symbol()` calls beyond the four well-known symbols, and
  // the solid-js module body itself calls Symbol() at evaluation time — so
  // catalog.ts's langMode signal is swapped for the plain implementation.
  build({
    ...shared,
    external: ['@opencode/plugin', '@opencode/ui', '@rune/*', 'node:*'],
    entryPoints: ['src/guiv2/main.ts'],
    outfile: 'gui/init.js',
    format: 'cjs',
    platform: 'browser',
    target: 'es2021',
    plugins: [{
      name: 'psychoscript-no-solid',
      setup(b) {
        b.onResolve({ filter: /(^|\/)langsig\.js$/ }, () => ({
          path: fileURLToPath(new URL('./src/langsig-plain.ts', import.meta.url)),
        }))
      },
    }],
  }),
])
console.log('dist/: server.js tui.js · gui/init.js')
