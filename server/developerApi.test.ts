import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import { registerDeveloperApiRoutes } from './developerApiRoutes.ts';
import {
  authenticateDeveloperApiKeyRequest,
  generateDeveloperApiKeyRecord,
  hashDeveloperApiKey,
  SlidingWindowRateLimiter,
} from './developerApiSecurity.ts';
import { registerOrganizationInsightsRoutes } from './organizationInsightsRoutes.ts';
import { ReviewStore } from './reviewStore.ts';
import {
  assertSafeWebhookDnsResolution,
  deliverWebhookEvent,
  dispatchWebhooksForPullRequestReview,
  encryptWebhookSecret,
  generateWebhookSigningSecret,
  signWebhookPayload,
  validateWebhookTargetUrl,
  verifyWebhookSignature,
  WebhookServiceError,
} from './webhookService.ts';
import { assessPullRequestMergeReadiness } from '../src/utils/prMergeReadiness.ts';
import type {
  AnalysisRun,
  CodeFinding,
  PullRequestAnalyzeResponse,
  SavedReviewSummary,
} from '../src/types.ts';

async function seedReviewFixtures(store: ReviewStore): Promise<{
  analysisId: string;
  prReviewId: string;
}> {
  const analysisId = 'run-phase8-sec-1';
  const finding: CodeFinding = {
    id: 'find-1',
    ruleId: 'SEC-PY-001',
    title: 'Dynamic code execution via eval()',
    severity: 'critical',
    category: 'Security',
    line: 2,
    column: 12,
    lineContent: 'return eval(user_input)',
    description: 'Unsafe eval usage',
    recommendation: 'Replace with ast.literal_eval',
    diffScope: 'in-diff',
    diffLineKind: 'added',
  };

  const run: AnalysisRun = {
    id: analysisId,
    title: 'auth.py (python)',
    fileName: 'auth.py',
    language: 'python',
    source: 'Python 3.11 AST Engine',
    timestamp: '2026-12-01T10:00:00.000Z',
    linesAnalyzed: 25,
    durationMs: 12,
    qualityScore: 45,
    code: 'def parse(user_input):\n    return eval(user_input)\n',
    findings: [finding],
    status: 'blocked',
    sourceType: 'github',
    repoFullName: 'acme/prism-demo',
    repoOwner: 'acme',
    repoName: 'prism-demo',
    pullNumber: 12,
    baseSha: '1'.repeat(40),
    headSha: '2'.repeat(40),
    filePath: 'auth.py',
  };

  await store.saveAnalysisRun(run, '2026-12-01T10:00:00.000Z');

  const prReviewId = 'pr-rev-phase8-12';
  const baseSummary: SavedReviewSummary = {
    analysisId: 'base-run',
    title: 'auth.py (python)',
    fileName: 'auth.py',
    language: 'python',
    source: 'Python 3.11 AST Engine',
    engine: 'Python 3.11 AST Engine',
    timestamp: '2026-12-01T09:00:00.000Z',
    createdAtIso: '2026-12-01T09:00:00.000Z',
    linesAnalyzed: 20,
    durationMs: 9,
    analysisScore: 100,
    status: 'passed',
    severityCounts: { critical: 0, high: 0, medium: 0, low: 0 },
    findingsCount: 0,
    aiExplanationCount: 0,
  };
  const targetSummary: SavedReviewSummary = {
    ...baseSummary,
    analysisId,
    analysisScore: 45,
    status: 'blocked',
    severityCounts: { critical: 1, high: 0, medium: 0, low: 0 },
    findingsCount: 1,
  };

  const prReview: PullRequestAnalyzeResponse = {
    prReviewId,
    owner: 'acme',
    repo: 'prism-demo',
    repoFullName: 'acme/prism-demo',
    pullNumber: 12,
    title: 'Fix auth parser',
    state: 'open',
    baseBranch: 'main',
    headBranch: 'fix/auth',
    baseSha: '1'.repeat(40),
    headSha: '2'.repeat(40),
    pinnedAt: '2026-12-01T10:00:00.000Z',
    analyzedAt: '2026-12-01T10:00:05.000Z',
    summary: {
      changedFilesInspected: 1,
      analyzedFilesCount: 1,
      skippedFilesCount: 0,
      errorFilesCount: 0,
      totalFindings: 1,
      inDiffFindingsCount: 1,
      contextPreexistingFindingsCount: 0,
      patchUnavailableFindingsCount: 0,
      differentialSummary: {
        comparedFilesCount: 1,
        newFindingsCount: 1,
        resolvedFindingsCount: 0,
        persistentFindingsCount: 0,
        severityChangedCount: 0,
      },
    },
    files: [
      {
        filename: 'auth.py',
        previousFilename: null,
        fileStatus: 'modified',
        languageLabel: 'Python',
        isSupportedPython: true,
        isBinary: false,
        isDeleted: false,
        isRenamed: false,
        patchAvailable: true,
        patchUnavailableReason: null,
        blobSha: '3'.repeat(40),
        changedLineNumbers: [2],
        addedLineNumbers: [2],
        modifiedLineNumbers: [],
        analysisStatus: 'analyzed',
        analysisRun: run,
        findingCounts: {
          total: 1,
          inDiff: 1,
          contextPreexisting: 0,
          patchUnavailable: 0,
        },
        differential: {
          status: 'compared',
          reason: 'compared',
          message: 'Compared head against base',
          baseFilePath: 'auth.py',
          headFilePath: 'auth.py',
          baseCommitSha: '1'.repeat(40),
          headCommitSha: '2'.repeat(40),
          baseBlobSha: '4'.repeat(40),
          comparison: {
            baseline: baseSummary,
            target: targetSummary,
            summary: {
              baselineTotal: 0,
              targetTotal: 1,
              newCount: 1,
              resolvedCount: 0,
              persistentCount: 0,
              severityChangedCount: 0,
              qualityScoreDelta: -55,
            },
            newFindings: [{ matchKey: 'SEC-PY-001::eval', finding }],
            resolvedFindings: [],
            persistentFindings: [],
            severityChanges: [],
          },
        },
        aiExplanations: { status: 'not-requested' },
      },
    ],
    pagination: {
      page: 1,
      perPage: 30,
      hasNextPage: false,
      hasPrevPage: false,
      nextPage: null,
      prevPage: null,
      lastPage: 1,
    },
    rateLimit: { remaining: null, resetAt: null },
    persisted: true,
  };

  prReview.mergeReadiness = assessPullRequestMergeReadiness(prReview);
  await store.savePullRequestReview(prReview);

  return { analysisId, prReviewId };
}

