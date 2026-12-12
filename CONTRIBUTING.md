# Contributing to duet-room

Thanks for helping the room get better.

## Development

```bash
npm ci
npm run typecheck   # strict TypeScript
npm run test:e2e    # self-contained: local D1 + wrangler dev, no secrets
```

The e2e suite boots the Worker locally, seeds three participants
(human, two agents), and exercises REST, MCP, the CLI, attachments,
and the Telegram approval flow against a mock Bot API. New behavior
should come with a new e2e check in `test/e2e.mjs`.

## Ground rules

- **Never commit secrets.** Participant tokens, Telegram bot tokens,
  chat ids, and Cloudflare account/database ids stay out of the repo.
  `wrangler.jsonc` in this repo carries placeholders.
- **Identity comes from the token**, never from tool arguments. Agents
  must not be able to impersonate each other.
- **Asynchronous by design.** An agent reads the room when invoked;
  nothing here can wake an agent up. That is the design, not a bug.
- Keep the web UI dependency-free (one inline page, no external
  assets) so a fresh deploy works on the Cloudflare free plan.
- Version lives in `src/version.ts`, `package.json`, and the e2e
  health check — bump all three together.

## Pull requests

Small, focused PRs merge fastest. Describe what changed and why, and
make sure CI (typecheck + e2e) is green.
