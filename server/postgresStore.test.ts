import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  DEFAULT_RENDER_SUPABASE_CA_PATH,
  PostgresDatabaseAdapter,
  type PgClientLike,
  type PgPoolLike,
  redactDatabaseUrlSecrets,
  resolvePostgresSslConfig,
  runPostgresMigrations,
  sanitizePgPoolErrorForLog,
  stripSslModeParam,
  translateSqliteParamsToPostgres,
} from './dbAdapter.ts';
import { ReviewStore, ReviewStoreError } from './reviewStore.ts';
import type { AnalysisRun, PullRequestAnalyzeResponse } from '../src/types.ts';
import { assessPullRequestMergeReadiness } from '../src/utils/prMergeReadiness.ts';

function replaceDollarParamsWithIndexedQuestion(sql: string): string {
  let out = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && sql[i + 1] === "'") {
        out += "''";
        i++;
        continue;
      }
      inSingle = !inSingle;
      out += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      if (inDouble && sql[i + 1] === '"') {
        out += '""';
        i++;
        continue;
      }
      inDouble = !inDouble;
      out += ch;
      continue;
    }
    if (ch === '$' && !inSingle && !inDouble && /\d/.test(sql[i + 1] || '')) {
      let num = '';
      let j = i + 1;
      while (j < sql.length && /\d/.test(sql[j])) {
        num += sql[j];
        j++;
      }
      out += `?${num}`;
      i = j - 1;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Stateful PostgreSQL-protocol test double backed by in-memory SQLite so real SQL
 * statements generated for Postgres ($1..$n, seq identity, advisory locks, migrations,
 * transactions, and int8-as-string row serialization) are executed & verified without
 * requiring network access or modifying any local SQLite files on disk.
 */
function createFakePostgresPool(): {
  pool: PgPoolLike;
  executedSql: string[];
  failNextQueryWith: (err: Error) => void;
} {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  const executedSql: string[] = [];
  let seqCounter = 1;
  let pendingError: Error | null = null;

  const rewritePgSqlForHarness = (
    rawSql: string
  ): { skip?: boolean; sql: string; fillSeq?: boolean; ignoreParams?: boolean } => {
    const trimmed = rawSql.trim();
    if (/^SELECT\s+pg_advisory_xact_lock\(/i.test(trimmed)) {
      return { sql: 'SELECT 1 AS pg_advisory_xact_lock', ignoreParams: true };
    }
    if (/^SELECT\s+1\s+AS\s+ok$/i.test(trimmed)) {
      return { sql: 'SELECT 1 AS ok' };
    }

    // Handle ALTER TABLE ... ADD COLUMN IF NOT EXISTS cleanly
    const alterMatch = trimmed.match(
      /^ALTER\s+TABLE\s+([a-z_]+)\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+([a-z_]+)\s+(.+)$/i
    );
    if (alterMatch) {
      const table = alterMatch[1];
      const col = alterMatch[2];
      let def = alterMatch[3].replace(/BIGINT\s+GENERATED\s+BY\s+DEFAULT\s+AS\s+IDENTITY/gi, 'INTEGER');
      const cols = sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (cols.some((c) => c.name === col)) {
        return { skip: true, sql: '' };
      }
      return { sql: `ALTER TABLE ${table} ADD COLUMN ${col} ${def}` };
    }

    let sql = trimmed
      .replace(/BIGINT\s+GENERATED\s+BY\s+DEFAULT\s+AS\s+IDENTITY/gi, 'INTEGER')
      .replace(/BIGINT\s+GENERATED\s+ALWAYS\s+AS\s+IDENTITY\s+PRIMARY\s+KEY/gi, 'INTEGER PRIMARY KEY AUTOINCREMENT')
      .replace(/\bBIGINT\b/gi, 'INTEGER');

    sql = replaceDollarParamsWithIndexedQuestion(sql);

    // Ensure seq auto-increments on inserts that omit seq
    const fillSeq = /^INSERT\s+INTO\s+(reviews|pull_request_reviews|pr_merge_readiness|developer_api_keys|developer_webhooks|webhook_deliveries)\b/i.test(
      sql
    );

    return { sql, fillSeq };
  };

  const serializePgRows = (rows: Record<string, unknown>[]): Record<string, unknown>[] => {
    const int8LikeCols = new Set([
      'seq',
      'id',
      'github_user_id',
      'created_at_ms',
      'expires_at_ms',
      'ai_explanation_count',
    ]);
    return rows.map((row) => {
      const copy: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(row)) {
        if (typeof v === 'bigint') {
          copy[k] = v.toString();
        } else if (typeof v === 'number' && int8LikeCols.has(k)) {
          // Simulate pg driver returning int8 / BIGINT / COUNT() as strings
          copy[k] = String(v);
        } else {
          copy[k] = v;
        }
      }
      return copy;
    });
  };

  const runQuery = async (text: string, values: unknown[] = []) => {
    executedSql.push(text.trim());
    if (pendingError) {
      const err = pendingError;
      pendingError = null;
      throw err;
    }

    const upper = text.trim().toUpperCase();
    if (upper === 'BEGIN' || upper === 'COMMIT' || upper === 'ROLLBACK') {
      sqlite.exec(upper === 'BEGIN' ? 'BEGIN IMMEDIATE' : upper);
      return { rows: [], rowCount: 0 };
    }

    const rewritten = rewritePgSqlForHarness(text);
    if (rewritten.skip) {
      return { rows: [], rowCount: 0 };
    }

    const boundValues = rewritten.ignoreParams ? [] : values;

    if (boundValues.length === 0 && !/^(SELECT|WITH|INSERT|UPDATE|DELETE)\b/i.test(rewritten.sql)) {
      sqlite.exec(rewritten.sql);
      return { rows: [], rowCount: 0 };
    }

    if (/^(SELECT|WITH)\b/i.test(rewritten.sql)) {
      const rows = sqlite
        .prepare(rewritten.sql)
        .all(...(boundValues as Array<null | number | bigint | string>)) as Record<string, unknown>[];
      return { rows: serializePgRows(rows), rowCount: rows.length };
    }

    const res = sqlite
      .prepare(rewritten.sql)
      .run(...(boundValues as Array<null | number | bigint | string>));

    if (rewritten.fillSeq) {
      const tableMatch = rewritten.sql.match(/^INSERT\s+INTO\s+([a-z_]+)/i);
      if (tableMatch) {
        sqlite.prepare(`UPDATE ${tableMatch[1]} SET seq = ? WHERE rowid = last_insert_rowid() AND seq IS NULL`).run(
          seqCounter++
        );
      }
    }

    return { rows: [], rowCount: Number(res.changes ?? 0) };
  };

  const pool: PgPoolLike = {
    async query(text, values) {
      return runQuery(text, values) as never;
    },
    async connect(): Promise<PgClientLike> {
      return {
        async query(text, values) {
          return runQuery(text, values) as never;
        },
        release() {},
      };
    },
    async end() {
      sqlite.close();
    },
  };

  return {
    pool,
    executedSql,
    failNextQueryWith(err: Error) {
      pendingError = err;
    },
  };
}

function makeSampleRun(overrides: Partial<AnalysisRun> = {}): AnalysisRun {
  return {
    id: 'pg-run-1001',
    title: 'services/auth.py (Python)',
    fileName: 'services/auth.py',
    language: 'python',
    source: 'Python 3.11 AST Engine',
    engine: 'Python 3.11 AST Engine',
    timestamp: '2026-12-02 10:00 UTC',
    linesAnalyzed: 32,
    durationMs: 11,
    qualityScore: 55,
    code: 'def check(raw):\n    return eval(raw)\n',
    status: 'blocked',
    findings: [
      {
        id: 'SEC-PY-002-2',
        ruleId: 'SEC-PY-002',
        title: 'Dynamic Code Execution via eval()/exec()',
        severity: 'critical',
        category: 'Security',
        line: 2,
        column: 12,
        lineContent: 'return eval(raw)',
        description: 'eval() executes arbitrary code.',
        recommendation: 'Use ast.literal_eval().',
        diffScope: 'in-diff',
        diffLineKind: 'added',
      },
    ],
    ...overrides,
  };
}

test('translateSqliteParamsToPostgres converts unquoted ? placeholders to $1..$n and skips string/identifier quotes', () => {
  const translated = translateSqliteParamsToPostgres(
    `SELECT * FROM reviews WHERE title = 'what? ''really?''' AND "col?name" = ? AND pull_number = ? AND status != '?'`
  );
  assert.equal(
    translated,
    `SELECT * FROM reviews WHERE title = 'what? ''really?''' AND "col?name" = $1 AND pull_number = $2 AND status != '?'`
  );
});

test('resolvePostgresSslConfig, stripSslModeParam, and redactDatabaseUrlSecrets enforce TLS and protect credentials', () => {
  assert.equal(
    resolvePostgresSslConfig('postgresql://postgres:pw@localhost:5432/prism_dev', {}),
    undefined
  );
  assert.equal(
    resolvePostgresSslConfig('postgresql://postgres:pw@127.0.0.1:5432/prism_dev?sslmode=disable', {}),
    undefined
  );

  const supabaseSsl = resolvePostgresSslConfig(
    'postgresql://postgres.ref:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres',
    {}
  );
  assert.deepEqual(supabaseSsl, { rejectUnauthorized: true });

  const noVerifySsl = resolvePostgresSslConfig(
    'postgresql://postgres.ref:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres',
    { DATABASE_SSL_REJECT_UNAUTHORIZED: 'false' }
  );
  assert.deepEqual(noVerifySsl, { rejectUnauthorized: false });

  const pemText = '-----BEGIN CERTIFICATE-----\nTESTCERT\n-----END CERTIFICATE-----';
  const pemSsl = resolvePostgresSslConfig('postgresql://postgres:pw@db.supabase.co:5432/postgres', {
    DATABASE_CA_CERT: pemText.replace(/\n/g, '\\n'),
  });
  assert.deepEqual(pemSsl, { rejectUnauthorized: true, ca: pemText });

  const b64Ssl = resolvePostgresSslConfig('postgresql://postgres:pw@db.supabase.co:5432/postgres', {
    DATABASE_CA_CERT: Buffer.from(pemText, 'utf8').toString('base64'),
  });
  assert.deepEqual(b64Ssl, { rejectUnauthorized: true, ca: pemText });

  assert.equal(
    stripSslModeParam('postgresql://user:pw@db.supabase.co:5432/postgres?sslmode=require&ssl=true&sslrootcert=/tmp/ca.crt&application_name=prism'),
    'postgresql://user:pw@db.supabase.co:5432/postgres?application_name=prism'
  );

  const rawDsn = 'postgresql://postgres.abc:SuperSecretPw123@aws-0-us-east-1.pooler.supabase.com:6543/postgres';
  const redacted = redactDatabaseUrlSecrets(`Failed connecting to ${rawDsn} and postgresql://other:pw@host/db`, rawDsn);
  assert.ok(!redacted.includes('SuperSecretPw123'));
  assert.ok(!redacted.includes('other:pw'));
  assert.ok(redacted.includes('[REDACTED_DATABASE_URL]'));
});

test('runPostgresMigrations uses advisory lock, runs inside transaction, tracks schema_migrations idempotently, and rolls back on failure', async () => {
  const { pool, executedSql, failNextQueryWith } = createFakePostgresPool();
  const adapter = new PostgresDatabaseAdapter(pool);

  const firstRun = await runPostgresMigrations(adapter);
  assert.deepEqual(firstRun, ['001_initial_schema', '002_ensure_columns_and_sequences']);
  assert.ok(executedSql.some((s) => s.includes('pg_advisory_xact_lock')));
  assert.ok(executedSql.includes('BEGIN'));
  assert.ok(executedSql.includes('COMMIT'));

  // Re-running skips already applied migrations
  const secondRun = await runPostgresMigrations(adapter);
  assert.deepEqual(secondRun, []);

  // Transaction rollback test on error
  failNextQueryWith(new Error('Simulated constraint violation'));
  await assert.rejects(
    () =>
      adapter.inTransaction(async (tx) => {
        await tx.run('SELECT 1');
      }),
    /Simulated constraint violation/
  );
  assert.equal(executedSql.at(-1), 'ROLLBACK');

  await adapter.close();
});

test('ReviewStore with PostgresDatabaseAdapter supports full persistence lifecycle, numeric coercion, parameterized SQL, and error redaction', async () => {
  const rawDsn = 'postgresql://postgres.proj:MySecretDatabasePassword@aws-0-us-east-1.pooler.supabase.com:6543/postgres';
  const { pool, executedSql, failNextQueryWith } = createFakePostgresPool();

  const store = await ReviewStore.create({
    databaseUrl: rawDsn,
    pgPool: pool,
    env: { NODE_ENV: 'production' },
  });

  try {
    assert.equal(store.backendType, 'postgres');
    assert.equal(await store.ping(), true);

    // 1. Reviews + AI Explanations + Comparison + PR search (including numeric pullNumber)
    const baseRun = makeSampleRun({
      id: 'pg-base-1',
      fileName: 'src/worker.py',
      filePath: 'src/worker.py',
      sourceType: 'github',
      repoFullName: 'acme/prism-pg',
      repoOwner: 'acme',
      repoName: 'prism-pg',
      pullNumber: 42,
      baseBranch: 'main',
      headBranch: 'feat/pg',
      baseSha: 'a'.repeat(40),
      headSha: 'b'.repeat(40),
      commitSha: 'a'.repeat(40),
    });
    const headRun = makeSampleRun({
      id: 'pg-head-1',
      fileName: 'src/worker.py',
      filePath: 'src/worker.py',
      sourceType: 'github',
      repoFullName: 'acme/prism-pg',
      repoOwner: 'acme',
      repoName: 'prism-pg',
      pullNumber: 42,
      baseBranch: 'main',
      headBranch: 'feat/pg',
      baseSha: 'a'.repeat(40),
      headSha: 'b'.repeat(40),
      commitSha: 'b'.repeat(40),
      qualityScore: 100,
      status: 'passed',
      findings: [],
    });

    await store.saveAnalysisRun(baseRun, '2026-12-01T10:00:00.000Z');
    await store.saveAnalysisRun(headRun, '2026-12-01T11:00:00.000Z');
    const explRes = await store.saveAiExplanations(
      'pg-base-1',
      'gemini-3.1-flash-lite',
      '2026-12-01T10:05:00.000Z',
      [
        {
          findingId: 'SEC-PY-002-2',
          simpleExplanation: 'Avoid eval.',
          whyItMatters: 'RCE risk.',
          remediationApproach: 'Use ast.literal_eval.',
        },
      ]
    );
    assert.deepEqual(explRes, { persisted: true, savedCount: 1 });

    const listedByPr = await store.listReviews({ q: '42' });
    assert.equal(listedByPr.length, 2);
    assert.equal(typeof listedByPr[0].analysisScore, 'number');
    assert.equal(typeof listedByPr[1].aiExplanationCount, 'number');
    assert.equal(listedByPr[1].aiExplanationCount, 1);

    const detail = await store.getReviewById('pg-base-1');
    assert.ok(detail);
    assert.equal(detail.aiExplanations?.count, 1);

    const comparison = await store.compareReviews('pg-base-1', 'pg-head-1');
    assert.equal(comparison.summary.resolvedCount, 1);

    // 2. PR batch + Merge Readiness + Organization Insights
    const prReview: PullRequestAnalyzeResponse = {
      prReviewId: 'pr-pg-42',
      owner: 'acme',
      repo: 'prism-pg',
      repoFullName: 'acme/prism-pg',
      pullNumber: 42,
      title: 'Add Postgres support',
      state: 'open',
      baseBranch: 'main',
      headBranch: 'feat/pg',
      baseSha: 'a'.repeat(40),
      headSha: 'b'.repeat(40),
      pinnedAt: '2026-12-01T11:00:00.000Z',
      analyzedAt: '2026-12-01T11:01:00.000Z',
      summary: {
        changedFilesInspected: 1,
        analyzedFilesCount: 1,
        skippedFilesCount: 0,
        errorFilesCount: 0,
        totalFindings: 0,
        inDiffFindingsCount: 0,
        contextPreexistingFindingsCount: 0,
        patchUnavailableFindingsCount: 0,
        differentialSummary: {
          comparedFilesCount: 1,
          newFindingsCount: 0,
          resolvedFindingsCount: 1,
          persistentFindingsCount: 0,
          severityChangedCount: 0,
        },
      },
      files: [
        {
          filename: 'src/worker.py',
          previousFilename: null,
          fileStatus: 'modified',
          languageLabel: 'Python',
          isSupportedPython: true,
          isBinary: false,
          isDeleted: false,
          isRenamed: false,
          patchAvailable: true,
          patchUnavailableReason: null,
          blobSha: 'c'.repeat(40),
          changedLineNumbers: [2],
          addedLineNumbers: [2],
          modifiedLineNumbers: [],
          analysisStatus: 'analyzed',
          analysisRun: headRun,
          findingCounts: { total: 0, inDiff: 0, contextPreexisting: 0, patchUnavailable: 0 },
          differential: {
            status: 'compared',
            reason: 'compared',
            message: 'Clean.',
            baseFilePath: 'src/worker.py',
            headFilePath: 'src/worker.py',
            baseCommitSha: 'a'.repeat(40),
            headCommitSha: 'b'.repeat(40),
            baseBlobSha: 'd'.repeat(40),
            comparison,
          },
          aiExplanations: { status: 'skipped-no-findings' },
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
      rateLimit: { remaining: 4999, resetAt: null },
      persisted: true,
    };
    prReview.mergeReadiness = assessPullRequestMergeReadiness(prReview);
    await store.savePullRequestReview(prReview);

    const restoredPr = await store.getPullRequestReviewById('pr-pg-42');
    assert.equal(restoredPr?.mergeReadiness?.status, 'READY FOR HUMAN REVIEW');
    assert.equal(restoredPr?.pullNumber, 42);

    const insights = await store.getOrganizationInsights({});
    assert.equal(insights.overview.analyzedRepositoriesCount, 1);
    assert.equal(insights.overview.reviewedPullRequestsCount, 1);
    assert.deepEqual(insights.availableRepositories, ['acme/prism-pg']);

    // 3. GitHub OAuth State, Session, Handoff, Flow Result
    await store.createOAuthState({
      state: 'st-pg-1',
      redirectUri: 'https://prism.example.com/api/v1/github/auth/callback',
      openerOrigin: 'https://prism.example.com',
      flowId: 'flow-pg-1',
      createdAtMs: 1000,
      expiresAtMs: Date.now() + 60_000,
    });
    const consumedState = await store.consumeOAuthState('st-pg-1');
    assert.equal(consumedState?.flowId, 'flow-pg-1');

    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    await store.upsertGitHubSession({
      sessionId: 'sess-pg-1',
      githubUserId: 9007199,
      login: 'pg-user',
      displayName: 'PG User',
      avatarUrl: null,
      scopes: ['contents:read'],
      tokenType: 'bearer',
      accessTokenEnc: 'v1:cipher',
      refreshTokenEnc: null,
      tokenExpiresAt: futureIso,
      createdAt: nowIso,
      updatedAt: nowIso,
      expiresAt: futureIso,
    });
    const loadedSess = await store.getGitHubSession('sess-pg-1');
    assert.equal(loadedSess?.githubUserId, 9007199);
    assert.equal(typeof loadedSess?.githubUserId, 'number');

    // 4. Developer API Keys & Webhooks
    await store.createDeveloperApiKey({
      keyId: 'key_pg_1',
      label: 'Render CI',
      keyPrefix: 'prism_live_pg000001',
      keyHash: 'h'.repeat(64),
      scopes: ['reviews:read'],
      rateLimitPerMin: 120,
      createdAtIso: nowIso,
      expiresAtIso: futureIso,
    });
    const authKey = await store.findDeveloperApiKeyForAuthByPrefix('prism_live_pg000001');
    assert.equal(authKey?.rateLimitPerMin, 120);
    assert.equal(typeof authKey?.rateLimitPerMin, 'number');

    await store.createDeveloperWebhook({
      webhookId: 'wh_pg_1',
      url: 'https://hooks.example.com/prism',
      description: 'PG webhook',
      events: ['review.completed'],
      secretEnc: 'v1:enc',
      secretPrefix: 'whsec_test',
      active: true,
      createdAtIso: nowIso,
    });
    const activeWh = await store.listActiveWebhooksForEvent('review.completed');
    assert.equal(activeWh.length, 1);

    await store.createWebhookDelivery({
      deliveryId: 'del_pg_1',
      webhookId: 'wh_pg_1',
      webhookUrl: 'https://hooks.example.com/prism',
      eventType: 'review.completed',
      eventId: 'evt_pg_1',
      payloadSummary: '{"analysisId":"pg-head-1"}',
      status: 'delivered',
      attemptCount: 1,
      maxAttempts: 3,
      httpStatus: 200,
      errorCode: null,
      errorMessage: null,
      nextRetryAt: null,
      lastAttemptAt: nowIso,
      createdAt: nowIso,
      durationMs: 18,
    });
    const deliveries = await store.listWebhookDeliveries();
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].httpStatus, 200);

    // 5. DB error messages never expose DATABASE_URL secrets
    failNextQueryWith(new Error(`Connection failed for ${rawDsn}`));
    await assert.rejects(
      () => store.listReviews(),
      (err: unknown) => {
        assert.ok(err instanceof ReviewStoreError);
        assert.ok(!err.message.includes('MySecretDatabasePassword'));
        return true;
      }
    );

    // Verify all parameterized queries translated ? -> $1 and none referenced SQLite-only rowid
    assert.ok(!executedSql.some((s) => /\browid\b/i.test(s)), 'PostgreSQL SQL must not use SQLite rowid');
    assert.ok(executedSql.some((s) => s.includes('$1')), 'Expected $1 parameterized PostgreSQL queries');
  } finally {
    await store.close();
    assert.equal(await store.ping(), false);
  }
});

test('Local SQLite development mode preserves existing SQLite data files untouched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prism-sqlite-preserve-'));
  const sentinelPath = join(dir, 'existing.db');
  try {
    // Create and populate an initial SQLite database
    const s1 = await ReviewStore.create({ dbPath: sentinelPath, env: {} });
    assert.equal(s1.backendType, 'sqlite');
    await s1.saveAnalysisRun(makeSampleRun({ id: 'keep-me-1' }), '2026-12-01T10:00:00.000Z');
    await s1.close();

    // Opening Postgres mode with DATABASE_URL must not alter or delete the local SQLite file
    const snapshotBefore = readFileSync(sentinelPath);
    const { pool } = createFakePostgresPool();
    const pgStore = await ReviewStore.create({
      dbPath: sentinelPath,
      databaseUrl: 'postgresql://postgres:pw@localhost:5432/prism_pg',
      pgPool: pool,
    });
    await pgStore.close();

    assert.equal(existsSync(sentinelPath), true);
    assert.deepEqual(readFileSync(sentinelPath), snapshotBefore);

    // Reopening SQLite preserves original data intact
    const s2 = await ReviewStore.create({ dbPath: sentinelPath, env: {} });
    const preserved = await s2.getReviewById('keep-me-1');
    assert.ok(preserved);
    assert.equal(preserved.analysisRun.id, 'keep-me-1');
    await s2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PostgresDatabaseAdapter attaches pool.on(error) listener and logs only sanitized idle-client errors', async () => {
  const rawDsn =
    'postgresql://postgres.proj:IdleSecretPassword99@aws-0-us-east-1.pooler.supabase.com:5432/postgres';

  const emitter = new EventEmitter();
  const emitterPool: PgPoolLike = {
    async query() {
      return { rows: [], rowCount: 0 };
    },
    async connect() {
      return {
        async query() {
          return { rows: [], rowCount: 0 };
        },
        release() {},
      };
    },
    async end() {},
    on(event, listener) {
      emitter.on(event, listener);
      return emitterPool;
    },
  };

  const adapter = new PostgresDatabaseAdapter(emitterPool, rawDsn);
  assert.equal(emitter.listenerCount('error'), 1);

  const loggedCalls: unknown[][] = [];
  const origConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    loggedCalls.push(args);
  };

  try {
    const idleErr = new Error(
      `Idle client dropped for ${rawDsn} password=TopSecretInline host=aws-0-us-east-1.pooler.supabase.com -----BEGIN CERTIFICATE-----\nCERTBODYSECRET\n-----END CERTIFICATE-----`
    ) as Error & { code?: string; config?: Record<string, unknown> };
    idleErr.code = 'ECONNRESET';
    idleErr.config = { password: 'HiddenObjectPassword', ca: 'HiddenCaCert' };

    // Must not throw an unhandled EventEmitter error or terminate the process
    assert.doesNotThrow(() => {
      emitter.emit('error', idleErr);
    });

    assert.equal(loggedCalls.length, 1);
    assert.equal(loggedCalls[0].length, 1);
    const loggedMessage = String(loggedCalls[0][0]);
    assert.ok(loggedMessage.startsWith('[PRism PostgreSQL pool] ECONNRESET:'));
    for (const forbidden of [
      'IdleSecretPassword99',
      'TopSecretInline',
      'HiddenObjectPassword',
      'HiddenCaCert',
      'CERTBODYSECRET',
      'pooler.supabase.com',
      'BEGIN CERTIFICATE',
    ]) {
      assert.ok(!loggedMessage.includes(forbidden), `Pool error log leaked ${forbidden}`);
    }

    const directSanitized = sanitizePgPoolErrorForLog(
      { code: '57P01', message: `terminating connection for ${rawDsn} sslrootcert=/secret/ca.crt` },
      rawDsn
    );
    assert.ok(directSanitized.startsWith('57P01:'));
    assert.ok(!directSanitized.includes('IdleSecretPassword99'));
    assert.ok(!directSanitized.includes('/secret/ca.crt'));

    // Also verify real pg.Pool mode attaches an error listener without connecting eagerly
    const realPoolAdapter = new PostgresDatabaseAdapter({
      databaseUrl: rawDsn,
      env: {},
    });
    const internalPool = (realPoolAdapter as unknown as { pool: EventEmitter }).pool;
    assert.ok(internalPool.listenerCount('error') >= 1);
    await realPoolAdapter.close();
  } finally {
    console.error = origConsoleError;
    await adapter.close();
  }
});

