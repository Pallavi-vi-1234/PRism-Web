import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  AnalysisRun,
  GitHubPaginationInfo,
  GitHubPullRequestChangedFile,
  GitHubPullRequestFilterState,
  GitHubPullRequestMetadata,
  GitHubRepositorySummary,
  PullRequestAnalyzeResponse,
  ReviewComparisonResult,
  SavedReviewSummary,
} from '../types';
import {
  analyzeGitHubPullRequest,
  explainFindingsWithGemini,
  fetchGitHubPullRequestFiles,
  fetchGitHubPullRequests,
  generatePullRequestAiSummary,
} from '../services/prismApi';
import {
  buildAiStateFromPullRequestOutcome,
  buildFindingDifferentialMap,
  buildPrSummaryViewState,
  collectAnalyzedRunsFromPrResponse,
  collectPullRequestCoverageNotices,
  collectPullRequestResolvedEntries,
  computePullRequestOverallSummary,
  createInitialPullRequestListState,
  describePatchUnavailableReason,
  executePullRequestListFetch,
  findSavedPrReviewsForHead,
  getFindingDiffScopeMeta,
  getGeminiErrorDisplayMeta,
  getPerFileGeminiStatusBadge,
  getPrFileStatusBadges,
  groupPullRequestFindingsBySeverity,
  isEligibleForSingleFilePrAnalysis,
  normalizePullRequestError,
  pullRequestListReducer,
  sanitizeExternalGitHubUrl,
  type PullRequestListAction,
  type PullRequestListState,
} from './pullRequestWorkflow';
import { toSavedReviewSummary } from './reviewComparison';
import {
  PullRequestAnalysisResultsPanel,
  PullRequestDiffInspector,
  PullRequestReviewSection,
} from '../components/github/PullRequestReviewSection';
import { PullRequestReviewSummaryCard } from '../components/github/PullRequestReviewSummaryCard';
import { AnalysisResultsView } from '../components/views/AnalysisResultsView';
import { ReviewHistoryView } from '../components/views/ReviewHistoryView';

const BASE_SHA = '1111111111111111111111111111111111111111';
const HEAD_SHA = '2222222222222222222222222222222222222222';

function makeSampleRun(overrides: Partial<AnalysisRun> = {}): AnalysisRun {
  return {
    id: 'run-pr-42-auth',
    title: 'PR #42 · src/auth.py',
    fileName: 'auth.py',
    language: 'python',
    source: 'Python 3.11 AST Engine',
    engine: 'Python 3.11 AST Engine',
    timestamp: '2026-12-01 10:00 UTC',
    linesAnalyzed: 48,
    durationMs: 22,
    qualityScore: 70,
    code: 'import os\ndef run(cmd):\n    eval(cmd)\n',
    status: 'blocked',
    sourceType: 'github',
    repoFullName: 'Pallavi-vi-1234/AGEPREDICTIONPROJECT',
    repoOwner: 'Pallavi-vi-1234',
    repoName: 'AGEPREDICTIONPROJECT',
    pullNumber: 42,
    branch: 'feat/pr-review',
    baseBranch: 'main',
    headBranch: 'feat/pr-review',
    commitSha: HEAD_SHA,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    filePath: 'src/auth.py',
    sourceRevision: 'blob1234',
    findings: [
      {
        id: 'f-new-eval',
        ruleId: 'PY-SEC-001',
        title: 'Dangerous eval() call',
        severity: 'critical',
        category: 'Security',
        line: 3,
        column: 5,
        lineContent: '    eval(cmd)',
        description: 'eval executes arbitrary code.',
        recommendation: 'Use ast.literal_eval.',
        diffScope: 'in-diff',
        diffLineKind: 'added',
      },
      {
        id: 'f-pre-print',
        ruleId: 'PY-MNT-003',
        title: 'Debug print statement',
        severity: 'low',
        category: 'Maintainability',
        line: 10,
        column: 1,
        lineContent: 'print("debug")',
        description: 'Remove debug print.',
        recommendation: 'Use structured logger.',
        diffScope: 'context-preexisting',
        diffLineKind: null,
      },
      {
        id: 'f-sev-chg',
        ruleId: 'PY-REL-002',
        title: 'Bare except clause',
        severity: 'high',
        category: 'Reliability',
        line: 15,
        column: 1,
        lineContent: 'except:',
        description: 'Bare except catches SystemExit.',
        recommendation: 'Catch specific Exception subclasses.',
        diffScope: 'patch-unavailable',
        diffLineKind: null,
      },
    ],
    ...overrides,
  };
}

function makeComparison(run: AnalysisRun): ReviewComparisonResult {
  const targetSummary = toSavedReviewSummary(run);
  const resolvedFinding = {
    id: 'f-base-old',
    ruleId: 'PY-SEC-002',
    title: 'Hardcoded temp path',
    severity: 'medium' as const,
    category: 'Security' as const,
    line: 8,
    column: 1,
    lineContent: 'TMP = "/tmp/out"',
    description: 'Predictable temp path.',
    recommendation: 'Use tempfile module.',
  };

  return {
    baseline: {
      ...targetSummary,
      analysisId: 'run-base-42',
      analysisScore: 80,
      commitSha: BASE_SHA,
    },
    target: targetSummary,
    summary: {
      baselineTotal: 3,
      targetTotal: 3,
      newCount: 1,
      resolvedCount: 1,
      persistentCount: 1,
      severityChangedCount: 1,
      qualityScoreDelta: -10,
    },
    newFindings: [{ matchKey: 'PY-SEC-001::eval(cmd)::0', finding: run.findings[0] }],
    resolvedFindings: [{ matchKey: 'PY-SEC-002::TMP = "/tmp/out"::0', finding: resolvedFinding }],
    persistentFindings: [
      {
        matchKey: 'PY-MNT-003::print("debug")::0',
        ruleId: 'PY-MNT-003',
        title: 'Debug print statement',
        severity: 'low',
        category: 'Maintainability',
        baselineFinding: { ...run.findings[1], line: 9 },
        targetFinding: run.findings[1],
        lineDelta: 1,
      },
    ],
    severityChanges: [
      {
        matchKey: 'PY-REL-002::except:::0',
        ruleId: 'PY-REL-002',
        title: 'Bare except clause',
        category: 'Reliability',
        previousSeverity: 'medium',
        currentSeverity: 'high',
        baselineFinding: { ...run.findings[2], severity: 'medium' },
        targetFinding: run.findings[2],
        lineDelta: 0,
      },
    ],
  };
}

test('sanitizeExternalGitHubUrl strictly allows only https github.com URLs', () => {
  assert.equal(
    sanitizeExternalGitHubUrl('https://github.com/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pull/42'),
    'https://github.com/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pull/42'
  );
  assert.equal(sanitizeExternalGitHubUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeExternalGitHubUrl('http://github.com/org/repo'), null);
  assert.equal(sanitizeExternalGitHubUrl('https://evil.example.com/pull/1'), null);
  assert.equal(sanitizeExternalGitHubUrl(''), null);
});

test('getPrFileStatusBadges classifies renamed, added, modified, deleted, binary, and patch-unavailable files', () => {
  const renamed: GitHubPullRequestChangedFile = {
    filename: 'src/new_auth.py',
    previousFilename: 'src/old_auth.py',
    status: 'renamed',
    additions: 2,
    deletions: 1,
    changes: 3,
    sha: 'abc',
    patch: '@@ -1 +1 @@',
    patchAvailable: true,
    patchUnavailableReason: null,
    isBinary: false,
    isDeleted: false,
    isRenamed: true,
    isSupportedPython: true,
    languageLabel: 'Python',
    diff: null,
  };
  assert.deepEqual(
    getPrFileStatusBadges(renamed).map((b) => b.key),
    ['renamed', 'python-ast']
  );

  const binaryDeleted: GitHubPullRequestChangedFile = {
    ...renamed,
    filename: 'assets/logo.png',
    previousFilename: null,
    status: 'removed',
    patch: null,
    patchAvailable: false,
    patchUnavailableReason: 'binary-file',
    isBinary: true,
    isDeleted: true,
    isRenamed: false,
    isSupportedPython: false,
    languageLabel: 'PNG Image',
  };
  assert.deepEqual(
    getPrFileStatusBadges(binaryDeleted).map((b) => b.key),
    ['deleted', 'binary', 'patch-unavailable', 'lang']
  );
  assert.equal(isEligibleForSingleFilePrAnalysis(renamed), true);
  assert.equal(isEligibleForSingleFilePrAnalysis(binaryDeleted), false);
});

