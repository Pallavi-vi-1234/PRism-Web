import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express, { type Request } from 'express';
import {
  buildGitHubAuthStatus,
  COOKIE_PROBE_NAME,
  createCookieProbeToken,
  decryptGitHubToken,
  encryptGitHubToken,
  FALLBACK_SESSION_HEADER,
  getGitHubAuthConfig,
  GitHubAuthError,
  handleGitHubOAuthCallback,
  parseCookieHeader,
  registerGitHubAuthRoutes,
  renderOAuthCallbackHtml,
  resolveRequestSession,
  serializeSecureCookie,
  SESSION_COOKIE_NAME,
  signSessionId,
  startGitHubOAuthFlow,
  validateGitHubAuthStatus,
  verifyCookieProbeToken,
  verifySignedSessionToken,
} from './githubAuth.ts';
import { ReviewStore, type StoredGitHubSessionRecord } from './reviewStore.ts';

function createTempStore(): { dir: string; store: ReviewStore } {
  const dir = mkdtempSync(join(tmpdir(), 'prism-gh-auth-test-'));
  return { dir, store: new ReviewStore(join(dir, 'reviews.db')) };
}

function makeTestEnv(overrides: Partial<NodeJS.ProcessEnv> = {}): NodeJS.ProcessEnv {
  return {
    APP_URL: 'https://ais-dev-antfiqu6rutekbvyw3z2b7-597128614665.asia-east1.run.app',
    SHARED_APP_URL: 'https://ais-pre-antfiqu6rutekbvyw3z2b7-597128614665.asia-east1.run.app',
    GITHUB_CLIENT_ID: 'Iv1.testclientid123',
    GITHUB_CLIENT_SECRET: 'test-client-secret-value',
    GITHUB_TOKEN_SECRET: 'dedicated-token-encryption-secret-32chars-min',
    SESSION_SECRET: 'separate-hmac-session-signing-secret-32chars',
    ...overrides,
  };
}

function makeMockRequest(headers: Record<string, string | undefined>): Request {
  const normalized: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(headers)) {
    normalized[k.toLowerCase()] = v;
  }
  return {
    headers: normalized,
    header(name: string) {
      return normalized[name.toLowerCase()];
    },
  } as unknown as Request;
}

async function insertStoredSession(
  store: ReviewStore,
  env: NodeJS.ProcessEnv,
  overrides: Partial<StoredGitHubSessionRecord> & {
    accessToken?: string;
    refreshToken?: string | null;
  } = {}
): Promise<{ session: StoredGitHubSessionRecord; signedToken: string }> {
  const now = new Date();
  const sessionId = overrides.sessionId ?? crypto.randomBytes(24).toString('base64url');
  const accessToken = overrides.accessToken ?? 'ghu_validGitHubAppToken_12345';
  const session: StoredGitHubSessionRecord = {
    sessionId,
    githubUserId: overrides.githubUserId ?? 4242,
    login: overrides.login ?? 'pallavi-reviewer',
    displayName: overrides.displayName ?? 'Pallavi',
    avatarUrl: overrides.avatarUrl ?? 'https://avatars.githubusercontent.com/u/4242',
    scopes: overrides.scopes ?? [],
    tokenType: overrides.tokenType ?? 'bearer',
    accessTokenEnc:
      overrides.accessTokenEnc ??
      encryptGitHubToken(accessToken, env.GITHUB_TOKEN_SECRET!, env.SESSION_SECRET!),
    refreshTokenEnc:
      overrides.refreshTokenEnc !== undefined
        ? overrides.refreshTokenEnc
        : overrides.refreshToken
        ? encryptGitHubToken(overrides.refreshToken, env.GITHUB_TOKEN_SECRET!, env.SESSION_SECRET!)
        : null,
    tokenExpiresAt: overrides.tokenExpiresAt !== undefined ? overrides.tokenExpiresAt : null,
    createdAt: overrides.createdAt ?? now.toISOString(),
    updatedAt: overrides.updatedAt ?? now.toISOString(),
    expiresAt: overrides.expiresAt ?? new Date(now.getTime() + 3600_000).toISOString(),
  };
  await store.upsertGitHubSession(session);
  return {
    session,
    signedToken: signSessionId(sessionId, env.SESSION_SECRET!),
  };
}

