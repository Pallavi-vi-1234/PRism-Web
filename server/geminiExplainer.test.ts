import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildBoundedNumberedSource,
  buildPrEvidenceScopeNote,
  DEFAULT_GEMINI_TIMEOUT_MS,
  explainFindingsWithGemini,
  GEMINI_MODEL,
  GeminiExplainerError,
  generateReadinessRecommendationsWithGemini,
  MAX_FINDINGS_PER_EXPLAIN,
  MAX_GEMINI_TIMEOUT_MS,
  MIN_GEMINI_TIMEOUT_MS,
  reconcileGeminiExplanations,
  reconcilePullRequestAiSummary,
  reconcileReadinessAiRecommendations,
  redactProviderSecrets,
  resolveGeminiTimeoutMs,
  summarizePullRequestWithGemini,
  validateExplainRequest,
  type ExplainFindingInput,
} from './geminiExplainer.ts';
import type { PullRequestAnalyzeResponse } from '../src/types.ts';
import { assessPullRequestMergeReadiness } from '../src/utils/prMergeReadiness.ts';

const SAMPLE_FINDINGS: ExplainFindingInput[] = [
  {
    id: 'SEC-PY-002-12',
    ruleId: 'SEC-PY-002',
    title: 'Dynamic Code Execution via eval()/exec()',
    severity: 'critical',
    category: 'Security',
    line: 12,
    column: 5,
    lineContent: 'result = eval(user_expr)',
    description: 'Use of eval() executes arbitrary Python expressions.',
    recommendation: 'Replace eval() with ast.literal_eval() or an explicit parser.',
    suggestedFix: 'result = ast.literal_eval(user_expr)',
  },
  {
    id: 'REL-PY-001-20',
    ruleId: 'REL-PY-001',
    title: 'Bare except clause catches system-exiting exceptions',
    severity: 'medium',
    category: 'Reliability',
    line: 20,
    column: 1,
    lineContent: 'except:',
    description: 'Bare except catches KeyboardInterrupt and SystemExit.',
    recommendation: 'Catch specific exception subclasses such as ValueError.',
  },
];

test('validateExplainRequest rejects empty findings and oversized finding arrays', () => {
  assert.throws(
    () =>
      validateExplainRequest({
        code: 'x = eval(y)',
        language: 'python',
        fileName: 'app.py',
        findings: [],
      }),
    (err: unknown) => err instanceof GeminiExplainerError && err.code === 'EMPTY_FINDINGS'
  );

  const tooMany = Array.from({ length: MAX_FINDINGS_PER_EXPLAIN + 1 }, (_, i) => ({
    ...SAMPLE_FINDINGS[0],
    id: `RULE-${i}`,
  }));

  assert.throws(
    () =>
      validateExplainRequest({
        code: 'x = eval(y)',
        language: 'python',
        fileName: 'app.py',
        findings: tooMany,
      }),
    (err: unknown) => err instanceof GeminiExplainerError && err.code === 'TOO_MANY_FINDINGS'
  );
});

test('validateExplainRequest rejects duplicate finding IDs and oversized payloads', () => {
  assert.throws(
    () =>
      validateExplainRequest({
        code: 'x = eval(y)',
        language: 'python',
        fileName: 'app.py',
        findings: [SAMPLE_FINDINGS[0], SAMPLE_FINDINGS[0]],
      }),
    (err: unknown) => err instanceof GeminiExplainerError && err.code === 'DUPLICATE_FINDING_ID'
  );

  assert.throws(
    () =>
      validateExplainRequest({
        code: 'a'.repeat(200_005),
        language: 'python',
        fileName: 'huge.py',
        findings: [SAMPLE_FINDINGS[0]],
      }),
    (err: unknown) => err instanceof GeminiExplainerError && err.code === 'PAYLOAD_TOO_LARGE'
  );
});

