import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import {
  encryptGitHubToken,
  FALLBACK_SESSION_HEADER,
  SESSION_COOKIE_NAME,
  signSessionId,
} from './githubAuth.ts';
import { GITHUB_API_BASE, registerGitHubBrowseRoutes } from './githubClient.ts';
import { GeminiExplainerError } from './geminiExplainer.ts';
import { executePythonAnalysisBridge } from './pythonBridge.ts';
import { ReviewStore, type StoredGitHubSessionRecord } from './reviewStore.ts';
import type {
  AnalysisRun,
  PullRequestAnalyzeResponse,
  PullRequestMergeReadinessAssessment,
  PullRequestReadinessAiOutcome,
  ReviewComparisonResult,
} from '../src/types.ts';

function makeTestEnv(): NodeJS.ProcessEnv {
  return {
    APP_URL: 'https://ais-dev-antfiqu6rutekbvyw3z2b7-597128614665.asia-east1.run.app',
    SHARED_APP_URL: 'https://ais-pre-antfiqu6rutekbvyw3z2b7-597128614665.asia-east1.run.app',
    GITHUB_CLIENT_ID: 'Iv1.e2etestclientid',
    GITHUB_CLIENT_SECRET: 'e2e-test-client-secret',
    GITHUB_TOKEN_SECRET: 'dedicated-token-encryption-secret-32chars-min',
    SESSION_SECRET: 'separate-hmac-session-signing-secret-32chars',
  };
}

async function createStoreAndSession(accessToken: string): Promise<{
  dir: string;
  store: ReviewStore;
  env: NodeJS.ProcessEnv;
  session: StoredGitHubSessionRecord;
  signedSessionToken: string;
}> {
  const dir = mkdtempSync(join(tmpdir(), 'prism-pr-diff-e2e-'));
  const store = new ReviewStore(join(dir, 'reviews.db'));
  const env = makeTestEnv();
  const now = new Date();
  const expires = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();

  const session: StoredGitHubSessionRecord = {
    sessionId: 'sess-pr-diff-e2e-001',
    githubUserId: 9001,
    login: 'Pallavi-vi-1234',
    displayName: 'Pallavi',
    avatarUrl: 'https://avatars.githubusercontent.com/u/9001?v=4',
    tokenType: 'bearer',
    accessTokenEnc: encryptGitHubToken(
      accessToken,
      env.GITHUB_TOKEN_SECRET!,
      env.SESSION_SECRET!
    ),
    refreshTokenEnc: null,
    scopes: ['contents:read', 'metadata:read', 'pull_requests:read'],
    tokenExpiresAt: null,
    expiresAt: expires,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };

  await store.upsertGitHubSession(session);
  const signedSessionToken = signSessionId(session.sessionId, env.SESSION_SECRET!);
  return { dir, store, env, session, signedSessionToken };
}

function fileContentResponse(path: string, sha: string, text: string): Response {
  return new Response(
    JSON.stringify({
      type: 'file',
      encoding: 'base64',
      size: Buffer.byteLength(text, 'utf-8'),
      name: path.split('/').pop(),
      path,
      sha,
      content: Buffer.from(text, 'utf-8').toString('base64'),
    }),
    { status: 200, headers: { 'x-ratelimit-remaining': '4900' } }
  );
}

