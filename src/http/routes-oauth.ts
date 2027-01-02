import {
  isAllowedRedirectUri,
  parseResourceBinding,
  pkceS256Matches,
  resourceUrlForRepo,
  secretEquals,
  type OAuthStore,
  type TokenEndpointAuthMethod,
} from "../auth/oauth.ts";
import type { TokenStore } from "../auth/tokens.ts";
import type { RepoRegistryStore } from "../repos/registry.ts";
import type { AppLimits } from "../types.ts";

export interface OAuthRouteDeps {
  oauth: OAuthStore;
  tokens: TokenStore;
  repos: RepoRegistryStore;
  dataDir: string;
  getPublicBaseUrl: () => string;
  getAllowedRedirectHosts?: () => string[];
  getLimits?: () => Pick<AppLimits, "pinMaxFailures" | "pinWindowSec" | "pinMaxTrackedKeys">;
  maxBodyBytes: number;
}

function getBaseUrl(req: Request, configured: string): string {
  const configuredTrimmed = configured.trim().replace(/\/+$/, "");
  if (configuredTrimmed) return configuredTrimmed;
  const url = new URL(req.url);
  return url.origin;
}

function json(data: unknown, status = 200, headers?: Record<string, string>): Response {
  return Response.json(data, headers ? { status, headers } : { status });
}

function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] ?? c));
}

function badRequest(error: string, description?: string): Response {
  return json({ error, ...(description ? { error_description: description } : {}) }, 400);
}

function oauthError(status: number, error: string, description?: string): Response {
  return json({ error, ...(description ? { error_description: description } : {}) }, status);
}

async function readBodyText(req: Request, maxBytes: number): Promise<string> {
  const contentLength = req.headers.get("content-length");
  if (contentLength) {
    const n = Number(contentLength);
    if (Number.isFinite(n) && n > maxBytes) {
      throw new Error("BODY_TOO_LARGE");
    }
  }
  const buf = await req.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    throw new Error("BODY_TOO_LARGE");
  }
  return new TextDecoder().decode(buf);
}

async function readForm(req: Request, maxBytes: number): Promise<URLSearchParams> {
  const text = await readBodyText(req, maxBytes);
  return new URLSearchParams(text);
}

async function readJson(req: Request, maxBytes: number): Promise<unknown> {
  const text = await readBodyText(req, maxBytes);
  if (!text.trim()) return {};
  return JSON.parse(text);
}