test('prismApi PR client sends safe read-only requests without source code or raw tokens in body', async () => {
  const originalFetch = globalThis.fetch;
  const captured: Array<{ url: string; method?: string; headers?: unknown; body?: string }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    captured.push({
      url,
      method: init?.method,
      headers: init?.headers,
      body: typeof init?.body === 'string' ? init.body : undefined,
    });

    if (url.includes('/pulls?')) {
      return new Response(
        JSON.stringify({
          owner: 'Pallavi-vi-1234',
          repo: 'AGEPREDICTIONPROJECT',
          repoFullName: 'Pallavi-vi-1234/AGEPREDICTIONPROJECT',
          state: 'closed',
          pullRequests: [],
          pagination: {
            page: 1,
            perPage: 10,
            hasNextPage: false,
            hasPrevPage: false,
            nextPage: null,
            prevPage: null,
            lastPage: null,
          },
          rateLimit: { remaining: 4999, resetAt: null },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('/pulls/42/files')) {
      return new Response(
        JSON.stringify({
          owner: 'Pallavi-vi-1234',
          repo: 'AGEPREDICTIONPROJECT',
          repoFullName: 'Pallavi-vi-1234/AGEPREDICTIONPROJECT',
          pullNumber: 42,
          baseBranch: 'main',
          headBranch: 'feat/pr-review',
          baseSha: BASE_SHA,
          headSha: HEAD_SHA,
          pinnedAt: '2026-12-01T10:00:00Z',
          files: [],
          summary: {
            fileCount: 0,
            patchAvailableCount: 0,
            patchUnavailableCount: 0,
            pythonChangedCount: 0,
            totalAdditions: 0,
            totalDeletions: 0,
            totalChangedLinesInPage: 0,
          },
          pagination: {
            page: 1,
            perPage: 30,
            hasNextPage: false,
            hasPrevPage: false,
            nextPage: null,
            prevPage: null,
            lastPage: null,
          },
          rateLimit: { remaining: 4998, resetAt: null },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('/pulls/42/analyze')) {
      return new Response(
        JSON.stringify({
          prReviewId: 'prrev-42',
          owner: 'Pallavi-vi-1234',
          repo: 'AGEPREDICTIONPROJECT',
          repoFullName: 'Pallavi-vi-1234/AGEPREDICTIONPROJECT',
          pullNumber: 42,
          title: 'Harden eval path',
          state: 'open',
          baseBranch: 'main',
          headBranch: 'feat/pr-review',
          baseSha: BASE_SHA,
          headSha: HEAD_SHA,
          pinnedAt: '2026-12-01T10:00:00Z',
          analyzedAt: '2026-12-01T10:01:00Z',
          summary: {
            changedFilesInspected: 0,
            analyzedFilesCount: 0,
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
          files: [],
          pagination: {
            page: 1,
            perPage: 30,
            hasNextPage: false,
            hasPrevPage: false,
            nextPage: null,
            prevPage: null,
            lastPage: null,
          },
          rateLimit: { remaining: 4997, resetAt: null },
          persisted: true,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(JSON.stringify({ code: 'NOT_FOUND', message: 'Not found' }), {
      status: 404,
    });
  }) as typeof fetch;

  try {
    const listRes = await fetchGitHubPullRequests({
      owner: 'Pallavi-vi-1234',
      repo: 'AGEPREDICTIONPROJECT',
      state: 'closed',
      page: 1,
      perPage: 10,
      fallbackSessionToken: 'opaque-mem-session',
    });
    assert.equal(listRes.ok, true);
    if (listRes.ok) assert.equal(listRes.state, 'closed');

    const filesRes = await fetchGitHubPullRequestFiles({
      owner: 'Pallavi-vi-1234',
      repo: 'AGEPREDICTIONPROJECT',
      pullNumber: 42,
      page: 1,
      perPage: 30,
      fallbackSessionToken: 'opaque-mem-session',
    });
    assert.equal(filesRes.ok, true);

    const analyzeRes = await analyzeGitHubPullRequest({
      owner: 'Pallavi-vi-1234',
      repo: 'AGEPREDICTIONPROJECT',
      pullNumber: 42,
      paths: ['src/auth.py'],
      enabledRuleIds: ['PY-SEC-001'],
      ruleSeverities: { 'PY-SEC-001': 'critical' },
      includeAiExplanations: true,
      fallbackSessionToken: 'opaque-mem-session',
    });
    assert.equal(analyzeRes.ok, true);

    const analyzeReq = captured.find((c) => c.url.endsWith('/pulls/42/analyze'));
    assert.ok(analyzeReq);
    assert.equal(analyzeReq.method, 'POST');
    const parsedBody = JSON.parse(analyzeReq.body || '{}') as Record<string, unknown>;
    assert.deepEqual(parsedBody.paths, ['src/auth.py']);
    assert.equal(parsedBody.code, undefined);
    assert.equal(parsedBody.token, undefined);
    assert.equal(parsedBody.accessToken, undefined);
    assert.equal(parsedBody.includeAiExplanations, true);
    assert.equal(
      (analyzeReq.headers as Record<string, string>)['X-PRism-GitHub-Session'],
      'opaque-mem-session'
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('normalizePullRequestError classifies session expiry, permissions, and rate limit errors clearly', () => {
  const expired = normalizePullRequestError({
    code: 'GITHUB_TOKEN_EXPIRED',
    message: 'Session expired',
    context: 'analyze',
  });
  assert.equal(expired.requiresReconnect, true);

  const rateLimited = normalizePullRequestError({
    code: 'GITHUB_RATE_LIMITED',
    message: 'Rate limit exceeded',
    rateLimitResetAt: '2026-12-01T11:00:00Z',
    context: 'files',
  });
  assert.equal(rateLimited.title, 'GitHub API Rate Limit Exceeded');
  assert.equal(rateLimited.rateLimitResetAt, '2026-12-01T11:00:00Z');
});

test('PullRequestDiffInspector renders renamed header, added/deleted line numbers, no-newline marker, and missing patch reason without fabricating diff lines', () => {
  const changedWithPatch: GitHubPullRequestChangedFile = {
    filename: 'src/auth_v2.py',
    previousFilename: 'src/auth.py',
    status: 'renamed',
    additions: 1,
    deletions: 1,
    changes: 2,
    sha: 'blob123',
    patch: '@@ -1,2 +1,2 @@\n-old_call()\n+eval(user_input)\n\\ No newline at end of file',
    patchAvailable: true,
    patchUnavailableReason: null,
    isBinary: false,
    isDeleted: false,
    isRenamed: true,
    isSupportedPython: true,
    languageLabel: 'Python',
    diff: {
      hunks: [
        {
          header: '@@ -1,2 +1,2 @@',
          headerContext: '',
          oldStart: 1,
          oldCount: 2,
          newStart: 1,
          newCount: 2,
          addedLineNumbers: [1],
          modifiedLineNumbers: [1],
          changedLineNumbers: [1],
          deletedLineNumbers: [1],
          hasNoNewlineMarker: true,
          lines: [
            {
              type: 'delete',
              isModified: false,
              oldLineNumber: 1,
              newLineNumber: null,
              content: 'old_call()',
            },
            {
              type: 'add',
              isModified: true,
              oldLineNumber: null,
              newLineNumber: 1,
              content: 'eval(user_input)',
              noNewlineAtEndOfFile: true,
            },
          ],
        },
      ],
      addedLineNumbers: [1],
      modifiedLineNumbers: [1],
      changedLineNumbers: [1],
      deletedLineNumbers: [1],
      hasNoNewlineMarker: true,
    },
  };

  const html = renderToStaticMarkup(
    React.createElement(PullRequestDiffInspector, { file: changedWithPatch })
  );
  assert.ok(html.includes('src/auth_v2.py'));
  assert.ok(html.includes('Renamed from: src/auth.py'));
  assert.ok(html.includes('eval(user_input)'));
  assert.ok(html.includes('No newline at end of file'));

  const noPatchFile: GitHubPullRequestChangedFile = {
    ...changedWithPatch,
    filename: 'big_model.bin',
    previousFilename: null,
    status: 'modified',
    isRenamed: false,
    isBinary: true,
    isSupportedPython: false,
    languageLabel: 'Binary',
    patch: null,
    patchAvailable: false,
    patchUnavailableReason: 'binary-file',
    diff: null,
  };
  const noPatchHtml = renderToStaticMarkup(
    React.createElement(PullRequestDiffInspector, { file: noPatchFile })
  );
  assert.ok(noPatchHtml.includes('Unified Diff Patch Unavailable (binary-file)'));
  assert.ok(noPatchHtml.includes(describePatchUnavailableReason('binary-file')));
});

test('PullRequestAnalysisResultsPanel, AnalysisResultsView, and ReviewHistoryView render PR provenance, diff scopes, differential statuses, and Gemini outcomes cleanly', () => {
  const run = makeSampleRun();
  const comparison = makeComparison(run);
  run.prComparison = comparison;

  const prResponse: PullRequestAnalyzeResponse = {
    prReviewId: 'prrev-42',
    owner: 'Pallavi-vi-1234',
    repo: 'AGEPREDICTIONPROJECT',
    repoFullName: 'Pallavi-vi-1234/AGEPREDICTIONPROJECT',
    pullNumber: 42,
    title: 'Harden auth path',
    state: 'open',
    baseBranch: 'main',
    headBranch: 'feat/pr-review',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    pinnedAt: '2026-12-01T10:00:00Z',
    analyzedAt: '2026-12-01T10:02:00Z',
    summary: {
      changedFilesInspected: 2,
      analyzedFilesCount: 1,
      skippedFilesCount: 1,
      errorFilesCount: 0,
      totalFindings: 3,
      inDiffFindingsCount: 1,
      contextPreexistingFindingsCount: 1,
      patchUnavailableFindingsCount: 1,
      differentialSummary: {
        comparedFilesCount: 1,
        newFindingsCount: 1,
        resolvedFindingsCount: 1,
        persistentFindingsCount: 1,
        severityChangedCount: 1,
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
        blobSha: 'blob1234',
        changedLineNumbers: [3],
        addedLineNumbers: [3],
        modifiedLineNumbers: [],
        analysisStatus: 'analyzed',
        analysisRun: run,
        findingCounts: {
          total: 3,
          inDiff: 1,
          contextPreexisting: 1,
          patchUnavailable: 1,
        },
        differential: {
          status: 'compared',
          reason: 'compared',
          message: 'Compared against pinned base SHA.',
          baseFilePath: 'src/auth.py',
          headFilePath: 'src/auth.py',
          baseCommitSha: BASE_SHA,
          headCommitSha: HEAD_SHA,
          baseBlobSha: 'baseblob',
          comparison,
        },
        aiExplanations: {
          status: 'success',
          model: 'gemini-3.1-flash-lite',
          generatedAt: '2026-12-01T10:02:01Z',
          explanations: [
            {
              findingId: 'f-new-eval',
              simpleExplanation: 'eval evaluates strings as Python code.',
              whyItMatters: 'Untrusted input leads to RCE.',
              remediationApproach: 'Replace with ast.literal_eval.',
            },
          ],
          missingFindingIds: ['f-pre-print', 'f-sev-chg'],
          persisted: true,
        },
      },
      {
        filename: 'README.md',
        previousFilename: null,
        fileStatus: 'modified',
        languageLabel: 'Markdown',
        isSupportedPython: false,
        isBinary: false,
        isDeleted: false,
        isRenamed: false,
        patchAvailable: true,
        patchUnavailableReason: null,
        blobSha: 'mdsha',
        changedLineNumbers: [1],
        addedLineNumbers: [1],
        modifiedLineNumbers: [],
        analysisStatus: 'skipped',
        skipOrErrorCode: 'UNSUPPORTED_LANGUAGE',
        skipOrErrorMessage: 'Markdown files are skipped by Python 3.11 AST analyzer.',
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
      lastPage: null,
    },
    rateLimit: { remaining: 4990, resetAt: null },
    persisted: true,
  };

  const overall = computePullRequestOverallSummary(prResponse);
  assert.equal(overall.overallScore, 70);
  assert.equal(overall.gateDecision, 'blocked');
  assert.equal(overall.severityCounts.critical, 1);
  assert.equal(overall.severityCounts.high, 1);
  assert.equal(overall.severityCounts.low, 1);
  assert.equal(collectAnalyzedRunsFromPrResponse(prResponse).length, 1);

  const panelHtml = renderToStaticMarkup(
    React.createElement(PullRequestAnalysisResultsPanel, {
      analysisResult: prResponse,
      onOpenFileResults: () => undefined,
    })
  );
  assert.ok(panelHtml.includes('Overall Score: 70/100'));
  assert.ok(panelHtml.includes('In Diff · Added'));
  assert.ok(panelHtml.includes('Context · Pre-existing'));
  assert.ok(panelHtml.includes('Patch Unavailable'));
  assert.ok(panelHtml.includes('New in PR'));
  assert.ok(panelHtml.includes('Severity: medium → high'));
  assert.ok(panelHtml.includes('eval evaluates strings as Python code.'));
  assert.ok(panelHtml.includes('Open in Analysis Results'));

  const aiState = buildAiStateFromPullRequestOutcome(
    prResponse.files[0].aiExplanations,
    run.findings
  );
  const resultsHtml = renderToStaticMarkup(
    React.createElement(AnalysisResultsView, {
      analysis: run,
      aiState,
      aiConfigured: true,
      aiModel: 'gemini-3.1-flash-lite',
      onGenerateAiExplanations: () => undefined,
      onOpenInEditor: () => undefined,
    })
  );
  assert.ok(resultsHtml.includes('PR #42'));
  assert.ok(resultsHtml.includes('main → feat/pr-review'));
  assert.ok(resultsHtml.includes('1111111 → 2222222'));
  assert.ok(resultsHtml.includes('Pull Request Differential vs Pinned Base SHA'));
  assert.ok(resultsHtml.includes('Resolved Since Base (1)'));
  assert.ok(resultsHtml.includes('In Diff · Added'));
  assert.ok(resultsHtml.includes('New in PR'));

  const savedSummary: SavedReviewSummary = toSavedReviewSummary(
    run,
    '2026-12-01T10:02:00Z',
    1,
    'gemini-3.1-flash-lite'
  );
  assert.equal(savedSummary.pullNumber, 42);
  assert.equal(savedSummary.baseSha, BASE_SHA);
  assert.equal(savedSummary.headSha, HEAD_SHA);
  assert.ok(savedSummary.prComparison);
  assert.equal(
    findSavedPrReviewsForHead(
      [savedSummary],
      'Pallavi-vi-1234/AGEPREDICTIONPROJECT',
      42,
      HEAD_SHA
    ).length,
    1
  );

  // Confirm helper behavior for diffScope labels and differential map
  assert.equal(getFindingDiffScopeMeta('in-diff', 'modified')?.label, 'In Diff · Modified');
  assert.equal(buildFindingDifferentialMap(comparison).get('f-sev-chg')?.status, 'severity-changed');

  // Verify ReviewHistoryView renders cleanly with PR provenance
  const historyHtml = renderToStaticMarkup(
    React.createElement(ReviewHistoryView, {
      refreshSignal: 0,
      openingReviewId: null,
      openReviewError: null,
      onOpenSavedReview: () => undefined,
      onNavigateCodeReview: () => undefined,
    })
  );
  assert.ok(historyHtml.includes('Review History'));
});

function makeSamplePrMetadata(
  overrides: Partial<GitHubPullRequestMetadata> = {}
): GitHubPullRequestMetadata {
  return {
    id: 4200,
    number: 42,
    title: 'Harden PR filter state handling',
    body: 'Keeps selected filter active.',
    state: 'open',
    isMerged: false,
    mergedAt: null,
    draft: false,
    htmlUrl: 'https://github.com/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pull/42',
    createdAt: '2026-12-01T09:00:00Z',
    updatedAt: '2026-12-01T10:00:00Z',
    author: { login: 'Pallavi-vi-1234', avatarUrl: null, htmlUrl: null },
    baseBranch: 'main',
    headBranch: 'fix/pr-filter',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    baseRepoFullName: 'Pallavi-vi-1234/AGEPREDICTIONPROJECT',
    headRepoFullName: 'Pallavi-vi-1234/AGEPREDICTIONPROJECT',
    pinnedAt: '2026-12-01T10:00:00Z',
    ...overrides,
  };
}

function makePagination(page = 1): GitHubPaginationInfo {
  return {
    page,
    perPage: 10,
    hasNextPage: false,
    hasPrevPage: page > 1,
    nextPage: null,
    prevPage: page > 1 ? page - 1 : null,
    lastPage: null,
  };
}

test('fetchGitHubPullRequests forwards state=open, closed, and all query params accurately and handles network/abort errors cleanly', async () => {
  const originalFetch = globalThis.fetch;
  const requestedUrls: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    requestedUrls.push(url);
    const parsed = new URL(url, 'http://localhost:3000');
    const requestedState = (parsed.searchParams.get('state') || 'open') as GitHubPullRequestFilterState;

    if (requestedState === 'all') {
      return new Response(
        JSON.stringify({
          owner: 'Pallavi-vi-1234',
          repo: 'AGEPREDICTIONPROJECT',
          repoFullName: 'Pallavi-vi-1234/AGEPREDICTIONPROJECT',
          state: 'all',
          pullRequests: [
            makeSamplePrMetadata({ number: 10, state: 'open' }),
            makeSamplePrMetadata({ number: 9, state: 'closed', isMerged: true }),
          ],
          pagination: makePagination(1),
          rateLimit: { remaining: 4990, resetAt: null },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(
      JSON.stringify({
        owner: 'Pallavi-vi-1234',
        repo: 'AGEPREDICTIONPROJECT',
        repoFullName: 'Pallavi-vi-1234/AGEPREDICTIONPROJECT',
        state: requestedState,
        pullRequests: requestedState === 'closed' ? [] : [makeSamplePrMetadata({ number: 10 })],
        pagination: makePagination(1),
        rateLimit: { remaining: 4991, resetAt: null },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    for (const stateOpt of ['open', 'closed', 'all'] as const) {
      const res = await fetchGitHubPullRequests({
        owner: 'Pallavi-vi-1234',
        repo: 'AGEPREDICTIONPROJECT',
        state: stateOpt,
        page: 2,
        perPage: 10,
      });
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.state, stateOpt);
      }
    }

    assert.equal(requestedUrls.length, 3);
    assert.ok(requestedUrls[0].includes('/pulls?state=open&page=2&perPage=10'));
    assert.ok(requestedUrls[1].includes('/pulls?state=closed&page=2&perPage=10'));
    assert.ok(requestedUrls[2].includes('/pulls?state=all&page=2&perPage=10'));

    // Verify AbortError returns REQUEST_ABORTED when signal is aborted
    const externalController = new AbortController();
    globalThis.fetch = (async () => {
      externalController.abort();
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }) as typeof fetch;

    const abortedRes = await fetchGitHubPullRequests({
      owner: 'Pallavi-vi-1234',
      repo: 'AGEPREDICTIONPROJECT',
      state: 'all',
      signal: externalController.signal,
    });
    assert.equal(abortedRes.ok, false);
    if (!abortedRes.ok) {
      assert.equal(abortedRes.code, 'REQUEST_ABORTED');
    }

    // Verify unexpected network error does not hang and surfaces BACKEND_NOT_CONNECTED
    globalThis.fetch = (async () => {
      throw new Error('ECONNREFUSED');
    }) as typeof fetch;
    const netErrRes = await fetchGitHubPullRequests({
      owner: 'Pallavi-vi-1234',
      repo: 'AGEPREDICTIONPROJECT',
      state: 'all',
    });
    assert.equal(netErrRes.ok, false);
    if (!netErrRes.ok) {
      assert.equal(netErrRes.code, 'BACKEND_NOT_CONNECTED');
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('pullRequestListReducer preserves open/closed/all filter transitions, ignores stale requestSeq results, and resets cleanly only on repo change', () => {
  let state: PullRequestListState = createInitialPullRequestListState();
  state = pullRequestListReducer(state, {
    type: 'RESET_FOR_REPO',
    repoKey: '1:Pallavi-vi-1234/AGEPREDICTIONPROJECT',
    nextRequestSeq: 1,
  });
  assert.equal(state.filterState, 'open');
  assert.equal(state.loading, true);

  // Switch filter to closed, then rapidly to all before seq 1 resolves
  state = pullRequestListReducer(state, {
    type: 'CHANGE_FILTER',
    filterState: 'closed',
    nextRequestSeq: 2,
  });
  assert.equal(state.filterState, 'closed');

  state = pullRequestListReducer(state, {
    type: 'CHANGE_FILTER',
    filterState: 'all',
    nextRequestSeq: 3,
  });
  assert.equal(state.filterState, 'all');
  assert.equal(state.loading, true);
  assert.equal(state.activeRequestSeq, 3);

  // Stale seq 1 ('open') resolves late -> MUST be ignored without changing filterState or loading!
  state = pullRequestListReducer(state, {
    type: 'FETCH_SUCCESS',
    requestSeq: 1,
    pullRequests: [makeSamplePrMetadata({ number: 1, title: 'Stale Open PR' })],
    pagination: makePagination(1),
  });
  assert.equal(state.filterState, 'all');
  assert.equal(state.loading, true);
  assert.equal(state.pullRequests.length, 0);

  // Stale seq 2 ('closed') fails late -> MUST be ignored!
  state = pullRequestListReducer(state, {
    type: 'FETCH_ERROR',
    requestSeq: 2,
    error: normalizePullRequestError({
      code: 'GITHUB_API_FAILED',
      message: 'Stale error',
      context: 'prs',
    }),
  });
  assert.equal(state.filterState, 'all');
  assert.equal(state.loading, true);
  assert.equal(state.error, null);

  // Active seq 3 ('all') resolves with mixed open + closed PRs
  state = pullRequestListReducer(state, {
    type: 'FETCH_SUCCESS',
    requestSeq: 3,
    pullRequests: [
      makeSamplePrMetadata({ number: 10, state: 'open' }),
      makeSamplePrMetadata({ number: 9, state: 'closed', isMerged: true }),
    ],
    pagination: makePagination(1),
  });
  assert.equal(state.filterState, 'all');
  assert.equal(state.loading, false);
  assert.equal(state.error, null);
  assert.equal(state.pullRequests.length, 2);

  // Switching repository cleanly resets back to 'open'
  state = pullRequestListReducer(state, {
    type: 'RESET_FOR_REPO',
    repoKey: '2:Pallavi-vi-1234/OTHER_REPO',
    nextRequestSeq: 4,
  });
  assert.equal(state.repoKey, '2:Pallavi-vi-1234/OTHER_REPO');
  assert.equal(state.filterState, 'open');
  assert.equal(state.loading, true);
  assert.equal(state.pullRequests.length, 0);
});

test('executePullRequestListFetch prevents stale open response from overwriting all filter and finishes loading on empty, API, and auth errors', async () => {
  const createHarness = () => {
    let state = createInitialPullRequestListState();
    let seqCounter = 0;
    let rateLimitUpdates = 0;
    let sessionInvalidCalls = 0;

    const dispatch = (action: PullRequestListAction) => {
      state = pullRequestListReducer(state, action);
    };

    return {
      getState: () => state,
      getRateLimitUpdates: () => rateLimitUpdates,
      getSessionInvalidCalls: () => sessionInvalidCalls,
      nextSeq: () => {
        seqCounter += 1;
        return seqCounter;
      },
      getActiveSeq: () => seqCounter,
      dispatch,
      onRateLimitUpdate: () => {
        rateLimitUpdates += 1;
      },
      onSessionInvalid: () => {
        sessionInvalidCalls += 1;
      },
    };
  };

  // 1. Stale async race test: initial 'open' stays pending while user switches to 'all'
  const harness = createHarness();
  let resolveSlowOpen: (
    value: Awaited<ReturnType<typeof fetchGitHubPullRequests>>
  ) => void = () => undefined;
  const slowOpenResponsePromise = new Promise<
    Awaited<ReturnType<typeof fetchGitHubPullRequests>>
  >((resolve) => {
    resolveSlowOpen = resolve;
  });

  const seqOpen = harness.nextSeq();
  harness.dispatch({
    type: 'RESET_FOR_REPO',
    repoKey: '1:owner/repo',
    nextRequestSeq: seqOpen,
  });

  const controllerOpen = new AbortController();
  const slowOpenPromise = executePullRequestListFetch({
    owner: 'owner',
    repo: 'repo',
    filterState: 'open',
    page: 1,
    requestSeq: seqOpen,
    getActiveRequestSeq: harness.getActiveSeq,
    signal: controllerOpen.signal,
    fetcher: () => slowOpenResponsePromise,
    dispatch: harness.dispatch,
    onRateLimitUpdate: harness.onRateLimitUpdate,
    onSessionInvalid: harness.onSessionInvalid,
  });

  // User clicks "all" before "open" completes
  controllerOpen.abort();
  const seqAll = harness.nextSeq();
  harness.dispatch({
    type: 'CHANGE_FILTER',
    filterState: 'all',
    nextRequestSeq: seqAll,
  });

  const controllerAll = new AbortController();
  await executePullRequestListFetch({
    owner: 'owner',
    repo: 'repo',
    filterState: 'all',
    page: 1,
    requestSeq: seqAll,
    getActiveRequestSeq: harness.getActiveSeq,
    signal: controllerAll.signal,
    fetcher: async (opts) => {
      assert.equal(opts.state, 'all');
      return {
        ok: true,
        owner: 'owner',
        repo: 'repo',
        repoFullName: 'owner/repo',
        state: 'all',
        pullRequests: [
          makeSamplePrMetadata({ number: 50, state: 'open' }),
          makeSamplePrMetadata({ number: 49, state: 'closed' }),
        ],
        pagination: makePagination(1),
        rateLimit: { remaining: 4990, resetAt: null },
      };
    },
    dispatch: harness.dispatch,
    onRateLimitUpdate: harness.onRateLimitUpdate,
    onSessionInvalid: harness.onSessionInvalid,
  });

  // Now the late 'open' response resolves AFTER 'all' succeeded
  resolveSlowOpen({
    ok: true,
    owner: 'owner',
    repo: 'repo',
    repoFullName: 'owner/repo',
    state: 'open',
    pullRequests: [makeSamplePrMetadata({ number: 1, title: 'Old Open PR' })],
    pagination: makePagination(1),
    rateLimit: { remaining: 4995, resetAt: null },
  });
  await slowOpenPromise;

  assert.equal(harness.getState().filterState, 'all');
  assert.equal(harness.getState().loading, false);
  assert.equal(harness.getState().error, null);
  assert.deepEqual(
    harness.getState().pullRequests.map((p) => p.number),
    [50, 49]
  );
  assert.equal(harness.getRateLimitUpdates(), 1);

  // 2. Empty results finish loading cleanly (loading === false, pullRequests === [])
  const seqClosedEmpty = harness.nextSeq();
  harness.dispatch({
    type: 'CHANGE_FILTER',
    filterState: 'closed',
    nextRequestSeq: seqClosedEmpty,
  });
  await executePullRequestListFetch({
    owner: 'owner',
    repo: 'repo',
    filterState: 'closed',
    page: 1,
    requestSeq: seqClosedEmpty,
    getActiveRequestSeq: harness.getActiveSeq,
    signal: new AbortController().signal,
    fetcher: async (opts) => {
      assert.equal(opts.state, 'closed');
      return {
        ok: true,
        owner: 'owner',
        repo: 'repo',
        repoFullName: 'owner/repo',
        state: 'closed',
        pullRequests: [],
        pagination: makePagination(1),
        rateLimit: { remaining: 4989, resetAt: null },
      };
    },
    dispatch: harness.dispatch,
    onRateLimitUpdate: harness.onRateLimitUpdate,
    onSessionInvalid: harness.onSessionInvalid,
  });
  assert.equal(harness.getState().filterState, 'closed');
  assert.equal(harness.getState().loading, false);
  assert.equal(harness.getState().error, null);
  assert.equal(harness.getState().pullRequests.length, 0);

  // 3. API error finishes loading cleanly and displays clear message without resetting filter
  const seqApiErr = harness.nextSeq();
  harness.dispatch({
    type: 'CHANGE_FILTER',
    filterState: 'all',
    nextRequestSeq: seqApiErr,
  });
  await executePullRequestListFetch({
    owner: 'owner',
    repo: 'repo',
    filterState: 'all',
    page: 1,
    requestSeq: seqApiErr,
    getActiveRequestSeq: harness.getActiveSeq,
    signal: new AbortController().signal,
    fetcher: async () => ({
      ok: false,
      code: 'GITHUB_RATE_LIMITED',
      message: 'Primary rate limit exceeded.',
      status: 429,
      rateLimitResetAt: '2026-12-01T12:00:00Z',
    }),
    dispatch: harness.dispatch,
    onRateLimitUpdate: harness.onRateLimitUpdate,
    onSessionInvalid: harness.onSessionInvalid,
  });
  assert.equal(harness.getState().filterState, 'all');
  assert.equal(harness.getState().loading, false);
  assert.equal(harness.getState().error?.title, 'GitHub API Rate Limit Exceeded');
  assert.equal(harness.getState().error?.requiresReconnect, false);

  // 4. Authentication error finishes loading cleanly, flags reconnect, and invokes onSessionInvalid
  const seqAuthErr = harness.nextSeq();
  harness.dispatch({
    type: 'REFRESH',
    nextRequestSeq: seqAuthErr,
  });
  await executePullRequestListFetch({
    owner: 'owner',
    repo: 'repo',
    filterState: 'all',
    page: 1,
    requestSeq: seqAuthErr,
    getActiveRequestSeq: harness.getActiveSeq,
    signal: new AbortController().signal,
    fetcher: async () => ({
      ok: false,
      code: 'GITHUB_TOKEN_EXPIRED',
      message: 'GitHub token expired.',
      status: 401,
    }),
    dispatch: harness.dispatch,
    onRateLimitUpdate: harness.onRateLimitUpdate,
    onSessionInvalid: harness.onSessionInvalid,
  });
  assert.equal(harness.getState().filterState, 'all');
  assert.equal(harness.getState().loading, false);
  assert.equal(harness.getState().error?.requiresReconnect, true);
  assert.equal(harness.getSessionInvalidCalls(), 1);
});

test('PullRequestReviewSection renders open, closed, and all filter controls cleanly', () => {
  const sampleRepo: GitHubRepositorySummary = {
    id: 1,
    name: 'AGEPREDICTIONPROJECT',
    fullName: 'Pallavi-vi-1234/AGEPREDICTIONPROJECT',
    owner: 'Pallavi-vi-1234',
    isPrivate: false,
    visibility: 'public',
    defaultBranch: 'main',
    description: 'Age prediction project',
    updatedAt: '2026-12-01T10:00:00Z',
    pushedAt: null,
    htmlUrl: 'https://github.com/Pallavi-vi-1234/AGEPREDICTIONPROJECT',
    language: 'Python',
  };

  const html = renderToStaticMarkup(
    React.createElement(PullRequestReviewSection, {
      selectedRepo: sampleRepo,
      fallbackSessionToken: null,
      rules: [],
      enabledRuleIds: [],
      onBatchAnalysisComplete: () => undefined,
      onOpenPrFileResults: () => undefined,
    })
  );

  assert.ok(html.includes('data-testid="pr-filter-open"'));
  assert.ok(html.includes('data-testid="pr-filter-closed"'));
  assert.ok(html.includes('data-testid="pr-filter-all"'));
  assert.ok(html.includes('Pallavi-vi-1234/AGEPREDICTIONPROJECT'));
});

test('getGeminiErrorDisplayMeta and getPerFileGeminiStatusBadge distinguish timeout, quota/rate limit, auth, and provider errors', () => {
  const timeoutMeta = getGeminiErrorDisplayMeta(
    'GEMINI_TIMEOUT',
    'Gemini explanation request timed out after 60000ms',
    'gemini-3.1-flash-lite'
  );
  assert.equal(timeoutMeta.category, 'timeout');
  assert.equal(timeoutMeta.label, 'AI Timeout');
  assert.ok(timeoutMeta.title.includes('Timed Out'));

  const canceledMeta = getGeminiErrorDisplayMeta(
    'GEMINI_REQUEST_CANCELED',
    'Canceled by client',
    'gemini-3.1-flash-lite'
  );
  assert.equal(canceledMeta.category, 'timeout');
  assert.equal(canceledMeta.label, 'AI Canceled');

  const quotaMeta = getGeminiErrorDisplayMeta(
    'GEMINI_RATE_LIMITED',
    '429 RESOURCE_EXHAUSTED',
    'gemini-3.1-flash-lite'
  );
  assert.equal(quotaMeta.category, 'quota');
  assert.equal(quotaMeta.label, 'AI Quota / Rate Limit');

  const authMeta = getGeminiErrorDisplayMeta(
    'GEMINI_AUTH_ERROR',
    'Auth failed',
    'gemini-3.1-flash-lite'
  );
  assert.equal(authMeta.category, 'auth');
  assert.equal(authMeta.label, 'AI Auth Error');

  const providerMeta = getGeminiErrorDisplayMeta(
    'GEMINI_UNAVAILABLE',
    '503 UNAVAILABLE',
    'gemini-3.1-flash-lite'
  );
  assert.equal(providerMeta.category, 'provider');
  assert.equal(providerMeta.label, 'AI Provider Error');

  assert.equal(
    getPerFileGeminiStatusBadge({
      status: 'error',
      code: 'GEMINI_TIMEOUT',
      message: 'Timed out',
      model: 'gemini-3.1-flash-lite',
    }).label,
    'AI Timeout'
  );
  assert.equal(
    getPerFileGeminiStatusBadge({
      status: 'error',
      code: 'GEMINI_RATE_LIMITED',
      message: 'Quota exceeded',
      model: 'gemini-3.1-flash-lite',
    }).label,
    'AI Quota / Rate Limit'
  );
  assert.equal(
    getPerFileGeminiStatusBadge({
      status: 'skipped-no-findings',
    }).label,
    'AI Skipped · 0 Findings'
  );
});

test('PullRequestAnalysisResultsPanel and AnalysisResultsView render distinct per-file Gemini timeout, quota, and provider statuses cleanly', () => {
  const runA = makeSampleRun({ id: 'run-a', fileName: 'timeout_file.py', filePath: 'src/timeout_file.py' });
  const runB = makeSampleRun({ id: 'run-b', fileName: 'quota_file.py', filePath: 'src/quota_file.py' });
  const runC = makeSampleRun({ id: 'run-c', fileName: 'provider_file.py', filePath: 'src/provider_file.py' });

  const baseFileFields = {
    previousFilename: null,
    fileStatus: 'modified' as const,
    languageLabel: 'Python',
    isSupportedPython: true,
    isBinary: false,
    isDeleted: false,
    isRenamed: false,
    patchAvailable: true,
    patchUnavailableReason: null,
    blobSha: 'abcd1234',
    changedLineNumbers: [3],
    addedLineNumbers: [3],
    modifiedLineNumbers: [],
    analysisStatus: 'analyzed' as const,
    findingCounts: { total: 3, inDiff: 1, contextPreexisting: 1, patchUnavailable: 1 },
    differential: null,
  };

  const prResponse: PullRequestAnalyzeResponse = {
    prReviewId: 'prrev-ai-mixed',
    owner: 'Pallavi-vi-1234',
    repo: 'AGEPREDICTIONPROJECT',
    repoFullName: 'Pallavi-vi-1234/AGEPREDICTIONPROJECT',
    pullNumber: 77,
    title: 'Mixed Gemini statuses',
    state: 'open',
    baseBranch: 'main',
    headBranch: 'feat/ai-status',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    pinnedAt: '2026-12-01T10:00:00Z',
    analyzedAt: '2026-12-01T10:02:00Z',
    summary: {
      changedFilesInspected: 3,
      analyzedFilesCount: 3,
      skippedFilesCount: 0,
      errorFilesCount: 0,
      totalFindings: 9,
      inDiffFindingsCount: 3,
      contextPreexistingFindingsCount: 3,
      patchUnavailableFindingsCount: 3,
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
        ...baseFileFields,
        filename: 'src/timeout_file.py',
        analysisRun: runA,
        aiExplanations: {
          status: 'error',
          code: 'GEMINI_TIMEOUT',
          message: 'Gemini explanation request timed out after 60000ms (model=gemini-3.1-flash-lite).',
          model: 'gemini-3.1-flash-lite',
        },
      },
      {
        ...baseFileFields,
        filename: 'src/quota_file.py',
        analysisRun: runB,
        aiExplanations: {
          status: 'error',
          code: 'GEMINI_RATE_LIMITED',
          message: 'Gemini API rate limit or quota exceeded.',
          model: 'gemini-3.1-flash-lite',
        },
      },
      {
        ...baseFileFields,
        filename: 'src/provider_file.py',
        analysisRun: runC,
        aiExplanations: {
          status: 'error',
          code: 'GEMINI_UNAVAILABLE',
          message: '503 UNAVAILABLE from upstream.',
          model: 'gemini-3.1-flash-lite',
        },
      },
    ],
    pagination: makePagination(1),
    rateLimit: { remaining: 4990, resetAt: null },
    persisted: true,
  };

  const summary = computePullRequestOverallSummary(prResponse);
  assert.equal(summary.aiErrorFilesCount, 3);
  assert.equal(summary.aiTimeoutFilesCount, 1);
  assert.equal(summary.aiQuotaFilesCount, 1);
  assert.equal(summary.aiProviderErrorFilesCount, 1);

  const panelHtml = renderToStaticMarkup(
    React.createElement(PullRequestAnalysisResultsPanel, {
      analysisResult: prResponse,
      onOpenFileResults: () => undefined,
    })
  );
  assert.ok(panelHtml.includes('Timeout / Canceled: 1'));
  assert.ok(panelHtml.includes('Quota / Rate Limit: 1'));
  assert.ok(panelHtml.includes('Provider Error: 1'));
  assert.ok(panelHtml.includes('data-testid="pr-file-ai-status-src/timeout_file.py"'));
  assert.ok(panelHtml.includes('AI Timeout'));
  assert.ok(panelHtml.includes('AI Quota / Rate Limit'));
  assert.ok(panelHtml.includes('AI Provider Error'));
  assert.ok(panelHtml.includes('data-testid="pr-file-ai-error-src/timeout_file.py"'));
  assert.ok(panelHtml.includes('data-testid="pr-file-ai-error-src/quota_file.py"'));
  // Deterministic AST findings still rendered despite AI errors
  assert.ok(panelHtml.includes('Dangerous eval() call'));

  const timeoutAiState = buildAiStateFromPullRequestOutcome(
    prResponse.files[0].aiExplanations,
    runA.findings
  );
  const timeoutViewHtml = renderToStaticMarkup(
    React.createElement(AnalysisResultsView, {
      analysis: runA,
      aiState: timeoutAiState,
      aiConfigured: true,
      aiModel: 'gemini-3.1-flash-lite',
      onGenerateAiExplanations: () => undefined,
      onOpenInEditor: () => undefined,
    })
  );
  assert.ok(timeoutViewHtml.includes('Gemini Request Timed Out (gemini-3.1-flash-lite)'));
  assert.ok(timeoutViewHtml.includes('AI Timeout'));
  assert.ok(timeoutViewHtml.includes('GEMINI_TIMEOUT'));
});

test('explainFindingsWithGemini frontend client deduplicates concurrent requests and allows fresh retry after settlement', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let releaseFetch: (() => void) | undefined;

  globalThis.fetch = (async () => {
    fetchCalls += 1;
    if (fetchCalls === 1) {
      await new Promise<void>((resolve) => {
        releaseFetch = resolve;
      });
      return new Response(
        JSON.stringify({
          code: 'GEMINI_TIMEOUT',
          model: 'gemini-3.1-flash-lite',
          message: 'Gemini explanation request timed out after 60000ms (model=gemini-3.1-flash-lite).',
        }),
        { status: 504, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(
      JSON.stringify({
        model: 'gemini-3.1-flash-lite',
        generatedAt: '2026-12-02T10:00:00Z',
        explanations: [
          {
            findingId: 'f-new-eval',
            simpleExplanation: 'eval executes strings.',
            whyItMatters: 'Code injection risk.',
            remediationApproach: 'Use ast.literal_eval.',
          },
        ],
        missingFindingIds: [],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const run = makeSampleRun({ id: 'run-client-dedupe-1' });
    run.findings = [run.findings[0]];

    const p1 = explainFindingsWithGemini(run);
    const p2 = explainFindingsWithGemini(run);
    assert.equal(fetchCalls, 1);

    releaseFetch?.();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, false);
    assert.equal(r2.ok, false);
    if (!r1.ok && !r2.ok) {
      assert.equal(r1.code, 'GEMINI_TIMEOUT');
      assert.equal(r2.code, 'GEMINI_TIMEOUT');
    }

    // Retry after settlement initiates a fresh fetch and succeeds
    const retryRes = await explainFindingsWithGemini(run);
    assert.equal(fetchCalls, 2);
    assert.equal(retryRes.ok, true);
    if (retryRes.ok) {
      assert.equal(retryRes.model, 'gemini-3.1-flash-lite');
      assert.ok(retryRes.byFindingId['f-new-eval']);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Phase 5 workflow helpers group findings by severity, collect resolved entries, and flag unanalyzed/uncompared coverage gaps', () => {
  const run = makeSampleRun();
  const comparison = makeComparison(run);
  run.prComparison = comparison;

  const prResponse: PullRequestAnalyzeResponse = {
    prReviewId: 'prrev-phase5-helpers',
    owner: 'Pallavi-vi-1234',
    repo: 'AGEPREDICTIONPROJECT',
    repoFullName: 'Pallavi-vi-1234/AGEPREDICTIONPROJECT',
    pullNumber: 42,
    title: 'Phase 5 summary grouping check',
    state: 'open',
    baseBranch: 'main',
    headBranch: 'feat/phase5',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    pinnedAt: '2026-12-02T07:00:00Z',
    analyzedAt: '2026-12-02T07:01:00Z',
    summary: {
      changedFilesInspected: 3,
      analyzedFilesCount: 2,
      skippedFilesCount: 1,
      errorFilesCount: 0,
      totalFindings: 3,
      inDiffFindingsCount: 1,
      contextPreexistingFindingsCount: 1,
      patchUnavailableFindingsCount: 1,
      differentialSummary: {
        comparedFilesCount: 1,
        newFindingsCount: 1,
        resolvedFindingsCount: 1,
        persistentFindingsCount: 1,
        severityChangedCount: 1,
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
        blobSha: 'blob1',
        changedLineNumbers: [3],
        addedLineNumbers: [3],
        modifiedLineNumbers: [],
        analysisStatus: 'analyzed',
        analysisRun: run,
        findingCounts: { total: 3, inDiff: 1, contextPreexisting: 1, patchUnavailable: 1 },
        differential: {
          status: 'compared',
          reason: 'compared',
          message: 'Compared against base SHA.',
          baseFilePath: 'src/auth.py',
          headFilePath: 'src/auth.py',
          baseCommitSha: BASE_SHA,
          headCommitSha: HEAD_SHA,
          baseBlobSha: 'baseblob1',
          comparison,
        },
        aiExplanations: { status: 'not-requested' },
      },
      {
        filename: 'src/new_helper.py',
        previousFilename: null,
        fileStatus: 'added',
        languageLabel: 'Python',
        isSupportedPython: true,
        isBinary: false,
        isDeleted: false,
        isRenamed: false,
        patchAvailable: true,
        patchUnavailableReason: null,
        blobSha: 'blob2',
        changedLineNumbers: [1],
        addedLineNumbers: [1],
        modifiedLineNumbers: [],
        analysisStatus: 'analyzed',
        analysisRun: makeSampleRun({
          id: 'run-new-clean',
          fileName: 'src/new_helper.py',
          filePath: 'src/new_helper.py',
          findings: [],
          qualityScore: 100,
          status: 'passed',
        }),
        findingCounts: { total: 0, inDiff: 0, contextPreexisting: 0, patchUnavailable: 0 },
        differential: {
          status: 'not-applicable',
          reason: 'added-file',
          message: 'Newly added file; no base revision.',
          baseFilePath: null,
          headFilePath: 'src/new_helper.py',
          baseCommitSha: BASE_SHA,
          headCommitSha: HEAD_SHA,
          baseBlobSha: null,
          comparison: null,
        },
        aiExplanations: { status: 'skipped-no-findings' },
      },
      {
        filename: 'docs/guide.md',
        previousFilename: null,
        fileStatus: 'modified',
        languageLabel: 'Markdown',
        isSupportedPython: false,
        isBinary: false,
        isDeleted: false,
        isRenamed: false,
        patchAvailable: true,
        patchUnavailableReason: null,
        blobSha: 'blob3',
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
    pagination: makePagination(1),
    rateLimit: { remaining: 4990, resetAt: null },
    persisted: true,
  };

  const groups = groupPullRequestFindingsBySeverity(prResponse);
  assert.deepEqual(
    groups.map((g) => [g.severity, g.entries.length]),
    [
      ['critical', 1],
      ['high', 1],
      ['medium', 0],
      ['low', 1],
    ]
  );

  const resolved = collectPullRequestResolvedEntries(prResponse);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].finding.ruleId, 'PY-SEC-002');

  const coverage = collectPullRequestCoverageNotices(prResponse);
  assert.equal(coverage.hasCoverageGaps, true);
  assert.equal(coverage.unanalyzedFiles.length, 1);
  assert.equal(coverage.unanalyzedFiles[0].filename, 'docs/guide.md');
  assert.equal(coverage.uncomparedFiles.length, 1);
  assert.equal(coverage.uncomparedFiles[0].filename, 'src/new_helper.py');

  assert.equal(buildPrSummaryViewState(undefined, true).status, 'loading');
  assert.equal(buildPrSummaryViewState({ status: 'not-requested' }, false).status, 'idle');
  assert.equal(
    buildPrSummaryViewState(
      { status: 'insufficient-evidence', reason: 'no-analyzed-files', message: 'None' },
      false
    ).status,
    'insufficient-evidence'
  );
  assert.equal(
    buildPrSummaryViewState(
      {
        status: 'error',
        code: 'GEMINI_TIMEOUT',
        message: 'Timed out',
        model: 'gemini-3.1-flash-lite',
      },
      false
    ).status,
    'error'
  );
});

test('PullRequestReviewSummaryCard renders loading, empty results (0 findings & 0 analyzed files), AI timeout, AI failure, and successful summaries accurately', () => {
  const run = makeSampleRun();
  const comparison = makeComparison(run);
  run.prComparison = comparison;

  const basePr: PullRequestAnalyzeResponse = {
    prReviewId: 'prrev-card-5',
    owner: 'Pallavi-vi-1234',
    repo: 'AGEPREDICTIONPROJECT',
    repoFullName: 'Pallavi-vi-1234/AGEPREDICTIONPROJECT',
    pullNumber: 88,
    title: 'Phase 5 summary showcase',
    state: 'open',
    baseBranch: 'main',
    headBranch: 'feat/phase5-summary',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    pinnedAt: '2026-12-02T07:00:00Z',
    analyzedAt: '2026-12-02T07:02:00Z',
    summary: {
      changedFilesInspected: 2,
      analyzedFilesCount: 1,
      skippedFilesCount: 1,
      errorFilesCount: 0,
      totalFindings: 3,
      inDiffFindingsCount: 1,
      contextPreexistingFindingsCount: 1,
      patchUnavailableFindingsCount: 1,
      differentialSummary: {
        comparedFilesCount: 1,
        newFindingsCount: 1,
        resolvedFindingsCount: 1,
        persistentFindingsCount: 1,
        severityChangedCount: 1,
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
        blobSha: 'blob88',
        changedLineNumbers: [3],
        addedLineNumbers: [3],
        modifiedLineNumbers: [],
        analysisStatus: 'analyzed',
        analysisRun: run,
        findingCounts: { total: 3, inDiff: 1, contextPreexisting: 1, patchUnavailable: 1 },
        differential: {
          status: 'compared',
          reason: 'compared',
          message: 'Compared cleanly.',
          baseFilePath: 'src/auth.py',
          headFilePath: 'src/auth.py',
          baseCommitSha: BASE_SHA,
          headCommitSha: HEAD_SHA,
          baseBlobSha: 'base88',
          comparison,
        },
        aiExplanations: { status: 'not-requested' },
      },
      {
        filename: 'assets/chart.png',
        previousFilename: null,
        fileStatus: 'added',
        languageLabel: 'PNG Image',
        isSupportedPython: false,
        isBinary: true,
        isDeleted: false,
        isRenamed: false,
        patchAvailable: false,
        patchUnavailableReason: 'binary-file',
        blobSha: null,
        changedLineNumbers: [],
        addedLineNumbers: [],
        modifiedLineNumbers: [],
        analysisStatus: 'skipped',
        skipOrErrorCode: 'BINARY_FILE_UNSUPPORTED',
        skipOrErrorMessage: 'Binary PNG file excluded from AST analysis.',
        analysisRun: null,
        findingCounts: { total: 0, inDiff: 0, contextPreexisting: 0, patchUnavailable: 0 },
        differential: null,
        aiExplanations: { status: 'not-requested' },
      },
    ],
    pagination: makePagination(1),
    rateLimit: { remaining: 4990, resetAt: null },
    persisted: true,
  };

  // 1. Loading AI summary state
  const loadingHtml = renderToStaticMarkup(
    React.createElement(PullRequestReviewSummaryCard, {
      analysisResult: basePr,
      aiSummaryLoading: true,
      onGenerateAiSummary: () => undefined,
      onOpenFileResults: () => undefined,
      onOpenInEditor: () => undefined,
    })
  );
  assert.ok(loadingHtml.includes('data-testid="pr-ai-summary-loading"'));
  assert.ok(loadingHtml.includes('Generating server-side Gemini PR review summary'));

  // 2. Empty findings (0 findings across 1 analyzed Python file)
  const zeroFindingsPr: PullRequestAnalyzeResponse = {
    ...basePr,
    summary: {
      ...basePr.summary,
      changedFilesInspected: 1,
      analyzedFilesCount: 1,
      skippedFilesCount: 0,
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
    },
    files: [
      {
        ...basePr.files[0],
        analysisRun: makeSampleRun({
          id: 'run-clean-88',
          findings: [],
          qualityScore: 100,
          status: 'passed',
        }),
        findingCounts: { total: 0, inDiff: 0, contextPreexisting: 0, patchUnavailable: 0 },
        differential: null,
      },
    ],
  };
  const zeroFindingsHtml = renderToStaticMarkup(
    React.createElement(PullRequestReviewSummaryCard, {
      analysisResult: zeroFindingsPr,
      onOpenFileResults: () => undefined,
    })
  );
  assert.ok(zeroFindingsHtml.includes('data-testid="pr-findings-empty-clean"'));
  assert.ok(zeroFindingsHtml.includes('Overall Score: 100/100'));

  // 3. Empty analyzed files (0 Python files analyzed + 1 skipped file -> NOT verified clean)
  const zeroAnalyzedPr: PullRequestAnalyzeResponse = {
    ...basePr,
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
    files: [basePr.files[1]],
    aiReviewSummary: {
      status: 'insufficient-evidence',
      reason: 'no-analyzed-files',
      message: 'No supported Python files were AST-analyzed. Cannot certify PR as safe.',
    },
  };
  const zeroAnalyzedHtml = renderToStaticMarkup(
    React.createElement(PullRequestReviewSummaryCard, {
      analysisResult: zeroAnalyzedPr,
      onOpenFileResults: () => undefined,
    })
  );
  assert.ok(zeroAnalyzedHtml.includes('Score: N/A (0 Python files analyzed)'));
  assert.ok(zeroAnalyzedHtml.includes('data-testid="pr-no-analyzed-files-banner"'));
  assert.ok(zeroAnalyzedHtml.includes('Not Verified Clean'));
  assert.ok(zeroAnalyzedHtml.includes('data-testid="pr-ai-summary-insufficient-evidence"'));
  assert.ok(zeroAnalyzedHtml.includes('data-testid="pr-coverage-skipped-assets/chart.png"'));
  assert.ok(zeroAnalyzedHtml.includes('SKIPPED · NOT VERIFIED CLEAN'));

  // 4. AI timeout (non-blocking: deterministic findings & counts remain intact)
  const aiTimeoutHtml = renderToStaticMarkup(
    React.createElement(PullRequestReviewSummaryCard, {
      analysisResult: {
        ...basePr,
        aiReviewSummary: {
          status: 'error',
          code: 'GEMINI_TIMEOUT',
          message: 'Gemini PR summary timed out after 60000ms (model=gemini-3.1-flash-lite).',
          model: 'gemini-3.1-flash-lite',
        },
      },
      onGenerateAiSummary: () => undefined,
      onOpenFileResults: () => undefined,
    })
  );
  assert.ok(aiTimeoutHtml.includes('data-testid="pr-ai-summary-error"'));
  assert.ok(aiTimeoutHtml.includes('GEMINI_TIMEOUT'));
  assert.ok(aiTimeoutHtml.includes('data-testid="pr-retry-ai-summary-btn"'));
  assert.ok(aiTimeoutHtml.includes('Dangerous eval() call'));

  // 5. AI provider/quota failure
  const aiFailureHtml = renderToStaticMarkup(
    React.createElement(PullRequestReviewSummaryCard, {
      analysisResult: {
        ...basePr,
        aiReviewSummary: {
          status: 'error',
          code: 'GEMINI_UPSTREAM_ERROR',
          message: '502 upstream gateway error.',
          model: 'gemini-3.1-flash-lite',
        },
      },
      onGenerateAiSummary: () => undefined,
      onOpenFileResults: () => undefined,
    })
  );
  assert.ok(aiFailureHtml.includes('data-testid="pr-ai-summary-error"'));
  assert.ok(aiFailureHtml.includes('GEMINI_UPSTREAM_ERROR'));
  assert.ok(aiFailureHtml.includes('DETERMINISTIC PYTHON 3.11 AST'));

  // 6. Successful comprehensive summary
  const successHtml = renderToStaticMarkup(
    React.createElement(PullRequestReviewSummaryCard, {
      analysisResult: {
        ...basePr,
        aiReviewSummary: {
          status: 'success',
          summary: {
            model: 'gemini-3.1-flash-lite',
            generatedAt: '2026-12-02T07:05:00Z',
            overview: 'Detected 1 critical eval() call and 1 high bare except in src/auth.py.',
            keyFindings: [
              {
                findingId: 'f-new-eval',
                filePath: 'src/auth.py',
                ruleId: 'PY-SEC-001',
                severity: 'critical',
                line: 3,
                summary: 'Untrusted input passes into eval(cmd).',
              },
            ],
            potentialRisks: ['Arbitrary code execution on cmd input.'],
            recommendedFixes: [
              {
                title: 'Replace eval() with ast.literal_eval()',
                action: 'Switch eval(cmd) to ast.literal_eval(cmd).',
                targetFiles: ['src/auth.py'],
              },
            ],
            evidenceScopeNote:
              'Based strictly on Python 3.11 AST analysis of 1 file(s); assets/chart.png skipped.',
          },
        },
      },
      onGenerateAiSummary: () => undefined,
      onOpenFileResults: () => undefined,
      onOpenInEditor: () => undefined,
    })
  );
  assert.ok(successHtml.includes('Pallavi-vi-1234/AGEPREDICTIONPROJECT · PR #88: Phase 5 summary showcase'));
  assert.ok(successHtml.includes('main ← feat/phase5-summary'));
  assert.ok(successHtml.includes('data-testid="pr-summary-base-sha"'));
  assert.ok(successHtml.includes(BASE_SHA));
  assert.ok(successHtml.includes('data-testid="pr-summary-head-sha"'));
  assert.ok(successHtml.includes(HEAD_SHA));
  assert.ok(successHtml.includes('Overall Score: 70/100'));
  assert.ok(successHtml.includes('data-testid="pr-severity-group-critical"'));
  assert.ok(successHtml.includes('data-testid="pr-severity-group-high"'));
  assert.ok(successHtml.includes('data-testid="pr-severity-group-low"'));
  assert.ok(successHtml.includes('src/auth.py:3:5'));
  assert.ok(successHtml.includes('data-testid="pr-summary-jump-location-f-new-eval"'));
  assert.ok(successHtml.includes('data-testid="pr-ai-summary-content"'));
  assert.ok(successHtml.includes('ADVISORY · GEMINI SERVER-SIDE'));
  assert.ok(successHtml.includes('DETERMINISTIC PYTHON 3.11 AST'));
  assert.ok(successHtml.includes('data-testid="pr-resolved-findings-summary"'));
  assert.ok(successHtml.includes('PY-SEC-002 · Hardcoded temp path'));
});

test('generatePullRequestAiSummary client handles success, HTTP error, and caller cancellation', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          prReviewId: 'prrev-88',
          aiReviewSummary: {
            status: 'success',
            summary: {
              model: 'gemini-3.1-flash-lite',
              generatedAt: '2026-12-02T07:10:00Z',
              overview: '1 critical finding detected.',
              keyFindings: [],
              potentialRisks: [],
              recommendedFixes: [],
              evidenceScopeNote: '1 file analyzed.',
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    const okRes = await generatePullRequestAiSummary({
      owner: 'Pallavi-vi-1234',
      repo: 'AGEPREDICTIONPROJECT',
      pullNumber: 88,
      prReviewId: 'prrev-88',
    });
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(okRes.aiReviewSummary.status, 'success');
    }

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          code: 'GEMINI_TIMEOUT',
          message: 'Timed out after 60000ms',
          model: 'gemini-3.1-flash-lite',
        }),
        { status: 504, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    const timeoutRes = await generatePullRequestAiSummary({
      owner: 'Pallavi-vi-1234',
      repo: 'AGEPREDICTIONPROJECT',
      pullNumber: 88,
      prReviewId: 'prrev-88',
    });
    assert.equal(timeoutRes.ok, false);
    if (!timeoutRes.ok) {
      assert.equal(timeoutRes.code, 'GEMINI_TIMEOUT');
      assert.equal(timeoutRes.model, 'gemini-3.1-flash-lite');
    }

    const abortController = new AbortController();
    globalThis.fetch = (async () => {
      abortController.abort();
      const err = new Error('Aborted');
      err.name = 'AbortError';
      throw err;
    }) as typeof fetch;

    const abortRes = await generatePullRequestAiSummary({
      owner: 'Pallavi-vi-1234',
      repo: 'AGEPREDICTIONPROJECT',
      pullNumber: 88,
      prReviewId: 'prrev-88',
      signal: abortController.signal,
    });
    assert.equal(abortRes.ok, false);
    if (!abortRes.ok) {
      assert.equal(abortRes.code, 'REQUEST_ABORTED');
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});


