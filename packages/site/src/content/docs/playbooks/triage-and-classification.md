---
title: "Playbook A: Triage, routing & classification"
description: Solve support ticket routing, incident severity scoring, lead qualification, or content moderation at Level 1 with a single constrained LLM call, Golden rubrics, and class-flip stability checks.
---

## When this playbook fits

- Customer support ticket routing and priority assignment
- Incident severity classification
- B2B lead qualification or content moderation

## Why Level 1 is enough

Triage tasks have crisp decision boundaries and short per-record payloads. Jumping to a Critic Loop or multi-model ensemble here adds 3x latency and cost for negligible gain. Instead, squeeze maximum reliability out of **one `andAgent` call**:

1. Put every category and its exact boundary criteria into `promptedEnum` (single source of truth).
2. Bind record IDs and valid destination queue IDs with `allowedField` + `allowedSets`.
3. Wrap the output in `withCompleteness` so zero tickets are silently skipped.
4. Add `validate()` for cross-field business rules (e.g., `"urgent"` requires an escalation rationale).

## Verification & shipping loop

1. Run `probe validate` and `probe test` (0 API cost).
2. Run `--smoke 25` on real historical tickets and bootstrap **Golden v1** via `golden queue` → human review → `golden approve`.
3. Benchmark 3 candidate models fairly on the exact same Golden set using `--matrix triage-models --variant model=...`.
4. Run `aqven stabilize <id> --dataset <p> -n 10` and open **Studio → Matrix → IssuesTab** to inspect any tickets whose priority flips across runs (`0 < c < 10`). Tighten the `promptedEnum` wording for those exact boundary cases—then ship.

## See also

- [Schema-first contracts](/core/schemas/)
- [Golden datasets](/evaluate/golden-datasets/)
- [Multi-run stability matrices](/evaluate/stability/)