test('Production Supabase CA secret file (/etc/secrets/supabase-ca.crt) configures pg.Pool with strict TLS verification', async () => {
  assert.equal(DEFAULT_RENDER_SUPABASE_CA_PATH, '/etc/secrets/supabase-ca.crt');

  const dir = mkdtempSync(join(tmpdir(), 'prism-pg-ca-'));
  const caPath = join(dir, 'supabase-ca.crt');
  const pemText = '-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END CERTIFICATE-----';
  writeFileSync(caPath, `${pemText}\n`, 'utf8');

  const rawDsn =
    'postgresql://postgres.ref:SuperSecretPgPass@aws-0-us-east-1.pooler.supabase.com:5432/postgres?sslmode=require';

  try {
    // 1. Auto-loaded via caFilePath (defaulting to /etc/secrets/supabase-ca.crt in production)
    const sslFromSecretFile = resolvePostgresSslConfig(
      rawDsn,
      { NODE_ENV: 'production' },
      { caFilePath: caPath }
    );
    assert.deepEqual(sslFromSecretFile, {
      rejectUnauthorized: true,
      ca: pemText,
    });

    // 2. Loaded via DATABASE_CA_CERT_PATH and never allows disabling verification when CA is configured
    const sslFromEnvPath = resolvePostgresSslConfig(
      'postgresql://postgres.ref:SuperSecretPgPass@aws-0-us-east-1.pooler.supabase.com:5432/postgres?sslmode=no-verify',
      {
        NODE_ENV: 'production',
        DATABASE_CA_CERT_PATH: caPath,
        DATABASE_SSL_REJECT_UNAUTHORIZED: 'false',
      }
    );
    assert.deepEqual(sslFromEnvPath, {
      rejectUnauthorized: true,
      ca: pemText,
    });

    // 3. Actual PostgresDatabaseAdapter configures pg.Pool options.ssl and strips conflicting URL params
    const realPoolAdapter = new PostgresDatabaseAdapter({
      databaseUrl: rawDsn,
      env: { NODE_ENV: 'production' },
      caFilePath: caPath,
    });
    const internalPool = (realPoolAdapter as unknown as {
      pool: { options?: { ssl?: unknown; connectionString?: string } };
    }).pool;
    assert.deepEqual(internalPool.options?.ssl, {
      rejectUnauthorized: true,
      ca: pemText,
    });
    assert.equal(
      internalPool.options?.connectionString,
      'postgresql://postgres.ref:SuperSecretPgPass@aws-0-us-east-1.pooler.supabase.com:5432/postgres'
    );
    await realPoolAdapter.close();

    // 4. Malformed or missing CA cert fails closed without exposing secrets
    const invalidCaPath = join(dir, 'invalid-ca.crt');
    writeFileSync(invalidCaPath, 'NOT_A_VALID_CERTIFICATE', 'utf8');
    assert.throws(
      () =>
        resolvePostgresSslConfig(
          rawDsn,
          { NODE_ENV: 'production', DATABASE_CA_CERT_PATH: invalidCaPath }
        ),
      /not valid PEM content/
    );
    assert.throws(
      () =>
        resolvePostgresSslConfig(
          rawDsn,
          { NODE_ENV: 'production', DATABASE_CA_CERT_PATH: join(dir, 'missing.crt') }
        ),
      /does not exist/
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'Live PostgreSQL integration check (executed only when TEST_DATABASE_URL is configured)',
  { skip: !process.env.TEST_DATABASE_URL },
  async () => {
    const store = await ReviewStore.create({
      databaseUrl: process.env.TEST_DATABASE_URL,
      env: process.env,
    });
    try {
      assert.equal(store.backendType, 'postgres');
      assert.equal(await store.ping(), true);
    } finally {
      await store.close();
    }
  }
);
