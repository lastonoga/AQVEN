# Documentation Conventions for `packages/site`

Published pages in `packages/site/src/content/docs/` are **always in English** and written for two simultaneous readers with **zero prior context**: a human engineer and an AI coding agent.

## Writing Rules

1. **Problem → Solution → Outcome:** Every page starts with the concrete failure mode or workflow problem before introducing AQVEN primitives.
2. **Domain-Agnostic Core:** Core, Evaluate, Workflows, Tooling, and Reference pages never tie concepts to a single industry or natural language. Concrete multi-domain walkthroughs live in `playbooks/`.
3. **Standalone Retrieval Units:** Every page makes sense on its own without assuming the reader read the previous page.
4. **No Duplicate H1:** Starlight renders `<h1>` from frontmatter `title`. Start every page body with `##`.
5. **Progressive Code Variations:** Show minimal default usage first, then production constraints, then custom escape hatches. Keep TypeScript types and imports accurate to `@aqven/*` and `@voltagent/core`.
6. **Agent-Ready Outputs:** Running `npm run llms` (or `pnpm llms`) in `packages/site` regenerates `public/llms.txt`, `public/llms-full.txt`, and `public/llms/**/*.md`.