test('reconcileGeminiExplanations discards invented finding IDs and preserves deterministic order', () => {
  const rawGeminiJson = JSON.stringify({
    explanations: [
      {
        findingId: 'INVENTED-ID-999',
        simpleExplanation: 'Hallucinated finding that should never reach the UI.',
        whyItMatters: 'Fake issue.',
        remediationApproach: 'Ignore.',
      },
      {
        findingId: 'REL-PY-001-20',
        simpleExplanation: 'A bare except catches every exception including KeyboardInterrupt.',
        whyItMatters: 'It hides real bugs and prevents clean shutdowns.',
        remediationApproach: 'Catch explicit exception classes like ValueError or KeyError.',
        correctedCodeExample: 'except ValueError as exc:\n    logger.warning(exc)',
      },
      {
        findingId: 'SEC-PY-002-12',
        simpleExplanation: 'Calling eval() runs untrusted strings as Python code.',
        whyItMatters: 'Attackers can execute arbitrary commands on the server.',
        remediationApproach: 'Use ast.literal_eval() for literals or parse structured syntax explicitly.',
        correctedCodeExample: 'result = ast.literal_eval(user_expr)',
      },
    ],
  });

  const { explanations, missingFindingIds } = reconcileGeminiExplanations(
    rawGeminiJson,
    SAMPLE_FINDINGS
  );

  assert.deepEqual(missingFindingIds, []);
  assert.equal(explanations.length, 2);
  assert.equal(explanations[0].findingId, 'SEC-PY-002-12');
  assert.equal(explanations[1].findingId, 'REL-PY-001-20');
  assert.equal(
    explanations.some((e) => e.findingId === 'INVENTED-ID-999'),
    false
  );
});

test('reconcileGeminiExplanations flags missing IDs and fails when no valid IDs match', () => {
  const partial = JSON.stringify({
    explanations: [
      {
        findingId: 'SEC-PY-002-12',
        simpleExplanation: 'eval runs arbitrary code.',
        whyItMatters: 'Remote code execution risk.',
        remediationApproach: 'Avoid eval.',
        correctedCodeExample: '',
      },
    ],
  });

  const partialResult = reconcileGeminiExplanations(partial, SAMPLE_FINDINGS);
  assert.equal(partialResult.explanations.length, 1);
  assert.equal(partialResult.explanations[0].correctedCodeExample, undefined);
  assert.deepEqual(partialResult.missingFindingIds, ['REL-PY-001-20']);

  assert.throws(
    () =>
      reconcileGeminiExplanations(
        JSON.stringify({
          explanations: [
            {
              findingId: 'UNKNOWN-1',
              simpleExplanation: 'x',
              whyItMatters: 'y',
              remediationApproach: 'z',
            },
          ],
        }),
        SAMPLE_FINDINGS
      ),
    (err: unknown) => err instanceof GeminiExplainerError && err.code === 'GEMINI_INVALID_RESPONSE'
  );
});

test('buildBoundedNumberedSource bounds oversized files around finding line windows', () => {
  const longCode = Array.from({ length: 800 }, (_, i) => `line_${i + 1} = "${'x'.repeat(40)}"`).join('\n');
  const bounded = buildBoundedNumberedSource(longCode, SAMPLE_FINDINGS, 1500);
  assert.ok(bounded.length <= 1600);
  assert.ok(bounded.includes('12: line_12'));
  assert.ok(bounded.includes('20: line_20'));
});

test('explainFindingsWithGemini returns GEMINI_NOT_CONFIGURED when GEMINI_API_KEY is missing', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    await assert.rejects(
      () =>
        explainFindingsWithGemini(
          {
            fileName: 'test.py',
            language: 'python',
            code: 'eval(x)',
            findings: [SAMPLE_FINDINGS[0]],
          },
          { env: {} }
        ),
      (err: unknown) =>
        err instanceof GeminiExplainerError &&
        err.statusCode === 503 &&
        err.code === 'GEMINI_NOT_CONFIGURED'
    );
  } finally {
    if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey;
  }
});

test('resolveGeminiTimeoutMs reads env override, respects option override, and clamps safely', () => {
  assert.equal(resolveGeminiTimeoutMs(undefined, {}), DEFAULT_GEMINI_TIMEOUT_MS);
  assert.equal(resolveGeminiTimeoutMs(undefined, { GEMINI_TIMEOUT_MS: '75000' }), 75_000);
  assert.equal(resolveGeminiTimeoutMs(undefined, { GEMINI_TIMEOUT_MS: '200' }), MIN_GEMINI_TIMEOUT_MS);
  assert.equal(resolveGeminiTimeoutMs(undefined, { GEMINI_TIMEOUT_MS: '999999' }), MAX_GEMINI_TIMEOUT_MS);
  assert.equal(resolveGeminiTimeoutMs(undefined, { GEMINI_TIMEOUT_MS: 'not-a-number' }), DEFAULT_GEMINI_TIMEOUT_MS);
  assert.equal(resolveGeminiTimeoutMs(12_000, { GEMINI_TIMEOUT_MS: '75000' }), 12_000);
});

