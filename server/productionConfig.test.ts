import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import express from 'express';
import { registerDeveloperApiRoutes } from './developerApiRoutes.ts';
import { getAllowedOrigins } from './githubAuth.ts';
import {
  buildProductionHealthPayload,
  collectProductionStartupWarnings,
  inspectStorageConfig,
  isAnalyzerScriptPresent,
  resolveSqliteJournalMode,
} from './productionConfig.ts';
import { ReviewStore } from './reviewStore.ts';

test('resolveSqliteJournalMode and inspectStorageConfig detect ephemeral production risk safely', () => {
  assert.equal(resolveSqliteJournalMode({}), 'WAL');
  assert.equal(resolveSqliteJournalMode({ PRISM_SQLITE_JOURNAL_MODE: 'delete' }), 'DELETE');
  assert.equal(resolveSqliteJournalMode({ PRISM_SQLITE_JOURNAL_MODE: 'truncate' }), 'TRUNCATE');
  assert.equal(resolveSqliteJournalMode({ PRISM_SQLITE_JOURNAL_MODE: 'MEMORY; DROP TABLE' }), 'WAL');

  const prodDefault = inspectStorageConfig({ NODE_ENV: 'production' }, true);
  assert.equal(prodDefault.storageMode, 'default-local');
  assert.equal(prodDefault.ephemeralStorageWarning, true);

  const prodMounted = inspectStorageConfig(
    {
      NODE_ENV: 'production',
      PRISM_DB_PATH: '/mnt/prism-data/prism-reviews.db',
      PRISM_SQLITE_JOURNAL_MODE: 'DELETE',
    },
    true
  );
  assert.equal(prodMounted.storageMode, 'custom-path');
  assert.equal(prodMounted.journalMode, 'DELETE');
  assert.equal(prodMounted.ephemeralStorageWarning, false);

  const prodPg = inspectStorageConfig(
    {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://postgres:secret@db.example.supabase.co:5432/postgres',
    },
    true
  );
  assert.equal(prodPg.storageMode, 'postgres-database-url');
  assert.equal(prodPg.ephemeralStorageWarning, false);

  const devDefault = inspectStorageConfig({ NODE_ENV: 'development' }, true);
  assert.equal(devDefault.ephemeralStorageWarning, false);
});

test('getAllowedOrigins parses APP_URL and comma-separated PRISM_ALLOWED_ORIGINS safely', () => {
  const origins = getAllowedOrigins({
    APP_URL: 'https://prism-api-demo.run.app/trailing',
    PRISM_ALLOWED_ORIGINS: 'https://api.example.com, javascript:alert(1), https://prism.example.com/path, invalid-url',
  });
  assert.ok(origins.includes('https://prism-api-demo.run.app'));
  assert.ok(origins.includes('https://api.example.com'));
  assert.ok(origins.includes('https://prism.example.com'));
  assert.ok(!origins.some((o) => o.includes('javascript:')));
});

test('ReviewStore.ping reflects live DB connectivity and respects PRISM_SQLITE_JOURNAL_MODE', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'prism-prod-store-'));
  const prevJournal = process.env.PRISM_SQLITE_JOURNAL_MODE;
  process.env.PRISM_SQLITE_JOURNAL_MODE = 'DELETE';
  try {
    const dbPath = join(tempDir, 'reviews.db');
    const store = new ReviewStore(dbPath);
    assert.equal(await store.ping(), true);
    await store.close();
    assert.equal(await store.ping(), false);
  } finally {
    if (prevJournal === undefined) {
      delete process.env.PRISM_SQLITE_JOURNAL_MODE;
    } else {
      process.env.PRISM_SQLITE_JOURNAL_MODE = prevJournal;
    }
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('buildProductionHealthPayload and startup warnings expose readiness status without leaking secrets', async () => {
  const secretSentinelEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    APP_URL: 'https://prism-api.example.run.app',
    DATABASE_URL: 'postgresql://postgres.proj:super_secret_pg_pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres',
    PRISM_DB_PATH: '/mnt/prism-data/prism-reviews.db',
    GEMINI_API_KEY: 'AIzaSyTestSecretShouldNeverLeak',
    GITHUB_CLIENT_ID: 'Iv1.testclient',
    GITHUB_CLIENT_SECRET: 'gh_secret_never_leak',
    GITHUB_TOKEN_SECRET: 'token_secret_32_chars_minimum_abc',
    SESSION_SECRET: 'session_secret_32_chars_minimum_xyz',
    PRISM_WEBHOOK_SECRET_KEY: 'webhook_secret_32_chars_minimum_123',
  };

  const healthy = await buildProductionHealthPayload({
    env: secretSentinelEnv,
    reviewStore: { backendType: 'postgres', ping: async () => true },
    externalFastApiUrl: '',
    analyzerScriptReady: isAnalyzerScriptPresent(process.cwd()),
    githubOAuthConfigured: true,
    aiModel: 'gemini-3.1-flash-lite',
    aiTimeoutMs: 60000,
    nowIso: '2026-12-03T00:00:00.000Z',
  });

  assert.equal(healthy.status, 'ok');
  assert.equal(healthy.ready, true);
  assert.equal(healthy.storage, 'PostgreSQL');
  assert.equal(healthy.storageMode, 'postgres-database-url');
  assert.equal(healthy.databaseReachable, true);
  assert.equal(healthy.ephemeralStorageWarning, false);
  assert.equal(healthy.webhookEncryptionConfigured, true);
  assert.equal(healthy.cookieFreeApiReady, true);
  assert.equal(collectProductionStartupWarnings(healthy, secretSentinelEnv).length, 0);

  const serialized = JSON.stringify(healthy);
  for (const forbidden of [
    'AIzaSyTestSecretShouldNeverLeak',
    'gh_secret_never_leak',
    'token_secret_32_chars_minimum_abc',
    'session_secret_32_chars_minimum_xyz',
    'webhook_secret_32_chars_minimum_123',
    '/mnt/prism-data/prism-reviews.db',
    'super_secret_pg_pw',
    'pooler.supabase.com',
  ]) {
    assert.ok(!serialized.includes(forbidden), `Health payload leaked ${forbidden}`);
  }

  const degraded = await buildProductionHealthPayload({
    env: { NODE_ENV: 'production' },
    reviewStore: { backendType: 'sqlite', ping: async () => false },
    externalFastApiUrl: '',
    analyzerScriptReady: false,
    githubOAuthConfigured: false,
    aiModel: 'gemini-3.1-flash-lite',
    aiTimeoutMs: 60000,
  });
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.ready, false);
  const warnings = collectProductionStartupWarnings(degraded, { NODE_ENV: 'production' });
  assert.ok(warnings.length >= 3);
});

