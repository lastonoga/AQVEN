<!-- aqven:begin 0.1.1 -->
@AGENTS.md

For Claude Code:
- AQVEN stage skills live in `.claude/skills/` (`aqven-docs`, `aqven-loop`, `aqven-models`, `aqven-build`, `aqven-evaluate`, `aqven-debug`).
- After context compaction, explicitly reload the skill for your current stage before editing probe files or launching runs.
- Run long `aqven run` / `aqven stabilize` commands in the background, unpiped (never pipe through `head`/`tail` or poll with `sleep`).
- Prefer the connected `aqven` MCP tools (`aqven_probe_validate`, `aqven_run_conclude`, `aqven_run_compare`, `aqven_matrix_get`, `aqven_matrix_compare`, `aqven_run_trace`, `aqven_step_get`, `aqven_step_query`, `aqven_attempt_content`) for structured diagnostics.
<!-- aqven:end -->
