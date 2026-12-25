import crypto from 'node:crypto';
import type { Express, Request, Response as ExpressResponse } from 'express';
import type {
  GitHubAppInstallationStatus,
  GitHubAuthStatus,
  GitHubAuthUser,
  GitHubInstallationSummary,
  GitHubSessionState,
  GitHubSessionTransport,
} from '../src/types';
import { ReviewStoreError, type ReviewStore, type StoredGitHubSessionRecord } from './reviewStore';

export const GITHUB_AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
export const GITHUB_ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token';
export const GITHUB_USER_API_URL = 'https://api.github.com/user';
export const GITHUB_USER_INSTALLATIONS_API_URL = 'https://api.github.com/user/installations?per_page=100';
export const GITHUB_INSTALLATIONS_SETTINGS_URL = 'https://github.com/settings/installations';
const GITHUB_AUTH_TIMEOUT_MS = 8_000;

export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const AUTH_HANDOFF_TTL_MS = 60 * 1000; // 60 seconds
export const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours

export const SESSION_COOKIE_NAME = 'prism_gh_session';
export const COOKIE_PROBE_NAME = 'prism_gh_cookie_probe';
export const FALLBACK_SESSION_HEADER = 'x-prism-github-session';

const DEFAULT_RUNTIME_ORIGINS = [
  'https://ais-dev-antfiqu6rutekbvyw3z2b7-597128614665.asia-east1.run.app',
  'https://ais-pre-antfiqu6rutekbvyw3z2b7-597128614665.asia-east1.run.app',
  'http://localhost:3000',
];

const EPHEMERAL_PROBE_KEY = crypto.randomBytes(32);

export class GitHubAuthError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'GitHubAuthError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface GitHubAuthRuntimeConfig {
  clientId: string;
  clientSecret: string;
  tokenSecret: string;
  sessionSecret: string;
  missingConfigKeys: string[];
  secretSeparationValid: boolean;
  configured: boolean;
  allowedOrigins: string[];
}

function normalizeOrigin(raw: string | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function getAllowedOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  const set = new Set<string>();
  const appOrigin = normalizeOrigin(env.APP_URL);
  const sharedOrigin = normalizeOrigin(env.SHARED_APP_URL);
  if (appOrigin) set.add(appOrigin);
  if (sharedOrigin) set.add(sharedOrigin);
  if (typeof env.PRISM_ALLOWED_ORIGINS === 'string' && env.PRISM_ALLOWED_ORIGINS.trim()) {
    for (const raw of env.PRISM_ALLOWED_ORIGINS.split(',')) {
      const normalized = normalizeOrigin(raw);
      if (normalized) set.add(normalized);
    }
  }
  for (const fallback of DEFAULT_RUNTIME_ORIGINS) {
    const normalized = normalizeOrigin(fallback);
    if (normalized) set.add(normalized);
  }
  return [...set];
}

export function getGitHubAuthConfig(
  env: NodeJS.ProcessEnv = process.env
): GitHubAuthRuntimeConfig {
  const clientId = (env.GITHUB_CLIENT_ID || '').trim();
  const clientSecret = (env.GITHUB_CLIENT_SECRET || '').trim();
  const tokenSecret = (env.GITHUB_TOKEN_SECRET || '').trim();
  const sessionSecret = (env.SESSION_SECRET || '').trim();

  const missingConfigKeys: string[] = [];
  if (!clientId) missingConfigKeys.push('GITHUB_CLIENT_ID');
  if (!clientSecret) missingConfigKeys.push('GITHUB_CLIENT_SECRET');
  if (!tokenSecret) missingConfigKeys.push('GITHUB_TOKEN_SECRET');
  if (!sessionSecret) missingConfigKeys.push('SESSION_SECRET');

  const secretSeparationValid =
    !tokenSecret || !sessionSecret || tokenSecret !== sessionSecret;

  const configured = missingConfigKeys.length === 0 && secretSeparationValid;

  return {
    clientId,
    clientSecret,
    tokenSecret,
    sessionSecret,
    missingConfigKeys,
    secretSeparationValid,
    configured,
    allowedOrigins: getAllowedOrigins(env),
  };
}

function deriveAes256Key(tokenSecret: string): Buffer {
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(tokenSecret, 'utf8'),
      Buffer.from('prism-github-token-salt-v1', 'utf8'),
      Buffer.from('aes-256-gcm-token-encryption', 'utf8'),
      32
    )
  );
}

function deriveSessionHmacKey(sessionSecret: string): Buffer {
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(sessionSecret, 'utf8'),
      Buffer.from('prism-session-hmac-salt-v1', 'utf8'),
      Buffer.from('hmac-sha256-session-signing', 'utf8'),
      32
    )
  );
}

export function encryptGitHubToken(
  plaintext: string,
  tokenSecret: string,
  sessionSecret?: string
): string {
  if (!tokenSecret.trim()) {
    throw new GitHubAuthError(
      503,
      'GITHUB_TOKEN_SECRET_MISSING',
      'GITHUB_TOKEN_SECRET is required for AES-256-GCM token encryption.'
    );
  }
  if (sessionSecret && tokenSecret === sessionSecret) {
    throw new GitHubAuthError(
      500,
      'GITHUB_SECRET_REUSE_FORBIDDEN',
      'GITHUB_TOKEN_SECRET must be strictly distinct from SESSION_SECRET.'
    );
  }

  const key = deriveAes256Key(tokenSecret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1:${iv.toString('base64url')}:${authTag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

export function decryptGitHubToken(
  encoded: string,
  tokenSecret: string,
  sessionSecret?: string
): string {
  if (!tokenSecret.trim()) {
    throw new GitHubAuthError(
      503,
      'GITHUB_TOKEN_SECRET_MISSING',
      'GITHUB_TOKEN_SECRET is required for token decryption.'
    );
  }
  if (sessionSecret && tokenSecret === sessionSecret) {
    throw new GitHubAuthError(
      500,
      'GITHUB_SECRET_REUSE_FORBIDDEN',
      'GITHUB_TOKEN_SECRET must be strictly distinct from SESSION_SECRET.'
    );
  }

  const parts = encoded.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new GitHubAuthError(500, 'TOKEN_DECRYPT_FAILED', 'Invalid encrypted token envelope.');
  }

  try {
    const iv = Buffer.from(parts[1], 'base64url');
    const authTag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    const key = deriveAes256Key(tokenSecret);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    throw new GitHubAuthError(
      401,
      'GITHUB_TOKEN_UNREADABLE',
      'Stored GitHub session could not be decrypted. Please reconnect GitHub.'
    );
  }
}

export function signSessionId(sessionId: string, sessionSecret: string): string {
  const key = deriveSessionHmacKey(sessionSecret);
  const sig = crypto.createHmac('sha256', key).update(sessionId).digest('base64url');
  return `${sessionId}.${sig}`;
}

export function verifySignedSessionToken(
  rawToken: string | undefined,
  sessionSecret: string
): string | null {
  if (!rawToken || !sessionSecret) return null;
  const dotIdx = rawToken.indexOf('.');
  if (dotIdx <= 0 || dotIdx === rawToken.length - 1) return null;

  const sessionId = rawToken.slice(0, dotIdx);
  const sig = rawToken.slice(dotIdx + 1);
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(sessionId)) return null;

  const expectedSig = crypto
    .createHmac('sha256', deriveSessionHmacKey(sessionSecret))
    .update(sessionId)
    .digest('base64url');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length) return null;
  return crypto.timingSafeEqual(sigBuf, expectedBuf) ? sessionId : null;
}