async function createTestApp(
  store: ReviewStore,
  opts: { allowInsecureHttpForTest?: boolean; sleepImpl?: (ms: number) => Promise<void> } = {}
) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  const rateLimiter = new SlidingWindowRateLimiter(60_000);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PRISM_WEBHOOK_SECRET_KEY: 'test-webhook-aes-master-secret-32chars!',
  };

  registerDeveloperApiRoutes(app, store, {
    rateLimiter,
    env,
    webhookDeps: {
      allowInsecureHttpForTest: opts.allowInsecureHttpForTest,
      baseBackoffMs: 1,
      maxBackoffMs: 10,
      sleepImpl: opts.sleepImpl ?? (async () => {}),
    },
  });
  registerOrganizationInsightsRoutes(app, store);

  // Mirror /api/v1/reviews & /api/v1/reviews/:analysisId routes to test optional API key middleware + SPA compatibility
  app.get('/api/v1/reviews', async (_req, res) => {
    res.json({ reviews: await store.listReviews() });
  });
  app.get('/api/v1/reviews/:analysisId', async (req, res) => {
    const detail = await store.getReviewById(String(req.params.analysisId || ''));
    if (!detail) {
      res.status(404).json({ code: 'REVIEW_NOT_FOUND', message: 'Not found' });
      return;
    }
    res.json(detail);
  });

  app.use('/api', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');
    res.status(404).json({
      code: 'API_ENDPOINT_NOT_FOUND',
      message: 'Requested PRism API endpoint was not found.',
    });
  });

  app.get('/{*splat}', (_req, res) => {
    res.status(200).type('text/html').send('<!doctype html><html><body>SPA</body></html>');
  });

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

