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

## Remaining dual-system seams (follow-ups)

Still Sloppy-owned or half-migrated after this auth bridge:

- Always-on `LlmAdapter.chat` ↔ stream reconstruction (`stream-bridge`) for
  resilience wrappers and test doubles
- Hand-maintained `src/llm/catalog.ts` vs pi provider catalogs
- Sloppy compaction / token estimates vs unused pi harness compaction
- Thinking config mapping vs pi thinking levels
- `ResilientLlmAdapter` vs pi `retryAssistantCall`
- Fresh `Agent` per outer iteration vs long-lived pi Agent + steer queues
