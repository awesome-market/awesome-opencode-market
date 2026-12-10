/** audit-docket-r14 — label descriptions are capped at 100 characters by
 *  GitHub; `gh label create --description` fails the whole sync step when a
 *  description exceeds it. The bilingual conversion (中文 / english) pushed
 *  concern:verify to 104 chars and type:skill to 113 — the label sync would
 *  have died on the next docket run. This test scans every workflow file
 *  for `name|color|description` label specs and enforces the cap. */
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'

const SPEC_RE = /"([a-z0-9][a-z0-9:-]*)\|([0-9A-Fa-f]{6})\|([^"]+)"/g

describe('github label descriptions stay within the 100-char cap', () => {
  const files = readdirSync('.github/workflows').filter(f => f.endsWith('.yml'))
  it('finds label specs to guard (test is not vacuous)', () => {
    const all = files.flatMap(f => [...readFileSync(`.github/workflows/${f}`, 'utf8').matchAll(SPEC_RE)])
    expect(all.length).toBeGreaterThan(5)
  })
  for (const f of files) {
    it(`${f} label descriptions ≤100 chars`, () => {
      const src = readFileSync(`.github/workflows/${f}`, 'utf8')
      for (const m of src.matchAll(SPEC_RE)) {
        const [, name, , desc] = m
        // code-point length, not UTF-16 units — GitHub counts characters
        expect([...desc!].length, `${name}: ${desc}`).toBeLessThanOrEqual(100)
      }
    })
  }
})

/** The verdict-acknowledgement scripts live inside actions/github-script
 *  `script: |` blocks in the workflow YAML — vitest never executes them, so
 *  a syntax error there only surfaces when a maintainer runs /approve on a
 *  submit issue (the 2026-12-10 incident: the bilingual conversion's
 *  string replacement produced `',,` double commas in two object literals,
 *  a hard SyntaxError that would have crashed every submit-issue verdict).
 *  Extract every script block and syntax-check it with node --check. */
import { execFileSync } from 'node:child_process'
import { writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

describe('github-script blocks are syntactically valid JS', () => {
  const files = readdirSync('.github/workflows').filter(f => f.endsWith('.yml'))
  const blocks: Array<{ file: string; n: number; src: string }> = []
  for (const f of files) {
    const lines = readFileSync(`.github/workflows/${f}`, 'utf8').split('\n')
    let i = 0, blk = 0
    while (i < lines.length) {
      const m = /^(\s+)script:\s*\|/.exec(lines[i]!)
      if (!m) { i++; continue }
      const indent = m[1]!.length
      const body: string[] = []
      i++
      while (i < lines.length) {
        const l = lines[i]!
        if (l.trim() && l.length - l.trimStart().length <= indent) break
        body.push(l.length > indent + 2 ? l.slice(indent + 2) : l.trimStart())
        i++
      }
      blocks.push({ file: f, n: blk, src: body.join('\n') })
      blk++
    }
  }
  it('finds script blocks to guard (test is not vacuous)', () => {
    expect(blocks.length).toBeGreaterThanOrEqual(3)
  })
  for (const b of blocks) {
    it(`${b.file} script block ${b.n} parses`, () => {
      const dir = mkdtempSync(join(tmpdir(), 'ghs-'))
      const fn = join(dir, 'block.js')
      writeFileSync(fn, 'async function __w(github, context, core, exec, io, require, process) {\n' + b.src + '\n}')
      // node --check exits nonzero on a syntax error; stderr names the line
      expect(() => execFileSync('node', ['--check', fn], { stdio: 'pipe' }), `${b.file}#${b.n}`).not.toThrow()
    })
  }
})
