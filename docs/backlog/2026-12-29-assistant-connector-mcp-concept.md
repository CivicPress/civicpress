# Connecting clerks' AI assistants to CivicPress (MCP): concept note

> **Status: concept only. Not scheduled, not designed.** This note keeps the
> idea from being lost. It adds no scope to the current release work; revisit
> after v0.4.0 is cut. A later session should do the real design.

**Date:** 2026-12-29 · **Origin:** a short conversation while waiting on a test
recording. Claims below about clerk workflows, adoption and vendor support are
**hypotheses**: none has been checked with a municipality, and vendor support
must be re-verified at design time.

Roadmap linkage: this is one way to deliver the existing `docs/roadmap.md`
"Intelligence & Automation" bullet, _"AI-assisted search, summarization, and
classification (fully logged and explainable)"_. It is not a new track. It keeps
the architecture rule that AI is an optional service: CivicPress must work fully
without it.

---

## 1. The idea

Expose CivicPress through one **MCP (Model Context Protocol) server**, so a
clerk can connect the assistant they already use (Claude, ChatGPT, Microsoft
Copilot via Copilot Studio, and others) to their CivicPress instance. One server
covers every MCP client; no per-vendor plugin.

Typical everyday asks (hypothetical):

- "Find the bylaws that mention snow removal."
- "What did council decide about the arena this year?"
- "What's still in draft, and since when?"
- "Draft next month's agenda from the usual template and last meeting's
  carry-over items."

## 2. Why it may fit CivicPress well

- Records are Markdown with structured frontmatter: easy for a model to read and
  cite.
- The API already has roles, permissions, status gating and an audit trail. An
  MCP server can be a thin layer over the API, acting with the clerk's own
  token, so it can never do more than the clerk can.
- "Works with the tools you already use" is a useful adoption message.

## 3. Initial assessment

**Worth doing, but not now.** Easy deployment, BroadcastBox and the v0.4.0 cut
matter more for adoption. Likely a good demo and differentiator, and unlikely to
be why a town picks CivicPress: that comes down to trust, procurement and the
clerk's daily workflow. Done carelessly, an AI writing to official records would
cost trust rather than build it.

## 4. Suggested shape (starting point for the design session)

1. **Read-only first.** Search, read a record, list drafts. Public records, plus
   whatever the connected user's role already allows. Uses the same anonymous
   status gate as the API for public reads.
2. **Drafting second.** The assistant may create or update **drafts only**. It
   never publishes and never changes a status; a person does that in CivicPress.
   Every change it makes is marked in the audit log as made through an
   assistant.
3. **Private content stays out** (unpublished drafts' files, in-camera segments,
   raw recordings, personal information) until there is an explicit per-instance
   privacy setting for it.

## 5. Risks and open questions

- **Data leaving the instance.** Whatever the assistant reads goes to its
  provider, often outside Canada. Check this against privacy law (federal and
  provincial, e.g. Quebec's Law 25) and municipal policy. Is a per-instance
  "allowed assistants / allowed data" setting needed from day one?
- **Prompt injection.** Record text (including public submissions) could steer
  the assistant. Read-only first limits the damage; drafting needs a person to
  review every change.
- **Auth.** Per-user, revocable tokens with narrow scopes (read, draft), and a
  short lifetime. What OAuth flow do the target clients expect?
- **Audit and explainability.** The roadmap says "fully logged and explainable":
  what exactly is logged per assistant call?
- **Hosting.** Part of `civic serve`, or a separate optional process like the
  transcription service?
- **Validation.** Ask one or two real clerks which of the asks in §1 they would
  actually use, before building drafting.
