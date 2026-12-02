---
title: Applied playbooks across domains
description: End-to-end recipes showing how the exact same domain-agnostic AQVEN primitives solve four distinct business archetypes—from single-call triage to multi-stage assembled pipelines.
---

## Why four archetypes?

AQVEN is strictly domain-agnostic. Different business problems land on different rungs of the **Complexity Ladder**—some finish at Level 1 with a single `andAgent` call, while others earn batching, semantic merging, Critic Loops, or multi-probe assembly.

## Choose your playbook

- [Playbook A: Triage, routing & classification](/playbooks/triage-and-classification/) — *Level 1 (`andAgent`)*: Support tickets, incident severity, lead scoring, moderation.
- [Playbook B: Policy auditing, compliance & code/SQL review](/playbooks/auditing-and-review/) — *Level 2 + Level 4 (`andForEach` + Track B `andCriticLoop`)*: Contract risk review, PR/SQL security audits.
- [Playbook C & D: Large-scale extraction, reconciliation & multimodal assembly](/playbooks/extraction-and-multimodal/) — *Full 3-Act Arc (`Slice -> Prove Each Probe -> Snap Together with andWorkflow`)*: Messy text/reviews + vision classification assembled into one verified pipeline.