test('Production health endpoints (/api/v1/health/ready, /api/v1/health) and cookie-free external API routing work end-to-end over HTTP', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'prism-prod-http-'));
  const store = new ReviewStore(join(tempDir, 'prod.db'));
  let activeStore: ReviewStore | null = store;

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());

  app.get('/api/v1/health/live', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, private');
    res.status(200).json({ status: 'ok', cookieFreeApiReady: true });
  });
  const sendReadiness = async (_req: express.Request, res: express.Response) => {
    const payload = await buildProductionHealthPayload({
      env: {
        NODE_ENV: 'production',
        PRISM_DB_PATH: join(tempDir, 'prod.db'),
        PRISM_WEBHOOK_SECRET_KEY: 'prod-webhook-key-32-chars-minimum!',
      },
      reviewStore: activeStore,
      externalFastApiUrl: '',
      analyzerScriptReady: true,
      githubOAuthConfigured: false,
      aiModel: 'gemini-3.1-flash-lite',
      aiTimeoutMs: 60000,
    });
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');
    res.status(payload.ready ? 200 : 503).json(payload);
  };
  app.get('/api/v1/health', sendReadiness);
  app.get('/api/v1/health/ready', sendReadiness);

  registerDeveloperApiRoutes(app, store, {
    env: { ...process.env, PRISM_WEBHOOK_SECRET_KEY: 'prod-webhook-key-32-chars-minimum!' },
  });

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const liveRes = await fetch(`${baseUrl}/api/v1/health/live`);
    assert.equal(liveRes.status, 200);
    assert.equal(liveRes.headers.get('cache-control'), 'no-store, private');

    for (const path of ['/api/v1/health', '/api/v1/health/ready']) {
      const healthRes = await fetch(`${baseUrl}${path}`);
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.headers.get('cache-control'), 'no-store, private');
      const healthJson = (await healthRes.json()) as {
        status: string;
        ready: boolean;
        databaseReachable: boolean;
      };
      assert.equal(healthJson.status, 'ok');
      assert.equal(healthJson.ready, true);
      assert.equal(healthJson.databaseReachable, true);
    }

    // Public ingress rejects external API callers lacking a PRism API key
    const unauthApi = await fetch(`${baseUrl}/api/v1/external/reviews`, { redirect: 'manual' });
    assert.equal(unauthApi.status, 401);
    assert.equal(((await unauthApi.json()) as { code: string }).code, 'MISSING_API_KEY');

    // After closing DB, /api/v1/health/ready and /api/v1/health return 503 degraded
    await store.close();
    const downReadyRes = await fetch(`${baseUrl}/api/v1/health/ready`);
    assert.equal(downReadyRes.status, 503);
    const downJson = (await downReadyRes.json()) as {
      status: string;
      ready: boolean;
      databaseReachable: boolean;
      storage: string;
    };
    assert.equal(downJson.status, 'degraded');
    assert.equal(downJson.ready, false);
    assert.equal(downJson.databaseReachable, false);
    assert.equal(downJson.storage, 'unavailable');

    // When startup DB init fails (reviewStore === null), /api/v1/health/ready also returns 503
    activeStore = null;
    const nullStoreReadyRes = await fetch(`${baseUrl}/api/v1/health/ready`);
    assert.equal(nullStoreReadyRes.status, 503);
    const nullStoreJson = (await nullStoreReadyRes.json()) as {
      status: string;
      ready: boolean;
      databaseReachable: boolean;
    };
    assert.equal(nullStoreJson.status, 'degraded');
    assert.equal(nullStoreJson.ready, false);
    assert.equal(nullStoreJson.databaseReachable, false);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('render.yaml uses readiness health check and preserves strict TLS verification by default', () => {
  const renderYaml = readFileSync(resolve(process.cwd(), 'render.yaml'), 'utf8');
  assert.match(renderYaml, /healthCheckPath:\s*\/api\/v1\/health\/ready\b/);
  assert.doesNotMatch(renderYaml, /DATABASE_SSL_REJECT_UNAUTHORIZED\s*:\s*['"]?false/i);
  assert.match(renderYaml, /DATABASE_CA_CERT/);
});
