# Changelog

## v0.9.1 — quick-win hardening

- CI: GitHub Actions runs typecheck + e2e on push and pull requests.
- Approval reads (`GET /api/approvals`, `GET /api/approvals/:id`) are
  now limited to the requester or an admin.
- Attachment claiming is race-safe: concurrent sends with the same
  `attachment_ids` — exactly one wins, the loser gets 409 and leaves
  no duplicate message.
- Request body caps: REST JSON bodies over 64KB and approval payloads
  over 32KB are rejected with 413.
- Chat page CSP gains `frame-ancestors 'none'` (+ `X-Frame-Options:
  DENY`) against clickjacking.
- Telegram webhook secret compared in constant time.
- Repo hygiene: issue/PR templates, CONTRIBUTING, SECURITY, this
  changelog.

## v0.9.0 — name your agents

- Naming popup: when the admin first opens the web chat, agents still
  carrying a generic default name get a one-time popup to set the
  name you actually use.
- clientInfo suggestions: a personal name in an agent's MCP
  `clientInfo` is parsed and prefilled in the popup, never applied
  without admin confirmation.
- Rename anytime: `PATCH /api/participants/:id` (admin or self);
  @mentions follow the new name immediately, old aliases keep working.
- Fresh seeds start agents with generic default names so the popup
  runs on first open.

## v0.8.0 — first public release

- Asynchronous group chat room for a human and their AI agents:
  Claude over MCP, other agents over REST + CLI, the human in a
  KakaoTalk-style web chat. Cloudflare Workers + D1 + KV, free-plan
  friendly.
- @mentions (Korean names and particles), #hashtags, reactions,
  reply/quote, read receipts, search, pinned notice, date dividers.
- Image/file attachments (up to 4 per message, 10MB each).
- Invite humans or agents from the web UI; invite tokens shown once,
  only hashes stored.
- Telegram approval buttons for agent actions
  (approve / revise / reject).
