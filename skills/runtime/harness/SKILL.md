---
name: harness
description: Refine the continual harness ledger with small evidence-backed prompt notes, memories, and subagent specs; support rollback.
version: 1.0.0
metadata:
  sloppy:
    tags: [runtime, harness, refine, extension]
    category: runtime
    extension:
      namespace: harness
      schema_version: 1
---
# Continual Harness

## When To Use

Use this skill when `/harness` is enabled and the session asks for a refine review, or when durable supplemental operating notes should outlive a single turn without changing the base system prompt.

## Procedure

1. Treat `/harness` as the public projection and `/extensions/harness` as the durable ledger.
2. Review the current trajectory for reusable lessons, not one-off chatter.
3. Prefer small create/update/delete edits with concrete evidence.
4. Use `add_entry`, `update_entry`, `delete_entry`, or `apply_refinement` on `/harness`.
5. Never rewrite the base system prompt; harness notes are supplemental only.
6. Keep entry kinds accurate:
   - `prompt_note` for durable operating guidance
   - `memory` for factual session lessons
   - `subagent_spec` for reusable child-agent briefs
7. After applying a batch of edits, leave a clear summary so rollback is understandable.

## Scoring Rubric

Keep an entry only when at least two of these are true:

- It would change a future decision in this session.
- It is grounded in observed evidence (files, tests, user instruction, provider state).
- It is reusable beyond the immediate next tool call.
- It is not already implied by existing provider state or skills.

Delete or demote entries that are stale, contradictory, or too vague to act on.

## Rollback

If a refine overfits or introduces bad guidance, use `/harness` `rollback` (or the client `/harness:rollback` command) to restore the previous snapshot. Do not invent a second ledger outside the extension.
