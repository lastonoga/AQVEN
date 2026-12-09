<!-- aqven:begin 0.3.4 -->
@AGENTS.md

For Claude Code:
- AQVEN stage skills live in `.claude/skills/` (`aqven-docs`, `aqven-loop`, `aqven-models`, `aqven-build`, `aqven-evaluate`, `aqven-debug`).
- After context compaction, explicitly reload the skill for your current stage before editing `probes/` or `pipelines/` files or launching runs.
- Run long `aqven run`, `aqven pipeline run`, and `aqven stabilize` commands in the background, unpiped (never pipe through `head`/`tail` or poll with `sleep`); for owner-approved high-spend async batch campaigns, `--batch-detach` parks in `waiting_batch` at `$0` idle process cost until synced via `aqven_batch_sync` / `aqven batch sync`.
- Prefer the connected `aqven` MCP tools (`aqven_probe_validate`, `aqven_pipeline_validate`, `aqven_pipelines_list`, `aqven_pipeline_get`, `aqven_pipeline_run_get`, `aqven_batches_list`, `aqven_batch_sync`, `aqven_run_conclude`, `aqven_run_compare`, `aqven_matrix_get`, `aqven_matrix_compare`, `aqven_run_trace`, `aqven_step_get`, `aqven_step_query`, `aqven_attempt_content`) for structured diagnostics.
<!-- aqven:end -->
