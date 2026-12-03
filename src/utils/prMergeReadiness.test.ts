import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AnalysisRun,
  CodeFinding,
  PullRequestAnalyzeResponse,
  PullRequestFileAnalysisResult,
  ReviewComparisonResult,
  Severity,
} from '../types';
import { PullRequestMergeReadinessPanel } from '../components/github/PullRequestMergeReadinessPanel';
import {
  assessPullRequestMergeReadiness,
  MERGE_READINESS_RULE_WEIGHTS,
  MERGE_READINESS_THRESHOLDS,
} from './prMergeReadiness';

const BASE_SHA = '1111111111111111111111111111111111111111';
const HEAD_SHA = '2222222222222222222222222222222222222222';

function makeFinding(
  id: string,
  ruleId: string,
  severity: Severity,
  line = 10,
  diffScope: CodeFinding['diffScope'] = 'in-diff'
): CodeFinding {
  return {
    id,
    ruleId,
    title: `Rule ${ruleId}`,
    severity,
    category: severity === 'critical' || severity === 'high' ? 'Security' : 'Reliability',
    line,
    column: 4,
    lineContent: `risky_call_${line}()`,
    description: `Deterministic AST issue ${ruleId}`,
    recommendation: `Fix ${ruleId}`,
    diffScope,
    diffLineKind: diffScope === 'in-diff' ? 'added' : null,
  };
}

function makeRun(id: string, fileName: string, findings: CodeFinding[]): AnalysisRun {
  return {
    id,
    title: `octo-org/demo-repo · PR #7 · ${fileName}`,
    fileName,
    language: 'python',
    source: 'Python 3.11 AST Engine',
    engine: 'Python 3.11 AST Engine',
    timestamp: '2026-12-02 08:00 UTC',
    linesAnalyzed: 40,
    durationMs: 12,
    qualityScore: findings.length === 0 ? 100 : 60,
    code: 'def f():\n    pass\n',
    findings,
    status: findings.some((f) => f.severity === 'critical')
      ? 'blocked'
      : findings.length > 0
      ? 'changes-requested'
      : 'passed',
  };
}

function makeComparison(opts: {
  newFindings?: CodeFinding[];
  persistentFindings?: CodeFinding[];
  resolvedFindings?: CodeFinding[];
  severityEscalations?: Array<{ prev: Severity; curr: Severity; finding: CodeFinding }>;
}): ReviewComparisonResult {
  const dummySummary = {
    analysisId: 'dummy',
    title: 'dummy',
    fileName: 'app.py',
    language: 'python' as const,
    source: 'Python 3.11 AST Engine' as const,
    engine: 'Python 3.11 AST Engine',
    timestamp: '2026-12-02 08:00 UTC',
    createdAtIso: '2026-12-02T08:00:00.000Z',
    linesAnalyzed: 10,
    durationMs: 5,
    analysisScore: 100,
    status: 'passed' as const,
    severityCounts: { critical: 0, high: 0, medium: 0, low: 0 },
    findingsCount: 0,
    aiExplanationCount: 0,
  };
  const newList = opts.newFindings ?? [];
  const persistentList = opts.persistentFindings ?? [];
  const resolvedList = opts.resolvedFindings ?? [];
  const escList = opts.severityEscalations ?? [];

  return {
    baseline: dummySummary,
    target: dummySummary,
    summary: {
      baselineTotal: persistentList.length + resolvedList.length + escList.length,
      targetTotal: newList.length + persistentList.length + escList.length,
      newCount: newList.length,
      resolvedCount: resolvedList.length,
      persistentCount: persistentList.length + escList.length,
      severityChangedCount: escList.length,
      qualityScoreDelta: 0,
    },
    newFindings: newList.map((f) => ({
      finding: f,
      matchKey: `${f.ruleId}::${f.lineContent}::0`,
    })),
    resolvedFindings: resolvedList.map((f) => ({
      finding: f,
      matchKey: `${f.ruleId}::${f.lineContent}::0`,
    })),
    persistentFindings: persistentList.map((f) => ({
      matchKey: `${f.ruleId}::${f.lineContent}::0`,
      ruleId: f.ruleId,
      title: f.title,
      severity: f.severity,
      category: f.category,
      baselineFinding: f,
      targetFinding: f,
      lineDelta: 0,
    })),
    severityChanges: escList.map((e) => ({
      matchKey: `${e.finding.ruleId}::${e.finding.lineContent}::0`,
      ruleId: e.finding.ruleId,
      title: e.finding.title,
      category: e.finding.category,
      previousSeverity: e.prev,
      currentSeverity: e.curr,
      baselineFinding: { ...e.finding, severity: e.prev },
      targetFinding: { ...e.finding, severity: e.curr },
      lineDelta: 0,
    })),
  };
}