test('AES-256-GCM encryption roundtrips, detects tampering, and forbids secret reuse', () => {
  const tokenSecret = 'alpha-token-secret-32bytes-strong';
  const sessionSecret = 'beta-session-secret-32bytes-strong';
  const plaintext = 'ghu_exampleReadOnlyGitHubAppToken987654';

  const encrypted = encryptGitHubToken(plaintext, tokenSecret, sessionSecret);
  assert.ok(encrypted.startsWith('v1:'));
  assert.ok(!encrypted.includes(plaintext));
  assert.equal(decryptGitHubToken(encrypted, tokenSecret, sessionSecret), plaintext);

  // Tamper with auth tag or ciphertext
  const parts = encrypted.split(':');
  parts[3] = parts[3].slice(0, -2) + (parts[3].endsWith('AA') ? 'BB' : 'AA');
  assert.throws(
    () => decryptGitHubToken(parts.join(':'), tokenSecret, sessionSecret),
    (err: unknown) => err instanceof GitHubAuthError && err.code === 'GITHUB_TOKEN_UNREADABLE'
  );

  // Forbid reusing SESSION_SECRET as GITHUB_TOKEN_SECRET
  assert.throws(
    () => encryptGitHubToken(plaintext, sessionSecret, sessionSecret),
    (err: unknown) => err instanceof GitHubAuthError && err.code === 'GITHUB_SECRET_REUSE_FORBIDDEN'
  );

  const badCfg = getGitHubAuthConfig(
    makeTestEnv({
      GITHUB_TOKEN_SECRET: 'identical-secret',
      SESSION_SECRET: 'identical-secret',
    })
  );
  assert.equal(badCfg.secretSeparationValid, false);
  assert.equal(badCfg.configured, false);
});

test('HMAC session signing uses timing-safe comparison and rejects forged tokens', () => {
  const sessionSecret = 'separate-hmac-session-signing-secret-32chars';
  const sessionId = crypto.randomBytes(24).toString('base64url');
  const signed = signSessionId(sessionId, sessionSecret);

  assert.equal(verifySignedSessionToken(signed, sessionSecret), sessionId);
  assert.equal(verifySignedSessionToken(`${sessionId}.tamperedsig`, sessionSecret), null);
  assert.equal(verifySignedSessionToken(signed, 'wrong-secret'), null);
  assert.equal(verifySignedSessionToken('short.sig', sessionSecret), null);
});

