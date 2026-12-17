/**
 * OAuth 2.1 authorization server for the MCP endpoint, so clients
 * that prefer OAuth (claude.ai custom connectors) do not need a
 * token embedded in the connector URL.
 *
 * Flow: dynamic client registration (RFC 7591) -> authorization
 * code with PKCE S256 (required) -> opaque access token (1h) +
 * rotating refresh token (30d). The authorize page asks for the
 * participant's existing duet-room token once; the issued tokens
 * are bound to that participant, so identity and permissions are
 * exactly the participant's. Only SHA-256 hashes are stored.
 *
 * Discovery: /.well-known/oauth-protected-resource (RFC 9728) and
 * /.well-known/oauth-authorization-server (RFC 8414). The MCP 401
 * carries WWW-Authenticate pointing at the resource metadata.
 */

import { authenticateToken, hashToken } from "./auth.js";
import type { Env } from "./types.js";

const ACCESS_TTL_SECONDS = 3600;
const REFRESH_TTL_SECONDS = 30 * 24 * 3600;
const CODE_TTL_SECONDS = 600;
export const OAUTH_SCOPE = "mcp";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function oauthError(error: string, description: string, status = 400): Response {
  return json({ error, error_description: description }, status);
}

function randomToken(prefix: string): string {
  return prefix + crypto.randomUUID().replace(/-/g, "") +
    crypto.randomUUID().replace(/-/g, "");
}

function dbTime(offsetSeconds: number): string {
  return new Date(Date.now() + offsetSeconds * 1000)
    .toISOString()
    .replace("T", " ")
    .slice(0, 19);
}

function isLocalhost(url: URL): boolean {
  return url.hostname === "localhost" || url.hostname === "127.0.0.1";
}

function validRedirectUri(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.hash) return false;
    return url.protocol === "https:" ||
      (url.protocol === "http:" && isLocalhost(url));
  } catch {
    return false;
  }
}

export function protectedResourceMetadata(origin: string): Response {
  return json({
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [OAUTH_SCOPE],
    bearer_methods_supported: ["header"],
  });
}

export function authorizationServerMetadata(origin: string): Response {
  return json({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [OAUTH_SCOPE],
  });
}

