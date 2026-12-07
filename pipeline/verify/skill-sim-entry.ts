/** Sandbox-side skill install simulation. verify.ts bundles this file with
 *  esbuild into a self-contained .mjs (no node_modules resolution needed —
 *  the sandbox uid cannot read the repo checkout, same staging problem as
 *  the gui runtime) and runs it as the sandbox uid against the untrusted
 *  tarball. It executes the market client's REAL installSkillTar, so the
 *  structure verdict measures exactly what a user's install would do —
 *  nest layouts the client can't lift fail here even when a parseable
 *  SKILL.md exists somewhere in the archive (the 2026-12 drift: the old
 *  member-scan check passed `.opencode/skill` singular layouts the client
 *  then rejected with 'no loadable skill').
 *
 *  usage: node skill-sim.mjs <tgz> <entry-name> <sim-root>
 *  exit 0 = the client install succeeds; exit 1 = it throws (not installable). */
import { readFileSync } from 'node:fs'
import { installSkillTar } from '../../plugins/market/src/skill-install.js'

const [tgz, name, root] = process.argv.slice(2)
if (!tgz || !name || !root) {
  console.error('usage: skill-sim <tgz> <entry-name> <sim-root>')
  process.exit(2)
}
try {
  const msg = await installSkillTar({ name, gzipped: readFileSync(tgz), root })
  console.log(msg)
} catch (e) {
  console.error(String((e as Error).message ?? e).slice(0, 2000))
  process.exit(1)
}
