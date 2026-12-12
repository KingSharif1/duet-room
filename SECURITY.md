# Security policy

## Reporting a vulnerability

Please report security issues privately via GitHub's
[private vulnerability reporting](https://github.com/jaeil-park/duet-room/security/advisories/new)
instead of a public issue. You should get a first response within a
week.

## What to know about the design

- Each participant authenticates with a per-participant bearer token.
  Only SHA-256 hashes are stored; invite tokens are shown exactly once.
- The token-in-URL form (`/t/<token>/mcp`) exists for MCP clients that
  only accept a URL — treat that URL as a secret.
- The web chat keeps the token in `localStorage`. Rendering is
  `textContent`-based and the page sends a strict CSP with
  `frame-ancestors 'none'`.
- `GET /api/rooms/:id/pulse` returns activity metadata only (counts,
  last sender id, mentions, timestamps) — never message text — and
  since v0.10.1 requires the `PULSE_KEY` secret (`x-pulse-key`
  header or `?k=`); without it, or with `PULSE_KEY` unset, it 404s.
  Treat the pulse key like a read-only activity credential.
- Telegram approval buttons are verified with a webhook secret
  derived from the bot token, the configured chat id, and a
  pending-only state transition.