function makeAnalyzedFile(
  filename: string,
  findings: CodeFinding[],
  diffStatus: 'compared' | 'not-applicable' | 'unavailable' = 'compared',
  comparison: ReviewComparisonResult | null = null
): PullRequestFileAnalysisResult {
  const run = makeRun(`run-${filename}`, filename, findings);
  return {
    filename,
    previousFilename: null,
    fileStatus: diffStatus === 'not-applicable' ? 'added' : 'modified',
    languageLabel: 'Python',
    isSupportedPython: true,
    isBinary: false,
    isDeleted: false,
    isRenamed: false,
    patchAvailable: true,
    patchUnavailableReason: null,
    blobSha: 'a'.repeat(40),
    changedLineNumbers: [10],
    addedLineNumbers: [10],
    modifiedLineNumbers: [],
    analysisStatus: 'analyzed',
    analysisRun: run,
    findingCounts: {
      total: findings.length,
      inDiff: findings.filter((f) => f.diffScope === 'in-diff').length,
      contextPreexisting: findings.filter((f) => f.diffScope === 'context-preexisting').length,
      patchUnavailable: 0,
    },
    differential: {
      status: diffStatus,
      reason:
        diffStatus === 'compared'
          ? 'compared'
          : diffStatus === 'not-applicable'
          ? 'added-file'
          : 'base-analysis-error',
      message: `Differential status: ${diffStatus}`,
      baseFilePath: diffStatus === 'not-applicable' ? null : filename,
      headFilePath: filename,
      baseCommitSha: BASE_SHA,
      headCommitSha: HEAD_SHA,
      baseBlobSha: diffStatus === 'compared' ? 'b'.repeat(40) : null,
      comparison,
    },
    aiExplanations: { status: 'not-requested' },
  };
}

function makeSkippedOrErrorFile(
  filename: string,
  mode: 'deleted' | 'markdown' | 'binary' | 'error'
): PullRequestFileAnalysisResult {
  return {
    filename,
    previousFilename: null,
    fileStatus: mode === 'deleted' ? 'removed' : 'modified',
    languageLabel: mode === 'markdown' ? 'Markdown' : mode === 'binary' ? 'Binary' : 'Python',
    isSupportedPython: mode === 'error' || mode === 'deleted',
    isBinary: mode === 'binary',
    isDeleted: mode === 'deleted',
    isRenamed: false,
    patchAvailable: mode !== 'binary',
    patchUnavailableReason: mode === 'binary' ? 'binary-file' : null,
    blobSha: 'c'.repeat(40),
    changedLineNumbers: [],
    addedLineNumbers: [],
    modifiedLineNumbers: [],
    analysisStatus: mode === 'error' ? 'error' : 'skipped',
    skipOrErrorCode:
      mode === 'deleted'
        ? 'DELETED_FILE'
        : mode === 'error'
        ? 'PYTHON_SYNTAX_ERROR'
        : mode === 'binary'
        ? 'BINARY_FILE_UNSUPPORTED'
        : 'UNSUPPORTED_FILE_LANGUAGE',
    skipOrErrorMessage: `File status ${mode}`,
    analysisRun: null,
    findingCounts: { total: 0, inDiff: 0, contextPreexisting: 0, patchUnavailable: 0 },
    differential: null,
    aiExplanations: { status: 'not-requested' },
  };
}