test('explainFindingsWithGemini succeeds with gemini-3.1-flash-lite and reconciles explanations cleanly', async () => {
  let seenModel = '';
  let seenAbortSignal: AbortSignal | undefined;

  const result = await explainFindingsWithGemini(
    {
      analysisId: 'run-success-1',
      fileName: 'auth.py',
      language: 'python',
      code: 'result = eval(user_expr)\nexcept:\n    pass\n',
      findings: SAMPLE_FINDINGS,
    },
    {
      env: { GEMINI_API_KEY: 'AIzaTestFakeKey1234567890abcdef' },
      generateContent: async (params) => {
        seenModel = params.model;
        seenAbortSignal = params.config?.abortSignal;
        return {
          text: JSON.stringify({
            explanations: [
              {
                findingId: 'SEC-PY-002-12',
                simpleExplanation: 'eval executes untrusted strings.',
                whyItMatters: 'Arbitrary code execution risk.',
                remediationApproach: 'Use ast.literal_eval instead.',
                correctedCodeExample: 'result = ast.literal_eval(user_expr)',
              },
              {
                findingId: 'REL-PY-001-20',
                simpleExplanation: 'Bare except hides system exits.',
                whyItMatters: 'Can swallow KeyboardInterrupt.',
                remediationApproach: 'Catch ValueError explicitly.',
              },
            ],
          }),
        };
      },
    }
  );

  assert.equal(seenModel, GEMINI_MODEL);
  assert.equal(result.model, 'gemini-3.1-flash-lite');
  assert.ok(seenAbortSignal);
  assert.equal(seenAbortSignal.aborted, false);
  assert.equal(result.explanations.length, 2);
  assert.deepEqual(result.missingFindingIds, []);
});

test('explainFindingsWithGemini enforces configurable timeout and aborts stalled upstream request cleanly', async () => {
  let upstreamSignal: AbortSignal | undefined;
  let calls = 0;

  await assert.rejects(
    () =>
      explainFindingsWithGemini(
        {
          analysisId: 'run-timeout-1',
          fileName: 'slow.py',
          language: 'python',
          code: 'eval(x)',
          findings: [SAMPLE_FINDINGS[0]],
        },
        {
          env: { GEMINI_API_KEY: 'AIzaTestFakeKey1234567890abcdef', GEMINI_TIMEOUT_MS: '1000' },
          maxAttempts: 2,
          generateContent: (params) => {
            calls += 1;
            upstreamSignal = params.config?.abortSignal;
            return new Promise((_resolve, reject) => {
              upstreamSignal?.addEventListener(
                'abort',
                () => reject(new Error('Upstream aborted on timeout')),
                { once: true }
              );
            });
          },
        }
      ),
    (err: unknown) =>
      err instanceof GeminiExplainerError &&
      err.statusCode === 504 &&
      err.code === 'GEMINI_TIMEOUT' &&
      err.model === 'gemini-3.1-flash-lite' &&
      err.message.includes('timeoutMs=1000')
  );

  assert.equal(calls, 1);
  assert.equal(upstreamSignal?.aborted, true);
});

