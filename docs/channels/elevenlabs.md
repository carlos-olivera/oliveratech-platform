# Channel: ElevenLabs web agent (voice / chat)

The ElevenLabs web agent is **just another MCP client**. It has no business logic, no parallel knowledge
base and no special privileges: it calls the same tools as any agent with its role.

## Connection

| Setting         | Value                                                                           |
| --------------- | ------------------------------------------------------------------------------- |
| Transport       | MCP **Streamable HTTP**, stateless (JSON responses, no sessions, no SSE stream) |
| URL             | `https://<your-public-host>/mcp`                                                |
| Method          | `POST` only (`GET` returns 405)                                                 |
| Auth header     | `Authorization: Bearer <agent token>`                                           |
| Optional header | `X-Correlation-Id: <8–64 chars [A-Za-z0-9_-]>` to trace calls in the audit log  |

## Identity

Create a dedicated agent identity (requires `STORAGE=postgres` and the board credential):

```bash
pnpm board create-agent elevenlabs-web attention    # recommended: limited role
# or, only if the voice agent must quote and issue QR charges:
pnpm board create-agent elevenlabs-web sales
```

The token is printed **once**. Store it only in ElevenLabs' secret settings for the MCP server/tool
configuration (never in the prompt, the public widget configuration or client-side code). Only its
SHA-256 is stored server-side. To rotate: `pnpm board deactivate-agent <agentId>`, then create a new one.

With `AUTH_MODE=jwt`, issue the agent a JWT from your identity provider instead (`sub` = agent id, role in
`JWT_ROLE_CLAIM`).

The server lists only the tools allowed for the role; see [../agents/elevenlabs-web.md](../agents/elevenlabs-web.md)
for the tool list and the system-prompt template.

## Knowledge

- Do **not** upload business documents to ElevenLabs' own knowledge base. All answers come from
  `search_knowledge` / `get_policy`, which are versioned, cited and price-free.
- Prices and states come only from `get_prices`, `get_quote`, `get_order_status`.

## Voice-specific guidance

- Short answers, one question at a time.
- **Read back confirmation fields** (domain, e-mail, phone number, card-holder name) character by
  character and wait for an explicit "yes" before calling `confirm_provisioning_data`; pass both the
  stated values and the read-back values.
- Read amounts exactly as the tools' `display` field; never round or convert.
- Do not read QR links aloud; send them with `send_message` (`template_id=charge_qr_link`) to a channel
  the customer confirms.
- Use `channel: web_voice` (or `web_chat` for the text widget) in `upsert_lead` and `log_interaction`.

## Limits

- Per-agent rate limit `RATE_LIMIT_PER_MINUTE` (shared by every conversation using the same identity);
  size it for concurrent calls, or create several identities.
- Request body limit `MCP_MAX_BODY_BYTES`.
- Every call is audited (agent, tool, outcome, correlation id) without arguments or results.

## Channel bridges and verified inbound messages

Asynchronous channels (WhatsApp, web chat) need a small deterministic **channel bridge** that receives the
channel's webhooks and calls `log_interaction` / `record_consent` with its own identity of role
`channel_gateway` (`pnpm board create-agent <name> channel_gateway`). Only inbound messages logged by that
identity are `verified`: they open customer threads and reply windows (required for `auto` replies via
`send_message`) and can be cited as `evidence_ref` when an LLM agent records a consent grant. Inbound text
logged by an LLM agent — including the ElevenLabs agent — is stored as a note but unlocks nothing. The
ElevenLabs agent answers synchronously inside its own session, so live replies do not use `send_message`.