export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return result;

  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

export function serializeSecureCookie(
  name: string,
  value: string,
  maxAgeSeconds: number
): string {
  return [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    'HttpOnly',
    'Secure',
    'SameSite=None',
    'Partitioned',
  ].join('; ');
}

export function createCookieProbeToken(): string {
  const nonce = crypto.randomBytes(16).toString('base64url');
  const sig = crypto
    .createHmac('sha256', EPHEMERAL_PROBE_KEY)
    .update(nonce)
    .digest('base64url');
  return `${nonce}.${sig}`;
}

export function verifyCookieProbeToken(raw: string | undefined): boolean {
  if (!raw) return false;
  const dot = raw.indexOf('.');
  if (dot <= 0) return false;
  const nonce = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expected = crypto
    .createHmac('sha256', EPHEMERAL_PROBE_KEY)
    .update(nonce)
    .digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function resolveValidatedOrigin(
  requestedOrigin: string | undefined,
  allowedOrigins: readonly string[]
): string {
  const normalized = normalizeOrigin(requestedOrigin);
  if (normalized && allowedOrigins.includes(normalized)) {
    return normalized;
  }
  throw new GitHubAuthError(
    400,
    'INVALID_OAUTH_ORIGIN',
    'Origin is not in PRism explicit OAuth allowlist.'
  );
}

export function buildGitHubCallbackUrl(origin: string): string {
  return `${origin}/api/v1/github/auth/callback`;
}

export function assertReadyGitHubConfig(
  config: GitHubAuthRuntimeConfig
): void {
  if (!config.secretSeparationValid) {
    throw new GitHubAuthError(
      500,
      'GITHUB_SECRET_REUSE_FORBIDDEN',
      'GITHUB_TOKEN_SECRET must be strictly separate from SESSION_SECRET.'
    );
  }
  if (config.missingConfigKeys.length > 0) {
    throw new GitHubAuthError(
      503,
      'GITHUB_OAUTH_NOT_CONFIGURED',
      `GitHub App OAuth is not configured on the server. Missing environment variable(s): ${config.missingConfigKeys.join(', ')}.`
    );
  }
}

export async function startGitHubOAuthFlow(
  store: ReviewStore,
  requestedOrigin: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): Promise<{
  authorizeUrl: string;
  redirectUri: string;
  openerOrigin: string;
  expiresAtMs: number;
  flowId: string;
}> {
  const config = getGitHubAuthConfig(env);
  assertReadyGitHubConfig(config);

  const openerOrigin = resolveValidatedOrigin(
    requestedOrigin || env.APP_URL,
    config.allowedOrigins
  );
  const redirectUri = buildGitHubCallbackUrl(openerOrigin);
  const state = crypto.randomBytes(32).toString('base64url');
  const flowId = crypto.randomBytes(32).toString('base64url');
  const createdAtMs = Date.now();
  const expiresAtMs = createdAtMs + OAUTH_STATE_TTL_MS;

  await store.createOAuthState({
    state,
    redirectUri,
    openerOrigin,
    flowId,
    createdAtMs,
    expiresAtMs,
  });

  // Intentionally omit `scope` so GitHub App user authorization strictly inherits the
  // GitHub App's configured read-only Contents & Metadata permissions with no write scopes.
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: redirectUri,
    state,
  });

  return {
    authorizeUrl: `${GITHUB_AUTHORIZE_URL}?${params.toString()}`,
    redirectUri,
    openerOrigin,
    expiresAtMs,
    flowId,
  };
}

interface GitHubTokenExchangeResponse {
  access_token?: string;
  token_type?: string;
  scope?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

interface GitHubApiUserResponse {
  id: number;
  login: string;
  name?: string | null;
  avatar_url?: string | null;
}

export async function handleGitHubOAuthCallback(
  store: ReviewStore,
  query: {
    code?: string;
    state?: string;
    error?: string;
    error_description?: string;
  },
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<{
  ok: true;
  sessionId: string;
  signedSessionCookie: string;
  handoffCode: string;
  openerOrigin: string;
  login: string;
} | {
  ok: false;
  code: string;
  message: string;
  openerOrigin: string | null;
}> {
  const config = getGitHubAuthConfig(env);
  if (!config.configured) {
    return {
      ok: false,
      code: 'GITHUB_OAUTH_NOT_CONFIGURED',
      message: 'GitHub App OAuth is not configured on the server.',
      openerOrigin: null,
    };
  }

  const stateParam = typeof query.state === 'string' ? query.state.trim() : '';
  const stateRecord = await store.consumeOAuthState(stateParam);
  if (!stateRecord) {
    return {
      ok: false,
      code: 'INVALID_OR_EXPIRED_STATE',
      message: 'OAuth state is invalid, expired (10m limit), or has already been used.',
      openerOrigin: null,
    };
  }

  // Validate exact redirect URI & opener origin against explicit allowlist
  if (!config.allowedOrigins.includes(stateRecord.openerOrigin)) {
    return {
      ok: false,
      code: 'INVALID_OAUTH_ORIGIN',
      message: 'Stored OAuth origin is not allowlisted.',
      openerOrigin: null,
    };
  }

  const recordFlowFailure = async (code: string, message: string) => {
    if (stateRecord.flowId) {
      await store.saveAuthFlowResult({
        flowId: stateRecord.flowId,
        status: 'error',
        sessionId: null,
        errorCode: code,
        errorMessage: message,
        openerOrigin: stateRecord.openerOrigin,
        expiresAtMs: Date.now() + AUTH_HANDOFF_TTL_MS,
      });
    }
    return {
      ok: false as const,
      code,
      message,
      openerOrigin: stateRecord.openerOrigin,
    };
  };

  const expectedRedirectUri = buildGitHubCallbackUrl(stateRecord.openerOrigin);
  if (stateRecord.redirectUri !== expectedRedirectUri) {
    return recordFlowFailure('INVALID_REDIRECT_URI', 'OAuth redirect URI mismatch detected.');
  }

  if (query.error) {
    const deniedMsg =
      typeof query.error_description === 'string' && query.error_description.trim()
        ? query.error_description.trim().slice(0, 240)
        : `GitHub authorization returned '${String(query.error).slice(0, 80)}'.`;
    return recordFlowFailure('GITHUB_OAUTH_DENIED', deniedMsg);
  }

  const code = typeof query.code === 'string' ? query.code.trim() : '';
  if (!code) {
    return recordFlowFailure(
      'MISSING_OAUTH_CODE',
      'GitHub callback did not include an authorization code.'
    );
  }

  const tokenRes = await fetchImpl(GITHUB_ACCESS_TOKEN_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'PRism-Code-Review',
    },
    body: JSON.stringify({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code,
      redirect_uri: stateRecord.redirectUri,
    }),
  });