test('explainFindingsWithGemini cancels immediately on external AbortSignal without retrying', async () => {
  const preAborted = new AbortController();
  preAborted.abort();
  let called = 0;

  await assert.rejects(
    () =>
      explainFindingsWithGemini(
        {
          analysisId: 'run-pre-cancel',
          fileName: 'cancel.py',
          language: 'python',
          code: 'eval(x)',
          findings: [SAMPLE_FINDINGS[0]],
        },
        {
          env: { GEMINI_API_KEY: 'AIzaTestFakeKey1234567890abcdef' },
          signal: preAborted.signal,
          generateContent: async () => {
            called += 1;
            return { text: '{}' };
          },
        }
      ),
    (err: unknown) =>
      err instanceof GeminiExplainerError &&
      err.statusCode === 499 &&
      err.code === 'GEMINI_REQUEST_CANCELED'
  );
  assert.equal(called, 0);

  const midController = new AbortController();
  let upstreamSignal: AbortSignal | undefined;
  let midCalls = 0;

  const pending = explainFindingsWithGemini(
    {
      analysisId: 'run-mid-cancel',
      fileName: 'cancel2.py',
      language: 'python',
      code: 'eval(x)',
      findings: [SAMPLE_FINDINGS[0]],
    },
    {
      env: { GEMINI_API_KEY: 'AIzaTestFakeKey1234567890abcdef' },
      signal: midController.signal,
      timeoutMs: 10_000,
      maxAttempts: 2,
      generateContent: (params) => {
        midCalls += 1;
        upstreamSignal = params.config?.abortSignal;
        return new Promise((_resolve, reject) => {
          upstreamSignal?.addEventListener(
            'abort',
            () => reject(new Error('Client aborted')),
            { once: true }
          );
        });
      },
    }
  );

  setTimeout(() => midController.abort(), 30);

  await assert.rejects(
    () => pending,
    (err: unknown) =>
      err instanceof GeminiExplainerError &&
      err.statusCode === 499 &&
      err.code === 'GEMINI_REQUEST_CANCELED'
  );
  assert.equal(midCalls, 1);
  assert.equal(upstreamSignal?.aborted, true);
});

test('explainFindingsWithGemini coalesces concurrent duplicate requests and preserves active subscriber if another cancels', async () => {
  let invocations = 0;
  let releaseUpstream: (() => void) | undefined;

  const mockGenerate = async () => {
    invocations += 1;
    await new Promise<void>((resolve) => {
      releaseUpstream = resolve;
    });
    return {
      text: JSON.stringify({
        explanations: [
          {
            findingId: 'SEC-PY-002-12',
            simpleExplanation: 'eval executes arbitrary code.',
            whyItMatters: 'Remote code execution.',
            remediationApproach: 'Use ast.literal_eval.',
          },
        ],
      }),
    };
  };

  const caller1Controller = new AbortController();
  const req1 = explainFindingsWithGemini(
    {
      analysisId: 'run-dedupe-1',
      fileName: 'dedupe.py',
      language: 'python',
      code: 'eval(x)',
      findings: [SAMPLE_FINDINGS[0]],
    },
    {
      env: { GEMINI_API_KEY: 'AIzaTestFakeKey1234567890abcdef' },
      signal: caller1Controller.signal,
      generateContent: mockGenerate,
    }
  );

  const req2 = explainFindingsWithGemini(
    {
      analysisId: 'run-dedupe-1',
      fileName: 'dedupe.py',
      language: 'python',
      code: 'eval(x)',
      findings: [SAMPLE_FINDINGS[0]],
    },
    {
      env: { GEMINI_API_KEY: 'AIzaTestFakeKey1234567890abcdef' },
      generateContent: mockGenerate,
    }
  );

  // Only one upstream invocation should occur
  assert.equal(invocations, 1);

  // Canceling caller 1 must not abort shared upstream call while caller 2 is still subscribed
  caller1Controller.abort();
  await assert.rejects(
    () => req1,
    (err: unknown) => err instanceof GeminiExplainerError && err.code === 'GEMINI_REQUEST_CANCELED'
  );

  releaseUpstream?.();
  const res2 = await req2;
  assert.equal(invocations, 1);
  assert.equal(res2.explanations.length, 1);
  assert.equal(res2.explanations[0].findingId, 'SEC-PY-002-12');
});