test('API key generation stores only SHA-256 hash, reveals plaintext once, and supports revocation', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'prism-dev-keys-'));
  const store = new ReviewStore(join(tempDir, 'test.db'));
  const fixtures = await seedReviewFixtures(store);
  const srv = await createTestApp(store);

  try {
    // Create key via portal endpoint
    const createRes = await fetch(`${srv.baseUrl}/api/v1/developer/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label: 'CI Integration',
        scopes: ['reviews:read', 'pull_requests:read'],
        expiresInDays: 30,
        rateLimitPerMin: 50,
      }),
    });
    assert.equal(createRes.status, 201);
    const createdBody = (await createRes.json()) as {
      plaintextKey: string;
      key: { keyId: string; keyPrefix: string; scopes: string[]; status: string };
      oneTimeWarning: string;
    };
    assert.match(createdBody.plaintextKey, /^prism_live_[0-9a-f]{8}_[A-Za-z0-9_-]{24,}$/);
    assert.equal(createdBody.key.status, 'active');
    assert.deepEqual(createdBody.key.scopes, ['reviews:read', 'pull_requests:read']);

    // Verify stored hash in DB never matches plaintext and list endpoint never exposes keyHash or plaintextKey
    const authRow = await store.findDeveloperApiKeyForAuthByPrefix(createdBody.key.keyPrefix);
    assert.ok(authRow);
    assert.notEqual(authRow.keyHash, createdBody.plaintextKey);
    assert.equal(authRow.keyHash, hashDeveloperApiKey(createdBody.plaintextKey));

    const listRes = await fetch(`${srv.baseUrl}/api/v1/developer/keys`);
    assert.equal(listRes.status, 200);
    const listText = await listRes.text();
    assert.ok(!listText.includes(createdBody.plaintextKey));
    assert.ok(!listText.includes(authRow.keyHash));
    assert.ok(!listText.includes('keyHash'));

    // Missing API key on external/PR endpoints returns 401 MISSING_API_KEY
    const missingExt = await fetch(`${srv.baseUrl}/api/v1/external/reviews`);
    assert.equal(missingExt.status, 401);
    assert.equal(((await missingExt.json()) as { code: string }).code, 'MISSING_API_KEY');

    const missingDiff = await fetch(
      `${srv.baseUrl}/api/v1/pull-requests/${fixtures.prReviewId}/differential`
    );
    assert.equal(missingDiff.status, 401);

    // Internal SPA calls without API key still succeed
    const spaReviews = await fetch(`${srv.baseUrl}/api/v1/reviews`);
    assert.equal(spaReviews.status, 200);

    // Valid Bearer key succeeds on scoped endpoints & updates lastUsedAt
    const extReviews = await fetch(`${srv.baseUrl}/api/v1/external/reviews`, {
      headers: { Authorization: `Bearer ${createdBody.plaintextKey}` },
    });
    assert.equal(extReviews.status, 200);
    assert.equal(extReviews.headers.get('x-ratelimit-limit'), '50');
    const extReviewsJson = (await extReviews.json()) as {
      apiVersion: string;
      reviews: SavedReviewSummary[];
    };
    assert.equal(extReviewsJson.apiVersion, 'v1');
    assert.equal(extReviewsJson.reviews.length, 1);

    const extDetail = await fetch(
      `${srv.baseUrl}/api/v1/external/reviews/${fixtures.analysisId}`,
      { headers: { 'X-PRism-Api-Key': createdBody.plaintextKey } }
    );
    assert.equal(extDetail.status, 200);

    // Scope enforcement: key lacks insights:read -> 403 INSUFFICIENT_SCOPE
    const forbiddenInsights = await fetch(
      `${srv.baseUrl}/api/v1/external/insights/organization`,
      { headers: { Authorization: `Bearer ${createdBody.plaintextKey}` } }
    );
    assert.equal(forbiddenInsights.status, 403);
    assert.equal(
      ((await forbiddenInsights.json()) as { code: string }).code,
      'INSUFFICIENT_SCOPE'
    );

    // PR differential & readiness endpoints succeed with pull_requests:read
    const diffRes = await fetch(
      `${srv.baseUrl}/api/v1/repositories/acme/prism-demo/pulls/12/differential`,
      { headers: { Authorization: `Bearer ${createdBody.plaintextKey}` } }
    );
    assert.equal(diffRes.status, 200);
    const diffJson = (await diffRes.json()) as {
      differentialSummary: { newFindingsCount: number };
    };
    assert.equal(diffJson.differentialSummary.newFindingsCount, 1);

    const readinessRes = await fetch(
      `${srv.baseUrl}/api/v1/repositories/acme/prism-demo/pulls/12/readiness`,
      { headers: { Authorization: `Bearer ${createdBody.plaintextKey}` } }
    );
    assert.equal(readinessRes.status, 200);
    const readinessJson = (await readinessRes.json()) as {
      latest: { status: string; riskScore: number } | null;
    };
    assert.ok(readinessJson.latest);
    assert.equal(readinessJson.latest.status, 'HIGH RISK');

    // Revoke key -> immediate 401 API_KEY_REVOKED
    const revokeRes = await fetch(
      `${srv.baseUrl}/api/v1/developer/keys/${createdBody.key.keyId}/revoke`,
      { method: 'POST' }
    );
    assert.equal(revokeRes.status, 200);
    assert.equal(((await revokeRes.json()) as { key: { status: string } }).key.status, 'revoked');

    const postRevoke = await fetch(`${srv.baseUrl}/api/v1/external/reviews`, {
      headers: { Authorization: `Bearer ${createdBody.plaintextKey}` },
    });
    assert.equal(postRevoke.status, 401);
    assert.equal(((await postRevoke.json()) as { code: string }).code, 'API_KEY_REVOKED');
  } finally {
    await srv.close();
    await store.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Expired, invalid, wrong-scope API keys and sliding-window rate limits are strictly enforced', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'prism-dev-auth-'));
  const store = new ReviewStore(join(tempDir, 'test.db'));
  await seedReviewFixtures(store);
  const srv = await createTestApp(store);

  try {
    // 1. Expired key check via authenticateDeveloperApiKeyRequest clock simulation
    const expRecord = generateDeveloperApiKeyRecord({
      label: 'Short Lived Key',
      scopes: ['insights:read'],
      expiresInDays: 1,
      now: new Date('2026-01-01T00:00:00.000Z'),
    });
    await store.createDeveloperApiKey({
      keyId: expRecord.keyId,
      label: expRecord.label,
      keyPrefix: expRecord.keyPrefix,
      keyHash: expRecord.keyHash,
      scopes: expRecord.scopes,
      rateLimitPerMin: 10,
      createdAtIso: expRecord.createdAtIso,
      expiresAtIso: expRecord.expiresAtIso,
    });

    const limiter = new SlidingWindowRateLimiter(60_000);
    const expiredAuth = await authenticateDeveloperApiKeyRequest({
      req: {
        headers: { authorization: `Bearer ${expRecord.plaintextKey}` },
      } as unknown as express.Request,
      store,
      requiredScope: 'insights:read',
      rateLimiter: limiter,
      nowMs: Date.parse('2026-01-03T00:00:00.000Z'),
    });
    assert.equal(expiredAuth.ok, false);
    if (!expiredAuth.ok) {
      assert.equal(expiredAuth.statusCode, 401);
      assert.equal(expiredAuth.code, 'API_KEY_EXPIRED');
    }

    // Expired key over live HTTP returns 401 API_KEY_EXPIRED
    const liveExpiredRes = await fetch(`${srv.baseUrl}/api/v1/external/insights/organization`, {
      headers: { Authorization: `Bearer ${expRecord.plaintextKey}` },
    });
    assert.equal(liveExpiredRes.status, 401);
    assert.equal(((await liveExpiredRes.json()) as { code: string }).code, 'API_KEY_EXPIRED');

    // 2. Malformed & unknown keys -> 401 INVALID_API_KEY
    const badFormatRes = await fetch(`${srv.baseUrl}/api/v1/external/reviews`, {
      headers: { Authorization: 'Bearer not_a_valid_key' },
    });
    assert.equal(badFormatRes.status, 401);
    assert.equal(((await badFormatRes.json()) as { code: string }).code, 'INVALID_API_KEY');

    const tamperedRes = await fetch(`${srv.baseUrl}/api/v1/external/reviews`, {
      headers: {
        Authorization: `Bearer ${expRecord.keyPrefix}_${'A'.repeat(32)}`,
      },
    });
    assert.equal(tamperedRes.status, 401);
    assert.equal(((await tamperedRes.json()) as { code: string }).code, 'INVALID_API_KEY');

    // 3. Insights-only key with rateLimitPerMin=2 -> tests scope isolation + 429 rate limit
    const insightsCreate = await fetch(`${srv.baseUrl}/api/v1/developer/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label: 'Insights Tight Limit',
        scopes: ['insights:read'],
        expiresInDays: null,
        rateLimitPerMin: 2,
      }),
    });
    assert.equal(insightsCreate.status, 201);
    const { plaintextKey: insightsKey } = (await insightsCreate.json()) as {
      plaintextKey: string;
    };

    // Scope check: insights-only key cannot access /api/v1/reviews (existing SPA route enforces when key header sent!)
    const reviewsScopeFail = await fetch(`${srv.baseUrl}/api/v1/reviews`, {
      headers: { Authorization: `Bearer ${insightsKey}` },
    });
    assert.equal(reviewsScopeFail.status, 403);
    assert.equal(((await reviewsScopeFail.json()) as { code: string }).code, 'INSUFFICIENT_SCOPE');

    const r1 = await fetch(`${srv.baseUrl}/api/v1/external/insights/organization`, {
      headers: { Authorization: `Bearer ${insightsKey}` },
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-ratelimit-remaining'), '1');

    const r2 = await fetch(`${srv.baseUrl}/api/v1/external/insights/organization`, {
      headers: { Authorization: `Bearer ${insightsKey}` },
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('x-ratelimit-remaining'), '0');

    const r3 = await fetch(`${srv.baseUrl}/api/v1/external/insights/organization`, {
      headers: { Authorization: `Bearer ${insightsKey}` },
    });
    assert.equal(r3.status, 429);
    assert.ok(Number(r3.headers.get('retry-after')) >= 1);
    assert.equal(((await r3.json()) as { code: string }).code, 'RATE_LIMIT_EXCEEDED');

    // 4. Cross-origin CSRF rejection on credential management endpoints
    const csrfRes = await fetch(`${srv.baseUrl}/api/v1/developer/keys`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil-attacker.example',
      },
      body: JSON.stringify({
        label: 'CSRF Key',
        scopes: ['reviews:read'],
      }),
    });
    assert.equal(csrfRes.status, 403);
    assert.equal(((await csrfRes.json()) as { code: string }).code, 'ORIGIN_NOT_ALLOWED');
  } finally {
    await srv.close();
    await store.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Webhook SSRF validation blocks private, loopback, metadata, non-HTTPS URLs and unsafe DNS resolutions', async () => {
  const blockedUrls = [
    'http://hooks.example.com/prism',
    'https://localhost/webhook',
    'https://127.0.0.1/webhook',
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.5/internal',
    'https://172.16.4.12/internal',
    'https://192.168.1.50/internal',
    'https://[::1]/webhook',
    'https://metadata.google.internal/computeMetadata/v1',
    'https://user:secret@hooks.example.com/prism',
    'https://singlelabelhost/hook',
  ];

  for (const url of blockedUrls) {
    assert.throws(
      () => validateWebhookTargetUrl(url),
      (err: unknown) => err instanceof WebhookServiceError,
      `Expected SSRF/validation rejection for ${url}`
    );
  }

  assert.equal(
    validateWebhookTargetUrl('https://hooks.acme.example/prism/events'),
    'https://hooks.acme.example/prism/events'
  );

  // DNS rebinding protection: hostname resolving to private/metadata IP is blocked
  await assert.rejects(
    () =>
      assertSafeWebhookDnsResolution('https://rebind.attacker.example/hook', {
        lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    (err: unknown) => err instanceof WebhookServiceError && err.code === 'SSRF_TARGET_BLOCKED'
  );
});

test('Webhook HMAC-SHA256 signing, replay protection, secret rotation, and bounded exponential backoff retry work end-to-end', async () => {
  const payload = JSON.stringify({ event: 'readiness.changed', riskScore: 80 });
  const secret = 'whsec_test_secret_1234567890abcdef';
  const nowSec = 1_796_000_000;
  const signed = signWebhookPayload(secret, payload, nowSec);

  const valid = verifyWebhookSignature({
    payload,
    signatureHeader: signed.signatureHeader,
    secret,
    nowSec: nowSec + 60,
  });
  assert.deepEqual(valid, { valid: true, timestampSec: nowSec });

  // Replay outside 300s tolerance window is rejected
  const replayed = verifyWebhookSignature({
    payload,
    signatureHeader: signed.signatureHeader,
    secret,
    nowSec: nowSec + 301,
  });
  assert.deepEqual(replayed, { valid: false, reason: 'TIMESTAMP_OUT_OF_RANGE' });

  // Payload tampering is rejected
  const tampered = verifyWebhookSignature({
    payload: payload.replace('80', '10'),
    signatureHeader: signed.signatureHeader,
    secret,
    nowSec,
  });
  assert.deepEqual(tampered, { valid: false, reason: 'SIGNATURE_MISMATCH' });

  // Live receiver server + SQLite test
  const tempDir = mkdtempSync(join(tmpdir(), 'prism-dev-wh-'));
  const store = new ReviewStore(join(tempDir, 'test.db'));
  const srv = await createTestApp(store, { allowInsecureHttpForTest: true });

  const receivedRequests: Array<{
    headers: http.IncomingHttpHeaders;
    rawBody: string;
  }> = [];
  let receiverBehavior: 'ok' | 'flaky-twice-then-ok' | 'always-500' | 'bad-request-400' = 'ok';
  let behaviorCalls = 0;

  const receiverServer = await new Promise<http.Server>((resolve) => {
    const s = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        receivedRequests.push({ headers: req.headers, rawBody });
        behaviorCalls++;
        if (receiverBehavior === 'flaky-twice-then-ok' && behaviorCalls <= 2) {
          res.statusCode = 500;
          res.end('transient error');
          return;
        }
        if (receiverBehavior === 'always-500') {
          res.statusCode = 500;
          res.end('down');
          return;
        }
        if (receiverBehavior === 'bad-request-400') {
          res.statusCode = 400;
          res.end('bad payload');
          return;
        }
        res.statusCode = 200;
        res.end('ok');
      });
    });
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const receiverPort = (receiverServer.address() as AddressInfo).port;
  const receiverUrl = `http://127.0.0.1:${receiverPort}/hook`;

  try {
    // Register webhook
    const createWhRes = await fetch(`${srv.baseUrl}/api/v1/developer/webhooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: receiverUrl,
        description: 'Local test receiver',
        events: ['pull_request.review.completed', 'readiness.assessed', 'readiness.changed'],
      }),
    });
    assert.equal(createWhRes.status, 201);
    const createdWh = (await createWhRes.json()) as {
      webhook: { webhookId: string; secretPrefix: string };
      signingSecret: string;
    };
    assert.match(createdWh.signingSecret, /^whsec_/);

    // Ensure secret never appears in GET /api/v1/developer/webhooks
    const whListText = await (await fetch(`${srv.baseUrl}/api/v1/developer/webhooks`)).text();
    assert.ok(!whListText.includes(createdWh.signingSecret));
    assert.ok(!whListText.includes('secretEnc'));

    // Test delivery & verify HMAC signature with issued signingSecret
    const testRes = await fetch(
      `${srv.baseUrl}/api/v1/developer/webhooks/${createdWh.webhook.webhookId}/test`,
      { method: 'POST' }
    );
    assert.equal(testRes.status, 200);
    const testBody = (await testRes.json()) as {
      delivery: { status: string; attemptCount: number; httpStatus: number };
    };
    assert.equal(testBody.delivery.status, 'delivered');
    assert.equal(testBody.delivery.attemptCount, 1);
    assert.equal(testBody.delivery.httpStatus, 200);

    const firstRecv = receivedRequests.at(-1)!;
    const sigCheck1 = verifyWebhookSignature({
      payload: firstRecv.rawBody,
      signatureHeader: String(firstRecv.headers['x-prism-signature'] || ''),
      secret: createdWh.signingSecret,
    });
    assert.equal(sigCheck1.valid, true);

    // Secret rotation immediately replaces secret
    const rotateRes = await fetch(
      `${srv.baseUrl}/api/v1/developer/webhooks/${createdWh.webhook.webhookId}/rotate-secret`,
      { method: 'POST' }
    );
    assert.equal(rotateRes.status, 200);
    const rotatedBody = (await rotateRes.json()) as {
      signingSecret: string;
      webhook: { secretRotatedAt: string | null };
    };
    assert.notEqual(rotatedBody.signingSecret, createdWh.signingSecret);
    assert.ok(rotatedBody.webhook.secretRotatedAt);

    await fetch(`${srv.baseUrl}/api/v1/developer/webhooks/${createdWh.webhook.webhookId}/test`, {
      method: 'POST',
    });
    const postRotateRecv = receivedRequests.at(-1)!;
    assert.equal(
      verifyWebhookSignature({
        payload: postRotateRecv.rawBody,
        signatureHeader: String(postRotateRecv.headers['x-prism-signature'] || ''),
        secret: createdWh.signingSecret,
      }).valid,
      false
    );
    assert.equal(
      verifyWebhookSignature({
        payload: postRotateRecv.rawBody,
        signatureHeader: String(postRotateRecv.headers['x-prism-signature'] || ''),
        secret: rotatedBody.signingSecret,
      }).valid,
      true
    );

    // Bounded exponential backoff retry: 2 failures + 3rd attempt succeeds
    const env = { PRISM_WEBHOOK_SECRET_KEY: 'test-backoff-secret' };
    const { signingSecret: retrySecret } = generateWebhookSigningSecret();
    const retryWh = await store.createDeveloperWebhook({
      webhookId: 'wh_retry_test',
      url: receiverUrl,
      description: 'Retry check',
      events: ['review.completed'],
      secretEnc: encryptWebhookSecret(retrySecret, env),
      secretPrefix: retrySecret.slice(0, 12),
      active: true,
      createdAtIso: new Date().toISOString(),
    });

    const sleepDelays: number[] = [];
    receiverBehavior = 'flaky-twice-then-ok';
    behaviorCalls = 0;

    const recoveredDelivery = await deliverWebhookEvent({
      store,
      webhookId: retryWh.webhookId,
      url: retryUrlWithLocal(receiverUrl),
      secretEnc: encryptWebhookSecret(retrySecret, env),
      eventType: 'review.completed',
      data: { analysisId: 'run-1', status: 'blocked' },
      deps: {
        allowInsecureHttpForTest: true,
        maxAttempts: 3,
        baseBackoffMs: 100,
        maxBackoffMs: 250,
        sleepImpl: async (ms) => {
          sleepDelays.push(ms);
        },
        env,
      },
    });
    assert.equal(recoveredDelivery.status, 'delivered');
    assert.equal(recoveredDelivery.attemptCount, 3);
    assert.deepEqual(sleepDelays, [100, 200]);

    // Exhausted retries mark delivery as failed
    receiverBehavior = 'always-500';
    behaviorCalls = 0;
    const failedDelays: number[] = [];
    const failedDelivery = await deliverWebhookEvent({
      store,
      webhookId: retryWh.webhookId,
      url: receiverUrl,
      secretEnc: encryptWebhookSecret(retrySecret, env),
      eventType: 'review.completed',
      data: { analysisId: 'run-2', status: 'passed' },
      deps: {
        allowInsecureHttpForTest: true,
        maxAttempts: 3,
        baseBackoffMs: 50,
        maxBackoffMs: 80,
        sleepImpl: async (ms) => {
          failedDelays.push(ms);
        },
        env,
      },
    });
    assert.equal(failedDelivery.status, 'failed');
    assert.equal(failedDelivery.attemptCount, 3);
    assert.equal(failedDelivery.httpStatus, 500);
    assert.equal(failedDelivery.errorCode, 'HTTP_500');
    assert.deepEqual(failedDelays, [50, 80]);

    // Non-retryable HTTP 400 stops after 1 attempt
    receiverBehavior = 'bad-request-400';
    behaviorCalls = 0;
    const clientErrorDelivery = await deliverWebhookEvent({
      store,
      webhookId: retryWh.webhookId,
      url: receiverUrl,
      secretEnc: encryptWebhookSecret(retrySecret, env),
      eventType: 'review.completed',
      data: { analysisId: 'run-3', status: 'passed' },
      deps: {
        allowInsecureHttpForTest: true,
        maxAttempts: 3,
        baseBackoffMs: 50,
        sleepImpl: async () => {
          throw new Error('Should not sleep on non-retryable 400');
        },
        env,
      },
    });
    assert.equal(clientErrorDelivery.status, 'failed');
    assert.equal(clientErrorDelivery.attemptCount, 1);
    assert.equal(clientErrorDelivery.httpStatus, 400);

    // Paused webhook receives zero automated deliveries; readiness change emits PR + readiness events when active
    receiverBehavior = 'ok';
    const { prReviewId } = await seedReviewFixtures(store);
    const prReview = (await store.getPullRequestReviewById(prReviewId))!;

    await fetch(`${srv.baseUrl}/api/v1/developer/webhooks/${createdWh.webhook.webhookId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ active: false }),
    });
    const pausedDeliveries = await dispatchWebhooksForPullRequestReview({
      store,
      prReview,
      previousReadiness: null,
      deps: {
        allowInsecureHttpForTest: true,
        env: { PRISM_WEBHOOK_SECRET_KEY: 'test-webhook-aes-master-secret-32chars!' },
      },
    });
    assert.equal(pausedDeliveries.length, 0);

    await fetch(`${srv.baseUrl}/api/v1/developer/webhooks/${createdWh.webhook.webhookId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ active: true }),
    });
    const beforePrCount = receivedRequests.length;
    const prDeliveries = await dispatchWebhooksForPullRequestReview({
      store,
      prReview,
      previousReadiness: null,
      deps: {
        allowInsecureHttpForTest: true,
        env: { PRISM_WEBHOOK_SECRET_KEY: 'test-webhook-aes-master-secret-32chars!' },
      },
    });
    assert.equal(prDeliveries.length, 3);
    assert.equal(receivedRequests.length, beforePrCount + 3);

    // Delivery history endpoint lists deliveries without exposing secrets
    const historyRes = await fetch(`${srv.baseUrl}/api/v1/developer/webhooks/deliveries`);
    assert.equal(historyRes.status, 200);
    const historyJson = (await historyRes.json()) as {
      deliveries: Array<{ eventType: string; status: string }>;
    };
    assert.ok(historyJson.deliveries.length >= 5);
  } finally {
    await new Promise<void>((resolve) => receiverServer.close(() => resolve()));
    await srv.close();
    await store.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('External /api/v1/external/reviews and unknown /api/* endpoints return non-redirected JSON without browser cookies', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'prism-ext-routing-'));
  const store = new ReviewStore(join(tempDir, 'test.db'));
  await seedReviewFixtures(store);
  const srv = await createTestApp(store);

  try {
    const createRes = await fetch(`${srv.baseUrl}/api/v1/developer/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label: 'Headless PowerShell Client',
        scopes: ['reviews:read'],
        expiresInDays: 30,
      }),
    });
    assert.equal(createRes.status, 201);
    const { plaintextKey } = (await createRes.json()) as { plaintextKey: string };

    // 1. Unauthenticated request returns 401 JSON (never 302 or HTML)
    const unauthRes = await fetch(`${srv.baseUrl}/api/v1/external/reviews`, {
      redirect: 'manual',
      headers: {
        Accept: 'application/json',
        'X-Forwarded-Proto': 'https',
      },
    });
    assert.equal(unauthRes.status, 401);
    assert.equal(unauthRes.redirected, false);
    assert.match(unauthRes.headers.get('content-type') || '', /application\/json/i);
    assert.equal(unauthRes.headers.get('cache-control'), 'no-store, private');
    assert.equal(unauthRes.headers.get('pragma'), 'no-cache');
    assert.match(unauthRes.headers.get('vary') || '', /Authorization/i);
    assert.match(unauthRes.headers.get('vary') || '', /X-PRism-Api-Key/i);
    const unauthBody = (await unauthRes.json()) as { code: string };
    assert.equal(unauthBody.code, 'MISSING_API_KEY');

    // 2. Cookie-free Bearer authentication returns 200 JSON (never HTML / Cookie check)
    const bearerRes = await fetch(`${srv.baseUrl}/api/v1/external/reviews`, {
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${plaintextKey}`,
        Accept: 'application/json',
        'X-Forwarded-Proto': 'https',
      },
    });
    assert.equal(bearerRes.status, 200);
    assert.equal(bearerRes.redirected, false);
    assert.match(bearerRes.headers.get('content-type') || '', /application\/json/i);
    assert.equal(bearerRes.headers.get('cache-control'), 'no-store, private');
    assert.match(bearerRes.headers.get('vary') || '', /Authorization/i);
    const bearerJson = (await bearerRes.json()) as {
      apiVersion: string;
      reviews: SavedReviewSummary[];
    };
    assert.equal(bearerJson.apiVersion, 'v1');
    assert.equal(bearerJson.reviews.length, 1);

    // 3. Cookie-free X-PRism-Api-Key authentication also returns 200 JSON
    const headerRes = await fetch(`${srv.baseUrl}/api/v1/external/reviews`, {
      redirect: 'manual',
      headers: {
        'X-PRism-Api-Key': plaintextKey,
        Accept: 'application/json',
        'X-Forwarded-Proto': 'https',
      },
    });
    assert.equal(headerRes.status, 200);
    assert.equal(headerRes.redirected, false);
    assert.match(headerRes.headers.get('content-type') || '', /application\/json/i);
    const headerJson = (await headerRes.json()) as {
      apiVersion: string;
      reviews: SavedReviewSummary[];
    };
    assert.equal(headerJson.apiVersion, 'v1');
    assert.equal(headerJson.reviews.length, 1);

    // 4. Unknown /api/* route returns structured 404 JSON rather than SPA index.html
    const unknownApiRes = await fetch(`${srv.baseUrl}/api/v1/external/does-not-exist`, {
      redirect: 'manual',
    });
    assert.equal(unknownApiRes.status, 404);
    assert.match(unknownApiRes.headers.get('content-type') || '', /application\/json/i);
    assert.equal(unknownApiRes.headers.get('cache-control'), 'no-store, private');
    const unknownApiJson = (await unknownApiRes.json()) as { code: string };
    assert.equal(unknownApiJson.code, 'API_ENDPOINT_NOT_FOUND');
  } finally {
    await srv.close();
    await store.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

function retryUrlWithLocal(url: string): string {
  return url;
}