test('E2E PR differential analysis covers NEW, FIXED, PERSISTENT (shifted + whitespace), added-clean, deleted, immutable base/head SHAs, and non-blocking Gemini', async () => {
  const secretToken = 'ghu_e2ePullRequestDiffToken_NeverLeak';
  const geminiSecret = 'AIzaSy_e2eFakeGeminiKey_NeverLeak';
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = geminiSecret;

  const { dir, store, env, session, signedSessionToken } = await createStoreAndSession(secretToken);

  const baseSha = 'b1'.repeat(20);
  const headSha = 'h2'.replace('h', 'a').repeat(20); // valid 40-hex SHA: 'a2'.repeat(20)
  const upstreamCalls: Array<{ method: string; url: string }> = [];

  // 1. src/introduced.py: clean at base -> introduces eval(raw) (SEC-PY-002) at head
  const introducedBasePy = [
    'def normalize_token(raw: str) -> str:',
    '    return str(raw).strip()',
    '',
  ].join('\n');
  const introducedHeadPy = [
    'def normalize_token(raw: str) -> str:',
    '    cleaned = str(raw).strip()',
    '    return eval(cleaned)',
    '',
  ].join('\n');
  const introducedPatch = [
    '@@ -1,2 +1,3 @@ def normalize_token(raw: str) -> str:',
    ' def normalize_token(raw: str) -> str:',
    '-    return str(raw).strip()',
    '+    cleaned = str(raw).strip()',
    '+    return eval(cleaned)',
  ].join('\n');

  // 2. src/fixed_and_unrelated.py: fixes eval(user_expr) between base and head while preserving
  //    both same-rule eval(config_expr) and unrelated bare except (REL-PY-011)
  const fixedBasePy = [
    'def evaluate_inputs(user_expr, config_expr, data):',
    '    first = eval(user_expr)',
    '    second = eval(config_expr)',
    '    try:',
    '        return (first, second, data)',
    '    except:',
    '        return None',
    '',
  ].join('\n');
  const fixedHeadPy = [
    'import ast',
    '',
    '',
    'def evaluate_inputs(user_expr, config_expr, data):',
    '    first = ast.literal_eval(user_expr)',
    '    second = eval(config_expr)',
    '    try:',
    '        return (first, second, data)',
    '    except:',
    '        return None',
    '',
  ].join('\n');
  const fixedPatch = [
    '@@ -1,4 +1,7 @@',
    '+import ast',
    '+',
    '+',
    ' def evaluate_inputs(user_expr, config_expr, data):',
    '-    first = eval(user_expr)',
    '+    first = ast.literal_eval(user_expr)',
    '     second = eval(config_expr)',
  ].join('\n');

  // 3. src/shifted_persistent.py: pickle.loads(payload) shifts down & changes whitespace/indentation
  const persistentBasePy = [
    'import pickle',
    '',
    '',
    'def decode_payload(payload):',
    '    return pickle.loads(payload)',
    '',
  ].join('\n');
  const persistentHeadPy = [
    'import pickle',
    '',
    '',
    'def banner():',
    '    return "ready"',
    '',
    '',
    'def decode_payload(payload, enabled=True):',
    '    if enabled:',
    '        return   pickle.loads(payload)',
    '    return None',
    '',
  ].join('\n');
  const persistentPatch = [
    '@@ -2,4 +2,10 @@ import pickle',
    ' ',
    ' ',
    '-def decode_payload(payload):',
    '-    return pickle.loads(payload)',
    '+def banner():',
    '+    return "ready"',
    '+',
    '+',
    '+def decode_payload(payload, enabled=True):',
    '+    if enabled:',
    '+        return   pickle.loads(payload)',
    '+    return None',
  ].join('\n');

  // 4. src/added_clean.py: newly added in PR (absent from base), clean at head
  const addedCleanHeadPy = [
    'def format_greeting(name: str) -> str:',
    '    return f"Hello, {name}"',
    '',
  ].join('\n');
  const addedCleanPatch = [
    '@@ -0,0 +1,2 @@',
    '+def format_greeting(name: str) -> str:',
    '+    return f"Hello, {name}"',
  ].join('\n');

  // 5. src/removed_legacy.py: deleted in PR
  const prFiles = [
    {
      sha: '11'.repeat(20),
      filename: 'src/introduced.py',
      status: 'modified',
      additions: 2,
      deletions: 1,
      changes: 3,
      patch: introducedPatch,
    },
    {
      sha: '22'.repeat(20),
      filename: 'src/fixed_and_unrelated.py',
      status: 'modified',
      additions: 4,
      deletions: 1,
      changes: 5,
      patch: fixedPatch,
    },
    {
      sha: '33'.repeat(20),
      filename: 'src/shifted_persistent.py',
      status: 'modified',
      additions: 8,
      deletions: 2,
      changes: 10,
      patch: persistentPatch,
    },
    {
      sha: '44'.repeat(20),
      filename: 'src/added_clean.py',
      status: 'added',
      additions: 2,
      deletions: 0,
      changes: 2,
      patch: addedCleanPatch,
    },
    {
      sha: '55'.repeat(20),
      filename: 'src/removed_legacy.py',
      status: 'removed',
      additions: 0,
      deletions: 4,
      changes: 4,
      patch: '@@ -1,2 +0,0 @@\n-def old():\n-    return 1\n',
    },
  ];

  let explainMode: 'success' | 'timeout' = 'success';

  const app = express();
  app.use(express.json());
  registerGitHubBrowseRoutes(app, store, {
    env,
    analyzePython: executePythonAnalysisBridge,
    explainFindings: async (input) => {
      if (explainMode === 'timeout') {
        throw new GeminiExplainerError(
          504,
          'GEMINI_TIMEOUT',
          `Gemini explanation request timed out after 60000ms (model=gemini-3.1-flash-lite, key=${geminiSecret}).`,
          'gemini-3.1-flash-lite'
        );
      }
      return {
        analysisId: input.analysisId,
        model: 'gemini-3.1-flash-lite',
        generatedAt: '2026-12-02T07:00:00.000Z',
        explanations: input.findings.map((f) => ({
          findingId: f.id,
          simpleExplanation: `Summary for ${f.ruleId}`,
          whyItMatters: 'Security or reliability risk.',
          remediationApproach: 'Replace unsafe construct.',
        })),
        missingFindingIds: [],
      };
    },
    fetchImpl: async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      upstreamCalls.push({ method: init?.method || 'GET', url });

      if (url.endsWith('/pulls/42')) {
        return new Response(
          JSON.stringify({
            id: 4200,
            number: 42,
            title: 'Security hardening & cleanup',
            state: 'open',
            base: { ref: 'main', sha: baseSha },
            head: { ref: 'feat/security-fixes', sha: headSha },
          }),
          { status: 200, headers: { 'x-ratelimit-remaining': '4950' } }
        );
      }
      if (url.includes('/pulls/42/files?')) {
        return new Response(JSON.stringify(prFiles), {
          status: 200,
          headers: { 'x-ratelimit-remaining': '4949' },
        });
      }

      const contentMap: Record<string, () => Response> = {
        [`/contents/src/introduced.py?ref=${baseSha}`]: () =>
          fileContentResponse('src/introduced.py', 'b1'.repeat(20), introducedBasePy),
        [`/contents/src/introduced.py?ref=${headSha}`]: () =>
          fileContentResponse('src/introduced.py', '11'.repeat(20), introducedHeadPy),
        [`/contents/src/fixed_and_unrelated.py?ref=${baseSha}`]: () =>
          fileContentResponse('src/fixed_and_unrelated.py', 'b2'.repeat(20), fixedBasePy),
        [`/contents/src/fixed_and_unrelated.py?ref=${headSha}`]: () =>
          fileContentResponse('src/fixed_and_unrelated.py', '22'.repeat(20), fixedHeadPy),
        [`/contents/src/shifted_persistent.py?ref=${baseSha}`]: () =>
          fileContentResponse('src/shifted_persistent.py', 'b3'.repeat(20), persistentBasePy),
        [`/contents/src/shifted_persistent.py?ref=${headSha}`]: () =>
          fileContentResponse('src/shifted_persistent.py', '33'.repeat(20), persistentHeadPy),
        [`/contents/src/added_clean.py?ref=${headSha}`]: () =>
          fileContentResponse('src/added_clean.py', '44'.repeat(20), addedCleanHeadPy),
      };

      for (const [suffix, respond] of Object.entries(contentMap)) {
        if (url.includes(suffix)) {
          return respond();
        }
      }
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    },
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolvePromise) => {
    const s = app.listen(0, '127.0.0.1', () => resolvePromise(s));
  });

  try {
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Run 1: Gemini explanations disabled (pure deterministic AST + SQLite + differential)
    const resNoAi = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/DocuMind-Android/pulls/42/analyze`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}`,
        },
        body: JSON.stringify({
          baseSha: '0'.repeat(40), // spoofed client SHAs must be ignored
          headSha: '9'.repeat(40),
          enabled_rule_ids: ['SEC-PY-002', 'SEC-PY-006', 'REL-PY-011'],
          includeBaseComparison: true,
          includeAiExplanations: false,
        }),
      }
    );
    assert.equal(resNoAi.status, 200);
    const bodyNoAiText = await resNoAi.text();
    assert.ok(!bodyNoAiText.includes(secretToken));
    assert.ok(!bodyNoAiText.includes(session.accessTokenEnc));

    // Verify all upstream fetches were strictly read-only GETs pinned to baseSha or headSha (never branch names)
    assert.ok(upstreamCalls.every((c) => c.method === 'GET' && c.url.startsWith(GITHUB_API_BASE)));
    const contentCalls = upstreamCalls.filter((c) => c.url.includes('/contents/'));
    assert.ok(contentCalls.length > 0);
    assert.ok(
      contentCalls.every((c) => c.url.includes(`?ref=${baseSha}`) || c.url.includes(`?ref=${headSha}`))
    );
    assert.ok(contentCalls.every((c) => !c.url.includes('?ref=main') && !c.url.includes('feat/')));
    // Added file and deleted file should never be fetched from baseSha
    assert.ok(!contentCalls.some((c) => c.url.includes(`/contents/src/added_clean.py?ref=${baseSha}`)));
    assert.ok(!contentCalls.some((c) => c.url.includes('/contents/src/removed_legacy.py')));

    const payload = JSON.parse(bodyNoAiText) as PullRequestAnalyzeResponse;
    assert.equal(payload.baseSha, baseSha);
    assert.equal(payload.headSha, headSha);
    assert.equal(payload.persisted, true);
    assert.equal(payload.summary.changedFilesInspected, 5);
    assert.equal(payload.summary.analyzedFilesCount, 4);
    assert.equal(payload.summary.skippedFilesCount, 1);
    assert.equal(payload.summary.errorFilesCount, 0);

    // Aggregate differential summary across all compared files:
    // comparedFilesCount=3 (introduced, fixed_and_unrelated, shifted_persistent)
    // new=1 (eval introduced), resolved=1 (eval(user_expr) fixed), persistent=3 (eval(config_expr), REL-PY-011, shifted pickle.loads)
    assert.deepEqual(payload.summary.differentialSummary, {
      comparedFilesCount: 3,
      newFindingsCount: 1,
      resolvedFindingsCount: 1,
      persistentFindingsCount: 3,
      severityChangedCount: 0,
    });

    const byPath = new Map(payload.files.map((f) => [f.filename, f]));

    // Scenario 1: Finding introduced in head (NEW)
    const introduced = byPath.get('src/introduced.py')!;
    assert.equal(introduced.analysisStatus, 'analyzed');
    assert.equal(introduced.differential?.status, 'compared');
    assert.equal(introduced.differential?.comparison?.summary.newCount, 1);
    assert.equal(introduced.differential?.comparison?.summary.resolvedCount, 0);
    assert.equal(introduced.differential?.comparison?.summary.persistentCount, 0);
    assert.equal(introduced.differential?.comparison?.newFindings[0].finding.ruleId, 'SEC-PY-002');
    assert.equal(introduced.analysisRun?.findings[0].diffScope, 'in-diff');
    assert.equal(introduced.analysisRun?.findings[0].diffLineKind, 'added');
    assert.equal(introduced.aiExplanations.status, 'not-requested');

    // Scenario 2: Finding fixed between base and head (FIXED), without marking same-rule or unrelated findings as fixed
    const fixedFile = byPath.get('src/fixed_and_unrelated.py')!;
    assert.equal(fixedFile.analysisStatus, 'analyzed');
    assert.equal(fixedFile.differential?.status, 'compared');
    assert.equal(fixedFile.differential?.comparison?.summary.resolvedCount, 1);
    assert.equal(fixedFile.differential?.comparison?.summary.persistentCount, 2);
    assert.equal(fixedFile.differential?.comparison?.summary.newCount, 0);
    assert.equal(
      fixedFile.differential?.comparison?.resolvedFindings[0].matchKey,
      'SEC-PY-002::first = eval(user_expr)::0'
    );
    const persistentRuleIds = fixedFile.differential?.comparison?.persistentFindings
      .map((p) => `${p.ruleId}:${p.targetFinding.lineContent.trim()}`)
      .sort();
    assert.deepEqual(persistentRuleIds, [
      'REL-PY-011:except:',
      'SEC-PY-002:second = eval(config_expr)',
    ]);
    assert.equal(fixedFile.aiExplanations.status, 'not-requested');

    // Scenario 3: Finding persisting across shifted line numbers and normalized whitespace (PERSISTENT)
    const shifted = byPath.get('src/shifted_persistent.py')!;
    assert.equal(shifted.analysisStatus, 'analyzed');
    assert.equal(shifted.differential?.status, 'compared');
    assert.equal(shifted.differential?.comparison?.summary.persistentCount, 1);
    assert.equal(shifted.differential?.comparison?.summary.newCount, 0);
    assert.equal(shifted.differential?.comparison?.summary.resolvedCount, 0);
    const persistentShifted = shifted.differential!.comparison!.persistentFindings[0];
    assert.equal(persistentShifted.ruleId, 'SEC-PY-006');
    assert.equal(persistentShifted.lineDelta, 5); // line 5 in base -> line 10 in head

    // Scenario 4: Newly added file already clean at head
    const addedClean = byPath.get('src/added_clean.py')!;
    assert.equal(addedClean.analysisStatus, 'analyzed');
    assert.equal(addedClean.analysisRun?.status, 'passed');
    assert.equal(addedClean.analysisRun?.qualityScore, 100);
    assert.equal(addedClean.analysisRun?.findings.length, 0);
    assert.deepEqual(addedClean.differential, {
      status: 'not-applicable',
      reason: 'added-file',
      message: `File 'src/added_clean.py' was newly added in PR #42; no base revision exists at ${baseSha.slice(0, 7)}.`,
      baseFilePath: null,
      headFilePath: 'src/added_clean.py',
      baseCommitSha: baseSha,
      headCommitSha: headSha,
      baseBlobSha: null,
      comparison: null,
    });

    // Scenario 5: Deleted file skipped safely
    const removed = byPath.get('src/removed_legacy.py')!;
    assert.equal(removed.analysisStatus, 'skipped');
    assert.equal(removed.skipOrErrorCode, 'DELETED_FILE');
    assert.equal(removed.analysisRun, null);
    assert.equal(removed.differential, null);

    // DB provenance checks
    const savedPrBatch = await store.getPullRequestReviewById(payload.prReviewId);
    assert.ok(savedPrBatch);
    assert.equal(savedPrBatch.baseSha, baseSha);
    assert.equal(savedPrBatch.headSha, headSha);
    assert.equal(savedPrBatch.summary.differentialSummary.resolvedFindingsCount, 1);

    const savedFixedReview = await store.getReviewById(fixedFile.analysisRun!.id);
    assert.ok(savedFixedReview);
    assert.equal(savedFixedReview.summary.commitSha, headSha);
    assert.equal(savedFixedReview.summary.baseSha, baseSha);
    assert.equal(savedFixedReview.summary.headSha, headSha);
    assert.equal(savedFixedReview.summary.pullNumber, 42);
    assert.equal(savedFixedReview.summary.sourceRevision, '22'.repeat(20));
    assert.equal(savedFixedReview.summary.prComparison?.summary.resolvedCount, 1);

    // Run 2: Gemini timeout is non-blocking — deterministic AST, FIXED/NEW/PERSISTENT differential, and SQLite still succeed
    explainMode = 'timeout';
    const resGeminiTimeout = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/DocuMind-Android/pulls/42/analyze`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [FALLBACK_SESSION_HEADER]: signedSessionToken,
        },
        body: JSON.stringify({
          enabled_rule_ids: ['SEC-PY-002', 'SEC-PY-006', 'REL-PY-011'],
          includeBaseComparison: true,
          includeAiExplanations: true,
        }),
      }
    );
    assert.equal(resGeminiTimeout.status, 200);
    const timeoutRaw = await resGeminiTimeout.text();
    assert.ok(!timeoutRaw.includes(secretToken));
    const timeoutPayload = JSON.parse(timeoutRaw) as PullRequestAnalyzeResponse;
    assert.equal(timeoutPayload.persisted, true);
    assert.deepEqual(timeoutPayload.summary.differentialSummary, {
      comparedFilesCount: 3,
      newFindingsCount: 1,
      resolvedFindingsCount: 1,
      persistentFindingsCount: 3,
      severityChangedCount: 0,
    });
    const timeoutByPath = new Map(timeoutPayload.files.map((f) => [f.filename, f]));
    assert.equal(timeoutByPath.get('src/fixed_and_unrelated.py')?.aiExplanations.status, 'error');
    if (timeoutByPath.get('src/fixed_and_unrelated.py')?.aiExplanations.status === 'error') {
      assert.equal(
        timeoutByPath.get('src/fixed_and_unrelated.py')?.aiExplanations.code,
        'GEMINI_TIMEOUT'
      );
    }
    // Clean added file skips Gemini without calling it
    assert.equal(
      timeoutByPath.get('src/added_clean.py')?.aiExplanations.status,
      'skipped-no-findings'
    );

    // Run 3: Gemini enabled and succeeding still preserves exact differential results + stores explanations
    explainMode = 'success';
    const resGeminiSuccess = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/DocuMind-Android/pulls/42/analyze`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [FALLBACK_SESSION_HEADER]: signedSessionToken,
        },
        body: JSON.stringify({
          paths: ['src/fixed_and_unrelated.py', 'src/added_clean.py'],
          enabled_rule_ids: ['SEC-PY-002', 'SEC-PY-006', 'REL-PY-011'],
          includeBaseComparison: true,
          includeAiExplanations: true,
        }),
      }
    );
    assert.equal(resGeminiSuccess.status, 200);
    const successPayload = (await resGeminiSuccess.json()) as PullRequestAnalyzeResponse;
    const successByPath = new Map(successPayload.files.map((f) => [f.filename, f]));
    assert.equal(successByPath.get('src/fixed_and_unrelated.py')?.aiExplanations.status, 'success');
    assert.equal(
      successByPath.get('src/added_clean.py')?.aiExplanations.status,
      'skipped-no-findings'
    );
    assert.equal(successPayload.summary.differentialSummary.resolvedFindingsCount, 1);
  } finally {
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E PR #1 added-then-fixed in PR branch explains why PR base-vs-head reports 0 FIXED while saved-review commit comparison detects 1 resolved', async () => {
  const { dir, store, env, signedSessionToken } = await createStoreAndSession('ghu_pr1ExplainToken');

  const prBaseSha = 'b0'.repeat(20); // target branch commit (ai_helper.py does NOT exist here)
  const branchBugCommit = '4f72930'.padEnd(40, '0');
  const branchFixCommit = 'e815720'.padEnd(40, '0'); // PR headSha

  const buggyPython = [
    'def run_prompt(user_text):',
    '    return eval(user_text)',
    '',
  ].join('\n');
  const fixedPython = [
    'import ast',
    '',
    'def run_prompt(user_text):',
    '    return ast.literal_eval(user_text)',
    '',
  ].join('\n');

  const app = express();
  app.use(express.json());
  registerGitHubBrowseRoutes(app, store, {
    env,
    analyzePython: executePythonAnalysisBridge,
    fetchImpl: async (input) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url.endsWith('/pulls/1')) {
        return new Response(
          JSON.stringify({
            id: 1001,
            number: 1,
            title: 'Add Python helper',
            state: 'open',
            base: { ref: 'main', sha: prBaseSha },
            head: { ref: 'feat/python-helper', sha: branchFixCommit },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/pulls/1/files?')) {
        // Because ai_helper.py did not exist at prBaseSha, GitHub reports status='added'
        return new Response(
          JSON.stringify([
            {
              sha: 'cc'.repeat(20),
              filename: 'ai_helper.py',
              status: 'added',
              additions: 4,
              deletions: 0,
              changes: 4,
              patch: '@@ -0,0 +1,4 @@\n+import ast\n+\n+def run_prompt(user_text):\n+    return ast.literal_eval(user_text)\n',
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes(`/contents/ai_helper.py?ref=${branchBugCommit}`)) {
        return fileContentResponse('ai_helper.py', 'aa'.repeat(20), buggyPython);
      }
      if (url.includes(`/contents/ai_helper.py?ref=${branchFixCommit}`)) {
        return fileContentResponse('ai_helper.py', 'cc'.repeat(20), fixedPython);
      }
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    },
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolvePromise) => {
    const s = app.listen(0, '127.0.0.1', () => resolvePromise(s));
  });

  try {
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Step 1: Analyze individual commits 4f72930 and e815720 as saved file reviews
    const analyzeCommit = async (commitSha: string) => {
      const res = await fetch(
        `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/DocuMind-Android/analyze`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            [FALLBACK_SESSION_HEADER]: signedSessionToken,
          },
          body: JSON.stringify({
            commitSha,
            path: 'ai_helper.py',
            branch: 'feat/python-helper',
            enabled_rule_ids: ['SEC-PY-002'],
          }),
        }
      );
      assert.equal(res.status, 200);
      return (await res.json()) as AnalysisRun;
    };

    const bugRun = await analyzeCommit(branchBugCommit);
    const fixRun = await analyzeCommit(branchFixCommit);
    assert.equal(bugRun.findings.length, 1);
    assert.equal(bugRun.findings[0].ruleId, 'SEC-PY-002');
    assert.equal(fixRun.findings.length, 0);

    // Saved-review comparison between commit 4f72930 and e815720 detects 1 resolved finding
    const savedComparison: ReviewComparisonResult = await store.compareReviews(bugRun.id, fixRun.id);
    assert.equal(savedComparison.summary.baselineTotal, 1);
    assert.equal(savedComparison.summary.targetTotal, 0);
    assert.equal(savedComparison.summary.resolvedCount, 1);
    assert.equal(savedComparison.resolvedFindings[0].finding.ruleId, 'SEC-PY-002');

    // Step 2: Analyze PR #1 (compares prBaseSha -> branchFixCommit where file is absent at prBaseSha -> status='added')
    const prRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/DocuMind-Android/pulls/1/analyze`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [FALLBACK_SESSION_HEADER]: signedSessionToken,
        },
        body: JSON.stringify({
          enabled_rule_ids: ['SEC-PY-002'],
          includeBaseComparison: true,
          includeAiExplanations: false,
        }),
      }
    );
    assert.equal(prRes.status, 200);
    const prPayload = (await prRes.json()) as PullRequestAnalyzeResponse;

    // File is clean at headSha and marked not-applicable ('added-file') because no base revision existed at prBaseSha
    assert.equal(prPayload.baseSha, prBaseSha);
    assert.equal(prPayload.headSha, branchFixCommit);
    assert.equal(prPayload.files[0].analysisStatus, 'analyzed');
    assert.equal(prPayload.files[0].analysisRun?.status, 'passed');
    assert.equal(prPayload.files[0].analysisRun?.qualityScore, 100);
    assert.equal(prPayload.files[0].differential?.status, 'not-applicable');
    assert.equal(prPayload.files[0].differential?.reason, 'added-file');
    assert.equal(prPayload.summary.differentialSummary.comparedFilesCount, 0);
    assert.equal(prPayload.summary.differentialSummary.resolvedFindingsCount, 0);
  } finally {
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E Phase 5: PR summary endpoint and analyze includeAiSummary handle success, non-blocking timeout, zero-Python insufficient-evidence, auth, and read-only GitHub enforcement', async () => {
  const secretToken = 'ghu_e2ePhase5SummaryToken_NeverLeak';
  const geminiSecret = 'AIzaSy_e2ePhase5GeminiKey_NeverLeak';
  const { dir, store, env, signedSessionToken } = await createStoreAndSession(secretToken);

  const baseSha = 'c1'.repeat(20);
  const headSha = 'd2'.repeat(20);
  const upstreamCalls: Array<{ method: string; url: string }> = [];

  const pyHead = [
    'def run_user(expr):',
    '    return eval(expr)',
    '',
  ].join('\n');
  const pyBase = [
    'def run_user(expr):',
    '    return str(expr)',
    '',
  ].join('\n');

  let currentPull = 50; // PR #50 has Python changes; PR #51 has only Markdown
  let summaryMode: 'success' | 'timeout' | 'error' = 'success';
  let summaryCalls = 0;

  const app = express();
  app.use(express.json());
  registerGitHubBrowseRoutes(app, store, {
    env,
    analyzePython: executePythonAnalysisBridge,
    summarizePullRequest: async (prAnalysis) => {
      summaryCalls += 1;
      if (prAnalysis.summary.analyzedFilesCount === 0) {
        return {
          status: 'insufficient-evidence',
          reason: 'no-analyzed-files',
          message:
            'No supported Python files were AST-analyzed. AI review summary cannot certify this PR as safe without AST evidence.',
        };
      }
      if (summaryMode === 'timeout') {
        throw new GeminiExplainerError(
          504,
          'GEMINI_TIMEOUT',
          `Gemini PR summary timed out after 60000ms (model=gemini-3.1-flash-lite, key=${geminiSecret}).`,
          'gemini-3.1-flash-lite'
        );
      }
      if (summaryMode === 'error') {
        throw new GeminiExplainerError(
          429,
          'GEMINI_RATE_LIMITED',
          'Gemini API rate limit or quota exceeded (429).',
          'gemini-3.1-flash-lite'
        );
      }
      const firstFinding = prAnalysis.files.find((f) => f.analysisRun?.findings.length)?.analysisRun
        ?.findings[0];
      return {
        status: 'success',
        summary: {
          model: 'gemini-3.1-flash-lite',
          generatedAt: '2026-12-02T07:30:00.000Z',
          overview: 'PR #50 introduces 1 critical eval() finding in src/worker.py; README.md was skipped.',
          keyFindings: firstFinding
            ? [
                {
                  findingId: firstFinding.id,
                  filePath: 'src/worker.py',
                  ruleId: firstFinding.ruleId,
                  severity: firstFinding.severity,
                  line: firstFinding.line,
                  summary: 'eval(expr) executes untrusted code.',
                },
              ]
            : [],
          potentialRisks: ['Arbitrary Python code execution if expr is attacker-controlled.'],
          recommendedFixes: [
            {
              title: 'Replace eval() with ast.literal_eval()',
              action: 'Use ast.literal_eval(expr) when parsing literals.',
              targetFiles: ['src/worker.py'],
            },
          ],
          evidenceScopeNote:
            'Based strictly on Python 3.11 AST analysis of 1 file(s); 1 changed file(s) skipped.',
        },
      };
    },
    fetchImpl: async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      upstreamCalls.push({ method: init?.method || 'GET', url });

      if (url.endsWith(`/pulls/${currentPull}`)) {
        return new Response(
          JSON.stringify({
            id: 5000 + currentPull,
            number: currentPull,
            title: currentPull === 50 ? 'Worker update' : 'Docs only update',
            state: 'open',
            base: { ref: 'main', sha: baseSha },
            head: { ref: `feat/pr-${currentPull}`, sha: headSha },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/pulls/50/files?')) {
        return new Response(
          JSON.stringify([
            {
              sha: '11'.repeat(20),
              filename: 'src/worker.py',
              status: 'modified',
              additions: 1,
              deletions: 1,
              changes: 2,
              patch: '@@ -1,2 +1,2 @@\n def run_user(expr):\n-    return str(expr)\n+    return eval(expr)\n',
            },
            {
              sha: '22'.repeat(20),
              filename: 'README.md',
              status: 'modified',
              additions: 2,
              deletions: 0,
              changes: 2,
              patch: '@@ -1 +1,3 @@\n # Docs\n+Added note\n',
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes('/pulls/51/files?')) {
        return new Response(
          JSON.stringify([
            {
              sha: '33'.repeat(20),
              filename: 'README.md',
              status: 'modified',
              additions: 1,
              deletions: 0,
              changes: 1,
              patch: '@@ -1 +1,2 @@\n # Docs\n+Typo fix\n',
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes(`/contents/src/worker.py?ref=${headSha}`)) {
        return fileContentResponse('src/worker.py', '11'.repeat(20), pyHead);
      }
      if (url.includes(`/contents/src/worker.py?ref=${baseSha}`)) {
        return fileContentResponse('src/worker.py', 'aa'.repeat(20), pyBase);
      }
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    },
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolvePromise) => {
    const s = app.listen(0, '127.0.0.1', () => resolvePromise(s));
  });

  try {
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Analyze PR #50 WITHOUT AI first, then invoke on-demand POST .../summary
    currentPull = 50;
    const resAnalyze = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/DocuMind-Android/pulls/50/analyze`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [FALLBACK_SESSION_HEADER]: signedSessionToken,
        },
        body: JSON.stringify({
          enabled_rule_ids: ['SEC-PY-002'],
          includeBaseComparison: true,
          includeAiExplanations: false,
          includeAiSummary: false,
        }),
      }
    );
    assert.equal(resAnalyze.status, 200);
    const analyzePayload = (await resAnalyze.json()) as PullRequestAnalyzeResponse;
    assert.equal(analyzePayload.aiReviewSummary?.status, 'not-requested');
    assert.equal(analyzePayload.summary.differentialSummary.newFindingsCount, 1);

    // Unauthenticated call to POST .../summary rejected with 401
    const unauthSummaryRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/DocuMind-Android/pulls/50/summary`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prReviewId: analyzePayload.prReviewId }),
      }
    );
    assert.equal(unauthSummaryRes.status, 401);

    // Repo / pullNumber mismatch returns 404 PR_REVIEW_NOT_FOUND
    const mismatchRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/DocuMind-Android/pulls/999/summary`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [FALLBACK_SESSION_HEADER]: signedSessionToken,
        },
        body: JSON.stringify({ prReviewId: analyzePayload.prReviewId }),
      }
    );
    assert.equal(mismatchRes.status, 404);

    // On-demand summary generation succeeds and persists in SQLite
    summaryMode = 'success';
    const onDemandRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/DocuMind-Android/pulls/50/summary`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [FALLBACK_SESSION_HEADER]: signedSessionToken,
        },
        body: JSON.stringify({ prReviewId: analyzePayload.prReviewId }),
      }
    );
    assert.equal(onDemandRes.status, 200);
    const onDemandJson = (await onDemandRes.json()) as {
      ok: boolean;
      prReviewId: string;
      aiReviewSummary: PullRequestAnalyzeResponse['aiReviewSummary'];
    };
    assert.equal(onDemandJson.ok, true);
    assert.equal(onDemandJson.aiReviewSummary?.status, 'success');

    const persistedAfterSummary = await store.getPullRequestReviewById(analyzePayload.prReviewId);
    assert.equal(persistedAfterSummary?.aiReviewSummary?.status, 'success');

    // On-demand timeout returns 504 GEMINI_TIMEOUT cleanly without crashing or dropping AST data
    summaryMode = 'timeout';
    const timeoutOnDemandRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/DocuMind-Android/pulls/50/summary`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [FALLBACK_SESSION_HEADER]: signedSessionToken,
        },
        body: JSON.stringify({ prReviewId: analyzePayload.prReviewId }),
      }
    );
    assert.equal(timeoutOnDemandRes.status, 504);
    const timeoutOnDemandJson = (await timeoutOnDemandRes.json()) as {
      code: string;
      message: string;
    };
    assert.equal(timeoutOnDemandJson.code, 'GEMINI_TIMEOUT');
    assert.equal((await store.getPullRequestReviewById(analyzePayload.prReviewId))?.aiReviewSummary?.status, 'error');

    // 2. Non-blocking Gemini timeout during POST .../analyze returns HTTP 200 + persisted AST findings
    summaryMode = 'timeout';
    const nonBlockingAnalyzeRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/DocuMind-Android/pulls/50/analyze`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [FALLBACK_SESSION_HEADER]: signedSessionToken,
        },
        body: JSON.stringify({
          enabled_rule_ids: ['SEC-PY-002'],
          includeBaseComparison: true,
          includeAiExplanations: false,
          includeAiSummary: true,
        }),
      }
    );
    assert.equal(nonBlockingAnalyzeRes.status, 200);
    const nonBlockingPayload = (await nonBlockingAnalyzeRes.json()) as PullRequestAnalyzeResponse;
    assert.equal(nonBlockingPayload.persisted, true);
    assert.equal(nonBlockingPayload.summary.totalFindings, 1);
    assert.equal(nonBlockingPayload.aiReviewSummary?.status, 'error');
    if (nonBlockingPayload.aiReviewSummary?.status === 'error') {
      assert.equal(nonBlockingPayload.aiReviewSummary.code, 'GEMINI_TIMEOUT');
    }

    // 3. Docs-only PR (#51) with 0 analyzed Python files yields insufficient-evidence
    currentPull = 51;
    summaryMode = 'success';
    const docsOnlyRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/DocuMind-Android/pulls/51/analyze`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [FALLBACK_SESSION_HEADER]: signedSessionToken,
        },
        body: JSON.stringify({
          enabled_rule_ids: ['SEC-PY-002'],
          includeAiSummary: true,
        }),
      }
    );
    assert.equal(docsOnlyRes.status, 200);
    const docsOnlyPayload = (await docsOnlyRes.json()) as PullRequestAnalyzeResponse;
    assert.equal(docsOnlyPayload.summary.analyzedFilesCount, 0);
    assert.equal(docsOnlyPayload.summary.skippedFilesCount, 1);
    assert.equal(docsOnlyPayload.aiReviewSummary?.status, 'insufficient-evidence');
    assert.ok(summaryCalls >= 4);

    // Strictly verify zero non-GET calls were made to GitHub
    assert.ok(upstreamCalls.length > 0);
    assert.ok(upstreamCalls.every((c) => c.method === 'GET' && c.url.startsWith(GITHUB_API_BASE)));
  } finally {
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E Phase 6: Merge readiness assessment persists to SQLite across all risk regimes, separates AI recommendations, survives Gemini timeout, and stays strictly read-only on GitHub', async () => {
  const secretToken = 'ghu_e2ePhase6ReadinessToken_NeverLeak';
  const { dir, store, env, signedSessionToken } = await createStoreAndSession(secretToken);

  const baseSha = 'e1'.repeat(20);
  const headSha = 'f2'.repeat(20);
  const upstreamCalls: Array<{ method: string; url: string }> = [];

  const cleanPy = 'def greet(name):\n    return f"hello {name}"\n';
  const evalPy = 'def exec_user(code_str):\n    return eval(code_str)\n';

  let pullMode: 'ready' | 'high-risk' | 'insufficient' = 'ready';
  let readinessAiMode: 'success' | 'timeout' = 'success';

  const app = express();
  app.use(express.json());
  registerGitHubBrowseRoutes(app, store, {
    env,
    analyzePython: executePythonAnalysisBridge,
    generateReadinessRecommendations: async (_pr, assessment) => {
      if (assessment.metrics.analyzedFilesCount === 0) {
        return {
          status: 'insufficient-evidence',
          reason: 'no-analyzed-files',
          message: 'No analyzed Python files exist to support AI readiness recommendations.',
        };
      }
      if (readinessAiMode === 'timeout') {
        throw new GeminiExplainerError(
          504,
          'GEMINI_TIMEOUT',
          'Gemini readiness recommendations timed out after 60000ms (model=gemini-3.1-flash-lite).',
          'gemini-3.1-flash-lite'
        );
      }
      return {
        status: 'success',
        recommendations: {
          model: 'gemini-3.1-flash-lite',
          generatedAt: '2026-12-02T08:15:00.000Z',
          reviewerFocus: `Advisory focus for ${assessment.status} (${assessment.riskScore}/100).`,
          recommendedActions: [
            {
              priority: assessment.status === 'HIGH RISK' ? 'p0' : 'p2',
              title: 'Inspect changed Python module',
              rationale: 'Verify AST results manually before merge decision.',
              targetFiles: ['app.py'],
            },
          ],
          caveats: [],
          note: 'Advisory only; cannot override deterministic status or risk score.',
        },
      };
    },
    fetchImpl: async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      upstreamCalls.push({ method: init?.method || 'GET', url });

      if (url.endsWith('/pulls/60')) {
        return new Response(
          JSON.stringify({
            id: 6001,
            number: 60,
            title: 'Phase 6 readiness PR',
            state: 'open',
            base: { ref: 'main', sha: baseSha },
            head: { ref: 'feat/phase6', sha: headSha },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/pulls/60/files?')) {
        if (pullMode === 'insufficient') {
          return new Response(
            JSON.stringify([
              {
                sha: '10'.repeat(20),
                filename: 'CHANGELOG.md',
                status: 'modified',
                additions: 2,
                deletions: 0,
                changes: 2,
                patch: '@@ -1,1 +1,3 @@\n # Log\n+Update\n',
              },
            ]),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify([
            {
              sha: '20'.repeat(20),
              filename: 'app.py',
              status: 'modified',
              additions: 1,
              deletions: 1,
              changes: 2,
              patch: '@@ -1,2 +1,2 @@\n def run(x):\n-    return str(x)\n+    return x\n',
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes(`/contents/app.py?ref=${baseSha}`)) {
        return fileContentResponse('app.py', '30'.repeat(20), cleanPy);
      }
      if (url.includes(`/contents/app.py?ref=${headSha}`)) {
        return fileContentResponse(
          'app.py',
          '40'.repeat(20),
          pullMode === 'high-risk' ? evalPy : cleanPy
        );
      }
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    },
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolvePromise) => {
    const s = app.listen(0, '127.0.0.1', () => resolvePromise(s));
  });

  try {
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Clean PR -> READY FOR HUMAN REVIEW + persisted to SQLite
    pullMode = 'ready';
    const cleanRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/DocuMind-Android/pulls/60/analyze`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [FALLBACK_SESSION_HEADER]: signedSessionToken,
        },
        body: JSON.stringify({
          enabled_rule_ids: ['SEC-PY-002'],
          includeBaseComparison: true,
          includeAiExplanations: false,
          includeAiReadiness: false,
        }),
      }
    );
    assert.equal(cleanRes.status, 200);
    const cleanPayload = (await cleanRes.json()) as PullRequestAnalyzeResponse;
    assert.equal(cleanPayload.mergeReadiness?.status, 'READY FOR HUMAN REVIEW');
    assert.equal(cleanPayload.mergeReadiness?.riskScore, 0);
    assert.equal(cleanPayload.mergeReadiness?.aiRecommendations?.status, 'not-requested');

    // Read back via GET .../readiness
    const readGetRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/DocuMind-Android/pulls/60/readiness?prReviewId=${encodeURIComponent(
        cleanPayload.prReviewId
      )}`,
      {
        method: 'GET',
        headers: { [FALLBACK_SESSION_HEADER]: signedSessionToken },
      }
    );
    assert.equal(readGetRes.status, 200);
    const readGetJson = (await readGetRes.json()) as {
      ok: boolean;
      latest: PullRequestMergeReadinessAssessment | null;
    };
    assert.equal(readGetJson.ok, true);
    assert.equal(readGetJson.latest?.status, 'READY FOR HUMAN REVIEW');
    assert.equal(readGetJson.latest?.headSha, headSha);

    // 2. High Risk PR with Gemini timeout during analyze -> non-blocking, HIGH RISK deterministic score intact
    pullMode = 'high-risk';
    readinessAiMode = 'timeout';
    const highRiskRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/DocuMind-Android/pulls/60/analyze`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [FALLBACK_SESSION_HEADER]: signedSessionToken,
        },
        body: JSON.stringify({
          enabled_rule_ids: ['SEC-PY-002'],
          includeBaseComparison: true,
          includeAiExplanations: false,
          includeAiSummary: false,
          includeAiReadiness: true,
        }),
      }
    );
    assert.equal(highRiskRes.status, 200);
    const highRiskPayload = (await highRiskRes.json()) as PullRequestAnalyzeResponse;
    assert.equal(highRiskPayload.mergeReadiness?.status, 'HIGH RISK');
    assert.equal(highRiskPayload.mergeReadiness?.riskScore, 50); // 40 critical + 10 new
    assert.equal(highRiskPayload.mergeReadiness?.aiRecommendations?.status, 'error');
    if (highRiskPayload.mergeReadiness?.aiRecommendations?.status === 'error') {
      assert.equal(highRiskPayload.mergeReadiness.aiRecommendations.code, 'GEMINI_TIMEOUT');
    }

    // 3. On-demand POST .../readiness/recommendations succeeds and updates SQLite without altering riskScore/status
    readinessAiMode = 'success';
    const recPostRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/DocuMind-Android/pulls/60/readiness/recommendations`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [FALLBACK_SESSION_HEADER]: signedSessionToken,
        },
        body: JSON.stringify({ prReviewId: highRiskPayload.prReviewId }),
      }
    );
    assert.equal(recPostRes.status, 200);
    const recPostJson = (await recPostRes.json()) as {
      ok: boolean;
      mergeReadiness: PullRequestMergeReadinessAssessment;
      aiRecommendations: PullRequestReadinessAiOutcome;
    };
    assert.equal(recPostJson.ok, true);
    assert.equal(recPostJson.mergeReadiness.status, 'HIGH RISK');
    assert.equal(recPostJson.mergeReadiness.riskScore, 50);
    assert.equal(recPostJson.aiRecommendations.status, 'success');

    const storedAfterAi = await store.getMergeReadinessByPrReviewId(highRiskPayload.prReviewId);
    assert.equal(storedAfterAi?.status, 'HIGH RISK');
    assert.equal(storedAfterAi?.riskScore, 50);
    assert.equal(storedAfterAi?.aiRecommendations?.status, 'success');

    // 4. Docs-only PR -> INSUFFICIENT EVIDENCE + AI insufficient-evidence
    pullMode = 'insufficient';
    const insRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/DocuMind-Android/pulls/60/analyze`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [FALLBACK_SESSION_HEADER]: signedSessionToken,
        },
        body: JSON.stringify({
          enabled_rule_ids: ['SEC-PY-002'],
          includeAiReadiness: true,
        }),
      }
    );
    assert.equal(insRes.status, 200);
    const insPayload = (await insRes.json()) as PullRequestAnalyzeResponse;
    assert.equal(insPayload.mergeReadiness?.status, 'INSUFFICIENT EVIDENCE');
    assert.equal(insPayload.mergeReadiness?.aiRecommendations?.status, 'insufficient-evidence');

    // Strictly verify zero non-GET requests were sent to GitHub API
    assert.ok(upstreamCalls.length > 0);
    assert.ok(upstreamCalls.every((c) => c.method === 'GET' && c.url.startsWith(GITHUB_API_BASE)));
  } finally {
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