test('explainFindingsWithGemini distinguishes quota, auth, unavailable, model 404, malformed JSON, and redacts secrets', async () => {
  const secretApiKey = 'AIzaSecretShouldNeverLeak9876543210';

  const makeMockError = (message: string, status: number) =>
    Object.assign(new Error(message), { status });

  const cases: Array<{
    err: unknown;
    expectedCode: string;
    expectedStatus: number;
  }> = [
    {
      err: makeMockError('429 RESOURCE_EXHAUSTED: Quota exceeded', 429),
      expectedCode: 'GEMINI_RATE_LIMITED',
      expectedStatus: 429,
    },
    {
      err: makeMockError(`403 PERMISSION_DENIED API_KEY_INVALID (${secretApiKey})`, 403),
      expectedCode: 'GEMINI_AUTH_ERROR',
      expectedStatus: 403,
    },
    {
      err: makeMockError('503 UNAVAILABLE: Model overloaded', 503),
      expectedCode: 'GEMINI_UNAVAILABLE',
      expectedStatus: 503,
    },
    {
      err: makeMockError('404 NOT_FOUND: model not found', 404),
      expectedCode: 'GEMINI_MODEL_NOT_FOUND',
      expectedStatus: 502,
    },
  ];

  for (const [idx, c] of cases.entries()) {
    await assert.rejects(
      () =>
        explainFindingsWithGemini(
          {
            analysisId: `run-err-${idx}`,
            fileName: 'err.py',
            language: 'python',
            code: 'eval(x)',
            findings: [SAMPLE_FINDINGS[0]],
          },
          {
            env: { GEMINI_API_KEY: secretApiKey },
            maxAttempts: 1,
            generateContent: async () => {
              throw c.err;
            },
          }
        ),
      (err: unknown) =>
        err instanceof GeminiExplainerError &&
        err.code === c.expectedCode &&
        err.statusCode === c.expectedStatus &&
        !err.message.includes(secretApiKey)
    );
  }

  // Malformed JSON -> GEMINI_INVALID_RESPONSE
  await assert.rejects(
    () =>
      explainFindingsWithGemini(
        {
          analysisId: 'run-malformed-json',
          fileName: 'bad.py',
          language: 'python',
          code: 'eval(x)',
          findings: [SAMPLE_FINDINGS[0]],
        },
        {
          env: { GEMINI_API_KEY: secretApiKey },
          maxAttempts: 1,
          generateContent: async () => ({ text: 'not valid json {' }),
        }
      ),
    (err: unknown) =>
      err instanceof GeminiExplainerError &&
      err.code === 'GEMINI_INVALID_RESPONSE' &&
      err.statusCode === 502
  );

  // Verify secret redaction utility covers exact key + Bearer tokens
  const redacted = redactProviderSecrets(
    `Failure with ${secretApiKey} and Authorization: Bearer ghp_secret123456`,
    secretApiKey
  );
  assert.equal(redacted.includes(secretApiKey), false);
  assert.equal(redacted.includes('ghp_secret123456'), false);
  assert.ok(redacted.includes('[REDACTED]'));
});