export async function registerClient(
  env: Env,
  request: Request,
): Promise<Response> {
  const body = (await request.json().catch(() => null)) as {
    redirect_uris?: unknown;
    client_name?: unknown;
    grant_types?: unknown;
    response_types?: unknown;
  } | null;
  const redirectUris = Array.isArray(body?.redirect_uris)
    ? body.redirect_uris.filter((v): v is string => typeof v === "string")
    : [];
  if (!redirectUris.length || !redirectUris.every(validRedirectUri)) {
    return oauthError(
      "invalid_redirect_uri",
      "redirect_uris must be non-empty https URLs (http only for localhost), without fragments.",
    );
  }
  const clientId = `dcr_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const clientName =
    typeof body?.client_name === "string" ? body.client_name.slice(0, 120) : null;
  await env.DB.prepare(
    `INSERT INTO oauth_clients (client_id, client_name, redirect_uris)
     VALUES (?, ?, ?)`,
  )
    .bind(clientId, clientName, JSON.stringify(redirectUris))
    .run();
  return json(
    {
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: clientName ?? undefined,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: OAUTH_SCOPE,
    },
    201,
  );
}

interface AuthorizeParams {
  clientId: string;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  scope: string;
}

async function validateAuthorize(
  env: Env,
  params: URLSearchParams,
): Promise<AuthorizeParams | Response> {
  const clientId = params.get("client_id") ?? "";
  const redirectUri = params.get("redirect_uri") ?? "";
  const client = await env.DB.prepare(
    `SELECT redirect_uris FROM oauth_clients WHERE client_id = ?`,
  )
    .bind(clientId)
    .first<{ redirect_uris: string }>();
  if (!client) {
    return oauthError("invalid_client", "Unknown client_id.", 400);
  }
  const registered = JSON.parse(client.redirect_uris) as string[];
  if (!registered.includes(redirectUri)) {
    return oauthError(
      "invalid_request",
      "redirect_uri does not match a registered URI.",
    );
  }
  if (params.get("response_type") !== "code") {
    return oauthError("unsupported_response_type", "Only response_type=code.");
  }
  const challenge = params.get("code_challenge") ?? "";
  if (!challenge || params.get("code_challenge_method") !== "S256") {
    return oauthError(
      "invalid_request",
      "PKCE with code_challenge_method=S256 is required.",
    );
  }
  const scope = params.get("scope") ?? OAUTH_SCOPE;
  if (!scope.split(/\s+/).includes(OAUTH_SCOPE)) {
    return oauthError("invalid_scope", `Scope must include '${OAUTH_SCOPE}'.`);
  }
  return {
    clientId,
    redirectUri,
    state: params.get("state"),
    codeChallenge: challenge,
    scope: OAUTH_SCOPE,
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export async function authorizePage(
  env: Env,
  url: URL,
): Promise<Response> {
  const validated = await validateAuthorize(env, url.searchParams);
  if (validated instanceof Response) return validated;
  const client = await env.DB.prepare(
    `SELECT client_name FROM oauth_clients WHERE client_id = ?`,
  )
    .bind(validated.clientId)
    .first<{ client_name: string | null }>();
  const clientName = escapeHtml(client?.client_name ?? "MCP client");
  const hidden = [...url.searchParams.entries()]
    .map(
      ([k, v]) =>
        `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`,
    )
    .join("");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Approve Agent Room connection</title>
<style>body{font-family:system-ui,sans-serif;margin:0;background:#f4f6f8;color:#17202a}
main{max-width:420px;margin:8vh auto;padding:28px;background:#fff;border-radius:18px;
box-shadow:0 8px 30px rgba(0,0,0,.08)}h1{font-size:20px}label{display:block;margin:16px 0 6px;font-weight:650}
input[type=password]{width:100%;box-sizing:border-box;padding:12px;border:1px solid #cbd5df;border-radius:10px;font:inherit}
button{width:100%;margin-top:18px;padding:13px;border:0;border-radius:12px;background:#2563eb;color:#fff;font:inherit;font-weight:700}
p{line-height:1.55;color:#445}</style></head><body><main>
<h1>Approve Agent Room connection</h1>
<p><strong>${clientName}</strong> wants to connect to the Agent Room MCP.
Enter the participant token once and an OAuth token with that participant's access will be issued.
The token itself is not stored.</p>
<form method="post" action="/oauth/authorize">${hidden}
<label for="token">Participant token</label>
<input id="token" name="token" type="password" autocomplete="current-password" required>
<button type="submit">Approve and connect</button></form>
</main></body></html>`;
  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

export async function authorizeSubmit(
  env: Env,
  request: Request,
): Promise<Response> {
  const form = await request.formData().catch(() => null);
  if (!form) return oauthError("invalid_request", "Form body required.");
  const params = new URLSearchParams();
  for (const [key, value] of form.entries()) {
    if (typeof value === "string" && key !== "token") params.set(key, value);
  }
  const validated = await validateAuthorize(env, params);
  if (validated instanceof Response) return validated;
  const token = form.get("token");
  const participant =
    typeof token === "string" ? await authenticateToken(env, token) : null;
  if (!participant) {
    return new Response(
      "That token isn't valid. Go back and check it again.",
      { status: 401, headers: { "content-type": "text/plain; charset=utf-8" } },
    );
  }
  const code = randomToken("oac_");
  await env.DB.prepare(
    `INSERT INTO oauth_codes
       (code_hash, client_id, participant_id, redirect_uri,
        code_challenge, scope, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      await hashToken(code),
      validated.clientId,
      participant.id,
      validated.redirectUri,
      validated.codeChallenge,
      validated.scope,
      dbTime(CODE_TTL_SECONDS),
    )
    .run();
  const redirect = new URL(validated.redirectUri);
  redirect.searchParams.set("code", code);
  if (validated.state) redirect.searchParams.set("state", validated.state);
  return new Response(null, {
    status: 302,
    headers: { location: redirect.toString(), "cache-control": "no-store" },
  });
}

async function issueTokens(
  env: Env,
  clientId: string,
  participantId: string,
  scope: string,
): Promise<Response> {
  const access = randomToken("oat_");
  const refresh = randomToken("ort_");
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO oauth_tokens
         (token_hash, kind, client_id, participant_id, scope, expires_at)
       VALUES (?, 'access', ?, ?, ?, ?)`,
    ).bind(
      await hashToken(access), clientId, participantId, scope,
      dbTime(ACCESS_TTL_SECONDS),
    ),
    env.DB.prepare(
      `INSERT INTO oauth_tokens
         (token_hash, kind, client_id, participant_id, scope, expires_at)
       VALUES (?, 'refresh', ?, ?, ?, ?)`,
    ).bind(
      await hashToken(refresh), clientId, participantId, scope,
      dbTime(REFRESH_TTL_SECONDS),
    ),
  ]);
  return json({
    access_token: access,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_SECONDS,
    refresh_token: refresh,
    scope,
  });
}