  const tokenBody = (await tokenRes.json().catch(() => null)) as
    | GitHubTokenExchangeResponse
    | null;

  if (!tokenRes.ok || !tokenBody || tokenBody.error || !tokenBody.access_token) {
    return recordFlowFailure(
      'GITHUB_TOKEN_EXCHANGE_FAILED',
      tokenBody?.error_description ||
        tokenBody?.error ||
        `GitHub token exchange failed (HTTP ${tokenRes.status}).`
    );
  }

  const userRes = await fetchImpl(GITHUB_USER_API_URL, {
    method: 'GET',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${tokenBody.access_token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'PRism-Code-Review',
    },
  });

  if (!userRes.ok) {
    return recordFlowFailure(
      userRes.status === 401 ? 'GITHUB_TOKEN_INVALID' : 'GITHUB_USER_FETCH_FAILED',
      `Failed to verify authenticated GitHub user (HTTP ${userRes.status}).`
    );
  }

  const userBody = (await userRes.json().catch(() => null)) as GitHubApiUserResponse | null;
  if (!userBody || typeof userBody.id !== 'number' || !userBody.login) {
    return recordFlowFailure(
      'GITHUB_USER_INVALID',
      'GitHub returned an incomplete user profile.'
    );
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const sessionExpiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
  const tokenExpiresAt =
    typeof tokenBody.expires_in === 'number' && Number.isFinite(tokenBody.expires_in)
      ? new Date(now.getTime() + tokenBody.expires_in * 1000).toISOString()
      : null;

  const sessionId = crypto.randomBytes(24).toString('base64url');
  const accessTokenEnc = encryptGitHubToken(
    tokenBody.access_token,
    config.tokenSecret,
    config.sessionSecret
  );
  const refreshTokenEnc = tokenBody.refresh_token
    ? encryptGitHubToken(
        tokenBody.refresh_token,
        config.tokenSecret,
        config.sessionSecret
      )
    : null;

  const scopes =
    typeof tokenBody.scope === 'string' && tokenBody.scope.trim()
      ? tokenBody.scope
          .split(/[\s,]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

  const sessionRecord: StoredGitHubSessionRecord = {
    sessionId,
    githubUserId: userBody.id,
    login: userBody.login,
    displayName: userBody.name ?? null,
    avatarUrl: userBody.avatar_url ?? null,
    scopes,
    tokenType: tokenBody.token_type || 'bearer',
    accessTokenEnc,
    refreshTokenEnc,
    tokenExpiresAt,
    createdAt: nowIso,
    updatedAt: nowIso,
    expiresAt: sessionExpiresAt,
  };

  await store.upsertGitHubSession(sessionRecord);

  const handoffCode = crypto.randomBytes(24).toString('base64url');
  const handoffExpiresAtMs = Date.now() + AUTH_HANDOFF_TTL_MS;
  await store.createAuthHandoff({
    handoffCode,
    sessionId,
    openerOrigin: stateRecord.openerOrigin,
    expiresAtMs: handoffExpiresAtMs,
  });

  if (stateRecord.flowId) {
    await store.saveAuthFlowResult({
      flowId: stateRecord.flowId,
      status: 'success',
      sessionId,
      errorCode: null,
      errorMessage: null,
      openerOrigin: stateRecord.openerOrigin,
      expiresAtMs: handoffExpiresAtMs,
    });
  }

  return {
    ok: true,
    sessionId,
    signedSessionCookie: signSessionId(sessionId, config.sessionSecret),
    handoffCode,
    openerOrigin: stateRecord.openerOrigin,
    login: userBody.login,
  };
}

export interface ResolvedSessionResult {
  session: StoredGitHubSessionRecord | null;
  transport: GitHubSessionTransport;
  staleReason?: 'expired' | 'invalid';
  hadCookieToken: boolean;
  hadFallbackHeaderToken: boolean;
}

export async function resolveRequestSession(
  req: Request,
  store: ReviewStore,
  env: NodeJS.ProcessEnv = process.env
): Promise<ResolvedSessionResult> {
  const config = getGitHubAuthConfig(env);
  const cookies = parseCookieHeader(req.headers.cookie);
  const cookieToken = typeof cookies[SESSION_COOKIE_NAME] === 'string' ? cookies[SESSION_COOKIE_NAME].trim() : '';
  const rawHeaderToken =
    typeof req.header(FALLBACK_SESSION_HEADER) === 'string'
      ? req.header(FALLBACK_SESSION_HEADER)!.trim()
      : '';
  const hadCookieToken = cookieToken.length > 0;
  const hadFallbackHeaderToken = rawHeaderToken.length > 0;

  if (!config.sessionSecret || !config.secretSeparationValid) {
    return {
      session: null,
      transport: 'none',
      hadCookieToken,
      hadFallbackHeaderToken,
      ...(hadCookieToken || hadFallbackHeaderToken ? { staleReason: 'invalid' } : {}),
    };
  }

  let sawInvalidSignature = false;
  let sawExpiredOrMissingRecord = false;

  if (hadCookieToken) {
    const cookieSessionId = verifySignedSessionToken(cookieToken, config.sessionSecret);
    if (cookieSessionId) {
      const session = await store.getGitHubSession(cookieSessionId);
      if (session) {
        return { session, transport: 'http-only-cookie', hadCookieToken, hadFallbackHeaderToken };
      }
      sawExpiredOrMissingRecord = true;
    } else {
      sawInvalidSignature = true;
    }
  }

  if (hadFallbackHeaderToken) {
    const headerSessionId = verifySignedSessionToken(rawHeaderToken, config.sessionSecret);
    if (headerSessionId) {
      const session = await store.getGitHubSession(headerSessionId);
      if (session) {
        return { session, transport: 'bearer-fallback', hadCookieToken, hadFallbackHeaderToken };
      }
      sawExpiredOrMissingRecord = true;
    } else {
      sawInvalidSignature = true;
    }
  }

  return {
    session: null,
    transport: 'none',
    hadCookieToken,
    hadFallbackHeaderToken,
    ...(sawExpiredOrMissingRecord
      ? { staleReason: 'expired' as const }
      : sawInvalidSignature
      ? { staleReason: 'invalid' as const }
      : {}),
  };
}

export async function refreshSessionTokenIfPossible(
  store: ReviewStore,
  session: StoredGitHubSessionRecord,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<{ accessToken: string; session: StoredGitHubSessionRecord } | null> {
  if (!session.refreshTokenEnc) return null;
  const config = getGitHubAuthConfig(env);
  if (!config.configured) return null;

  let refreshToken: string;
  try {
    refreshToken = decryptGitHubToken(
      session.refreshTokenEnc,
      config.tokenSecret,
      config.sessionSecret
    );
  } catch {
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GITHUB_AUTH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(GITHUB_ACCESS_TOKEN_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'PRism-Code-Review',
      },
      body: JSON.stringify({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
      signal: controller.signal,
    });

    const body = (await res.json().catch(() => null)) as
      | {
          access_token?: string;
          refresh_token?: string;
          token_type?: string;
          expires_in?: number;
          error?: string;
        }
      | null;

    if (!res.ok || !body || body.error || !body.access_token) {
      return null;
    }

    const now = new Date();
    const tokenExpiresAt =
      typeof body.expires_in === 'number' && Number.isFinite(body.expires_in)
        ? new Date(now.getTime() + body.expires_in * 1000).toISOString()
        : session.tokenExpiresAt;

    const updatedSession: StoredGitHubSessionRecord = {
      ...session,
      tokenType: body.token_type || session.tokenType,
      accessTokenEnc: encryptGitHubToken(
        body.access_token,
        config.tokenSecret,
        config.sessionSecret
      ),
      refreshTokenEnc: body.refresh_token
        ? encryptGitHubToken(
            body.refresh_token,
            config.tokenSecret,
            config.sessionSecret
          )
        : session.refreshTokenEnc,
      tokenExpiresAt,
      updatedAt: now.toISOString(),
    };

    await store.upsertGitHubSession(updatedSession);
    return { accessToken: body.access_token, session: updatedSession };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function sanitizeGitHubExternalUrl(rawUrl: string | undefined | null, fallback = GITHUB_INSTALLATIONS_SETTINGS_URL): string {
  if (!rawUrl || typeof rawUrl !== 'string') return fallback;
  try {
    const parsed = new URL(rawUrl.trim());
    if (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'github.com' || parsed.hostname.endsWith('.github.com'))
    ) {
      return parsed.toString();
    }
    return fallback;
  } catch {
    return fallback;
  }
}

function formatPermissionModelLabel(prApproved: boolean | null): string {
  return prApproved
    ? 'GitHub App (Contents: Read-only, Metadata: Read-only, Pull requests: Read-only)'
    : 'GitHub App (Contents: Read-only, Metadata: Read-only)';
}

function buildDisconnectedAuthStatus(
  config: GitHubAuthRuntimeConfig,
  opts?: {
    sessionState?: GitHubSessionState;
    authErrorCode?: string;
    authErrorMessage?: string;
  }
): GitHubAuthStatus {
  return {
    configured: config.configured,
    missingConfigKeys: config.missingConfigKeys,
    secretSeparationValid: config.secretSeparationValid,
    authenticated: false,
    sessionState: opts?.sessionState ?? 'disconnected',
    installationStatus: 'unknown',
    prPermissionsApproved: null,
    installationSummary: null,
    authType: 'github-app',
    permissionModel: formatPermissionModelLabel(null),
    callbackPaths: ['/api/v1/github/auth/callback'],
    allowedOrigins: config.allowedOrigins,
    sessionTransport: 'none',
    user: null,
    scopes: [],
    tokenExpiresAt: null,
    ...(opts?.authErrorCode ? { authErrorCode: opts.authErrorCode } : {}),
    ...(opts?.authErrorMessage ? { authErrorMessage: opts.authErrorMessage } : {}),
  };
}

export async function buildGitHubAuthStatus(
  req: Request,
  store: ReviewStore,
  env: NodeJS.ProcessEnv = process.env
): Promise<GitHubAuthStatus> {
  const config = getGitHubAuthConfig(env);
  const { session, transport, staleReason } = await resolveRequestSession(req, store, env);

  if (!session) {
    if (staleReason === 'expired') {
      return buildDisconnectedAuthStatus(config, {
        sessionState: 'expired',
        authErrorCode: 'GITHUB_SESSION_EXPIRED',
        authErrorMessage: 'Your previous GitHub session expired. Click Reconnect GitHub to sign in again.',
      });
    }
    if (staleReason === 'invalid') {
      return buildDisconnectedAuthStatus(config, {
        sessionState: 'invalid',
        authErrorCode: 'GITHUB_SESSION_INVALID',
        authErrorMessage: 'Your previous GitHub session token is no longer valid. Click Reconnect GitHub to sign in again.',
      });
    }
    return buildDisconnectedAuthStatus(config);
  }

  // Verify the encrypted token can be decrypted with current server secret
  try {
    decryptGitHubToken(session.accessTokenEnc, config.tokenSecret, config.sessionSecret);
  } catch {
    await store.deleteGitHubSession(session.sessionId);
    return buildDisconnectedAuthStatus(config, {
      sessionState: 'invalid',
      authErrorCode: 'GITHUB_TOKEN_UNREADABLE',
      authErrorMessage: 'Stored GitHub credentials could not be decrypted. Please reconnect GitHub.',
    });
  }

  // If token already expired and cannot be refreshed, never report a false connected state
  if (
    session.tokenExpiresAt &&
    Date.parse(session.tokenExpiresAt) <= Date.now() &&
    !session.refreshTokenEnc
  ) {
    await store.deleteGitHubSession(session.sessionId);
    return buildDisconnectedAuthStatus(config, {
      sessionState: 'expired',
      authErrorCode: 'GITHUB_TOKEN_EXPIRED',
      authErrorMessage: 'Your GitHub App user token has expired. Please reconnect GitHub.',
    });
  }

  const user: GitHubAuthUser = {
    id: session.githubUserId,
    login: session.login,
    name: session.displayName,
    avatarUrl: session.avatarUrl,
  };

  return {
    configured: config.configured,
    missingConfigKeys: config.missingConfigKeys,
    secretSeparationValid: config.secretSeparationValid,
    authenticated: true,
    sessionState: 'connected',
    installationStatus: 'unknown',
    prPermissionsApproved: null,
    installationSummary: null,
    authType: 'github-app',
    permissionModel: formatPermissionModelLabel(null),
    callbackPaths: ['/api/v1/github/auth/callback'],
    allowedOrigins: config.allowedOrigins,
    sessionTransport: transport,
    user,
    scopes: session.scopes,
    tokenExpiresAt: session.tokenExpiresAt,
  };
}

interface RawGitHubInstallation {
  id?: number;
  app_slug?: string;
  account?: { login?: string } | null;
  permissions?: Record<string, string>;
  suspended_at?: string | null;
  html_url?: string;
}

interface RawGitHubInstallationsResponse {
  total_count?: number;
  installations?: RawGitHubInstallation[];
}

function evaluateInstallations(
  rawBody: RawGitHubInstallationsResponse | null,
  env: NodeJS.ProcessEnv
): {
  installationStatus: GitHubAppInstallationStatus;
  prPermissionsApproved: boolean | null;
  installationSummary: GitHubInstallationSummary | null;
  authErrorCode?: string;
  authErrorMessage?: string;
} {
  const configuredAppSlug = (env.GITHUB_APP_SLUG || '').trim() || null;
  const fallbackInstallUrl = configuredAppSlug
    ? sanitizeGitHubExternalUrl(`https://github.com/apps/${encodeURIComponent(configuredAppSlug)}/installations/new`)
    : GITHUB_INSTALLATIONS_SETTINGS_URL;

  const list = Array.isArray(rawBody?.installations) ? rawBody!.installations! : [];
  const totalCount =
    typeof rawBody?.total_count === 'number' && Number.isFinite(rawBody.total_count)
      ? rawBody.total_count
      : list.length;

  if (totalCount === 0 || list.length === 0) {
    return {
      installationStatus: 'not-installed',
      prPermissionsApproved: false,
      installationSummary: {
        installationCount: 0,
        accounts: [],
        appSlug: configuredAppSlug,
        manageUrl: fallbackInstallUrl,
        permissions: { contents: null, metadata: null, pullRequests: null },
        missingPermissions: ['Contents: Read-only', 'Metadata: Read-only', 'Pull requests: Read-only'],
      },
      authErrorCode: 'GITHUB_APP_NOT_INSTALLED',
      authErrorMessage:
        'Your GitHub account is authorized, but this GitHub App is not installed on any GitHub account or repository you have access to. Install the GitHub App on GitHub to grant repository access.',
    };
  }

  const active = list.filter((inst) => !inst.suspended_at);
  const detectedSlug =
    list.find((inst) => typeof inst.app_slug === 'string' && inst.app_slug.trim())?.app_slug?.trim() ||
    configuredAppSlug;
  const accounts = list
    .map((inst) => inst.account?.login)
    .filter((login): login is string => typeof login === 'string' && login.trim().length > 0);
  const manageUrl =
    active.length === 1 && active[0].html_url
      ? sanitizeGitHubExternalUrl(active[0].html_url)
      : GITHUB_INSTALLATIONS_SETTINGS_URL;

  if (active.length === 0) {
    return {
      installationStatus: 'suspended',
      prPermissionsApproved: false,
      installationSummary: {
        installationCount: totalCount,
        accounts,
        appSlug: detectedSlug,
        manageUrl: list[0]?.html_url
          ? sanitizeGitHubExternalUrl(list[0].html_url)
          : GITHUB_INSTALLATIONS_SETTINGS_URL,
        permissions: { contents: null, metadata: null, pullRequests: null },
        missingPermissions: ['Installation suspended on GitHub'],
      },
      authErrorCode: 'GITHUB_APP_SUSPENDED',
      authErrorMessage:
        'Your GitHub App installation is suspended on GitHub. Unsuspend or reinstall it in GitHub settings, then click Refresh Status.',
    };
  }

  let contentsPerm: string | null = null;
  let metadataPerm: string | null = null;
  let pullRequestsPerm: string | null = null;
  let hasExplicitPermissionsMap = false;

  for (const inst of active) {
    const perms = inst.permissions;
    if (perms && typeof perms === 'object') {
      hasExplicitPermissionsMap = true;
      if (perms.contents) contentsPerm = perms.contents;
      if (perms.metadata) metadataPerm = perms.metadata;
      if (perms.pull_requests) pullRequestsPerm = perms.pull_requests;
    }
  }

  const hasContents = !hasExplicitPermissionsMap || contentsPerm === 'read' || contentsPerm === 'write';
  const hasMetadata = !hasExplicitPermissionsMap || metadataPerm === 'read' || metadataPerm === 'write';
  const hasPullRequests =
    hasExplicitPermissionsMap && (pullRequestsPerm === 'read' || pullRequestsPerm === 'write');

  const missingPermissions: string[] = [];
  if (!hasContents) missingPermissions.push('Contents: Read-only');
  if (!hasMetadata) missingPermissions.push('Metadata: Read-only');
  if (hasExplicitPermissionsMap && !hasPullRequests) {
    missingPermissions.push('Pull requests: Read-only');
  }

  const summary: GitHubInstallationSummary = {
    installationCount: totalCount,
    accounts,
    appSlug: detectedSlug,
    manageUrl,
    permissions: {
      contents: contentsPerm,
      metadata: metadataPerm,
      pullRequests: pullRequestsPerm,
    },
    missingPermissions,
  };

  if (!hasContents || !hasMetadata) {
    return {
      installationStatus: 'permissions-required',
      prPermissionsApproved: hasPullRequests,
      installationSummary: summary,
      authErrorCode: 'GITHUB_PERMISSIONS_REQUIRED',
      authErrorMessage: `GitHub App installation is missing required permissions (${missingPermissions.join(', ')}). Approve the updated permissions in GitHub installation settings and refresh status.`,
    };
  }

  return {
    installationStatus: 'installed',
    prPermissionsApproved: hasExplicitPermissionsMap ? hasPullRequests : null,
    installationSummary: summary,
  };
}

export async function validateGitHubAuthStatus(
  req: Request,
  store: ReviewStore,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<{ status: GitHubAuthStatus; clearCookie: boolean }> {
  const config = getGitHubAuthConfig(env);
  const resolved = await resolveRequestSession(req, store, env);

  if (!resolved.session) {
    if (resolved.staleReason === 'expired') {
      return {
        status: buildDisconnectedAuthStatus(config, {
          sessionState: 'expired',
          authErrorCode: 'GITHUB_SESSION_EXPIRED',
          authErrorMessage: 'Your previous GitHub session expired. Click Reconnect GitHub to sign in again.',
        }),
        clearCookie: resolved.hadCookieToken,
      };
    }
    if (resolved.staleReason === 'invalid') {
      return {
        status: buildDisconnectedAuthStatus(config, {
          sessionState: 'invalid',
          authErrorCode: 'GITHUB_SESSION_INVALID',
          authErrorMessage: 'Your previous GitHub session token is no longer valid. Click Reconnect GitHub to sign in again.',
        }),
        clearCookie: resolved.hadCookieToken,
      };
    }
    return {
      status: buildDisconnectedAuthStatus(config),
      clearCookie: false,
    };
  }

  let activeSession = resolved.session;
  let activeToken: string;

  const isTokenNearExpiry =
    Boolean(activeSession.tokenExpiresAt) &&
    Date.parse(activeSession.tokenExpiresAt!) <= Date.now() + 30_000;

  if (isTokenNearExpiry) {
    const refreshed = await refreshSessionTokenIfPossible(store, activeSession, env, fetchImpl);
    if (refreshed) {
      activeToken = refreshed.accessToken;
      activeSession = refreshed.session;
    } else if (Date.parse(activeSession.tokenExpiresAt!) <= Date.now()) {
      await store.deleteGitHubSession(activeSession.sessionId);
      return {
        status: buildDisconnectedAuthStatus(config, {
          sessionState: 'expired',
          authErrorCode: 'GITHUB_TOKEN_EXPIRED',
          authErrorMessage: 'Your GitHub App user token has expired. Please reconnect GitHub.',
        }),
        clearCookie: resolved.hadCookieToken,
      };
    }
  }

  try {
    activeToken = decryptGitHubToken(
      activeSession.accessTokenEnc,
      config.tokenSecret,
      config.sessionSecret
    );
  } catch {
    await store.deleteGitHubSession(activeSession.sessionId);
    return {
      status: buildDisconnectedAuthStatus(config, {
        sessionState: 'invalid',
        authErrorCode: 'GITHUB_TOKEN_UNREADABLE',
        authErrorMessage: 'Stored GitHub credentials could not be decrypted. Please reconnect GitHub.',
      }),
      clearCookie: resolved.hadCookieToken,
    };
  }

  const fetchWithTimeout = async (url: string, bearer: string) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GITHUB_AUTH_TIMEOUT_MS);
    try {
      return await fetchImpl(url, {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${bearer}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'PRism-Code-Review',
        },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  let userRes: Response;
  try {
    userRes = await fetchWithTimeout(GITHUB_USER_API_URL, activeToken);
    if (userRes.status === 401) {
      const refreshed = await refreshSessionTokenIfPossible(store, activeSession, env, fetchImpl);
      if (refreshed) {
        activeToken = refreshed.accessToken;
        activeSession = refreshed.session;
        userRes = await fetchWithTimeout(GITHUB_USER_API_URL, activeToken);
      }
    }
  } catch {
    return {
      status: {
        ...(await buildGitHubAuthStatus(req, store, env)),
        authErrorCode: 'GITHUB_VERIFICATION_UNAVAILABLE',
        authErrorMessage: 'Could not reach GitHub right now to verify your installation status. Click Refresh Status to retry.',
      },
      clearCookie: false,
    };
  }

  if (userRes.status === 401) {
    await store.deleteGitHubSession(activeSession.sessionId);
    return {
      status: buildDisconnectedAuthStatus(config, {
        sessionState: 'expired',
        authErrorCode: 'GITHUB_TOKEN_REVOKED',
        authErrorMessage: 'Your GitHub authorization expired or was revoked on GitHub. Please reconnect GitHub.',
      }),
      clearCookie: resolved.hadCookieToken,
    };
  }

  if (!userRes.ok) {
    return {
      status: {
        ...(await buildGitHubAuthStatus(req, store, env)),
        authErrorCode: 'GITHUB_VERIFICATION_UNAVAILABLE',
        authErrorMessage: `GitHub returned HTTP ${userRes.status} while checking session status.`,
      },
      clearCookie: false,
    };
  }

  const userBody = (await userRes.json().catch(() => null)) as GitHubApiUserResponse | null;
  const user: GitHubAuthUser = {
    id: userBody?.id ?? activeSession.githubUserId,
    login: userBody?.login ?? activeSession.login,
    name: userBody?.name ?? activeSession.displayName,
    avatarUrl: userBody?.avatar_url ?? activeSession.avatarUrl,
  };

  let installationEval: ReturnType<typeof evaluateInstallations> = {
    installationStatus: 'unknown',
    prPermissionsApproved: null,
    installationSummary: null,
  };

  try {
    const instRes = await fetchWithTimeout(GITHUB_USER_INSTALLATIONS_API_URL, activeToken);
    if (instRes.ok) {
      const instBody = (await instRes.json().catch(() => null)) as RawGitHubInstallationsResponse | null;
      installationEval = evaluateInstallations(instBody, env);
    } else if (instRes.status === 403) {
      installationEval = {
        installationStatus: 'permissions-required',
        prPermissionsApproved: false,
        installationSummary: null,
        authErrorCode: 'GITHUB_PERMISSION_DENIED',
        authErrorMessage:
          'GitHub denied installation inspection (HTTP 403). Reconnect GitHub or verify GitHub App installation permissions.',
      };
    }
  } catch {
    // Non-fatal: keep authenticated user visible with installationStatus: 'unknown'
  }

  return {
    status: {
      configured: config.configured,
      missingConfigKeys: config.missingConfigKeys,
      secretSeparationValid: config.secretSeparationValid,
      authenticated: true,
      sessionState: 'connected',
      installationStatus: installationEval.installationStatus,
      prPermissionsApproved: installationEval.prPermissionsApproved,
      installationSummary: installationEval.installationSummary,
      authType: 'github-app',
      permissionModel: formatPermissionModelLabel(installationEval.prPermissionsApproved),
      callbackPaths: ['/api/v1/github/auth/callback'],
      allowedOrigins: config.allowedOrigins,
      sessionTransport: resolved.transport,
      user,
      scopes: activeSession.scopes,
      tokenExpiresAt: activeSession.tokenExpiresAt,
      ...(installationEval.authErrorCode ? { authErrorCode: installationEval.authErrorCode } : {}),
      ...(installationEval.authErrorMessage ? { authErrorMessage: installationEval.authErrorMessage } : {}),
    },
    clearCookie: false,
  };
}

export function registerGitHubAuthRoutes(
  app: Express,
  reviewStore: ReviewStore | null,
  deps?: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
  }
) {
  const getEnv = () => deps?.env ?? process.env;
  const getFetch = () => deps?.fetchImpl ?? fetch;

  const sendStoreErr = (res: ExpressResponse, err: unknown, fallbackMessage: string) => {
    if (err instanceof ReviewStoreError) {
      res.status(err.statusCode).json({
        code: err.code,
        message: err.message,
      });
      return;
    }
    res.status(500).json({
      code: 'DATABASE_ERROR',
      message: fallbackMessage,
    });
  };

  app.get('/api/v1/github/auth/status', async (req: Request, res: ExpressResponse) => {
    if (!reviewStore) {
      res.status(503).json({
        code: 'DATABASE_UNAVAILABLE',
        message: 'Persistent database storage is unavailable for GitHub sessions.',
      });
      return;
    }

    try {
      const { status, clearCookie } = await validateGitHubAuthStatus(
        req,
        reviewStore,
        getEnv(),
        getFetch()
      );
      if (clearCookie) {
        res.setHeader('Set-Cookie', serializeSecureCookie(SESSION_COOKIE_NAME, '', 0));
      }
      res.json(status);
    } catch (err) {
      sendStoreErr(res, err, 'Failed to verify GitHub authentication status.');
    }
  });

  app.post('/api/v1/github/auth/cookie-probe', (_req: Request, res: ExpressResponse) => {
    const probeToken = createCookieProbeToken();
    res.setHeader('Set-Cookie', serializeSecureCookie(COOKIE_PROBE_NAME, probeToken, 120));
    res.json({ ok: true });
  });

  app.get('/api/v1/github/auth/cookie-probe', (req: Request, res: ExpressResponse) => {
    const cookies = parseCookieHeader(req.headers.cookie);
    const cookieSupported = verifyCookieProbeToken(cookies[COOKIE_PROBE_NAME]);
    res.json({ cookieSupported });
  });

  app.get('/api/v1/github/auth/url', async (req: Request, res: ExpressResponse) => {
    if (!reviewStore) {
      res.status(503).json({
        code: 'DATABASE_UNAVAILABLE',
        message: 'Persistent review storage is unavailable for GitHub OAuth state.',
      });
      return;
    }

    try {
      const requestedOrigin =
        typeof req.query.origin === 'string'
          ? req.query.origin
          : typeof req.headers.origin === 'string'
          ? req.headers.origin
          : undefined;
      const flow = await startGitHubOAuthFlow(reviewStore, requestedOrigin, getEnv());
      res.json(flow);
    } catch (err) {
      if (err instanceof GitHubAuthError) {
        res.status(err.statusCode).json({
          code: err.code,
          message: err.message,
        });
        return;
      }
      sendStoreErr(res, err, 'Unable to initialize GitHub OAuth flow.');
    }
  });

  app.get(
    ['/api/v1/github/auth/callback', '/api/v1/github/auth/callback/'],
    async (req: Request, res: ExpressResponse) => {
      if (!reviewStore) {
        res
          .status(503)
          .type('html')
          .send(
            renderOAuthCallbackHtml({
              ok: false,
              openerOrigin: null,
              code: 'DATABASE_UNAVAILABLE',
             message: 'Persistent database storage is unavailable.',
            })
          );
        return;
      }

      try {
        const result = await handleGitHubOAuthCallback(
          reviewStore,
          {
            code: typeof req.query.code === 'string' ? req.query.code : undefined,
            state: typeof req.query.state === 'string' ? req.query.state : undefined,
            error: typeof req.query.error === 'string' ? req.query.error : undefined,
            error_description:
              typeof req.query.error_description === 'string'
                ? req.query.error_description
                : undefined,
          },
          getEnv(),
          getFetch()
        );

        if (!result.ok) {
          res
            .status(400)
            .type('html')
            .send(
              renderOAuthCallbackHtml({
                ok: false,
                openerOrigin: result.openerOrigin,
                code: result.code,
                message: result.message,
              })
            );
          return;
        }

        res.setHeader(
          'Set-Cookie',
          serializeSecureCookie(
            SESSION_COOKIE_NAME,
            result.signedSessionCookie,
            SESSION_TTL_MS / 1000
          )
        );
        res
          .status(200)
          .type('html')
          .send(
            renderOAuthCallbackHtml({
              ok: true,
              openerOrigin: result.openerOrigin,
              handoffCode: result.handoffCode,
              message: `Authenticated as @${result.login}. Completing PRism session handshake...`,
            })
          );
      } catch (err) {
        const message =
          err instanceof GitHubAuthError
            ? err.message
            : 'Unexpected error while completing GitHub authentication.';
        res
          .status(500)
          .type('html')
          .send(
            renderOAuthCallbackHtml({
              ok: false,
              openerOrigin: null,
              code: 'GITHUB_CALLBACK_ERROR',
              message,
            })
          );
      }
    }
  );

  app.post('/api/v1/github/auth/session', async (req: Request, res: ExpressResponse) => {
    if (!reviewStore) {
      res.status(503).json({
        code: 'DATABASE_UNAVAILABLE',
        message: 'Persistent review storage is unavailable.',
      });
      return;
    }

    const env = getEnv();
    const config = getGitHubAuthConfig(env);
    if (!config.configured) {
      res.status(503).json({
        code: 'GITHUB_OAUTH_NOT_CONFIGURED',
        message: 'GitHub OAuth is not configured.',
      });
      return;
    }

    try {
      const originHeader =
        typeof req.headers.origin === 'string'
          ? req.headers.origin
          : typeof req.body?.origin === 'string'
          ? req.body.origin
          : undefined;
      const expectedOrigin = resolveValidatedOrigin(originHeader, getAllowedOrigins(env));
      const handoffCode =
        req.body && typeof req.body.handoffCode === 'string' ? req.body.handoffCode.trim() : '';
      const flowId =
        req.body && typeof req.body.flowId === 'string' ? req.body.flowId.trim() : '';
      const cookieSupported = Boolean(req.body && req.body.cookieSupported === true);

      let resolvedSessionId: string | null = null;
      if (handoffCode) {
        const consumed = await reviewStore.consumeAuthHandoff(handoffCode, expectedOrigin);
        if (!consumed) {
          res.status(401).json({
            code: 'INVALID_OR_EXPIRED_HANDOFF',
            message: 'GitHub session handoff token is invalid, expired, or already used.',
          });
          return;
        }
        resolvedSessionId = consumed.sessionId;
      } else if (flowId) {
        const flowResult = await reviewStore.consumeAuthFlowResult(flowId, expectedOrigin);
        if (!flowResult) {
          res.status(404).json({
            code: 'FLOW_NOT_COMPLETED',
            message: 'GitHub authorization window closed before handshake completed.',
          });
          return;
        }
        if (flowResult.status === 'error' || !flowResult.sessionId) {
          res.status(400).json({
            code: flowResult.errorCode || 'GITHUB_OAUTH_FAILED',
            message: flowResult.errorMessage || 'GitHub authorization failed.',
          });
          return;
        }
        resolvedSessionId = flowResult.sessionId;
      } else {
        res.status(400).json({
          code: 'MISSING_HANDOFF_TOKEN',
          message: 'A handoffCode or flowId is required to finalize the GitHub session.',
        });
        return;
      }

      const signedToken = signSessionId(resolvedSessionId, config.sessionSecret);
      res.setHeader(
        'Set-Cookie',
        serializeSecureCookie(SESSION_COOKIE_NAME, signedToken, SESSION_TTL_MS / 1000)
      );

      if (cookieSupported) {
        res.json({
          authenticated: true,
          sessionTransport: 'http-only-cookie',
        });
        return;
      }

      // Secure documented fallback when iframe third-party cookie restrictions block HttpOnly cookies:
      // Issues an opaque HMAC-signed PRism session token held strictly in memory (never a GitHub token).
      res.json({
        authenticated: true,
        sessionTransport: 'bearer-fallback',
        fallbackSessionToken: signedToken,
      });
    } catch (err) {
      if (err instanceof GitHubAuthError) {
        res.status(err.statusCode).json({
          code: err.code,
          message: err.message,
        });
        return;
      }
      sendStoreErr(res, err, 'Failed to finalize GitHub session.');
    }
  });

  app.post('/api/v1/github/auth/logout', async (req: Request, res: ExpressResponse) => {
    if (reviewStore) {
      const { session } = await resolveRequestSession(req, reviewStore, getEnv());
      if (session) {
        await reviewStore.deleteGitHubSession(session.sessionId);
      }
    }
    res.setHeader('Set-Cookie', serializeSecureCookie(SESSION_COOKIE_NAME, '', 0));
    res.json({ ok: true });
  });
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderOAuthCallbackHtml(payload: {
  ok: boolean;
  openerOrigin: string | null;
  handoffCode?: string;
  code?: string;
  message: string;
}): string {
  const safeMessageHtml = escapeHtml(payload.message);

  // Never use wildcard '*' in postMessage; only post if openerOrigin was explicitly allowlisted.
  if (!payload.openerOrigin) {
    return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>PRism GitHub Authentication</title></head>
  <body style="background:#0B0F19;color:#E2E8F0;font-family:system-ui,sans-serif;padding:24px;">
    <h1 style="font-size:16px;margin:0 0 8px;">PRism GitHub Authentication</h1>
    <p style="font-size:13px;color:#FCA5A5;">${safeMessageHtml}</p>
    <p style="font-size:12px;color:#94A3B8;">You can close this window and retry from PRism.</p>
  </body>
</html>`;
  }

  const messagePayload = payload.ok
    ? {
        type: 'PRISM_GITHUB_OAUTH_SUCCESS',
        handoffCode: payload.handoffCode,
      }
    : {
        type: 'PRISM_GITHUB_OAUTH_ERROR',
        code: payload.code || 'OAUTH_ERROR',
        message: payload.message,
      };

  const serializedPayload = JSON.stringify(messagePayload).replace(/</g, '\\u003c');
  const serializedTargetOrigin = JSON.stringify(payload.openerOrigin).replace(/</g, '\\u003c');

  return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>PRism GitHub Authentication</title></head>
  <body style="background:#0B0F19;color:#E2E8F0;font-family:system-ui,sans-serif;padding:24px;">
    <h1 style="font-size:16px;margin:0 0 8px;">PRism GitHub Authentication</h1>
    <p style="font-size:13px;color:${payload.ok ? '#38BDF8' : '#FCA5A5'};">${safeMessageHtml}</p>
    <p style="font-size:12px;color:#94A3B8;">Returning to PRism... You may close this window if it does not close automatically.</p>
    <script>
      (function () {
        var payload = ${serializedPayload};
        var targetOrigin = ${serializedTargetOrigin};
        var closed = false;

        function finishClose() {
          if (closed) return;
          closed = true;
          try { window.close(); } catch (e) {}
        }

        window.addEventListener('message', function (event) {
          if (event.origin !== targetOrigin) return;
          if (event.data && event.data.type === 'PRISM_GITHUB_OAUTH_ACK') {
            finishClose();
          }
        });

        try {
          if (window.opener && !window.opener.closed) {
            window.opener.postMessage(payload, targetOrigin);
            // Wait briefly for opener ACK so cross-process postMessage IPC is never aborted
            // by an immediate synchronous window.close().
            setTimeout(finishClose, 1200);
          }
        } catch (err) {
          // Leave diagnostic visible in popup if cross-origin opener closed
        }
      })();
    </script>
  </body>
</html>`;
}
