# REPL Runtime

This document describes the opt-in `repl` first-party plugin: a persistent
TypeScript/JavaScript execution environment for RLM-style
prompt-as-a-variable workflows.

## Why Bun instead of IPython

Prime Agent's RLM model uses a persistent IPython kernel over Jupyter/ZeroMQ.
Sloppy keeps the same programming model — durable working state, programmatic
delegation, prompt-as-variable — but implements it with a Bun worker and a
persistent `node:vm` context:

- no second-language toolchain (uv, ipykernel, ZeroMQ, Jupyter framing)
- host requests are awaited promises instead of control-channel comm replies
- executed code can eventually share typed SDKs with the rest of the runtime
- the namespace is projected as observable SLOP state, not hidden behind one
  opaque tool

## Trust Model

The REPL provides lifecycle isolation, not a security sandbox. Model-generated
code runs with the worker's operating-system permissions. Use an external
sandbox for untrusted repositories or instructions. Executable skill modules are
approval-gated for non-session scopes.

## State Tree

| Path | Role |
|---|---|
| `/session` | worker status, counts, `execute` / `interrupt` / `reset` / `install_skill` / `inspect_namespace` |
| `/namespace` | live bindings with inspect/drop |
| `/history` | recent cells with status, duration, truncated output |
| `/skills` | executable skill modules installed into the namespace |
| `/approvals` | provider-native approval requests |

## Host Bridge

When `plugins.repl.hostBridge` is true, cells may call:

- `host.query({ providerId, path, depth? })`
- `host.spawnAgent({ name, goal })`
- `host.sendMessage({ channelId, message })`

The TypeScript host validates each request and dispatches through
`ProviderRuntimeHub` / typed runtime services so InvokePolicy and approvals
apply. Unknown request types fail closed. The bridge is disabled by default.

## Config

```yaml
plugins:
  repl:
    enabled: true
    historyLimit: 20
    defaultTimeoutMs: 30000
    maxOutputChars: 8000
    maxNamespacePreviews: 50
    hostBridge: false
```

## Continual Harness Companion

The opt-in `harness` session plugin stores supplemental prompt notes, memories,
and subagent specs in `snapshot.extensions.harness` and projects them at
`/harness`. Client commands `/harness:refine`, `/harness:rollback`, and
`/harness:clear` drive evidence-backed ledger edits without mutating the base
system prompt. Strategy lives in `skills/runtime/harness/SKILL.md`.