async function verifyPkce(verifier: string, challenge: string): Promise<boolean> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  const encoded = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return encoded === challenge;
}

export async function tokenEndpoint(
  env: Env,
  request: Request,
): Promise<Response> {
  const form = await request.formData().catch(() => null);
  if (!form) return oauthError("invalid_request", "Form body required.");
  const grant = form.get("grant_type");
  const clientId = String(form.get("client_id") ?? "");

  if (grant === "authorization_code") {
    const code = String(form.get("code") ?? "");
    const verifier = String(form.get("code_verifier") ?? "");
    const redirectUri = String(form.get("redirect_uri") ?? "");
    const row = await env.DB.prepare(
      `SELECT client_id, participant_id, redirect_uri, code_challenge,
              scope, expires_at, used_at
         FROM oauth_codes WHERE code_hash = ?`,
    )
      .bind(await hashToken(code))
      .first<{
        client_id: string;
        participant_id: string;
        redirect_uri: string;
        code_challenge: string;
        scope: string;
        expires_at: string;
        used_at: string | null;
      }>();
    if (
      !row || row.used_at || row.client_id !== clientId ||
      row.redirect_uri !== redirectUri ||
      Date.parse(row.expires_at.replace(" ", "T") + "Z") <= Date.now() ||
      !(await verifyPkce(verifier, row.code_challenge))
    ) {
      return oauthError("invalid_grant", "Code is invalid, expired, or PKCE failed.");
    }
    const claimed = await env.DB.prepare(
      `UPDATE oauth_codes SET used_at = datetime('now')
        WHERE code_hash = ? AND used_at IS NULL`,
    )
      .bind(await hashToken(code))
      .run();
    if (!claimed.meta.changes) {
      return oauthError("invalid_grant", "Code was already used.");
    }
    return issueTokens(env, row.client_id, row.participant_id, row.scope);
  }

  if (grant === "refresh_token") {
    const refresh = String(form.get("refresh_token") ?? "");
    const row = await env.DB.prepare(
      `SELECT client_id, participant_id, scope, expires_at, revoked_at
         FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'`,
    )
      .bind(await hashToken(refresh))
      .first<{
        client_id: string;
        participant_id: string;
        scope: string;
        expires_at: string;
        revoked_at: string | null;
      }>();
    if (
      !row || row.revoked_at || row.client_id !== clientId ||
      Date.parse(row.expires_at.replace(" ", "T") + "Z") <= Date.now()
    ) {
      return oauthError("invalid_grant", "Refresh token is invalid or expired.");
    }
    // Rotate: the presented refresh token dies with this exchange.
    const claimed = await env.DB.prepare(
      `UPDATE oauth_tokens SET revoked_at = datetime('now')
        WHERE token_hash = ? AND revoked_at IS NULL`,
    )
      .bind(await hashToken(refresh))
      .run();
    if (!claimed.meta.changes) {
      return oauthError("invalid_grant", "Refresh token was already used.");
    }
    return issueTokens(env, row.client_id, row.participant_id, row.scope);
  }

  return oauthError("unsupported_grant_type", `Grant '${grant}' is not supported.`);
}