function makePrAnalysis(
  files: PullRequestFileAnalysisResult[],
  hasNextPage = false
): PullRequestAnalyzeResponse {
  const analyzed = files.filter((f) => f.analysisStatus === 'analyzed');
  return {
    prReviewId: 'pr-rev-readiness-test',
    owner: 'octo-org',
    repo: 'demo-repo',
    repoFullName: 'octo-org/demo-repo',
    pullNumber: 7,
    title: 'Phase 6 readiness verification',
    state: 'open',
    baseBranch: 'main',
    headBranch: 'feat/readiness',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    pinnedAt: '2026-12-02T07:59:00.000Z',
    analyzedAt: '2026-12-02T08:00:00.000Z',
    summary: {
      changedFilesInspected: files.length,
      analyzedFilesCount: analyzed.length,
      skippedFilesCount: files.filter((f) => f.analysisStatus === 'skipped').length,
      errorFilesCount: files.filter((f) => f.analysisStatus === 'error').length,
      totalFindings: analyzed.reduce((s, f) => s + f.findingCounts.total, 0),
      inDiffFindingsCount: analyzed.reduce((s, f) => s + f.findingCounts.inDiff, 0),
      contextPreexistingFindingsCount: analyzed.reduce(
        (s, f) => s + f.findingCounts.contextPreexisting,
        0
      ),
      patchUnavailableFindingsCount: 0,
      differentialSummary: {
        comparedFilesCount: analyzed.filter((f) => f.differential?.status === 'compared').length,
        newFindingsCount: analyzed.reduce(
          (s, f) => s + (f.differential?.comparison?.summary.newCount ?? 0),
          0
        ),
        resolvedFindingsCount: analyzed.reduce(
          (s, f) => s + (f.differential?.comparison?.summary.resolvedCount ?? 0),
          0
        ),
        persistentFindingsCount: analyzed.reduce(
          (s, f) => s + (f.differential?.comparison?.summary.persistentCount ?? 0),
          0
        ),
        severityChangedCount: analyzed.reduce(
          (s, f) => s + (f.differential?.comparison?.summary.severityChangedCount ?? 0),
          0
        ),
      },
    },
    files,
    pagination: {
      page: 1,
      perPage: 30,
      hasNextPage,
      hasPrevPage: false,
      nextPage: hasNextPage ? 2 : null,
      prevPage: null,
      lastPage: hasNextPage ? 2 : 1,
    },
    rateLimit: { remaining: 4990, resetAt: null },
    persisted: true,
  };
}

test('assessPullRequestMergeReadiness returns READY FOR HUMAN REVIEW for clean verified PR (including clean added & deleted files)', () => {
  const cleanCompared = makeAnalyzedFile(
    'src/service.py',
    [],
    'compared',
    makeComparison({
      resolvedFindings: [makeFinding('RES-1', 'SEC-PY-002', 'critical', 5)],
    })
  );
  const cleanAdded = makeAnalyzedFile('src/new_helper.py', [], 'not-applicable', null);
  const deletedLegacy = makeSkippedOrErrorFile('src/legacy.py', 'deleted');

  const pr = makePrAnalysis([cleanCompared, cleanAdded, deletedLegacy]);
  const readiness = assessPullRequestMergeReadiness(pr);

  assert.equal(readiness.status, 'READY FOR HUMAN REVIEW');
  assert.equal(readiness.riskScore, 0);
  assert.equal(readiness.rawRiskScore, 0);
  assert.equal(readiness.metrics.analyzedFilesCount, 2);
  assert.equal(readiness.metrics.inspectableFilesCount, 2);
  assert.equal(readiness.metrics.deletedFilesCount, 1);
  assert.equal(readiness.metrics.analysisCoveragePct, 100);
  assert.equal(readiness.metrics.resolvedFindingsCount, 1);
  assert.ok(readiness.humanReviewNotice.includes('never marks a pull request APPROVED or MERGED'));
  assert.ok(readiness.factors.some((f) => f.id === 'factor-clean-ast-verified'));
  assert.ok(readiness.factors.some((f) => f.id === 'factor-resolved-findings'));
});

