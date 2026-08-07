---
name: rlm-patterns
description: Use the persistent REPL for prompt-as-variable workflows, chunking large context, and programmatic delegation patterns.
version: 1.0.0
metadata:
  sloppy:
    tags: [runtime, repl, rlm]
    category: runtime
---
# RLM Patterns

## When To Use

Use this skill when working with large files, search results, logs, or other bulky context that should not be stuffed into the prompt, or when a task benefits from keeping intermediate values across turns.

## Procedure

1. Prefer the `repl` provider's `execute` affordance over pasting large blobs into chat.
2. Load data into named variables, then chunk, filter, search, or summarize programmatically.
3. Inspect `/namespace` and `/history` (or `inspect_namespace`) before assuming a binding still exists.
4. Keep the model prompt focused on decisions; keep working state in the REPL.
5. When `plugins.repl.hostBridge` is enabled, use `host.query`, `host.spawnAgent`, and `host.sendMessage` for validated host operations instead of inventing side channels.
6. Reset the REPL only when the namespace is contaminated or the task boundary is complete.

## Patterns

- **Chunk and map:** load a large string/array, slice it, and process batches in later cells.
- **Search then focus:** compute candidate paths/ids in the REPL, then use filesystem/terminal affordances only on the shortlist.
- **Retain handles:** store child agent ids or task ids in variables so follow-up turns can continue without re-deriving them.

## Trust Model

The REPL is lifecycle isolation, not a security sandbox. Treat executed code as trusted user-permission work. Do not install unreviewed executable skills.
