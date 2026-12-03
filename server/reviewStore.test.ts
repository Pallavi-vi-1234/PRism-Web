import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AiFindingExplanation, AnalysisRun, PullRequestAnalyzeResponse } from '../src/types.ts';
import { assessPullRequestMergeReadiness } from '../src/utils/prMergeReadiness.ts';
import { compareSavedReviews } from '../src/utils/reviewComparison.ts';
import { ReviewStore, ReviewStoreError } from './reviewStore.ts';

function createTempDbPath(): { dir: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'prism-sqlite-test-'));
  return { dir, dbPath: join(dir, 'reviews.db') };
}

function makeSampleRun(overrides: Partial<AnalysisRun> = {}): AnalysisRun {
  return {
    id: 'ast-run-1001',
    title: 'services/auth_service.py (Python)',
    fileName: 'services/auth_service.py',
    language: 'python',
    source: 'Python 3.11 AST Engine',
    engine: 'Python 3.11 AST Engine',
    timestamp: '2026-11-18 14:30 UTC',
    linesAnalyzed: 35,
    durationMs: 14,
    qualityScore: 54,
    code: 'def check(x):\n    return eval(x)\n',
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
        lineContent: 'return eval(x)',
        description: 'Use of eval() executes arbitrary expressions.',
        recommendation: 'Replace eval() with ast.literal_eval().',
        suggestedFix: 'return ast.literal_eval(x)',
      },
      {
        id: 'REL-PY-001-8',
        ruleId: 'REL-PY-001',
        title: 'Bare except clause catches system-exiting exceptions',
        severity: 'medium',
        category: 'Reliability',
        line: 8,
        column: 1,
        lineContent: 'except:',
        description: 'Bare except catches KeyboardInterrupt.',
        recommendation: 'Catch specific exceptions.',
      },
    ],
    ...overrides,
  };
}