test('assessPullRequestMergeReadiness handles NEEDS ATTENTION and exact 59 -> 60 HIGH RISK score boundary + 100 cap', () => {
  // Build exactly 59 raw points without critical findings:
  // 2 * HIGH (40) + 1 * MEDIUM (10) + 1 * LOW (4) + 1 * PERSISTENT (5) = 59 pts -> NEEDS ATTENTION
  const fHigh1 = makeFinding('H-1', 'SEC-PY-006', 'high', 11, 'context-preexisting');
  const fHigh2 = makeFinding('H-2', 'SEC-PY-007', 'high', 22, 'context-preexisting');
  const fMed = makeFinding('M-1', 'REL-PY-011', 'medium', 30, 'context-preexisting');
  const fLow = makeFinding('L-1', 'MNT-PY-001', 'low', 40, 'context-preexisting');
  const pr59 = makePrAnalysis([
    makeAnalyzedFile(
      'src/boundary.py',
      [fHigh1, fHigh2, fMed, fLow],
      'compared',
      makeComparison({ persistentFindings: [fHigh1] })
    ),
  ]);
  const r59 = assessPullRequestMergeReadiness(pr59);
  assert.equal(r59.rawRiskScore, MERGE_READINESS_THRESHOLDS.HIGH_RISK_MIN_SCORE - 1);
  assert.equal(r59.riskScore, 59);
  assert.equal(r59.status, 'NEEDS ATTENTION');

  // Add 1 more PERSISTENT (+5) -> 64 >= 60 -> crosses boundary into HIGH RISK
  const pr64 = makePrAnalysis([
    makeAnalyzedFile(
      'src/boundary.py',
      [fHigh1, fHigh2, fMed, fLow],
      'compared',
      makeComparison({ persistentFindings: [fHigh1, fHigh2] })
    ),
  ]);
  const r64 = assessPullRequestMergeReadiness(pr64);
  assert.equal(r64.rawRiskScore, 64);
  assert.equal(r64.riskScore, 64);
  assert.equal(r64.status, 'HIGH RISK');

  // Single critical finding alone (40 pts < 60) immediately escalates to HIGH RISK
  const fCrit = makeFinding('C-1', 'SEC-PY-002', 'critical', 8, 'in-diff');
  const prCrit = makePrAnalysis([
    makeAnalyzedFile(
      'src/exec.py',
      [fCrit],
      'compared',
      makeComparison({ newFindings: [fCrit] })
    ),
  ]);
  const rCrit = assessPullRequestMergeReadiness(prCrit);
  assert.equal(rCrit.status, 'HIGH RISK');
  assert.equal(
    rCrit.riskScore,
    MERGE_READINESS_RULE_WEIGHTS.CRITICAL_FINDING + MERGE_READINESS_RULE_WEIGHTS.NEW_FINDING
  );
  assert.ok(rCrit.factors.some((f) => f.id === 'factor-critical-findings' && f.impact === 'blocking'));
  assert.ok(rCrit.factors.some((f) => f.id === 'factor-new-findings'));

  // Many criticals clamp riskScore at 100 while preserving exact rawRiskScore
  const fCrit2 = makeFinding('C-2', 'SEC-PY-002', 'critical', 12, 'in-diff');
  const fCrit3 = makeFinding('C-3', 'SEC-PY-001', 'critical', 16, 'in-diff');
  const prClamped = makePrAnalysis([
    makeAnalyzedFile(
      'src/heavy.py',
      [fCrit, fCrit2, fCrit3],
      'compared',
      makeComparison({ newFindings: [fCrit, fCrit2, fCrit3] })
    ),
  ]);
  const rClamped = assessPullRequestMergeReadiness(prClamped);
  assert.equal(rClamped.status, 'HIGH RISK');
  assert.equal(rClamped.rawRiskScore, 150);
  assert.equal(rClamped.riskScore, 100);
});