test('startGitHubOAuthFlow validates allowlisted origins, sets 10-min single-use state, and omits write scopes', async () => {
  const { dir, store } = createTempStore();
  try {
    const env = makeTestEnv();
    const origin = 'https://ais-dev-antfiqu6rutekbvyw3z2b7-597128614665.asia-east1.run.app';
    const flow = await startGitHubOAuthFlow(store, origin, env);

    const parsed = new URL(flow.authorizeUrl);
    assert.equal(parsed.origin + parsed.pathname, 'https://github.com/login/oauth/authorize');
    assert.equal(parsed.searchParams.get('client_id'), 'Iv1.testclientid123');
    assert.equal(parsed.searchParams.get('redirect_uri'), `${origin}/api/v1/github/auth/callback`);
    assert.equal(parsed.searchParams.get('scope'), null); // No write-capable classic OAuth repo scope
    assert.ok((parsed.searchParams.get('state') || '').length >= 32);

    await assert.rejects(
      () => startGitHubOAuthFlow(store, 'https://evil.attacker.example', env),
      (err: unknown) => err instanceof GitHubAuthError && err.code === 'INVALID_OAUTH_ORIGIN'
    );
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handleGitHubOAuthCallback enforces single-use state, encrypts token in SQLite, issues handoff, and avoids wildcard postMessage', async () => {
  const { dir, store } = createTempStore();
  try {
    const env = makeTestEnv();
    const origin = 'http://localhost:3000';
    const flow = await startGitHubOAuthFlow(store, origin, env);
    const state = new URL(flow.authorizeUrl).searchParams.get('state')!;
    const rawGitHubToken = 'ghu_secretTokenFromGitHubAppExchange123';

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === 'https://github.com/login/oauth/access_token') {
        return new Response(
          JSON.stringify({
            access_token: rawGitHubToken,
            token_type: 'bearer',
            expires_in: 28800,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === 'https://api.github.com/user') {
        return new Response(
          JSON.stringify({
            id: 4242,
            login: 'octocat-reviewer',
            name: 'Octo Reviewer',
            avatar_url: 'https://avatars.githubusercontent.com/u/4242',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const callbackResult = await handleGitHubOAuthCallback(
      store,
      { code: 'oauth-code-123', state },
      env,
      mockFetch
    );

    assert.equal(callbackResult.ok, true);
    if (!callbackResult.ok) return;

    assert.equal(callbackResult.openerOrigin, origin);
    assert.equal(callbackResult.login, 'octocat-reviewer');

    // Replay of the same state MUST fail
    const replay = await handleGitHubOAuthCallback(
      store,
      { code: 'oauth-code-123', state },
      env,
      mockFetch
    );
    assert.equal(replay.ok, false);
    if (!replay.ok) {
      assert.equal(replay.code, 'INVALID_OR_EXPIRED_STATE');
    }

    // Stored token in DB is AES-256-GCM encrypted and decrypts properly
    const storedSession = await store.getGitHubSession(callbackResult.sessionId);
    assert.ok(storedSession);
    assert.ok(!storedSession.accessTokenEnc.includes(rawGitHubToken));
    assert.equal(
      decryptGitHubToken(storedSession.accessTokenEnc, env.GITHUB_TOKEN_SECRET!, env.SESSION_SECRET!),
      rawGitHubToken
    );

    // OAuth callback HTML must NEVER use wildcard '*' in postMessage
    const html = renderOAuthCallbackHtml({
      ok: true,
      openerOrigin: callbackResult.openerOrigin,
      handoffCode: callbackResult.handoffCode,
      message: 'Authenticated',
    });
    assert.ok(html.includes(`var targetOrigin = ${JSON.stringify(origin)}`));
    assert.ok(html.includes('window.opener.postMessage(payload, targetOrigin)'));
    assert.ok(html.includes("event.origin !== targetOrigin"));
    assert.ok(html.includes('PRISM_GITHUB_OAUTH_ACK'));
    assert.ok(!html.includes("postMessage(payload, '*')"));
    assert.ok(!html.includes('postMessage(payload, "*")'));

    // Single-use mutual exclusivity: consuming flowId invalidates handoffCode too
    const consumedFlow = await store.consumeAuthFlowResult(flow.flowId, origin);
    assert.ok(consumedFlow);
    assert.equal(consumedFlow.status, 'success');
    assert.equal(consumedFlow.sessionId, callbackResult.sessionId);
    assert.equal(await store.consumeAuthFlowResult(flow.flowId, origin), null);
    assert.equal(await store.consumeAuthHandoff(callbackResult.handoffCode, origin), null);

    // Session resolves via HttpOnly cookie OR opaque bearer fallback header
    const cookieReq = makeMockRequest({
      cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(callbackResult.signedSessionCookie)}`,
    });
    const cookieResolved = await resolveRequestSession(cookieReq, store, env);
    assert.equal(cookieResolved.transport, 'http-only-cookie');
    assert.equal(cookieResolved.session?.login, 'octocat-reviewer');

    const fallbackReq = makeMockRequest({
      [FALLBACK_SESSION_HEADER]: callbackResult.signedSessionCookie,
    });
    const fallbackStatus = await buildGitHubAuthStatus(fallbackReq, store, env);
    assert.equal(fallbackStatus.authenticated, true);
    assert.equal(fallbackStatus.sessionTransport, 'bearer-fallback');
    assert.equal(fallbackStatus.user?.login, 'octocat-reviewer');
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handleGitHubOAuthCallback records single-use error flow result for denied callbacks', async () => {
  const { dir, store } = createTempStore();
  try {
    const env = makeTestEnv();
    const origin = 'http://localhost:3000';
    const flow = await startGitHubOAuthFlow(store, origin, env);
    const state = new URL(flow.authorizeUrl).searchParams.get('state')!;

    const denied = await handleGitHubOAuthCallback(
      store,
      {
        state,
        error: 'access_denied',
        error_description: 'The user has denied your application access.',
      },
      env
    );
    assert.equal(denied.ok, false);

    // Wrong origin cannot consume flow result
    assert.equal(await store.consumeAuthFlowResult(flow.flowId, 'https://evil.example'), null);
    // Replay after rejection is also gone (single-use)
    assert.equal(await store.consumeAuthFlowResult(flow.flowId, origin), null);

    const flow2 = await startGitHubOAuthFlow(store, origin, env);
    const state2 = new URL(flow2.authorizeUrl).searchParams.get('state')!;
    await handleGitHubOAuthCallback(
      store,
      { state: state2, error: 'access_denied' },
      env
    );
    const recorded = await store.consumeAuthFlowResult(flow2.flowId, origin);
    assert.ok(recorded);
    assert.equal(recorded.status, 'error');
    assert.equal(recorded.errorCode, 'GITHUB_OAUTH_DENIED');
    assert.equal(await store.consumeAuthFlowResult(flow2.flowId, origin), null);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('secure cookie serialization & cookie-probe token verification', () => {
  const token = createCookieProbeToken();
  assert.equal(verifyCookieProbeToken(token), true);
  assert.equal(verifyCookieProbeToken(`${token}tampered`), false);

  const header = serializeSecureCookie(COOKIE_PROBE_NAME, token, 120);
  assert.ok(header.includes('HttpOnly'));
  assert.ok(header.includes('Secure'));
  assert.ok(header.includes('SameSite=None'));
  assert.ok(header.includes('Partitioned'));

  const parsed = parseCookieHeader(`${COOKIE_PROBE_NAME}=${encodeURIComponent(token)}; other=1`);
  assert.equal(verifyCookieProbeToken(parsed[COOKIE_PROBE_NAME]), true);
});

test('validateGitHubAuthStatus detects stale cookies, unreadable tokens, and revoked tokens cleanly', async () => {
  const { dir, store } = createTempStore();
  try {
    const env = makeTestEnv();

    // 1. Stale cookie pointing to missing DB session clears cookie and returns expired
    const missingId = crypto.randomBytes(24).toString('base64url');
    const missingSigned = signSessionId(missingId, env.SESSION_SECRET!);
    const staleRes = await validateGitHubAuthStatus(
      makeMockRequest({ cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(missingSigned)}` }),
      store,
      env
    );
    assert.equal(staleRes.status.authenticated, false);
    assert.equal(staleRes.status.sessionState, 'expired');
    assert.equal(staleRes.status.authErrorCode, 'GITHUB_SESSION_EXPIRED');
    assert.equal(staleRes.clearCookie, true);

    // 2. Forged / rotated SESSION_SECRET cookie clears cookie and returns invalid
    const invalidRes = await validateGitHubAuthStatus(
      makeMockRequest({ cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(`${missingId}.badsig`)}` }),
      store,
      env
    );
    assert.equal(invalidRes.status.authenticated, false);
    assert.equal(invalidRes.status.sessionState, 'invalid');
    assert.equal(invalidRes.status.authErrorCode, 'GITHUB_SESSION_INVALID');
    assert.equal(invalidRes.clearCookie, true);

    // 3. Session encrypted with a different GITHUB_TOKEN_SECRET is deleted and not reported connected
    const { session: badSecretSession, signedToken: badSecretCookie } = await insertStoredSession(store, env, {
      accessTokenEnc: encryptGitHubToken('ghu_oldSecretToken', 'different-token-secret-32bytes!!', env.SESSION_SECRET!),
    });
    const unreadableRes = await validateGitHubAuthStatus(
      makeMockRequest({ cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(badSecretCookie)}` }),
      store,
      env
    );
    assert.equal(unreadableRes.status.authenticated, false);
    assert.equal(unreadableRes.status.sessionState, 'invalid');
    assert.equal(unreadableRes.status.authErrorCode, 'GITHUB_TOKEN_UNREADABLE');
    assert.equal(unreadableRes.clearCookie, true);
    assert.equal(await store.getGitHubSession(badSecretSession.sessionId), null);

    // 4. Revoked 401 token without refresh deletes SQLite session, clears cookie, and flags GITHUB_TOKEN_REVOKED
    const { session: revokedSession, signedToken: revokedCookie } = await insertStoredSession(store, env, {
      refreshToken: null,
    });
    const revokedRes = await validateGitHubAuthStatus(
      makeMockRequest({ cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(revokedCookie)}` }),
      store,
      env,
      async () => new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 })
    );
    assert.equal(revokedRes.status.authenticated, false);
    assert.equal(revokedRes.status.sessionState, 'expired');
    assert.equal(revokedRes.status.authErrorCode, 'GITHUB_TOKEN_REVOKED');
    assert.equal(revokedRes.clearCookie, true);
    assert.equal(await store.getGitHubSession(revokedSession.sessionId), null);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('validateGitHubAuthStatus refreshes expired token and diagnoses missing installation & permission approvals', async () => {
  const { dir, store } = createTempStore();
  try {
    const env = makeTestEnv({ GITHUB_APP_SLUG: 'prism-pallavi-code-review' });

    // 1. Expired access token refreshes transparently, then detects 0 installations (PRism-Pallavi-Code-Review scenario)
    const { signedToken } = await insertStoredSession(store, env, {
      accessToken: 'ghu_expiredToken123',
      refreshToken: 'ghr_validRefresh123',
      tokenExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    });

    const refreshedNoInstall = await validateGitHubAuthStatus(
      makeMockRequest({ cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedToken)}` }),
      store,
      env,
      async (input) => {
        const url = String(input);
        if (url === 'https://github.com/login/oauth/access_token') {
          return new Response(
            JSON.stringify({
              access_token: 'ghu_refreshedToken456',
              refresh_token: 'ghr_rotatedRefresh456',
              expires_in: 28800,
            }),
            { status: 200 }
          );
        }
        if (url === 'https://api.github.com/user') {
          return new Response(JSON.stringify({ id: 4242, login: 'pallavi-reviewer', name: 'Pallavi' }), {
            status: 200,
          });
        }
        if (url.startsWith('https://api.github.com/user/installations')) {
          return new Response(JSON.stringify({ total_count: 0, installations: [] }), { status: 200 });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }
    );

    assert.equal(refreshedNoInstall.clearCookie, false);
    assert.equal(refreshedNoInstall.status.authenticated, true);
    assert.equal(refreshedNoInstall.status.installationStatus, 'not-installed');
    assert.equal(refreshedNoInstall.status.authErrorCode, 'GITHUB_APP_NOT_INSTALLED');
    assert.equal(
      refreshedNoInstall.status.installationSummary?.manageUrl,
      'https://github.com/apps/prism-pallavi-code-review/installations/new'
    );

    // 2. Installed with Contents+Metadata read, PR permissions not yet approved -> installed + prPermissionsApproved=false
    const partialInstall = await validateGitHubAuthStatus(
      makeMockRequest({ cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedToken)}` }),
      store,
      env,
      async (input) => {
        const url = String(input);
        if (url === 'https://api.github.com/user') {
          return new Response(JSON.stringify({ id: 4242, login: 'pallavi-reviewer' }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            total_count: 1,
            installations: [
              {
                id: 99,
                app_slug: 'prism-pallavi-code-review',
                account: { login: 'Pallavi-vi-1234' },
                html_url: 'https://github.com/settings/installations/99',
                permissions: { contents: 'read', metadata: 'read' },
              },
            ],
          }),
          { status: 200 }
        );
      }
    );
    assert.equal(partialInstall.status.installationStatus, 'installed');
    assert.equal(partialInstall.status.prPermissionsApproved, false);
    assert.deepEqual(partialInstall.status.installationSummary?.missingPermissions, [
      'Pull requests: Read-only',
    ]);

    // 3. Installed with all 3 read-only permissions -> installed + prPermissionsApproved=true
    const fullInstall = await validateGitHubAuthStatus(
      makeMockRequest({ cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedToken)}` }),
      store,
      env,
      async (input) => {
        const url = String(input);
        if (url === 'https://api.github.com/user') {
          return new Response(JSON.stringify({ id: 4242, login: 'pallavi-reviewer' }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            total_count: 1,
            installations: [
              {
                id: 99,
                app_slug: 'prism-pallavi-code-review',
                account: { login: 'Pallavi-vi-1234' },
                html_url: 'https://github.com/settings/installations/99',
                permissions: { contents: 'read', metadata: 'read', pull_requests: 'read' },
              },
            ],
          }),
          { status: 200 }
        );
      }
    );
    assert.equal(fullInstall.status.installationStatus, 'installed');
    assert.equal(fullInstall.status.prPermissionsApproved, true);
    assert.equal(fullInstall.status.authErrorCode, undefined);
    assert.match(fullInstall.status.permissionModel, /Pull requests: Read-only/);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Express registerGitHubAuthRoutes clears stale cookies, never leaks tokens, and serves status/url', async () => {
  const { dir, store } = createTempStore();
  const env = makeTestEnv();
  const secretToken = 'ghu_expressStatusMustNeverLeakThisToken';
  const { signedToken } = await insertStoredSession(store, env, { accessToken: secretToken });

  const app = express();
  app.use(express.json());
  registerGitHubAuthRoutes(app, store, {
    env,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url === 'https://api.github.com/user') {
        return new Response(JSON.stringify({ id: 4242, login: 'pallavi-reviewer' }), { status: 200 });
      }
      if (url.startsWith('https://api.github.com/user/installations')) {
        return new Response(
          JSON.stringify({
            total_count: 1,
            installations: [
              {
                id: 99,
                app_slug: 'prism-pallavi-code-review',
                account: { login: 'Pallavi-vi-1234' },
                permissions: { contents: 'read', metadata: 'read', pull_requests: 'read' },
              },
            ],
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    },
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolvePromise) => {
    const s = app.listen(0, '127.0.0.1', () => resolvePromise(s));
  });

  try {
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Disconnected request
    const disconnRes = await fetch(`${baseUrl}/api/v1/github/auth/status`);
    assert.equal(disconnRes.status, 200);
    const disconnBody = (await disconnRes.json()) as { authenticated: boolean; sessionState: string };
    assert.equal(disconnBody.authenticated, false);
    assert.equal(disconnBody.sessionState, 'disconnected');

    // Stale cookie clears cookie via Set-Cookie Max-Age=0
    const staleRes = await fetch(`${baseUrl}/api/v1/github/auth/status`, {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=invalid-stale.sig` },
    });
    assert.equal(staleRes.status, 200);
    const setCookieHeader = staleRes.headers.get('set-cookie') || '';
    assert.match(setCookieHeader, /prism_gh_session=;/);
    assert.match(setCookieHeader, /Max-Age=0/);
    const staleBody = (await staleRes.json()) as { authenticated: boolean; sessionState: string };
    assert.equal(staleBody.authenticated, false);
    assert.equal(staleBody.sessionState, 'invalid');

    // Valid connected + installed request returns status without leaking token
    const okRes = await fetch(`${baseUrl}/api/v1/github/auth/status`, {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedToken)}` },
    });
    assert.equal(okRes.status, 200);
    const rawOk = await okRes.text();
    assert.ok(!rawOk.includes(secretToken));
    const okBody = JSON.parse(rawOk) as {
      authenticated: boolean;
      installationStatus: string;
      prPermissionsApproved: boolean;
    };
    assert.equal(okBody.authenticated, true);
    assert.equal(okBody.installationStatus, 'installed');
    assert.equal(okBody.prPermissionsApproved, true);

    // /auth/url works cleanly for allowlisted origin
    const urlRes = await fetch(
      `${baseUrl}/api/v1/github/auth/url?origin=${encodeURIComponent('http://localhost:3000')}`
    );
    assert.equal(urlRes.status, 200);
    const urlBody = (await urlRes.json()) as { authorizeUrl: string };
    assert.ok(urlBody.authorizeUrl.startsWith('https://github.com/login/oauth/authorize?'));
  } finally {
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

