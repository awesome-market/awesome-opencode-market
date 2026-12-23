# OpenCode Market

English | [中文](README.zh.md)

[![npm](https://img.shields.io/npm/v/awesome-opencode-market)](https://www.npmjs.com/package/awesome-opencode-market)
[![license](https://img.shields.io/badge/license-MIT-blue)](https://github.com/awesome-market/awesome-opencode-market/blob/main/LICENSE)

Find plugins and skills for OpenCode, see what they do and whether they have
been tested, and install them without leaving the app.

![OpenCode Market panel](https://raw.githubusercontent.com/awesome-market/awesome-opencode-market/main/docs/market-panel.png)

## Why this exists

OpenCode has a large plugin ecosystem but no built-in marketplace. Community
lists help, but they are maintained by hand and mostly tell you a plugin exists
— not whether it installs or what it does to your setup.

Market's catalog is generated, not curated by hand: 5,000+ entries are
discovered, scanned, AI-reviewed and test-installed on an hourly pipeline, so a
listing carries actual check results instead of a copied description.

## Get started

```bash
opencode plugin add awesome-opencode-market
```

Then open the **Market** view in the TUI (`/market`), or the **Market** panel
in the desktop app's sidebar.

Two things to expect on the desktop (OpenCode ≥ 2.6.4):

- **First enable is a trust prompt.** The desktop pins the plugin's files by
  hash and asks before running them — that is the platform doing its job, not
  a warning sign. It asks again whenever the plugin updates, because the
  bytes changed.
- **The panel loads lazily.** The catalog rides the server plugin's RPC;
  on a cold start the panel shows a loading state for a few seconds rather
  than an empty one.

Requires a recent OpenCode — the market builds on `@opencode/plugin` 2.x. The
desktop panel needs OpenCode ≥ 2.6.4 (the first release with the `server-rpc`
plugin capability); the TUI view keeps working on older 2.x hosts. If the
Market view never appears after installing, check your OpenCode version first,
then look at the plugin log in **Market → settings**.

## Or just ask the agent

You don't have to browse at all. In any OpenCode session, describe what you
need — "is there a plugin that recovers stuck loops?", "something to compact
long sessions" — and the agent can search the catalog right there in the
conversation, show you candidates with their check results, and install your
pick once you approve it. Typing `/market_search` plus your need does the
same thing on demand.

This works through two tools the plugin registers with the host:
`market_search` (read-only catalog lookup) and `market_install` (installs a
catalog entry — pinned to the reviewed version exactly like a manual
install, and only after showing you the plan first; nothing installs that
you haven't seen and approved). Answers come from the live catalog, not the
model's memory — the agent can tell you an entry is test-installed and
clean-scanned because the pipeline checked, not because it sounds plausible.

The tools need a recent OpenCode (verified on 2.6.6). On older hosts they
simply don't register — the Market view, TUI and everything else keep
working, and the plugin log says why.

## What you get

- **Browse and search** the catalog — filter by category and by which OpenCode
  features a plugin uses
- **Check labels** — `verified`, `failed`, `skipped`, `unverified`, each spelled
  out in plain words before you install. "Nothing found" is reported as
  "nothing found" — never as "safe"
- **One-click install and update** — including Update All for everything with
  a newer approved version; per-part status when a package ships both a
  plugin and a skill
- **Pinned installs** — the client installs exactly what review approved:
  `name@approved-version` for npm, `owner/repo#<commit-sha>` for GitHub —
  never a floating `latest` or `HEAD`
- **GitHub repos directly** — repo-only entries install from their reviewed
  commit snapshot, no npm package required
- **Skills** — discover and install skills alongside plugins, with per-skill
  permission prompts (allow / ask / deny)
- **Favorites** — bookmark what you want to come back to; export and restore
  them as JSON from settings
- **Your own catalog** — point the client at a mirror or a private index via
  the `indexUrl` option or `OPENCODE_MARKET_INDEX`
- **Bilingual** — English and 中文, remembered between sessions

## What stands behind a listing

Every entry goes through the same pipeline before you can install it:

1. **Discovery** — npm keywords, GitHub topics, submissions
2. **Static scan** — the package tarball (or the repo's commit snapshot) is
   checked against a published ruleset: credential access, network exfil,
   lifecycle scripts, obfuscation, prompt-injection markers
3. **AI review** — the scanned content plus package metadata goes to a review
   model; red-flagged entries get a draft for a human, not a verdict
4. **Test install** — entries with an installable part are actually installed
   and loaded in a sandbox (`verified` means it installed and loaded)
5. **Digest window** — a `pass` verdict does not release immediately: it is
   announced in the daily digest first, so objections can land before it ships
6. **Release** — only after the announcement window closes does the entry
   become installable through the catalog

The client re-checks the catalog right before spawning `plugin add`, so a
version concerned inside your cache window still cannot install. A check is
useful information, not a guarantee that software is safe — install sources
you trust.

## The catalog is also data

The same catalog feeds the Market panel, the TUI, and the website — one source
behind every surface:

- Machine-readable index:
  `https://awesome-market.github.io/awesome-opencode-market/index.json`
- Skill file catalog:
  `https://awesome-market.github.io/awesome-opencode-market/skills/`
- [Browse the catalog on the web](https://awesome-market.github.io/awesome-opencode-market/)
- [Trend boards](https://opencode-plugins.zhuikan.com) — star-growth and
  download rankings built on this catalog (new arrivals, daily/weekly/monthly
  movers, history)
- [Daily digest](https://github.com/awesome-market/awesome-opencode-market/tree/catalog/digest)
  — the announcement surface: every version about to be released is posted
  here first, so objections can land before it ships

The index URL is the only data-plane endpoint the client needs. Point it at a
mirror or a private catalog via the plugin's `indexUrl` option or the
`OPENCODE_MARKET_INDEX` env var; a "dev catalog source" toggle in settings
switches to the maintainer fork's catalog for development builds.

## Suggest a plugin or skill

[Send a suggestion](https://github.com/awesome-market/awesome-opencode-market/issues/new?template=submission.yml)
— submissions go through the same scan and test-install pipeline as everything
else before they appear in the catalog.

## Feedback

Bugs and feature requests go in
[issues](https://github.com/awesome-market/awesome-opencode-market/issues).
The review queue lives on the same tracker — `[review]` issues are the human
gate for entries the automated pipeline flagged.

[Source code and project details](https://github.com/awesome-market/awesome-opencode-market) ·
[MIT license](https://github.com/awesome-market/awesome-opencode-market/blob/main/LICENSE)