test('assessPullRequestMergeReadiness enforces INSUFFICIENT EVIDENCE for missing/zero analyzed, failed files, low coverage, truncated pagination, and unavailable base comparisons', () => {
  // 1. Docs-only / binary-only -> 0 analyzed -> INSUFFICIENT EVIDENCE
  const rDocs = assessPullRequestMergeReadiness(
    makePrAnalysis([makeSkippedOrErrorFile('README.md', 'markdown')])
  );
  assert.equal(rDocs.status, 'INSUFFICIENT EVIDENCE');
  assert.equal(rDocs.metrics.analyzedFilesCount, 0);
  assert.equal(rDocs.riskScore, MERGE_READINESS_RULE_WEIGHTS.SKIPPED_NON_DELETED_FILE + MERGE_READINESS_RULE_WEIGHTS.ZERO_ANALYZED_FILES);
  assert.ok(rDocs.factors.some((f) => f.id === 'factor-zero-analyzed'));

  // 2. Deleted-only PR -> 0 analyzed head files -> INSUFFICIENT EVIDENCE
  const rDeletedOnly = assessPullRequestMergeReadiness(
    makePrAnalysis([makeSkippedOrErrorFile('old.py', 'deleted')])
  );
  assert.equal(rDeletedOnly.status, 'INSUFFICIENT EVIDENCE');
  assert.equal(rDeletedOnly.metrics.deletedFilesCount, 1);

  // 3. Failed Python syntax/fetch file alongside clean file -> INSUFFICIENT EVIDENCE
  const rErrorFile = assessPullRequestMergeReadiness(
    makePrAnalysis([
      makeAnalyzedFile('src/clean.py', [], 'compared', makeComparison({})),
      makeSkippedOrErrorFile('src/broken_syntax.py', 'error'),
    ])
  );
  assert.equal(rErrorFile.status, 'INSUFFICIENT EVIDENCE');
  assert.equal(rErrorFile.metrics.errorFilesCount, 1);
  assert.ok(rErrorFile.factors.some((f) => f.id === 'factor-failed-files'));

  // 4. Low coverage (<50% of non-deleted files analyzed) -> INSUFFICIENT EVIDENCE
  const rLowCov = assessPullRequestMergeReadiness(
    makePrAnalysis([
      makeAnalyzedFile('src/clean.py', [], 'compared', makeComparison({})),
      makeSkippedOrErrorFile('web/a.ts', 'markdown'),
      makeSkippedOrErrorFile('web/b.ts', 'markdown'),
      makeSkippedOrErrorFile('assets/logo.png', 'binary'),
    ])
  );
  assert.equal(rLowCov.status, 'INSUFFICIENT EVIDENCE');
  assert.equal(rLowCov.metrics.analysisCoveragePct, 25);
  assert.ok(rLowCov.factors.some((f) => f.id === 'factor-low-coverage'));

  // 5. Truncated pagination -> INSUFFICIENT EVIDENCE even when page 1 is clean
  const rTruncated = assessPullRequestMergeReadiness(
    makePrAnalysis([makeAnalyzedFile('src/clean.py', [], 'compared', makeComparison({}))], true)
  );
  assert.equal(rTruncated.status, 'INSUFFICIENT EVIDENCE');
  assert.equal(rTruncated.metrics.hasTruncatedPagination, true);
  assert.ok(rTruncated.factors.some((f) => f.id === 'factor-pagination-truncated'));

  // 6a. Clean head file with unavailable base comparison (all uncompared) -> INSUFFICIENT EVIDENCE
  const rUnavailAllClean = assessPullRequestMergeReadiness(
    makePrAnalysis([makeAnalyzedFile('src/clean.py', [], 'unavailable', null)])
  );
  assert.equal(rUnavailAllClean.status, 'INSUFFICIENT EVIDENCE');
  assert.equal(rUnavailAllClean.metrics.unavailableBaseCount, 1);
  assert.ok(rUnavailAllClean.factors.some((f) => f.id === 'factor-unavailable-base'));

  // 6b. Clean head file + another file whose base comparison failed -> partial unavailable -> NEEDS ATTENTION
  const rUnavailPartial = assessPullRequestMergeReadiness(
    makePrAnalysis([
      makeAnalyzedFile('src/compared_clean.py', [], 'compared', makeComparison({})),
      makeAnalyzedFile('src/unavail.py', [], 'unavailable', null),
    ])
  );
  assert.equal(rUnavailPartial.status, 'NEEDS ATTENTION');
  assert.equal(rUnavailPartial.riskScore, MERGE_READINESS_RULE_WEIGHTS.UNAVAILABLE_BASE_COMPARISON);
});

