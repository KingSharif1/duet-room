#!/usr/bin/env node
// Preflight check for an existing Cloudflare API token before deploying
// duet-room. Read-only: verifies the token and probes the three
// permissions the deploy needs, so a mismatch is reported up front
// instead of mid-deploy. Creates nothing.
//
// Usage:
//   CLOUDFLARE_API_TOKEN=<token> node scripts/preflight.mjs
//
// The token is read from the environment only and is never printed.

const token = process.env.CLOUDFLARE_API_TOKEN;
if (!token) {
  console.error("CLOUDFLARE_API_TOKEN is not set.");
  process.exit(2);
}

const API = "https://api.cloudflare.com/client/v4";

async function call(path) {
  const res = await fetch(`${API}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    // non-JSON response; status alone decides
  }
  return { status: res.status, ok: res.ok && body?.success !== false, body };
}

function report(label, result, hint) {
  const mark = result.ok ? "OK  " : "FAIL";
  console.log(`[${mark}] ${label} (HTTP ${result.status})`);
  if (!result.ok && hint) console.log(`       -> ${hint}`);
  return result.ok;
}

let allOk = true;

// 1. Token itself is valid and active.
const verify = await call("/user/tokens/verify");
allOk =
  report(
    "Token is valid",
    verify,
    "Token is expired, revoked, or mistyped. Create a new custom token.",
  ) && allOk;
if (!verify.ok) process.exit(1);

// 2. Account Settings -> Read (needed to discover the account id).
const accounts = await call("/accounts");
const accountId = accounts.body?.result?.[0]?.id;
allOk =
  report(
    "Account Settings: Read (account discovery)",
    { ...accounts, ok: accounts.ok && Boolean(accountId) },
    "Add Account -> Account Settings -> Read, or set CLOUDFLARE_ACCOUNT_ID manually.",
  ) && allOk;

const id = process.env.CLOUDFLARE_ACCOUNT_ID || accountId;
if (!id) {
  console.log("\nNo account id available; cannot probe D1 / Workers permissions.");
  process.exit(1);
}
console.log(`       account id: ${id}`);

// 3. D1 -> Edit (probe with a read; Edit implies Read).
const d1 = await call(`/accounts/${id}/d1/database`);
allOk =
  report(
    "D1: Edit (database list probe)",
    d1,
    "Add Account -> D1 -> Edit to the token.",
  ) && allOk;
if (d1.ok) {
  const existing = (d1.body?.result ?? []).find((db) => db.name === "duet-room");
  if (existing) {
    console.log(
      `       note: a D1 database named "duet-room" already exists (${existing.uuid}); reuse it instead of creating a new one.`,
    );
  }
}

// 4. Workers Scripts -> Edit (probe with a read; Edit implies Read).
const workers = await call(`/accounts/${id}/workers/scripts`);
allOk =
  report(
    "Workers Scripts: Edit (script list probe)",
    workers,
    "Add Account -> Workers Scripts -> Edit to the token.",
  ) && allOk;
if (workers.ok) {
  const existing = (workers.body?.result ?? []).find((s) => s.id === "duet-room");
  if (existing) {
    console.log('       note: a Worker named "duet-room" already exists; deploying will overwrite it.');
  }
}

// 5. workers.dev subdomain (first deploy needs one registered).
const subdomain = await call(`/accounts/${id}/workers/subdomain`);
if (subdomain.ok && subdomain.body?.result?.subdomain) {
  console.log(`[OK  ] workers.dev subdomain: ${subdomain.body.result.subdomain}.workers.dev`);
} else {
  console.log(
    "[WARN] No workers.dev subdomain found. Wrangler will prompt to register one on first deploy; pick a name in the dashboard under Workers & Pages if the prompt cannot be answered non-interactively.",
  );
}

console.log(
  allOk
    ? "\nPreflight passed. Safe to deploy: create/reuse D1, apply schema, seed participants, wrangler deploy."
    : "\nPreflight failed. Fix the permissions above (or create a fresh custom token with exactly those three) and re-run.",
);
process.exit(allOk ? 0 : 1);