test('ReviewStore persists analysis runs and AI explanations separately and restores exact IDs across reopen', async () => {
  const { dir, dbPath } = createTempDbPath();
  try {
    const store1 = new ReviewStore(dbPath);
    const run = makeSampleRun();
    const saved = await store1.saveAnalysisRun(run, '2026-11-18T14:30:00.000Z');

    assert.equal(saved.analysisId, 'ast-run-1001');
    assert.deepEqual(saved.severityCounts, { critical: 1, high: 0, medium: 1, low: 0 });
    assert.equal(saved.analysisScore, 54);

    const explanations: AiFindingExplanation[] = [
      {
        findingId: 'SEC-PY-002-2',
        simpleExplanation: 'eval executes untrusted strings.',
        whyItMatters: 'Remote code execution risk.',
        remediationApproach: 'Use ast.literal_eval for literal parsing.',
        correctedCodeExample: 'return ast.literal_eval(x)',
      },
      {
        findingId: 'HALLUCINATED-FINDING-999',
        simpleExplanation: 'Should be ignored because finding ID does not exist in review.',
        whyItMatters: 'N/A',
        remediationApproach: 'N/A',
      },
    ];

    const explSave = await store1.saveAiExplanations(
      'ast-run-1001',
      'gemini-3.1-flash-lite',
      '2026-11-18T14:31:00.000Z',
      explanations
    );
    assert.deepEqual(explSave, { persisted: true, savedCount: 1 });
    await store1.close();

    // Reopen from fresh SQLite handle to verify true on-disk persistence
    const store2 = new ReviewStore(dbPath);
    const detail = await store2.getReviewById('ast-run-1001');
    assert.ok(detail);
    assert.equal(detail.analysisRun.id, 'ast-run-1001');
    assert.equal(detail.analysisRun.code, run.code);
    assert.equal(detail.analysisRun.qualityScore, 54);
    assert.equal(detail.analysisRun.findings.length, 2);
    assert.equal(detail.analysisRun.findings[0].id, 'SEC-PY-002-2');
    assert.equal(detail.analysisRun.findings[1].id, 'REL-PY-001-8');
    assert.ok(detail.aiExplanations);
    assert.equal(detail.aiExplanations.model, 'gemini-3.1-flash-lite');
    assert.equal(detail.aiExplanations.count, 1);
    assert.equal(
      detail.aiExplanations.byFindingId['SEC-PY-002-2'].simpleExplanation,
      'eval executes untrusted strings.'
    );
    assert.equal(detail.aiExplanations.byFindingId['HALLUCINATED-FINDING-999'], undefined);
    await store2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ReviewStore rejects DEMO DATA records and unknown analysis IDs for AI explanations', async () => {
  const { dir, dbPath } = createTempDbPath();
  const store = new ReviewStore(dbPath);
  try {
    await assert.rejects(
      () => store.saveAnalysisRun(makeSampleRun({ id: 'demo-1', source: 'DEMO DATA' })),
      (err: unknown) => err instanceof ReviewStoreError && err.code === 'DEMO_DATA_REJECTED'
    );

    const missingExpl = await store.saveAiExplanations(
      'non-existent-run',
      'gemini-3.1-flash-lite',
      '2026-11-18T15:00:00.000Z',
      [
        {
          findingId: 'SEC-PY-002-2',
          simpleExplanation: 'Test',
          whyItMatters: 'Test',
          remediationApproach: 'Test',
        },
      ]
    );
    assert.deepEqual(missingExpl, { persisted: false, savedCount: 0 });
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ReviewStore listReviews supports filename, date, and severity parameterized filters and validates bad inputs', async () => {
  const { dir, dbPath } = createTempDbPath();
  const store = new ReviewStore(dbPath);
  try {
    await store.saveAnalysisRun(
      makeSampleRun({
        id: 'run-alpha',
        fileName: 'services/auth.py',
        timestamp: '2026-11-10 09:00 UTC',
        qualityScore: 45,
        status: 'blocked',
      }),
      '2026-11-10T09:00:00.000Z'
    );

    await store.saveAnalysisRun(
      makeSampleRun({
        id: 'run-beta',
        fileName: 'workers/billing.py',
        timestamp: '2026-11-19 11:00 UTC',
        qualityScore: 88,
        status: 'changes-requested',
        findings: [
          {
            id: 'REL-PY-001-12',
            ruleId: 'REL-PY-001',
            title: 'Bare except',
            severity: 'medium',
            category: 'Reliability',
            line: 12,
            column: 1,
            lineContent: 'except:',
            description: 'Bare except.',
            recommendation: 'Specify exception.',
          },
        ],
      }),
      '2026-11-19T11:00:00.000Z'
    );

    assert.equal((await store.listReviews()).length, 2);
    assert.equal((await store.listReviews({ fileName: 'billing' })).length, 1);
    assert.equal((await store.listReviews({ fileName: 'billing' }))[0].analysisId, 'run-beta');
    assert.equal((await store.listReviews({ dateFrom: '2026-11-15', dateTo: '2026-11-20' })).length, 1);
    assert.equal((await store.listReviews({ severity: 'critical' })).length, 1);
    assert.equal((await store.listReviews({ severity: 'critical' }))[0].analysisId, 'run-alpha');
    assert.equal((await store.listReviews({ severity: 'medium' })).length, 2);

    await assert.rejects(
      () => store.listReviews({ dateFrom: '11/19/2026' }),
      (err: unknown) => err instanceof ReviewStoreError && err.code === 'INVALID_DATE_FILTER'
    );
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ReviewStore compareReviews compares two persisted reviews deterministically', async () => {
  const { dir, dbPath } = createTempDbPath();
  const store = new ReviewStore(dbPath);
  try {
    await store.saveAnalysisRun(
      makeSampleRun({
        id: 'rev-v1',
        qualityScore: 54,
      }),
      '2026-11-18T10:00:00.000Z'
    );

    await store.saveAnalysisRun(
      makeSampleRun({
        id: 'rev-v2',
        qualityScore: 76,
        status: 'changes-requested',
        findings: [
          {
            id: 'REL-PY-001-14',
            ruleId: 'REL-PY-001',
            title: 'Bare except clause catches system-exiting exceptions',
            severity: 'high',
            category: 'Reliability',
            line: 14,
            column: 1,
            lineContent: 'except:',
            description: 'Bare except catches KeyboardInterrupt.',
            recommendation: 'Catch specific exceptions.',
          },
          {
            id: 'PERF-PY-001-22',
            ruleId: 'PERF-PY-001',
            title: 'Inefficient len() == 0 check',
            severity: 'low',
            category: 'Performance',
            line: 22,
            column: 4,
            lineContent: 'if len(items) == 0:',
            description: 'Use truthiness check.',
            recommendation: 'Use if not items:.',
          },
        ],
      }),
      '2026-11-18T12:00:00.000Z'
    );

    const diff = await store.compareReviews('rev-v1', 'rev-v2');
    assert.equal(diff.summary.resolvedCount, 1); // SEC-PY-002-2 resolved
    assert.equal(diff.summary.newCount, 1); // PERF-PY-001-22 added
    assert.equal(diff.summary.severityChangedCount, 1); // REL-PY-001 medium -> high, shifted 8 -> 14
    assert.equal(diff.summary.qualityScoreDelta, 22);
    assert.equal(diff.severityChanges[0].lineDelta, 6);

    await assert.rejects(
      () => store.compareReviews('rev-v1', 'missing-id'),
      (err: unknown) => err instanceof ReviewStoreError && err.code === 'TARGET_REVIEW_NOT_FOUND'
    );
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ReviewStore migrates legacy local SQLite DB idempotently without losing existing reviews or AI explanations', async () => {
  const { dir, dbPath } = createTempDbPath();
  try {
    // Simulate a pre-GitHub-Phase-1 SQLite schema without provenance columns
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE reviews (
        analysis_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        file_name TEXT NOT NULL,
        language TEXT NOT NULL,
        source TEXT NOT NULL,
        engine TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        created_at_iso TEXT NOT NULL,
        lines_analyzed INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        analysis_score INTEGER NOT NULL,
        status TEXT NOT NULL,
        critical_count INTEGER NOT NULL DEFAULT 0,
        high_count INTEGER NOT NULL DEFAULT 0,
        medium_count INTEGER NOT NULL DEFAULT 0,
        low_count INTEGER NOT NULL DEFAULT 0,
        source_code TEXT NOT NULL,
        findings_json TEXT NOT NULL
      );
      CREATE TABLE ai_explanations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        analysis_id TEXT NOT NULL,
        finding_id TEXT NOT NULL,
        model TEXT NOT NULL,
        generated_at TEXT NOT NULL,
        simple_explanation TEXT NOT NULL,
        why_it_matters TEXT NOT NULL,
        remediation_approach TEXT NOT NULL,
        corrected_code_example TEXT,
        FOREIGN KEY (analysis_id) REFERENCES reviews(analysis_id) ON DELETE CASCADE,
        UNIQUE (analysis_id, finding_id)
      );
    `);

    const legacyRun = makeSampleRun({ id: 'legacy-run-1' });
    legacyDb
      .prepare(
        `INSERT INTO reviews (
          analysis_id, title, file_name, language, source, engine, timestamp, created_at_iso,
          lines_analyzed, duration_ms, analysis_score, status,
          critical_count, high_count, medium_count, low_count, source_code, findings_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        legacyRun.id,
        legacyRun.title,
        legacyRun.fileName,
        legacyRun.language,
        legacyRun.source,
        legacyRun.engine!,
        legacyRun.timestamp,
        '2026-11-17T08:00:00.000Z',
        legacyRun.linesAnalyzed,
        legacyRun.durationMs,
        legacyRun.qualityScore,
        legacyRun.status,
        1,
        0,
        1,
        0,
        legacyRun.code,
        JSON.stringify(legacyRun.findings)
      );

    legacyDb
      .prepare(
        `INSERT INTO ai_explanations (
          analysis_id, finding_id, model, generated_at,
          simple_explanation, why_it_matters, remediation_approach, corrected_code_example
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        legacyRun.id,
        'SEC-PY-002-2',
        'gemini-3.1-flash-lite',
        '2026-11-17T08:01:00.000Z',
        'Preserved explanation',
        'Preserved rationale',
        'Preserved fix',
        'return ast.literal_eval(x)'
      );
    legacyDb.close();

    // Open with ReviewStore (runs idempotent migration)
    const migratedStore = new ReviewStore(dbPath);
    const restored = await migratedStore.getReviewById('legacy-run-1');
    assert.ok(restored);
    assert.equal(restored.analysisRun.sourceType, 'local');
    assert.equal(restored.analysisRun.findings.length, 2);
    assert.ok(restored.aiExplanations);
    assert.equal(restored.aiExplanations.count, 1);
    assert.equal(
      restored.aiExplanations.byFindingId['SEC-PY-002-2'].simpleExplanation,
      'Preserved explanation'
    );
    await migratedStore.close();

    // Opening a second time remains idempotent
    const reopenedStore = new ReviewStore(dbPath);
    assert.equal((await reopenedStore.listReviews()).length, 1);
    await reopenedStore.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ReviewStore consumeAuthHandoff enforces single-use, expiry, and origin match', async () => {
  const { dir, dbPath } = createTempDbPath();
  const store = new ReviewStore(dbPath);
  try {
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const expIso = new Date(now + 3_600_000).toISOString();

    for (const sid of ['sess-1', 'sess-2']) {
      await store.upsertGitHubSession({
        sessionId: sid,
        githubUserId: 1001,
        login: 'test-user',
        displayName: 'Test User',
        avatarUrl: null,
        scopes: [],
        tokenType: 'bearer',
        accessTokenEnc: 'v1:test',
        refreshTokenEnc: null,
        tokenExpiresAt: expIso,
        createdAt: nowIso,
        updatedAt: nowIso,
        expiresAt: expIso,
      });
    }

    await store.createAuthHandoff({
      handoffCode: 'handoff-abc',
      sessionId: 'sess-1',
      openerOrigin: 'http://localhost:3000',
      expiresAtMs: now + 60_000,
    });

    // Wrong origin consumes & rejects
    assert.equal(await store.consumeAuthHandoff('handoff-abc', 'https://evil.example', now), null);
    assert.equal(await store.consumeAuthHandoff('handoff-abc', 'http://localhost:3000', now), null);

    // Valid single-use consumption
    await store.createAuthHandoff({
      handoffCode: 'handoff-xyz',
      sessionId: 'sess-2',
      openerOrigin: 'http://localhost:3000',
      expiresAtMs: now + 60_000,
    });
    assert.deepEqual(
      await store.consumeAuthHandoff('handoff-xyz', 'http://localhost:3000', now),
      { sessionId: 'sess-2' }
    );
    // Replay rejected
    assert.equal(await store.consumeAuthHandoff('handoff-xyz', 'http://localhost:3000', now), null);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ReviewStore persists full GitHub provenance including sourceRevision, supports repo/path search, and restores AI explanations', async () => {
  const { dir, dbPath } = createTempDbPath();
  try {
    const store1 = new ReviewStore(dbPath);
    const ghRun = makeSampleRun({
      id: 'gh-run-2001',
      title: 'octo-org/DocuMind-Android · scripts/auth_helper.py @ deadbee',
      fileName: 'scripts/auth_helper.py',
      sourceType: 'github',
      repoFullName: 'octo-org/DocuMind-Android',
      branch: 'main',
      commitSha: 'deadbeef1234567890abcdef1234567890abcdef',
      filePath: 'scripts/auth_helper.py',
      sourceRevision: 'cafe1234567890abcdef1234567890abcdef1234',
    });

    const summary = await store1.saveAnalysisRun(ghRun, '2026-11-19T12:00:00.000Z');
    assert.equal(summary.sourceType, 'github');
    assert.equal(summary.repoFullName, 'octo-org/DocuMind-Android');
    assert.equal(summary.branch, 'main');
    assert.equal(summary.commitSha, 'deadbeef1234567890abcdef1234567890abcdef');
    assert.equal(summary.filePath, 'scripts/auth_helper.py');
    assert.equal(summary.sourceRevision, 'cafe1234567890abcdef1234567890abcdef1234');

    await store1.saveAiExplanations('gh-run-2001', 'gemini-3.1-flash-lite', '2026-11-19T12:01:00.000Z', [
      {
        findingId: 'SEC-PY-002-2',
        simpleExplanation: 'Avoid eval() on repo inputs.',
        whyItMatters: 'Allows arbitrary code execution.',
        remediationApproach: 'Use ast.literal_eval.',
      },
    ]);
    await store1.close();

    const store2 = new ReviewStore(dbPath);
    // Search matches repoFullName, commitSha prefix, and filePath
    assert.equal((await store2.listReviews({ q: 'DocuMind-Android' })).length, 1);
    assert.equal((await store2.listReviews({ q: 'deadbeef' })).length, 1);
    assert.equal((await store2.listReviews({ q: 'scripts/auth_helper.py' })).length, 1);

    const restored = await store2.getReviewById('gh-run-2001');
    assert.ok(restored);
    assert.equal(restored.summary.sourceRevision, 'cafe1234567890abcdef1234567890abcdef1234');
    assert.equal(restored.analysisRun.sourceType, 'github');
    assert.equal(restored.analysisRun.repoFullName, 'octo-org/DocuMind-Android');
    assert.equal(restored.analysisRun.branch, 'main');
    assert.equal(restored.analysisRun.commitSha, 'deadbeef1234567890abcdef1234567890abcdef');
    assert.equal(restored.analysisRun.filePath, 'scripts/auth_helper.py');
    assert.equal(restored.analysisRun.sourceRevision, 'cafe1234567890abcdef1234567890abcdef1234');
    assert.equal(restored.aiExplanations?.byFindingId['SEC-PY-002-2'].simpleExplanation, 'Avoid eval() on repo inputs.');
    await store2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ReviewStore Phase 4.3 migrates pre-4.3 schema idempotently, persists PR provenance + diffScope + comparison, and stores PR review runs', async () => {
  const { dir, dbPath } = createTempDbPath();
  try {
    // 1. Create a pre-4.3 schema (with Phase 1-3 provenance columns, without Phase 4.3 PR columns)
    const pre43Db = new DatabaseSync(dbPath);
    pre43Db.exec(`
      CREATE TABLE reviews (
        analysis_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        file_name TEXT NOT NULL,
        language TEXT NOT NULL,
        source TEXT NOT NULL,
        engine TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        created_at_iso TEXT NOT NULL,
        lines_analyzed INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        analysis_score INTEGER NOT NULL,
        status TEXT NOT NULL,
        critical_count INTEGER NOT NULL DEFAULT 0,
        high_count INTEGER NOT NULL DEFAULT 0,
        medium_count INTEGER NOT NULL DEFAULT 0,
        low_count INTEGER NOT NULL DEFAULT 0,
        source_code TEXT NOT NULL,
        findings_json TEXT NOT NULL,
        source_type TEXT NOT NULL DEFAULT 'local',
        repo_full_name TEXT,
        branch TEXT,
        commit_sha TEXT,
        file_path TEXT,
        source_revision TEXT
      );
      CREATE TABLE ai_explanations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        analysis_id TEXT NOT NULL,
        finding_id TEXT NOT NULL,
        model TEXT NOT NULL,
        generated_at TEXT NOT NULL,
        simple_explanation TEXT NOT NULL,
        why_it_matters TEXT NOT NULL,
        remediation_approach TEXT NOT NULL,
        corrected_code_example TEXT,
        FOREIGN KEY (analysis_id) REFERENCES reviews(analysis_id) ON DELETE CASCADE,
        UNIQUE (analysis_id, finding_id)
      );
    `);

    const oldRun = makeSampleRun({
      id: 'pre43-gh-1',
      sourceType: 'github',
      repoFullName: 'Pallavi-vi-1234/AGEPREDICTIONPROJECT',
      branch: 'main',
      commitSha: '88b4b16' + '0'.repeat(33),
      filePath: 'test.py',
      sourceRevision: '1'.repeat(40),
    });
    pre43Db
      .prepare(
        `INSERT INTO reviews (
          analysis_id, title, file_name, language, source, engine, timestamp, created_at_iso,
          lines_analyzed, duration_ms, analysis_score, status,
          critical_count, high_count, medium_count, low_count, source_code, findings_json,
          source_type, repo_full_name, branch, commit_sha, file_path, source_revision
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        oldRun.id,
        oldRun.title,
        oldRun.fileName,
        oldRun.language,
        oldRun.source,
        oldRun.engine!,
        oldRun.timestamp,
        '2026-11-20T09:00:00.000Z',
        oldRun.linesAnalyzed,
        oldRun.durationMs,
        oldRun.qualityScore,
        oldRun.status,
        1,
        0,
        1,
        0,
        oldRun.code,
        JSON.stringify(oldRun.findings),
        'github',
        oldRun.repoFullName!,
        oldRun.branch!,
        oldRun.commitSha!,
        oldRun.filePath!,
        oldRun.sourceRevision!
      );
    pre43Db.close();

    // 2. Open with ReviewStore (idempotent migration)
    const store1 = new ReviewStore(dbPath);
    const oldRestored = await store1.getReviewById('pre43-gh-1');
    assert.ok(oldRestored);
    assert.equal(oldRestored.analysisRun.repoFullName, 'Pallavi-vi-1234/AGEPREDICTIONPROJECT');
    assert.equal(oldRestored.analysisRun.pullNumber, undefined);

    const baseSha = 'a'.repeat(40);
    const headSha = 'b'.repeat(40);
    const baseRun = makeSampleRun({
      id: 'pr-base-1',
      fileName: 'src/app.py',
      sourceType: 'github',
      repoFullName: 'Pallavi-vi-1234/AGEPREDICTIONPROJECT',
      repoOwner: 'Pallavi-vi-1234',
      repoName: 'AGEPREDICTIONPROJECT',
      pullNumber: 42,
      branch: 'main',
      baseBranch: 'main',
      headBranch: 'feat/pr43',
      commitSha: baseSha,
      baseSha,
      headSha,
      filePath: 'src/app.py',
      sourceRevision: 'c'.repeat(40),
      findings: [oldRun.findings[1]],
    });

    const headFindings = [
      {
        ...oldRun.findings[0],
        diffScope: 'in-diff' as const,
        diffLineKind: 'added' as const,
      },
      {
        ...oldRun.findings[1],
        diffScope: 'context-preexisting' as const,
        diffLineKind: null,
      },
    ];
    const headRunPre = makeSampleRun({
      id: 'pr-head-1',
      title: 'Pallavi-vi-1234/AGEPREDICTIONPROJECT · PR #42 · src/app.py @ bbbbbbb',
      fileName: 'src/app.py',
      sourceType: 'github',
      repoFullName: 'Pallavi-vi-1234/AGEPREDICTIONPROJECT',
      repoOwner: 'Pallavi-vi-1234',
      repoName: 'AGEPREDICTIONPROJECT',
      pullNumber: 42,
      branch: 'feat/pr43',
      baseBranch: 'main',
      headBranch: 'feat/pr43',
      commitSha: headSha,
      baseSha,
      headSha,
      filePath: 'src/app.py',
      sourceRevision: 'd'.repeat(40),
      findings: headFindings,
    });
    const prComparison = compareSavedReviews(baseRun, headRunPre);
    const headRun: AnalysisRun = { ...headRunPre, prComparison };

    const savedSummary = await store1.saveAnalysisRun(headRun, '2026-11-21T10:00:00.000Z');
    assert.equal(savedSummary.pullNumber, 42);
    assert.equal(savedSummary.baseSha, baseSha);
    assert.equal(savedSummary.headSha, headSha);
    assert.equal(savedSummary.prComparison?.summary.newCount, 1);

    const prBatch: PullRequestAnalyzeResponse = {
      prReviewId: 'pr-rev-test42',
      owner: 'Pallavi-vi-1234',
      repo: 'AGEPREDICTIONPROJECT',
      repoFullName: 'Pallavi-vi-1234/AGEPREDICTIONPROJECT',
      pullNumber: 42,
      title: 'Phase 4.3 persistence check',
      state: 'open',
      baseBranch: 'main',
      headBranch: 'feat/pr43',
      baseSha,
      headSha,
      pinnedAt: '2026-11-21T09:59:50.000Z',
      analyzedAt: '2026-11-21T10:00:00.000Z',
      summary: {
        changedFilesInspected: 1,
        analyzedFilesCount: 1,
        skippedFilesCount: 0,
        errorFilesCount: 0,
        totalFindings: 2,
        inDiffFindingsCount: 1,
        contextPreexistingFindingsCount: 1,
        patchUnavailableFindingsCount: 0,
        differentialSummary: {
          comparedFilesCount: 1,
          newFindingsCount: 1,
          resolvedFindingsCount: 0,
          persistentFindingsCount: 1,
          severityChangedCount: 0,
        },
      },
      files: [
        {
          filename: 'src/app.py',
          previousFilename: null,
          fileStatus: 'modified',
          languageLabel: 'Python',
          isSupportedPython: true,
          isBinary: false,
          isDeleted: false,
          isRenamed: false,
          patchAvailable: true,
          patchUnavailableReason: null,
          blobSha: 'd'.repeat(40),
          changedLineNumbers: [2],
          addedLineNumbers: [2],
          modifiedLineNumbers: [],
          analysisStatus: 'analyzed',
          analysisRun: headRun,
          findingCounts: {
            total: 2,
            inDiff: 1,
            contextPreexisting: 1,
            patchUnavailable: 0,
          },
          differential: {
            status: 'compared',
            reason: 'compared',
            message: 'Compared cleanly.',
            baseFilePath: 'src/app.py',
            headFilePath: 'src/app.py',
            baseCommitSha: baseSha,
            headCommitSha: headSha,
            baseBlobSha: 'c'.repeat(40),
            comparison: prComparison,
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
      rateLimit: { remaining: 4990, resetAt: null },
      persisted: true,
    };
    await store1.savePullRequestReview(prBatch);
    await store1.close();

    // Reopen store to confirm idempotency & on-disk restoration
    const store2 = new ReviewStore(dbPath);
    assert.equal((await store2.listReviews({ q: '42' })).length, 1);
    assert.equal((await store2.listReviews({ q: baseSha.slice(0, 12) })).length, 1);

    const restoredHead = await store2.getReviewById('pr-head-1');
    assert.ok(restoredHead);
    assert.equal(restoredHead.summary.repoOwner, 'Pallavi-vi-1234');
    assert.equal(restoredHead.summary.repoName, 'AGEPREDICTIONPROJECT');
    assert.equal(restoredHead.summary.pullNumber, 42);
    assert.equal(restoredHead.summary.baseBranch, 'main');
    assert.equal(restoredHead.summary.headBranch, 'feat/pr43');
    assert.equal(restoredHead.summary.baseSha, baseSha);
    assert.equal(restoredHead.summary.headSha, headSha);
    assert.equal(restoredHead.analysisRun.findings[0].diffScope, 'in-diff');
    assert.equal(restoredHead.analysisRun.findings[0].diffLineKind, 'added');
    assert.equal(restoredHead.analysisRun.findings[1].diffScope, 'context-preexisting');
    assert.equal(restoredHead.analysisRun.findings[1].diffLineKind, null);
    assert.equal(restoredHead.analysisRun.prComparison?.summary.newCount, 1);

    const restoredBatch = await store2.getPullRequestReviewById('pr-rev-test42');
    assert.ok(restoredBatch);
    assert.equal(restoredBatch.pullNumber, 42);
    assert.equal(restoredBatch.files.length, 1);
    assert.equal(restoredBatch.files[0].differential?.comparison?.summary.persistentCount, 1);
    assert.equal((await store2.listPullRequestReviews({ pullNumber: 42 })).length, 1);
    await store2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ReviewStore migrates pull_request_reviews to add ai_summary_json idempotently and persists PR AI summary updates', async () => {
  const { dir, dbPath } = createTempDbPath();
  try {
    const baseSha = '1'.repeat(40);
    const headSha = '2'.repeat(40);

    // Simulate a Phase 4.3 pull_request_reviews table before Phase 5 added ai_summary_json
    const prePhase5Db = new DatabaseSync(dbPath);
    prePhase5Db.exec(`
      CREATE TABLE pull_request_reviews (
        pr_review_id TEXT PRIMARY KEY,
        repo_owner TEXT NOT NULL,
        repo_name TEXT NOT NULL,
        repo_full_name TEXT NOT NULL,
        pull_number INTEGER NOT NULL,
        title TEXT NOT NULL,
        state TEXT NOT NULL,
        base_branch TEXT NOT NULL,
        head_branch TEXT NOT NULL,
        base_sha TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        pinned_at TEXT NOT NULL,
        analyzed_at_iso TEXT NOT NULL,
        summary_json TEXT NOT NULL,
        files_json TEXT NOT NULL
      );
    `);
    prePhase5Db
      .prepare(
        `INSERT INTO pull_request_reviews (
          pr_review_id, repo_owner, repo_name, repo_full_name, pull_number,
          title, state, base_branch, head_branch, base_sha, head_sha,
          pinned_at, analyzed_at_iso, summary_json, files_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        'pr-rev-legacy-5',
        'Pallavi-vi-1234',
        'AGEPREDICTIONPROJECT',
        'Pallavi-vi-1234/AGEPREDICTIONPROJECT',
        9,
        'Legacy PR before Phase 5',
        'open',
        'main',
        'feat/legacy',
        baseSha,
        headSha,
        '2026-11-30T10:00:00.000Z',
        '2026-11-30T10:01:00.000Z',
        JSON.stringify({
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
            resolvedFindingsCount: 0,
            persistentFindingsCount: 0,
            severityChangedCount: 0,
          },
        }),
        '[]'
      );
    prePhase5Db.close();

    const store1 = new ReviewStore(dbPath);
    const migrated = await store1.getPullRequestReviewById('pr-rev-legacy-5');
    assert.ok(migrated);
    assert.equal(migrated.aiReviewSummary, undefined);

    const updated = await store1.updatePullRequestAiSummary('pr-rev-legacy-5', {
      status: 'success',
      summary: {
        model: 'gemini-3.1-flash-lite',
        generatedAt: '2026-12-02T07:00:00.000Z',
        overview: 'Zero deterministic AST findings across 1 analyzed Python file.',
        keyFindings: [],
        potentialRisks: [],
        recommendedFixes: [],
        evidenceScopeNote: 'Based strictly on Python 3.11 AST analysis of 1 file(s).',
      },
    });
    assert.equal(updated, true);
    assert.equal(
      await store1.updatePullRequestAiSummary('pr-rev-missing', { status: 'not-requested' }),
      false
    );
    await store1.close();

    // Reopen to confirm idempotency and persistent restoration
    const store2 = new ReviewStore(dbPath);
    const restored = await store2.getPullRequestReviewById('pr-rev-legacy-5');
    assert.ok(restored);
    assert.equal(restored.aiReviewSummary?.status, 'success');
    if (restored.aiReviewSummary?.status === 'success') {
      assert.equal(
        restored.aiReviewSummary.summary.overview,
        'Zero deterministic AST findings across 1 analyzed Python file.'
      );
    }
    await store2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ReviewStore Phase 6 persists pr_merge_readiness linked to repo, pullNumber, baseSha, headSha, prReviewId, and preserves deterministic score across AI recommendation updates', async () => {
  const { dir, dbPath } = createTempDbPath();
  try {
    const store1 = new ReviewStore(dbPath);
    const baseSha = 'a9'.repeat(20);
    const headSha = 'b8'.repeat(20);
    const run = makeSampleRun({
      id: 'phase6-run-1',
      fileName: 'src/worker.py',
      sourceType: 'github',
      repoFullName: 'Pallavi-vi-1234/DocuMind-Android',
      repoOwner: 'Pallavi-vi-1234',
      repoName: 'DocuMind-Android',
      pullNumber: 1,
      baseBranch: 'main',
      headBranch: 'feat/readiness',
      commitSha: headSha,
      baseSha,
      headSha,
      filePath: 'src/worker.py',
    });

    const prBatch: PullRequestAnalyzeResponse = {
      prReviewId: 'pr-rev-phase6-1',
      owner: 'Pallavi-vi-1234',
      repo: 'DocuMind-Android',
      repoFullName: 'Pallavi-vi-1234/DocuMind-Android',
      pullNumber: 1,
      title: 'Harden worker validation',
      state: 'open',
      baseBranch: 'main',
      headBranch: 'feat/readiness',
      baseSha,
      headSha,
      pinnedAt: '2026-12-02T08:00:00.000Z',
      analyzedAt: '2026-12-02T08:01:00.000Z',
      summary: {
        changedFilesInspected: 1,
        analyzedFilesCount: 1,
        skippedFilesCount: 0,
        errorFilesCount: 0,
        totalFindings: 2,
        inDiffFindingsCount: 1,
        contextPreexistingFindingsCount: 1,
        patchUnavailableFindingsCount: 0,
        differentialSummary: {
          comparedFilesCount: 0,
          newFindingsCount: 0,
          resolvedFindingsCount: 0,
          persistentFindingsCount: 0,
          severityChangedCount: 0,
        },
      },
      files: [
        {
          filename: 'src/worker.py',
          previousFilename: null,
          fileStatus: 'added',
          languageLabel: 'Python',
          isSupportedPython: true,
          isBinary: false,
          isDeleted: false,
          isRenamed: false,
          patchAvailable: true,
          patchUnavailableReason: null,
          blobSha: 'cc'.repeat(20),
          changedLineNumbers: [2],
          addedLineNumbers: [2],
          modifiedLineNumbers: [],
          analysisStatus: 'analyzed',
          analysisRun: run,
          findingCounts: { total: 2, inDiff: 1, contextPreexisting: 1, patchUnavailable: 0 },
          differential: {
            status: 'not-applicable',
            reason: 'added-file',
            message: 'Newly added Python file.',
            baseFilePath: null,
            headFilePath: 'src/worker.py',
            baseCommitSha: baseSha,
            headCommitSha: headSha,
            baseBlobSha: null,
            comparison: null,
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
      rateLimit: { remaining: 4999, resetAt: null },
      persisted: true,
    };

    const readiness = assessPullRequestMergeReadiness(prBatch);
    assert.equal(readiness.status, 'HIGH RISK');
    prBatch.mergeReadiness = readiness;

    await store1.savePullRequestReview(prBatch);
    const updatedAi = await store1.updateMergeReadinessAiRecommendations('pr-rev-phase6-1', {
      status: 'success',
      recommendations: {
        model: 'gemini-3.1-flash-lite',
        generatedAt: '2026-12-02T08:02:00.000Z',
        reviewerFocus: 'Fix critical SEC-PY-002 eval() before merging.',
        recommendedActions: [
          {
            priority: 'p0',
            title: 'Remove eval()',
            rationale: 'Critical arbitrary code execution vector.',
            targetFiles: ['src/worker.py'],
          },
        ],
        caveats: [],
        note: 'Advisory only.',
      },
    });
    assert.equal(updatedAi, true);
    assert.equal(
      await store1.updateMergeReadinessAiRecommendations('pr-rev-missing', { status: 'not-requested' }),
      false
    );
    await store1.close();

    // Reopen SQLite database and verify persisted readiness fields
    const store2 = new ReviewStore(dbPath);
    const loadedPr = await store2.getPullRequestReviewById('pr-rev-phase6-1');
    assert.ok(loadedPr?.mergeReadiness);
    assert.equal(loadedPr.mergeReadiness.repoFullName, 'Pallavi-vi-1234/DocuMind-Android');
    assert.equal(loadedPr.mergeReadiness.pullNumber, 1);
    assert.equal(loadedPr.mergeReadiness.baseSha, baseSha);
    assert.equal(loadedPr.mergeReadiness.headSha, headSha);
    assert.equal(loadedPr.mergeReadiness.prReviewId, 'pr-rev-phase6-1');
    assert.equal(loadedPr.mergeReadiness.status, 'HIGH RISK');
    assert.equal(loadedPr.mergeReadiness.riskScore, readiness.riskScore);
    assert.equal(loadedPr.mergeReadiness.aiRecommendations?.status, 'success');

    const queried = await store2.listMergeReadinessAssessments({
      repoFullName: 'pallavi-vi-1234/documind-android',
      pullNumber: 1,
      headSha,
    });
    assert.equal(queried.length, 1);
    assert.equal(queried[0].assessmentId, readiness.assessmentId);
    assert.equal(await store2.getMergeReadinessByPrReviewId('pr-rev-missing'), null);
    await store2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


