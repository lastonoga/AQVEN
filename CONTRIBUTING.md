# Contributing to AQVEN

Thank you for looking. AQVEN is in alpha and evolves quickly, so please open an
[issue](https://github.com/lastonoga/AQVEN/issues) before starting a larger change.

## Setup

Requires **Node.js 20.19+** (`.nvmrc` pins Node 24 for CI/release) and **pnpm 9** (for `packages/site`).

```bash
npm install
pnpm --dir packages/site install
```

## Verification checks (gated by CI)

```bash
npm run version:check     # Verify lockstep versions across all @aqven/* packages
npm run typecheck         # TypeScript strict check across workspaces
npm run build             # Build all 10 @aqven/* packages, bundle Studio & skills
npm test                  # Run offline unit & integration tests
npm run release:dry-run   # Verify npm publish --dry-run tarballs for all @aqven/* packages
npm run docs:build        # Build Astro + Starlight site & regenerate /llms.txt
npm run docs:llms:check   # Verify AI Markdown bundles are up to date
```

## Core architectural rules

Full project instructions live in [AGENTS.md](AGENTS.md). Key invariants:

- **Domain & language agnosticism:** Shared platform packages (`@aqven/core`, `@aqven/patterns`, `@aqven/matching`, `@aqven/runtime`, `@aqven/db`, `@aqven/shared`, `@aqven/journal`) must never contain domain-specific, language-specific, or niche-specific literals. Domain logic lives strictly inside user probes.
- **No silent data truncation:** Never cap enums, `allowedSets`, or report arrays in library/API layers (`slice(0, 25)` is a bug). Top-N truncation is permitted only in UI/CLI display with explicit full access.
- **Single source of truth for enums:** UI and rendering code derive verdicts, statuses, and tones from `@aqven/db` (`packages/db/src/enums.ts`). Unknown values render as neutral badges rather than being dropped.
- **Offline tests:** Monorepo tests (`npm test`) run deterministically offline using mock models and synthetic fixtures — zero live API keys required.

## Releasing `@aqven/*` packages

All 10 public packages publish in lockstep under the [`@aqven`](https://www.npmjs.com/org/aqven) npm organization via `.github/workflows/release.yml`:

```bash
npm run version:set 0.1.1
git commit -am "chore(release): v0.1.1"
git tag v0.1.1
git push origin main --tags
```

## License of contributions

AQVEN is source-available under the [AQVEN License 1.0.0](LICENSE). Any contribution is licensed under the same terms.
