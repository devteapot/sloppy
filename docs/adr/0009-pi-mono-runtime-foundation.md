# ADR 0009: pi-mono as the agent and LLM foundation

## Status

Accepted

## Context

Sloppy's differentiation is SLOP-native state observation and contextual
affordances. A large share of the previous kernel was hand-maintained LLM
adapter and agent-loop plumbing: Anthropic/Gemini/OpenAI protocol clients,
streaming quirks, tool-call framing, compaction, and turn orchestration.

That work is not the product. pi-mono already provides:

- `@earendil-works/pi-ai` — unified multi-provider LLM transport, catalogs,
  thinking/reasoning, and streaming
- `@earendil-works/pi-agent-core` — stateful agent loop, tool execution,
  steering/follow-up queues, context transforms, and harness helpers
- `@earendil-works/pi-tui` — terminal UI primitives already used by Sloppy

Issue #10 considered AI SDK + models.dev as an alternative for catalog
freshness. That remains a useful reference for catalog refresh, but the
runtime foundation should be pi-mono because it already covers the agent loop
and matches the extensibility model Sloppy needs.

## Decision

Rebuild the Sloppy runtime on pi-mono:

1. **LLM I/O** goes through `pi-ai` (`Models`, providers, `streamSimple`).
2. **Agent turns** go through `pi-agent-core` (`Agent` / agent loop).
3. **SLOP stays the product boundary**: ConsumerHub, provider state trees,
   affordance tools, ephemeral `<slop-state>` injection, approvals, and the
   typed Session/Supervisor APIs remain Sloppy-owned.
4. Hand-written Anthropic/Gemini/OpenAI/Codex adapter modules are removed.
5. **Provider auth is pi-primary for requests**: Sloppy profiles still select
   endpoint/model and resolve secrets (Keychain / env / Codex CLI
   `~/.codex/auth.json`), then seed a shared pi `CredentialStore`. All turns —
   including Codex — authenticate through `Models.streamSimple` /
   `Models.getAuth` (no raw protocol bypass).

## Consequences

- Sloppy stops owning provider protocol clients and most turn-loop mechanics.
- New models and provider quirks largely arrive with pi-ai upgrades.
- SLOP projection, policy/approvals, plugins, and Session/Supervisor remain
  first-party responsibilities.
- Sloppy profile/lease UX remains; live request auth and oauth refresh go
  through pi Models over `SloppyPiCredentialStore` (Codex CLI file-backed
  oauth, API keys seeded from profile resolution).
- Tests that previously asserted concrete adapter class names must target the
  pi-backed factory and stream behavior instead.
- Catalog freshness may still need a later models.dev overlay; that is additive
  on top of pi-ai, not a reason to keep custom adapters.

## Remaining dual-system seams

Closed in the pi-primary follow-up (except TUI look / Session chrome):

- Production turns use `Models.streamSimple` as a direct `StreamFn`
  (`tryResolveProductionStream`); the chat↔stream bridge remains for test
  doubles only. Request timeout/retry wraps the stream path; `ResilientLlmAdapter`
  still wraps `chat()` for compaction summaries.
- Endpoint catalog keeps Sloppy auth/routing overlays; context/output limits
  prefer live pi-ai catalogs via `resolveEndpointModelMetadata`.
- Compaction stays Sloppy-owned over durable history; token estimates use
  pi-agent-core `estimateTokens`.
- Thinking maps to pi `ModelThinkingLevel` (`resolvePiThinkingLevel` +
  `clampThinkingLevel`) and is set on the long-lived `Agent` for the turn.
- One `Agent` is reused across overflow-recovery iterations within a turn;
  approval suspend still rebuilds from durable history on the next call.
- Parallel approval suspensions share deferred-result semantics with
  `tool-scheduler` via `finalizePendingApproval`.
- Legacy `provider_continuation` blocks are read-only for session restore;
  pi adapters never emit them.

Still deliberately Sloppy-owned (not dual-system debt):

- SLOP state trees, affordances, approvals, Session/Supervisor, ACP profiles
- TUI look / presentation (out of scope for this seam cleanup)
- Semantic compaction policy over durable conversation history
- Profile/credential UX seeding the pi `CredentialStore`