function metadata(baseUrl: string) {
  return {
    issuer: baseUrl,
    authorization_endpoint: `${baseUrl}/oauth/authorize`,
    token_endpoint: `${baseUrl}/oauth/token`,
    registration_endpoint: `${baseUrl}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
    authorization_response_iss_parameter_supported: true,
    scopes_supported: ["mcp"],
  };
}

function protectedResourceMetadata(baseUrl: string, repoId?: string | null, readOnly?: boolean) {
  const resource = repoId
    ? resourceUrlForRepo(baseUrl, repoId, Boolean(readOnly))
    : `${baseUrl}/mcp${readOnly ? "/ro" : ""}`;
  return {
    resource,
    authorization_servers: [baseUrl],
    scopes_supported: ["mcp"],
    bearer_methods_supported: ["header"],
  };
}

function getBasicAuth(req: Request): { clientId?: string; clientSecret?: string } {
  const auth = req.headers.get("authorization") || "";
  if (!auth.startsWith("Basic ")) return {};
  try {
    const decoded = Buffer.from(auth.slice(6), "base64").toString("utf8");
    const idx = decoded.indexOf(":");
    if (idx < 0) return { clientId: decoded };
    return { clientId: decoded.slice(0, idx), clientSecret: decoded.slice(idx + 1) };
  } catch {
    return {};
  }
}

function getRepoIdFromPath(req: Request): string | undefined {
  const anyReq = req as Request & { params?: Record<string, string> };
  const id = anyReq.params?.repoId;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

const MAX_PIN_FAILURES = 5;
const PIN_WINDOW_MS = 5 * 60 * 1000;
const MAX_PIN_TRACKED_KEYS = 500;

function getRateLimitKey(clientId: string): string {
  return clientId;
}

function renderAuthorizePage(params: {
  clientId: string;
  redirectUri: string;
  state: string;
  scope: string;
  resource: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  repoId: string;
  readOnly: boolean;
  resourceLabel: string;
  errorMessage?: string;
}): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize GMcp</title>
<style>
  body{font:15px/1.6 system-ui,-apple-system,Segoe UI,sans-serif;max-width:680px;margin:8vh auto;padding:0 20px;color:#1f2937;background:#fff}
  h1{font-size:20px;margin:0 0 12px}
  .card{border:1px solid #e5e7eb;border-radius:10px;padding:14px 16px;background:#fafafa;margin:14px 0}
  .err{border:1px solid #fecaca;background:#fef2f2;color:#b91c1c;border-radius:8px;padding:10px 12px;margin:12px 0;font-size:14px}
  code{background:#f3f4f6;padding:2px 5px;border-radius:4px;font-size:13px;word-break:break-word}
  label{display:block;margin:10px 0 6px;font-weight:600}
  input[type=password]{width:100%;max-width:420px;padding:10px 12px;border:1px solid #d1d5db;border-radius:8px;font:inherit}
  button{margin-top:14px;background:#1a73e8;color:#fff;border:0;border-radius:8px;padding:10px 18px;font:inherit;cursor:pointer}
  .muted{color:#6b7280;font-size:13px;margin-top:6px}
</style>
<h1>Authorize MCP client to access GMcp</h1>
<p>This will allow the requesting MCP client to access the selected GMcp repo through this server.</p>
<div class="card">
  <div><b>Client</b>: <code>${escapeHtml(params.clientId)}</code></div>
  <div><b>Redirect URI</b>: <code>${escapeHtml(params.redirectUri)}</code></div>
  <div><b>Scope</b>: <code>${escapeHtml(params.scope)}</code></div>
  <div><b>Repo</b>: <code>${escapeHtml(params.repoId || (params.resourceLabel ? "All enabled repos (explicit repo required per call)" : "(none / not specified)"))}</code></div>
  <div><b>Access</b>: <code>${escapeHtml(params.repoId || params.resourceLabel ? (params.readOnly ? "read-only" : "read/write route") : "(not bound)")}</code></div>
  ${params.resourceLabel ? `<div><b>Resource</b>: <code>${escapeHtml(params.resourceLabel)}</code></div>` : ""}
</div>
${params.errorMessage ? `<div class="err" role="alert">${escapeHtml(params.errorMessage)}</div>` : ""}
<form method="POST" action="/oauth/authorize">
  <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}">
  <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}">
  <input type="hidden" name="state" value="${escapeHtml(params.state)}">
  <input type="hidden" name="scope" value="${escapeHtml(params.scope)}">
  <input type="hidden" name="resource" value="${escapeHtml(params.resource)}">
  <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}">
  <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}">
  <label for="pin">Local approval PIN or 2-minute pairing code</label>
  <input id="pin" type="password" name="auth_pin" autocomplete="off" required placeholder="Paste 2-minute pairing code (123-456) or static PIN">
  <div class="muted">Generate a 2-minute pairing code in <b>Clients &amp; Auth</b>, or use your static PIN from <b>Clients &amp; Auth</b>. Never share it.</div>
  <button type="submit">Approve</button>
</form>
</html>`;
}

export function createOAuthRoutes(deps: OAuthRouteDeps) {
  const pinFailures = new Map<string, number[]>();

  const getPinWindowMs = () => {
    const sec = deps.getLimits?.().pinWindowSec;
    return sec !== undefined ? Math.max(1, sec) * 1000 : PIN_WINDOW_MS;
  };
  const getMaxPinTrackedKeys = () => Math.max(1, deps.getLimits?.().pinMaxTrackedKeys ?? MAX_PIN_TRACKED_KEYS);
  const getMaxPinFailures = () => Math.max(1, deps.getLimits?.().pinMaxFailures ?? MAX_PIN_FAILURES);

  const pruneFailures = () => {
    const cutoff = Date.now() - getPinWindowMs();
    for (const [k, v] of pinFailures) {
      const active = v.filter((ts) => ts > cutoff);
      if (active.length === 0) pinFailures.delete(k);
      else pinFailures.set(k, active);
    }
    const maxTracked = getMaxPinTrackedKeys();
    while (pinFailures.size > maxTracked) {
      const oldest = pinFailures.keys().next().value;
      if (oldest === undefined) break;
      pinFailures.delete(oldest);
    }
  };

  const getRecentFailures = (key: string): number[] => {
    const cutoff = Date.now() - getPinWindowMs();
    const list = (pinFailures.get(key) ?? []).filter((ts) => ts > cutoff);
    if (list.length === 0) pinFailures.delete(key);
    else pinFailures.set(key, list);
    return list;
  };

  const authorizeGet = async (req: Request): Promise<Response> => {
    const baseUrl = getBaseUrl(req, deps.getPublicBaseUrl());
    const url = new URL(req.url);
    const q = Object.fromEntries(url.searchParams.entries());

    const clientId = q.client_id ?? "";
    const redirectUri = q.redirect_uri ?? "";
    const state = q.state ?? "";
    const scope = q.scope ?? "mcp";
    const resource = q.resource ?? "";
    const codeChallenge = q.code_challenge ?? "";
    const codeChallengeMethod = q.code_challenge_method ?? "";

    if (!clientId || !redirectUri) return badRequest("invalid_request", "client_id and redirect_uri are required");
    const client = await deps.oauth.getClient(clientId);
    if (!client) return badRequest("invalid_client", "Unknown client_id");
    if (!client.redirectUris.includes(redirectUri) || !isAllowedRedirectUri(redirectUri, deps.getAllowedRedirectHosts?.())) {
      return badRequest("invalid_request", "redirect_uri not allowed");
    }
    if (!codeChallenge || codeChallengeMethod !== "S256") {
      return badRequest("invalid_request", "PKCE S256 code_challenge is required");
    }

    // Determine repo binding from resource (if present).
    let repoId = "";
    let readOnly = false;
    let resourceLabel = "";
    if (resource) {
      const binding = parseResourceBinding(resource, baseUrl);
      if (binding) {
        if (binding.repoId !== null) {
          const repo = await deps.repos.getById(binding.repoId);
          if (!repo || !repo.enabled) {
            return badRequest("invalid_target", "Unknown or disabled repo resource");
          }
          repoId = binding.repoId;
        }
        readOnly = binding.readOnly;
        resourceLabel = binding.resource;
      } else {
        // Resource present but not matching a repo route on this server.
        return badRequest("invalid_target", "Unsupported resource for this server");
      }
    }

    return html(
      renderAuthorizePage({
        clientId,
        redirectUri,
        state,
        scope,
        resource,
        codeChallenge,
        codeChallengeMethod,
        repoId,
        readOnly,
        resourceLabel,
      }),
    );
  };

  const authorizePost = async (req: Request): Promise<Response> => {
    const baseUrl = getBaseUrl(req, deps.getPublicBaseUrl());
    let form: URLSearchParams;
    try {
      form = await readForm(req, deps.maxBodyBytes);
    } catch (err) {
      if (err instanceof Error && err.message === "BODY_TOO_LARGE") return oauthError(413, "invalid_request", "Request body too large");
      return badRequest("invalid_request", "Invalid form body");
    }
    const clientId = form.get("client_id") ?? "";
    const redirectUri = form.get("redirect_uri") ?? "";
    const state = form.get("state") ?? "";
    const scope = form.get("scope") ?? "mcp";
    const resource = form.get("resource") ?? "";
    const codeChallenge = form.get("code_challenge") ?? "";
    const codeChallengeMethod = form.get("code_challenge_method") ?? "";
    const pin = form.get("auth_pin") ?? "";

    if (!clientId || !redirectUri || !codeChallenge) return badRequest("invalid_request");
    const client = await deps.oauth.getClient(clientId);
    if (!client) return badRequest("invalid_client", "Unknown client_id");
    if (!client.redirectUris.includes(redirectUri) || !isAllowedRedirectUri(redirectUri, deps.getAllowedRedirectHosts?.())) {
      return badRequest("invalid_request", "redirect_uri not allowed");
    }
    if (codeChallengeMethod !== "S256") return badRequest("invalid_request", "PKCE S256 required");

    let repoId: string | null = null;
    let readOnly = false;
    let boundResource: string | null = null;
    if (resource) {
      const binding = parseResourceBinding(resource, baseUrl);
      if (!binding) return badRequest("invalid_target", "Unsupported resource for this server");
      if (binding.repoId !== null) {
        const repo = await deps.repos.getById(binding.repoId);
        if (!repo || !repo.enabled) return badRequest("invalid_target", "Unknown or disabled repo resource");
      }
      repoId = binding.repoId;
      readOnly = binding.readOnly;
      boundResource = binding.resource;
    }

    const rlKey = getRateLimitKey(clientId);
    pruneFailures();
    const recent = getRecentFailures(rlKey);
    if (recent.length >= getMaxPinFailures()) {
      return html(
        renderAuthorizePage({
          clientId,
          redirectUri,
          state,
          scope,
          resource,
          codeChallenge,
          codeChallengeMethod,
          repoId: repoId ?? "",
          readOnly,
          resourceLabel: boundResource ?? "",
          errorMessage: "Too many invalid PIN attempts. Please wait a few minutes and try again.",
        }),
        429,
      );
    }

    const expectedPin = await deps.oauth.loadOrCreateAuthPin();
    const pinOk = secretEquals(pin, expectedPin) || deps.oauth.consumePairingCode(pin);
    if (!pinOk) {
      recent.push(Date.now());
      pinFailures.set(rlKey, recent);
      return html(
        renderAuthorizePage({
          clientId,
          redirectUri,
          state,
          scope,
          resource,
          codeChallenge,
          codeChallengeMethod,
          repoId: repoId ?? "",
          readOnly,
          resourceLabel: boundResource ?? "",
          errorMessage: "Invalid PIN or expired pairing code. Try again.",
        }),
        403,
      );
    }

    pinFailures.delete(rlKey);

    const rec = deps.oauth.createAuthCode({
      clientId,
      redirectUri,
      codeChallenge,
      scope,
      resource: boundResource,
      repoId,
      readOnly,
    });
    await deps.oauth.markClientAuthorized(clientId);

    const location = new URL(redirectUri);
    location.searchParams.set("code", rec.code);
    location.searchParams.set("iss", baseUrl);
    if (state) location.searchParams.set("state", state);
    return new Response(null, { status: 303, headers: { location: location.toString() } });
  };

  const register = async (req: Request): Promise<Response> => {
    let body: unknown;
    try {
      body = await readJson(req, deps.maxBodyBytes);
    } catch (err) {
      if (err instanceof Error && err.message === "BODY_TOO_LARGE") return badRequest("invalid_client_metadata", "Request body too large");
      return badRequest("invalid_client_metadata", "Invalid JSON body");
    }
    const obj = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const redirectUrisRaw = obj.redirect_uris;
    const redirectUris: string[] = Array.isArray(redirectUrisRaw)
      ? redirectUrisRaw.filter((x: unknown) => typeof x === "string")
      : typeof redirectUrisRaw === "string"
        ? [redirectUrisRaw]
        : [];
    if (redirectUris.length === 0) {
      return badRequest("invalid_redirect_uri", "redirect_uris is required");
    }
    const allowedHosts = deps.getAllowedRedirectHosts?.();
    if (redirectUris.some((uri) => !isAllowedRedirectUri(uri, allowedHosts))) {
      return badRequest(
        "invalid_redirect_uri",
        "redirect_uri host is not in allowedRedirectHosts (or loopback http://127.0.0.1 / http://localhost)",
      );
    }

    const rawClientName = typeof obj.client_name === "string" ? obj.client_name.trim().slice(0, 120) : "";
    const rawAuthMethod = obj.token_endpoint_auth_method;
    let authMethod: TokenEndpointAuthMethod = "client_secret_post";
    if (rawAuthMethod !== undefined) {
      if (
        rawAuthMethod !== "none" &&
        rawAuthMethod !== "client_secret_post" &&
        rawAuthMethod !== "client_secret_basic"
      ) {
        return badRequest("invalid_client_metadata", "Unsupported token_endpoint_auth_method");
      }
      authMethod = rawAuthMethod;
    }

    const created = await deps.oauth.createClient(redirectUris, {
      ...(rawClientName ? { clientName: rawClientName } : {}),
      tokenEndpointAuthMethod: authMethod,
    });
    const isPublic = created.tokenEndpointAuthMethod === "none";
    return json(
      {
        client_id: created.clientId,
        ...(isPublic ? {} : { client_secret: created.clientSecret, client_secret_expires_at: 0 }),
        client_id_issued_at: Math.floor(Date.now() / 1000),
        redirect_uris: created.redirectUris,
        ...(created.clientName ? { client_name: created.clientName } : {}),
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: created.tokenEndpointAuthMethod,
      },
      201,
    );
  };

  const token = async (req: Request): Promise<Response> => {
    let form: URLSearchParams;
    try {
      form = await readForm(req, deps.maxBodyBytes);
    } catch (err) {
      if (err instanceof Error && err.message === "BODY_TOO_LARGE") return oauthError(413, "invalid_request", "Request body too large");
      return badRequest("invalid_request", "Invalid form body");
    }
    const grantType = form.get("grant_type") ?? "";

    let clientId = form.get("client_id") ?? "";
    let clientSecret = form.get("client_secret") ?? "";
    const basic = getBasicAuth(req);
    if (!clientId && basic.clientId) clientId = basic.clientId;
    if (!clientSecret && basic.clientSecret) clientSecret = basic.clientSecret;

    if (grantType === "refresh_token") {
      const refreshToken = form.get("refresh_token") ?? "";
      if (!refreshToken) return oauthError(400, "invalid_request", "refresh_token is required");
      const rec = await deps.tokens.getRefreshToken(refreshToken);
      if (!rec) return oauthError(400, "invalid_grant");
      if (!rec.clientId) return oauthError(400, "invalid_grant");
      const client = await deps.oauth.getClient(rec.clientId);
      if (!client || (clientId && clientId !== rec.clientId)) {
        return oauthError(401, "invalid_client");
      }
      if (client.tokenEndpointAuthMethod !== "none" && !secretEquals(clientSecret, client.secret)) {
        return oauthError(401, "invalid_client");
      }
      const issued = await deps.tokens.refreshAccessToken(refreshToken, {
        clientId: rec.clientId,
        repoId: rec.repoId,
        readOnly: rec.readOnly,
        resource: rec.resource,
        scope: "mcp",
      });
      if (!issued) return oauthError(400, "invalid_grant");
      return json({
        access_token: issued.accessToken,
        token_type: "Bearer",
        expires_in: issued.expiresInSeconds,
        refresh_token: issued.refreshToken,
        scope: issued.scope,
        ...(issued.resource ? { resource: issued.resource } : {}),
      });
    }

    if (grantType !== "authorization_code") {
      return oauthError(400, "unsupported_grant_type");
    }

    const code = form.get("code") ?? "";
    const redirectUri = form.get("redirect_uri") ?? "";
    const codeVerifier = form.get("code_verifier") ?? "";
    if (!code || !redirectUri || !codeVerifier || !clientId) {
      return oauthError(400, "invalid_request");
    }

    const rec = deps.oauth.consumeAuthCode(code);
    if (!rec) return oauthError(400, "invalid_grant");
    if (rec.redirectUri !== redirectUri) return oauthError(400, "invalid_grant", "redirect_uri mismatch");
    if (rec.clientId !== clientId) return oauthError(400, "invalid_grant");
    const client = await deps.oauth.getClient(clientId);
    if (!client) return oauthError(401, "invalid_client");
    if (client.tokenEndpointAuthMethod !== "none" && !secretEquals(clientSecret, client.secret)) {
      return oauthError(401, "invalid_client");
    }
    if (!pkceS256Matches(codeVerifier, rec.codeChallenge)) {
      return oauthError(400, "invalid_grant", "PKCE verification failed");
    }

    const issued = await deps.tokens.issueToken({
      clientId: rec.clientId,
      repoId: rec.repoId,
      readOnly: rec.readOnly,
      resource: rec.resource,
      scope: rec.scope || "mcp",
    });

    return json({
      access_token: issued.accessToken,
      token_type: "Bearer",
      expires_in: issued.expiresInSeconds,
      refresh_token: issued.refreshToken,
      scope: issued.scope,
      ...(issued.resource ? { resource: issued.resource } : {}),
    });
  };

  const protectedResource = async (req: Request): Promise<Response> => {
    const baseUrl = getBaseUrl(req, deps.getPublicBaseUrl());
    const repoId = getRepoIdFromPath(req);
    const url = new URL(req.url);
    const readOnly = url.pathname.endsWith("/ro");
    if (repoId) {
      const repo = await deps.repos.getById(repoId);
      if (!repo || !repo.enabled) {
        return json({ error: "not_found" }, 404);
      }
      return json(protectedResourceMetadata(baseUrl, repoId, readOnly));
    }
    return json(protectedResourceMetadata(baseUrl, null, readOnly));
  };

  return {
    "/.well-known/oauth-authorization-server": {
      GET: async (req: Request) => json(metadata(getBaseUrl(req, deps.getPublicBaseUrl()))),
    },
    "/.well-known/openid-configuration": {
      GET: async (req: Request) => json(metadata(getBaseUrl(req, deps.getPublicBaseUrl()))),
    },
    "/.well-known/oauth-protected-resource": {
      GET: protectedResource,
    },
    "/.well-known/oauth-protected-resource/mcp": {
      GET: protectedResource,
    },
    "/.well-known/oauth-protected-resource/mcp/ro": {
      GET: protectedResource,
    },
    "/.well-known/oauth-protected-resource/mcp/:repoId": {
      GET: protectedResource,
    },
    "/.well-known/oauth-protected-resource/mcp/:repoId/ro": {
      GET: protectedResource,
    },
    "/oauth/register": {
      POST: register,
    },
    "/oauth/authorize": {
      GET: authorizeGet,
      POST: authorizePost,
    },
    "/token": {
      POST: token,
    },
    "/oauth/token": {
      POST: token,
    },
  };
}