test('PullRequestMergeReadinessPanel SSR renders all 4 statuses, transparent scoring, separate AI section, and never marks PR APPROVED or MERGED', () => {
  const fCrit = makeFinding('SEC-PY-002-8', 'SEC-PY-002', 'critical', 8, 'in-diff');
  const prHigh = makePrAnalysis([
    makeAnalyzedFile(
      'src/app.py',
      [fCrit],
      'compared',
      makeComparison({ newFindings: [fCrit] })
    ),
  ]);
  prHigh.mergeReadiness = assessPullRequestMergeReadiness(prHigh, {
    existingAiRecommendations: {
      status: 'error',
      code: 'GEMINI_TIMEOUT',
      message: 'Gemini request timed out after 60000ms (model=gemini-3.1-flash-lite).',
      model: 'gemini-3.1-flash-lite',
    },
  });

  const htmlHigh = renderToStaticMarkup(
    React.createElement(PullRequestMergeReadinessPanel, {
      analysisResult: prHigh,
      onGenerateReadinessRecommendations: () => {},
      onOpenFileResults: () => {},
    })
  );

  assert.ok(htmlHigh.includes('data-testid="pr-merge-readiness-panel"'));
  assert.ok(htmlHigh.includes('HIGH RISK'));
  assert.ok(htmlHigh.includes('50'));
  assert.ok(htmlHigh.includes('SEC-PY-002 · src/app.py:8'));
  assert.ok(htmlHigh.includes('ADVISORY · GEMINI SERVER-SIDE'));
  assert.ok(htmlHigh.includes('data-testid="pr-readiness-ai-error"'));
  assert.ok(htmlHigh.includes('GEMINI_TIMEOUT'));
  assert.ok(htmlHigh.includes('DETERMINISTIC ENGINE'));

  const prReady = makePrAnalysis([
    makeAnalyzedFile('src/clean.py', [], 'compared', makeComparison({})),
  ]);
  prReady.mergeReadiness = assessPullRequestMergeReadiness(prReady, {
    existingAiRecommendations: {
      status: 'success',
      recommendations: {
        model: 'gemini-3.1-flash-lite',
        generatedAt: '2026-12-02T08:02:00.000Z',
        reviewerFocus: 'Verify unit tests cover refactored control flow.',
        recommendedActions: [
          {
            priority: 'p2',
            title: 'Confirm regression test suite',
            rationale: 'AST scan passed cleanly across src/clean.py.',
            targetFiles: ['src/clean.py'],
          },
        ],
        caveats: [],
        note: 'Advisory Gemini recommendations only. Deterministic merge readiness status and risk score are computed exclusively by PRism rules and cannot be modified by AI.',
      },
    },
  });

  const htmlReady = renderToStaticMarkup(
    React.createElement(PullRequestMergeReadinessPanel, {
      analysisResult: prReady,
      onGenerateReadinessRecommendations: () => {},
      onOpenFileResults: () => {},
    })
  );

  assert.ok(htmlReady.includes('READY FOR HUMAN REVIEW'));
  assert.ok(htmlReady.includes('data-testid="pr-readiness-ai-success"'));
  assert.ok(htmlReady.includes('Confirm regression test suite'));
  // Ensure badge itself never renders APPROVED or MERGED
  const badgeMatch = htmlReady.match(/data-testid="pr-readiness-status-badge"[^>]*>([^<]+)</);
  assert.ok(badgeMatch);
  assert.equal(badgeMatch[1].trim(), 'READY FOR HUMAN REVIEW');
});
