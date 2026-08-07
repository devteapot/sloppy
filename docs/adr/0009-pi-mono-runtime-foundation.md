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
5. Sloppy config/profile/credential management remains the source of truth for
   which endpoint, model, and secrets a Session uses; those resolve into pi
   `Model` instances and stream options.

## Consequences

- Sloppy stops owning provider protocol clients and most turn-loop mechanics.
- New models and provider quirks largely arrive with pi-ai upgrades.
- SLOP projection, policy/approvals, plugins, and Session/Supervisor remain
  first-party responsibilities.
- OpenAI Codex subscription auth stays Sloppy-owned via the Codex CLI
  `~/.codex/auth.json` store; `PiLlmAdapter` resolves that token and streams
  through pi-ai's `openai-codex-responses` API (pi's Models OAuth store is not
  required for Codex profiles).
- Tests that previously asserted concrete adapter class names must target the
  pi-backed factory and stream behavior instead.
- Catalog freshness may still need a later models.dev overlay; that is additive
  on top of pi-ai, not a reason to keep custom adapters.