function makeSamplePrAnalyzeResponse(
  overrides: Partial<PullRequestAnalyzeResponse> = {}
): PullRequestAnalyzeResponse {
  const baseSha = 'a'.repeat(40);
  const headSha = 'b'.repeat(40);
  return {
    prReviewId: 'pr-rev-sum-1',
    owner: 'octo-org',
    repo: 'sample-repo',
    repoFullName: 'octo-org/sample-repo',
    pullNumber: 12,
    title: 'Harden input parser',
    state: 'open',
    baseBranch: 'main',
    headBranch: 'feat/parser-fix',
    baseSha,
    headSha,
    pinnedAt: '2026-12-02T06:00:00.000Z',
    analyzedAt: '2026-12-02T06:01:00.000Z',
    summary: {
      changedFilesInspected: 2,
      analyzedFilesCount: 1,
      skippedFilesCount: 1,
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
        filename: 'src/auth.py',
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
        changedLineNumbers: [12],
        addedLineNumbers: [12],
        modifiedLineNumbers: [],
        analysisStatus: 'analyzed',
        analysisRun: {
          id: 'run-pr-sum-auth',
          title: 'octo-org/sample-repo · PR #12 · src/auth.py',
          fileName: 'src/auth.py',
          language: 'python',
          source: 'Python 3.11 AST Engine',
          engine: 'Python 3.11 AST Engine',
          timestamp: '2026-12-02 06:01 UTC',
          linesAnalyzed: 40,
          durationMs: 12,
          qualityScore: 60,
          code: 'result = eval(user_expr)\n',
          status: 'blocked',
          findings: SAMPLE_FINDINGS,
        },
        findingCounts: { total: 2, inDiff: 1, contextPreexisting: 1, patchUnavailable: 0 },
        differential: {
          status: 'not-applicable',
          reason: 'added-file',
          message: 'Newly added Python file.',
          baseFilePath: null,
          headFilePath: 'src/auth.py',
          baseCommitSha: baseSha,
          headCommitSha: headSha,
          baseBlobSha: null,
          comparison: null,
        },
        aiExplanations: { status: 'not-requested' },
      },
      {
        filename: 'docs/README.md',
        previousFilename: null,
        fileStatus: 'modified',
        languageLabel: 'Markdown',
        isSupportedPython: false,
        isBinary: false,
        isDeleted: false,
        isRenamed: false,
        patchAvailable: true,
        patchUnavailableReason: null,
        blobSha: 'd'.repeat(40),
        changedLineNumbers: [1],
        addedLineNumbers: [1],
        modifiedLineNumbers: [],
        analysisStatus: 'skipped',
        skipOrErrorCode: 'UNSUPPORTED_FILE_LANGUAGE',
        skipOrErrorMessage: 'Markdown files are skipped.',
        analysisRun: null,
        findingCounts: { total: 0, inDiff: 0, contextPreexisting: 0, patchUnavailable: 0 },
        differential: null,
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
    ...overrides,
  };
}

test('reconcilePullRequestAiSummary grounds findings and file paths strictly in AST evidence', () => {
  const prAnalysis = makeSamplePrAnalyzeResponse();

  const rawJson = JSON.stringify({
    overview: 'Detected 1 critical dynamic execution risk and 1 bare except in src/auth.py.',
    keyFindings: [
      {
        findingId: 'HALLUCINATED-FINDING-99',
        filePath: 'invented/evil.py',
        ruleId: 'FAKE-001',
        severity: 'low',
        line: 999,
        summary: 'Should be stripped completely.',
      },
      {
        findingId: 'SEC-PY-002-12',
        // Try to spoof line/severity/filePath — reconciler must overwrite from AST finding
        filePath: 'spoofed.py',
        ruleId: 'SPOOF',
        severity: 'low',
        line: 1,
        summary: 'eval() executes untrusted user input directly.',
      },
    ],
    potentialRisks: ['Untrusted input reaches eval().', 'docs/README.md was not AST-analyzed.'],
    recommendedFixes: [
      {
        title: 'Replace eval with ast.literal_eval',
        action: 'Use ast.literal_eval(user_expr) for literal parsing.',
        targetFiles: ['src/auth.py', 'nonexistent/hallucinated.py'],
      },
    ],
  });

  const reconciled = reconcilePullRequestAiSummary(rawJson, prAnalysis);
  assert.equal(reconciled.model, GEMINI_MODEL);
  assert.equal(reconciled.keyFindings.length, 1);
  assert.deepEqual(reconciled.keyFindings[0], {
    findingId: 'SEC-PY-002-12',
    filePath: 'src/auth.py',
    ruleId: 'SEC-PY-002',
    severity: 'critical',
    line: 12,
    summary: 'eval() executes untrusted user input directly.',
  });
  assert.deepEqual(reconciled.recommendedFixes[0].targetFiles, ['src/auth.py']);
  assert.ok(reconciled.evidenceScopeNote.includes('1 file(s)'));
  assert.ok(reconciled.evidenceScopeNote.includes('1 changed file(s) were skipped'));
  assert.ok(reconciled.evidenceScopeNote.includes('1 analyzed file(s) lacked a base commit comparison'));

  // Zero AST findings forces empty keyFindings even if model hallucinates one
  const zeroFindingsPr = makeSamplePrAnalyzeResponse({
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
        comparedFilesCount: 0,
        newFindingsCount: 0,
        resolvedFindingsCount: 0,
        persistentFindingsCount: 0,
        severityChangedCount: 0,
      },
    },
    files: [
      {
        ...makeSamplePrAnalyzeResponse().files[0],
        analysisRun: {
          ...makeSamplePrAnalyzeResponse().files[0].analysisRun!,
          findings: [],
          qualityScore: 100,
          status: 'passed',
        },
        findingCounts: { total: 0, inDiff: 0, contextPreexisting: 0, patchUnavailable: 0 },
      },
    ],
  });
  const zeroReconciled = reconcilePullRequestAiSummary(
    JSON.stringify({
      overview: 'Zero findings in 1 analyzed Python file.',
      keyFindings: [{ findingId: 'SEC-PY-002-12', summary: 'Should be discarded' }],
      potentialRisks: [],
      recommendedFixes: [],
    }),
    zeroFindingsPr
  );
  assert.deepEqual(zeroReconciled.keyFindings, []);
  assert.ok(buildPrEvidenceScopeNote(zeroFindingsPr).includes('0 deterministic finding(s)'));

  // Malformed JSON and missing overview raise GEMINI_INVALID_RESPONSE
  assert.throws(
    () => reconcilePullRequestAiSummary('not-json{', prAnalysis),
    (err: unknown) => err instanceof GeminiExplainerError && err.code === 'GEMINI_INVALID_RESPONSE'
  );
  assert.throws(
    () => reconcilePullRequestAiSummary(JSON.stringify({ overview: '' }), prAnalysis),
    (err: unknown) => err instanceof GeminiExplainerError && err.code === 'GEMINI_INVALID_RESPONSE'
  );
});

test('summarizePullRequestWithGemini enforces insufficient-evidence guard, timeouts, dedupe, and success', async () => {
  // 1. 0 analyzed files returns insufficient-evidence without calling upstream Gemini
  let upstreamCalled = 0;
  const zeroAnalyzed = makeSamplePrAnalyzeResponse({
    prReviewId: 'pr-rev-zero-analyzed',
    summary: {
      changedFilesInspected: 1,
      analyzedFilesCount: 0,
      skippedFilesCount: 1,
      errorFilesCount: 0,
      totalFindings: 0,
      inDiffFindingsCount: 0,
      contextPreexistingFindingsCount: 0,
      patchUnavailableFindingsCount: 0,
      differentialSummary: {
        comparedFilesCount: 0,
        newFindingsCount: 0,
        resolvedFindingsCount: 0,
        persistentFindingsCount: 0,
        severityChangedCount: 0,
      },
    },
    files: [makeSamplePrAnalyzeResponse().files[1]],
  });

  const insufficient = await summarizePullRequestWithGemini(zeroAnalyzed, {
    env: {}, // does not even require API key when no files were analyzed
    generateContent: async () => {
      upstreamCalled += 1;
      return { text: '{}' };
    },
  });
  assert.equal(upstreamCalled, 0);
  assert.equal(insufficient.status, 'insufficient-evidence');
  if (insufficient.status === 'insufficient-evidence') {
    assert.equal(insufficient.reason, 'no-analyzed-files');
    assert.ok(insufficient.message.includes('cannot certify this PR as safe'));
  }

  // 2. Timeout aborts cleanly with GEMINI_TIMEOUT
  const secretKey = 'AIzaPrSummarySecretKey1234567890';
  await assert.rejects(
    () =>
      summarizePullRequestWithGemini(makeSamplePrAnalyzeResponse({ prReviewId: 'pr-sum-timeout' }), {
        env: { GEMINI_API_KEY: secretKey },
        timeoutMs: 1_000,
        maxAttempts: 2,
        generateContent: (params) =>
          new Promise((_resolve, reject) => {
            params.config?.abortSignal?.addEventListener(
              'abort',
              () => reject(new Error(`Aborted key=${secretKey}`)),
              { once: true }
            );
          }),
      }),
    (err: unknown) =>
      err instanceof GeminiExplainerError &&
      err.code === 'GEMINI_TIMEOUT' &&
      err.statusCode === 504 &&
      !err.message.includes(secretKey)
  );

  // 3. Deduplicates concurrent PR summary requests and succeeds with reconciled output
  let concurrentCalls = 0;
  let releaseSummary: (() => void) | undefined;
  const dedupeGenerator = async () => {
    concurrentCalls += 1;
    await new Promise<void>((resolve) => {
      releaseSummary = resolve;
    });
    return {
      text: JSON.stringify({
        overview: 'PR introduces critical eval() in src/auth.py; docs/README.md was skipped.',
        keyFindings: [
          {
            findingId: 'SEC-PY-002-12',
            summary: 'Untrusted input reaches eval().',
          },
        ],
        potentialRisks: ['Remote code execution via eval(user_expr).'],
        recommendedFixes: [
          {
            title: 'Eliminate eval()',
            action: 'Switch to ast.literal_eval.',
            targetFiles: ['src/auth.py'],
          },
        ],
      }),
    };
  };

  const targetPr = makeSamplePrAnalyzeResponse({ prReviewId: 'pr-sum-dedupe' });
  const reqA = summarizePullRequestWithGemini(targetPr, {
    env: { GEMINI_API_KEY: secretKey },
    generateContent: dedupeGenerator,
  });
  const reqB = summarizePullRequestWithGemini(targetPr, {
    env: { GEMINI_API_KEY: secretKey },
    generateContent: dedupeGenerator,
  });
  assert.equal(concurrentCalls, 1);
  releaseSummary?.();

  const [resA, resB] = await Promise.all([reqA, reqB]);
  assert.equal(resA.status, 'success');
  assert.equal(resB.status, 'success');
  if (resA.status === 'success') {
    assert.equal(resA.summary.keyFindings.length, 1);
    assert.equal(resA.summary.keyFindings[0].filePath, 'src/auth.py');
    assert.equal(resA.summary.potentialRisks[0], 'Remote code execution via eval(user_expr).');
  }
});

test('Phase 6 generateReadinessRecommendationsWithGemini grounds file paths, enforces insufficient-evidence guard, and handles timeout/unconfigured without altering deterministic readiness', async () => {
  const prAnalysis = makeSamplePrAnalyzeResponse({ prReviewId: 'pr-rev-readiness-ai-1' });
  const assessment = assessPullRequestMergeReadiness(prAnalysis);
  assert.equal(assessment.status, 'HIGH RISK');

  // Reconciler strips hallucinated files & enforces non-override note
  const reconciled = reconcileReadinessAiRecommendations(
    JSON.stringify({
      reviewerFocus: 'Prioritize remediating critical eval() in src/auth.py before merging.',
      recommendedActions: [
        {
          priority: 'p0',
          title: 'Replace eval()',
          rationale: 'Eliminate dynamic code execution risk.',
          targetFiles: ['src/auth.py', 'fake/hallucinated.py'],
        },
      ],
      caveats: [],
    }),
    assessment,
    prAnalysis
  );
  assert.equal(reconciled.model, GEMINI_MODEL);
  assert.deepEqual(reconciled.recommendedActions[0].targetFiles, ['src/auth.py']);
  assert.ok(reconciled.caveats[0].includes('lacked full AST coverage'));
  assert.ok(reconciled.note.includes('cannot be modified by AI'));

  // Zero analyzed files returns insufficient-evidence without calling upstream Gemini
  let upstreamCalls = 0;
  const zeroPr = makeSamplePrAnalyzeResponse({
    prReviewId: 'pr-rev-readiness-zero',
    summary: {
      changedFilesInspected: 1,
      analyzedFilesCount: 0,
      skippedFilesCount: 1,
      errorFilesCount: 0,
      totalFindings: 0,
      inDiffFindingsCount: 0,
      contextPreexistingFindingsCount: 0,
      patchUnavailableFindingsCount: 0,
      differentialSummary: {
        comparedFilesCount: 0,
        newFindingsCount: 0,
        resolvedFindingsCount: 0,
        persistentFindingsCount: 0,
        severityChangedCount: 0,
      },
    },
    files: [makeSamplePrAnalyzeResponse().files[1]],
  });
  const zeroAssessment = assessPullRequestMergeReadiness(zeroPr);
  const insufficient = await generateReadinessRecommendationsWithGemini(zeroPr, zeroAssessment, {
    env: {},
    generateContent: async () => {
      upstreamCalls += 1;
      return { text: '{}' };
    },
  });
  assert.equal(upstreamCalls, 0);
  assert.equal(insufficient.status, 'insufficient-evidence');

  // Timeout throws GEMINI_TIMEOUT cleanly without mutating assessment
  const secretKey = 'AIzaReadinessSecret1234567890';
  await assert.rejects(
    () =>
      generateReadinessRecommendationsWithGemini(prAnalysis, assessment, {
        env: { GEMINI_API_KEY: secretKey },
        timeoutMs: 1_000,
        maxAttempts: 1,
        generateContent: (params) =>
          new Promise((_resolve, reject) => {
            params.config?.abortSignal?.addEventListener(
              'abort',
              () => reject(new Error(`Aborted key=${secretKey}`)),
              { once: true }
            );
          }),
      }),
    (err: unknown) =>
      err instanceof GeminiExplainerError &&
      err.code === 'GEMINI_TIMEOUT' &&
      !err.message.includes(secretKey)
  );
  assert.equal(assessment.status, 'HIGH RISK');
});


