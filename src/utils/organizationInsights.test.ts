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
  SavedReviewSummary,
  Severity,
} from '../types';
import { assessPullRequestMergeReadiness } from './prMergeReadiness';
import {
  aggregateOrganizationInsights,
  normalizeOrganizationInsightsFilters,
  type PersistedPrReviewRecordForInsights,
} from './organizationInsights';
import { OrganizationInsightsView } from '../components/views/OrganizationInsightsView';

const BASE_SHA = '1111111111111111111111111111111111111111';

function makeFinding(
  id: string,
  ruleId: string,
  severity: Severity,
  line = 12
): CodeFinding {
  return {
    id,
    ruleId,
    title: `${ruleId} finding`,
    severity,
    category: severity === 'critical' || severity === 'high' ? 'Security' : 'Reliability',
    line,
    column: 4,
    lineContent: `unsafe_${ruleId}()`,
    description: `Detected ${ruleId}`,
    recommendation: `Fix ${ruleId}`,
    diffScope: 'in-diff',
    diffLineKind: 'added',
  };
}

function makeSummary(
  id: string,
  repoFullName: string,
  pullNumber: number,
  filename: string,
  findings: CodeFinding[],
  timestampIso: string
): SavedReviewSummary {
  const counts = {
    critical: findings.filter((f) => f.severity === 'critical').length,
    high: findings.filter((f) => f.severity === 'high').length,
    medium: findings.filter((f) => f.severity === 'medium').length,
    low: findings.filter((f) => f.severity === 'low').length,
  };
  return {
    analysisId: id,
    title: `${filename} (python)`,
    fileName: filename,
    language: 'python',
    source: 'Python 3.11 AST Engine',
    engine: 'Python 3.11 AST Engine',
    timestamp: timestampIso,
    createdAtIso: timestampIso,
    linesAnalyzed: 40,
    durationMs: 12,
    analysisScore: Math.max(0, 100 - counts.critical * 35 - counts.high * 20 - counts.medium * 10),
    status: counts.critical > 0 ? 'blocked' : counts.high > 0 ? 'changes-requested' : 'passed',
    severityCounts: counts,
    findingsCount: findings.length,
    aiExplanationCount: 0,
    sourceType: 'github',
    repoFullName,
    pullNumber,
  };
}

function makeComparison(
  repoFullName: string,
  pullNumber: number,
  filename: string,
  opts: {
    newList?: CodeFinding[];
    resolvedList?: CodeFinding[];
    persistentList?: CodeFinding[];
  },
  timestampIso: string
): ReviewComparisonResult {
  const newList = opts.newList ?? [];
  const resolvedList = opts.resolvedList ?? [];
  const persistentList = opts.persistentList ?? [];
  const baseSummary = makeSummary(
    `base-${filename}`,
    repoFullName,
    pullNumber,
    filename,
    [...resolvedList, ...persistentList],
    timestampIso
  );
  const headSummary = makeSummary(
    `head-${filename}`,
    repoFullName,
    pullNumber,
    filename,
    [...newList, ...persistentList],
    timestampIso
  );
  return {
    baseline: baseSummary,
    target: headSummary,
    summary: {
      baselineTotal: resolvedList.length + persistentList.length,
      targetTotal: newList.length + persistentList.length,
      newCount: newList.length,
      resolvedCount: resolvedList.length,
      persistentCount: persistentList.length,
      severityChangedCount: 0,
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
    severityChanges: [],
  };
}

function makePrRecord(opts: {
  prReviewId: string;
  repoFullName: string;
  pullNumber: number;
  headSha: string;
  analyzedAt: string;
  files: PullRequestFileAnalysisResult[];
  omitReadiness?: boolean;
}): PersistedPrReviewRecordForInsights {
  const [repoOwner, repoName] = opts.repoFullName.split('/');
  const analyzedFilesCount = opts.files.filter((f) => f.analysisStatus === 'analyzed').length;
  const skippedFilesCount = opts.files.filter((f) => f.analysisStatus === 'skipped').length;
  const errorFilesCount = opts.files.filter((f) => f.analysisStatus === 'error').length;
  const totalFindings = opts.files.reduce((s, f) => s + f.findingCounts.total, 0);
  const comparedFiles = opts.files.filter((f) => f.differential?.comparison);

  const analyzeResp: PullRequestAnalyzeResponse = {
    prReviewId: opts.prReviewId,
    owner: repoOwner,
    repo: repoName,
    repoFullName: opts.repoFullName,
    pullNumber: opts.pullNumber,
    title: `PR #${opts.pullNumber}`,
    state: 'open',
    baseBranch: 'main',
    headBranch: `feat/pr-${opts.pullNumber}`,
    baseSha: BASE_SHA,
    headSha: opts.headSha,
    pinnedAt: opts.analyzedAt,
    analyzedAt: opts.analyzedAt,
    summary: {
      changedFilesInspected: opts.files.length,
      analyzedFilesCount,
      skippedFilesCount,
      errorFilesCount,
      totalFindings,
      inDiffFindingsCount: totalFindings,
      contextPreexistingFindingsCount: 0,
      patchUnavailableFindingsCount: 0,
      differentialSummary: {
        comparedFilesCount: comparedFiles.length,
        newFindingsCount: comparedFiles.reduce(
          (s, f) => s + (f.differential?.comparison?.summary.newCount ?? 0),
          0
        ),
        resolvedFindingsCount: comparedFiles.reduce(
          (s, f) => s + (f.differential?.comparison?.summary.resolvedCount ?? 0),
          0
        ),
        persistentFindingsCount: comparedFiles.reduce(
          (s, f) => s + (f.differential?.comparison?.summary.persistentCount ?? 0),
          0
        ),
        severityChangedCount: 0,
      },
    },
    files: opts.files,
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

  const mergeReadiness = opts.omitReadiness
    ? null
    : assessPullRequestMergeReadiness(analyzeResp, {
        assessedAt: opts.analyzedAt,
      });

  return {
    prReviewId: opts.prReviewId,
    repoOwner,
    repoName,
    repoFullName: opts.repoFullName,
    pullNumber: opts.pullNumber,
    title: analyzeResp.title,
    state: 'open',
    baseBranch: 'main',
    headBranch: analyzeResp.headBranch,
    baseSha: BASE_SHA,
    headSha: opts.headSha,
    analyzedAt: opts.analyzedAt,
    summary: analyzeResp.summary,
    files: opts.files,
    mergeReadiness,
  };
}

function makeAnalyzedPrFile(
  repoFullName: string,
  pullNumber: number,
  filename: string,
  findings: CodeFinding[],
  analyzedAt: string,
  diffMode: 'compared' | 'unavailable',
  comparison: ReviewComparisonResult | null = null,
  qualityScoreOverride?: number
): PullRequestFileAnalysisResult {
  const analysisId = `run-${repoFullName.replace('/', '-')}-${pullNumber}-${filename}`;
  const summary = makeSummary(analysisId, repoFullName, pullNumber, filename, findings, analyzedAt);
  const run: AnalysisRun = {
    id: analysisId,
    title: summary.title,
    fileName: filename,
    language: 'python',
    source: 'Python 3.11 AST Engine',
    timestamp: analyzedAt,
    linesAnalyzed: 40,
    durationMs: 12,
    qualityScore: qualityScoreOverride ?? summary.analysisScore,
    code: 'print("ok")\n',
    findings,
    status: summary.status,
    sourceType: 'github',
    repoFullName,
    pullNumber,
  };
  return {
    filename,
    previousFilename: null,
    fileStatus: 'modified',
    languageLabel: 'Python',
    isSupportedPython: true,
    isBinary: false,
    isDeleted: false,
    isRenamed: false,
    patchAvailable: true,
    patchUnavailableReason: null,
    blobSha: 'a'.repeat(40),
    changedLineNumbers: [12],
    addedLineNumbers: [12],
    modifiedLineNumbers: [],
    analysisStatus: 'analyzed',
    analysisRun: run,
    findingCounts: {
      total: findings.length,
      inDiff: findings.length,
      contextPreexisting: 0,
      patchUnavailable: 0,
    },
    differential:
      diffMode === 'compared'
        ? {
            status: 'compared',
            reason: 'compared',
            message: 'Compared cleanly.',
            baseFilePath: filename,
            headFilePath: filename,
            baseCommitSha: BASE_SHA,
            headCommitSha: 'a'.repeat(40),
            baseBlobSha: 'b'.repeat(40),
            comparison,
          }
        : {
            status: 'unavailable',
            reason: 'base-analysis-error',
            message: 'Base revision failed AST parsing.',
            baseFilePath: filename,
            headFilePath: filename,
            baseCommitSha: BASE_SHA,
            headCommitSha: 'a'.repeat(40),
            baseBlobSha: 'b'.repeat(40),
            comparison: null,
          },
    aiExplanations: { status: 'not-requested' },
  };
}

test('aggregateOrganizationInsights aggregates multi-repo metrics, rules, repeated hotspot files, unresolved high-risk findings, and readiness distribution accurately', () => {
  const fCrit = makeFinding('f-crit', 'SEC-PY-002', 'critical', 18);
  const fHigh1 = makeFinding('f-high-1', 'SEC-PY-001', 'high', 24);
  const fHigh2 = makeFinding('f-high-2', 'SEC-PY-001', 'high', 31);
  const fMed = makeFinding('f-med', 'REL-PY-001', 'medium', 8);
  const fFixed = makeFinding('f-fixed', 'SEC-PY-003', 'high', 5);

  const r1 = makePrRecord({
    prReviewId: 'pr-1',
    repoFullName: 'acme/payments-api',
    pullNumber: 10,
    headSha: 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111',
    analyzedAt: '2026-11-10T12:00:00.000Z',
    files: [
      makeAnalyzedPrFile(
        'acme/payments-api',
        10,
        'src/auth.py',
        [fCrit, fHigh1],
        '2026-11-10T12:00:00.000Z',
        'compared',
        makeComparison(
          'acme/payments-api',
          10,
          'src/auth.py',
          { newList: [fCrit], persistentList: [fHigh1], resolvedList: [fFixed] },
          '2026-11-10T12:00:00.000Z'
        )
      ),
    ],
  });

  const r2 = makePrRecord({
    prReviewId: 'pr-2',
    repoFullName: 'acme/payments-api',
    pullNumber: 11,
    headSha: 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222',
    analyzedAt: '2026-11-12T09:30:00.000Z',
    files: [
      makeAnalyzedPrFile(
        'acme/payments-api',
        11,
        'src/auth.py',
        [fHigh2, fMed],
        '2026-11-12T09:30:00.000Z',
        'compared',
        makeComparison(
          'acme/payments-api',
          11,
          'src/auth.py',
          { newList: [fHigh2], persistentList: [fMed], resolvedList: [] },
          '2026-11-12T09:30:00.000Z'
        )
      ),
    ],
  });

  const r3 = makePrRecord({
    prReviewId: 'pr-3',
    repoFullName: 'acme/ml-worker',
    pullNumber: 4,
    headSha: 'cccc3333cccc3333cccc3333cccc3333cccc3333',
    analyzedAt: '2026-11-15T18:00:00.000Z',
    files: [
      makeAnalyzedPrFile(
        'acme/ml-worker',
        4,
        'worker/pipeline.py',
        [],
        '2026-11-15T18:00:00.000Z',
        'compared',
        makeComparison(
          'acme/ml-worker',
          4,
          'worker/pipeline.py',
          { resolvedList: [fFixed] },
          '2026-11-15T18:00:00.000Z'
        )
      ),
    ],
  });

  const result = aggregateOrganizationInsights({ reviews: [r1, r2, r3] });

  assert.equal(result.overview.analyzedRepositoriesCount, 2);
  assert.equal(result.overview.reviewedPullRequestsCount, 3);
  assert.equal(result.overview.verifiedCleanPrCount, 1);
  assert.equal(result.overview.findingsBySeverity.critical, 1);
  assert.equal(result.overview.findingsBySeverity.high, 2);
  assert.equal(result.overview.findingsBySeverity.medium, 1);
  assert.equal(result.overview.findingsBySeverity.low, 0);
  assert.equal(result.overview.findingsBySeverity.total, 4);

  assert.equal(result.overview.differential.availability, 'available');
  assert.equal(result.overview.differential.newFindingsCount, 2);
  assert.equal(result.overview.differential.fixedFindingsCount, 2);
  assert.equal(result.overview.differential.persistentFindingsCount, 2);
  assert.equal(result.overview.differential.netFindingDelta, 0);

  assert.equal(result.overview.readinessDistribution.highRisk, 1);
  assert.equal(result.overview.readinessDistribution.needsAttention, 1);
  assert.equal(result.overview.readinessDistribution.readyForHumanReview, 1);
  assert.equal(result.overview.readinessDistribution.insufficientEvidence, 0);
  assert.equal(result.overview.readinessDistribution.missing, 0);

  assert.equal(result.overview.coverage.analysisCoveragePct, 100);
  assert.equal(result.trends.length, 3);
  assert.deepEqual(
    result.trends.map((t) => t.date),
    ['2026-11-10', '2026-11-12', '2026-11-15']
  );

  // Frequent rules: SEC-PY-001 appears twice across PRs #10 and #11
  assert.equal(result.frequentRules[0].ruleId, 'SEC-PY-001');
  assert.equal(result.frequentRules[0].totalOccurrences, 2);
  assert.equal(result.frequentRules[0].affectedPrCount, 2);

  // Hotspot files: acme/payments-api src/auth.py repeated across 2 PRs with 4 findings
  assert.equal(result.hotspotFiles[0].filePath, 'src/auth.py');
  assert.equal(result.hotspotFiles[0].prCount, 2);
  assert.equal(result.hotspotFiles[0].totalFindings, 4);

  // Unresolved high-risk findings sorted critical first
  assert.equal(result.unresolvedHighRiskFindings.length, 3);
  assert.equal(result.unresolvedHighRiskFindings[0].severity, 'critical');
  assert.equal(result.unresolvedHighRiskFindings[0].ruleId, 'SEC-PY-002');
});

test('aggregateOrganizationInsights collapses duplicate PR review runs while preserving commit progression in trends', () => {
  const fHigh = makeFinding('f-high', 'SEC-PY-001', 'high', 10);
  const sha1 = 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111';
  const sha2 = 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222';

  // Exact duplicate re-run of PR #1 on sha1 at 10:00 and 10:05
  const pr1Run1 = makePrRecord({
    prReviewId: 'pr-dup-1',
    repoFullName: 'acme/core',
    pullNumber: 1,
    headSha: sha1,
    analyzedAt: '2026-11-01T10:00:00.000Z',
    files: [
      makeAnalyzedPrFile(
        'acme/core',
        1,
        'app.py',
        [fHigh],
        '2026-11-01T10:00:00.000Z',
        'compared',
        makeComparison('acme/core', 1, 'app.py', { newList: [fHigh] }, '2026-11-01T10:00:00.000Z')
      ),
    ],
  });
  const pr1Run2Duplicate = makePrRecord({
    prReviewId: 'pr-dup-2',
    repoFullName: 'acme/core',
    pullNumber: 1,
    headSha: sha1,
    analyzedAt: '2026-11-01T10:05:00.000Z',
    files: [
      makeAnalyzedPrFile(
        'acme/core',
        1,
        'app.py',
        [fHigh],
        '2026-11-01T10:05:00.000Z',
        'compared',
        makeComparison('acme/core', 1, 'app.py', { newList: [fHigh] }, '2026-11-01T10:05:00.000Z')
      ),
    ],
  });

  // Later commit sha2 on same PR #1 fixes the finding
  const pr1FixedRun = makePrRecord({
    prReviewId: 'pr-dup-3',
    repoFullName: 'acme/core',
    pullNumber: 1,
    headSha: sha2,
    analyzedAt: '2026-11-03T14:00:00.000Z',
    files: [
      makeAnalyzedPrFile(
        'acme/core',
        1,
        'app.py',
        [],
        '2026-11-03T14:00:00.000Z',
        'compared',
        makeComparison('acme/core', 1, 'app.py', { resolvedList: [fHigh] }, '2026-11-03T14:00:00.000Z')
      ),
    ],
  });

  const insights = aggregateOrganizationInsights({
    reviews: [pr1Run1, pr1Run2Duplicate, pr1FixedRun],
  });

  // Snapshot reflects 1 unique PR at latest headSha (sha2: fixed!)
  assert.equal(insights.overview.reviewedPullRequestsCount, 1);
  assert.equal(insights.overview.rawReviewRunsCount, 3);
  assert.equal(insights.overview.duplicateRunsCollapsed, 2);
  assert.equal(insights.overview.findingsBySeverity.total, 0);
  assert.equal(insights.overview.verifiedCleanPrCount, 1);
  assert.equal(insights.overview.differential.fixedFindingsCount, 1);
  assert.equal(insights.unresolvedHighRiskFindings.length, 0);

  // Trend collapses exact duplicate sha1 on 2026-11-01 (1 high finding, not 2!)
  // and keeps sha2 on 2026-11-03 (0 findings, 1 fixed)
  assert.equal(insights.trends.length, 2);
  assert.equal(insights.trends[0].date, '2026-11-01');
  assert.equal(insights.trends[0].reviewRunsCount, 1);
  assert.equal(insights.trends[0].highCount, 1);
  assert.equal(insights.trends[1].date, '2026-11-03');
  assert.equal(insights.trends[1].fixedFindingsCount, 1);
});

test('aggregateOrganizationInsights enforces inclusive date boundaries, repo filters, and rejects invalid dates', () => {
  const recA = makePrRecord({
    prReviewId: 'pr-a',
    repoFullName: 'Org/Repo-One',
    pullNumber: 1,
    headSha: '1'.repeat(40),
    analyzedAt: '2026-11-01T00:00:00.000Z',
    files: [makeAnalyzedPrFile('Org/Repo-One', 1, 'a.py', [], '2026-11-01T00:00:00.000Z', 'compared')],
  });
  const recB = makePrRecord({
    prReviewId: 'pr-b',
    repoFullName: 'Org/Repo-Two',
    pullNumber: 2,
    headSha: '2'.repeat(40),
    analyzedAt: '2026-11-05T23:59:59.000Z',
    files: [
      makeAnalyzedPrFile(
        'Org/Repo-Two',
        2,
        'b.py',
        [makeFinding('b1', 'SEC-PY-002', 'critical', 5)],
        '2026-11-05T23:59:59.000Z',
        'compared'
      ),
    ],
  });
  const recC = makePrRecord({
    prReviewId: 'pr-c',
    repoFullName: 'Org/Repo-One',
    pullNumber: 3,
    headSha: '3'.repeat(40),
    analyzedAt: '2026-11-10T12:00:00.000Z',
    files: [makeAnalyzedPrFile('Org/Repo-One', 3, 'c.py', [], '2026-11-10T12:00:00.000Z', 'compared')],
  });

  // Inclusive boundaries [2026-11-01 .. 2026-11-05]
  const bounded = aggregateOrganizationInsights({
    reviews: [recA, recB, recC],
    filters: { dateFrom: '2026-11-01', dateTo: '2026-11-05' },
  });
  assert.equal(bounded.overview.reviewedPullRequestsCount, 2);
  assert.equal(bounded.availableRepositories.length, 2);

  // Repo filter case-insensitive
  const repoOnly = aggregateOrganizationInsights({
    reviews: [recA, recB, recC],
    filters: { repoFullName: 'org/repo-one' },
  });
  assert.equal(repoOnly.overview.reviewedPullRequestsCount, 2);
  assert.equal(repoOnly.overview.analyzedRepositoriesCount, 1);

  // Filter validation errors
  const badCal = normalizeOrganizationInsightsFilters({ dateFrom: '2026-02-30' });
  assert.ok(badCal.validationError);
  const inverted = normalizeOrganizationInsightsFilters({
    dateFrom: '2026-11-10',
    dateTo: '2026-11-05',
  });
  assert.ok(inverted.validationError);
});

test('aggregateOrganizationInsights distinguishes missing data from verified zero findings and never fabricates metrics', () => {
  // 1. PR with only skipped/error files (0 analyzed files) -> unverified, NOT clean!
  const unanalyzedPr = makePrRecord({
    prReviewId: 'pr-missing-1',
    repoFullName: 'acme/docs',
    pullNumber: 7,
    headSha: '7'.repeat(40),
    analyzedAt: '2026-11-04T10:00:00.000Z',
    files: [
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
        blobSha: null,
        changedLineNumbers: [],
        addedLineNumbers: [],
        modifiedLineNumbers: [],
        analysisStatus: 'skipped',
        skipOrErrorCode: 'UNSUPPORTED_LANGUAGE',
        skipOrErrorMessage: 'Markdown is not supported.',
        analysisRun: null,
        findingCounts: { total: 0, inDiff: 0, contextPreexisting: 0, patchUnavailable: 0 },
        differential: null,
        aiExplanations: { status: 'not-requested' },
      },
    ],
    omitReadiness: true,
  });

  // 2. PR with analyzed file where base differential comparison failed + missing readiness row
  const uncomparedPr = makePrRecord({
    prReviewId: 'pr-missing-2',
    repoFullName: 'acme/docs',
    pullNumber: 8,
    headSha: '8'.repeat(40),
    analyzedAt: '2026-11-05T10:00:00.000Z',
    files: [
      makeAnalyzedPrFile(
        'acme/docs',
        8,
        'script.py',
        [],
        '2026-11-05T10:00:00.000Z',
        'unavailable',
        null
      ),
    ],
    omitReadiness: true,
  });

  const insights = aggregateOrganizationInsights({ reviews: [unanalyzedPr, uncomparedPr] });

  assert.equal(insights.overview.findingsBySeverity.total, 0);
  assert.equal(insights.overview.verifiedCleanPrCount, 1); // Only pr-missing-2 analyzed 1 file cleanly
  assert.equal(insights.overview.unverifiedOrEmptyAnalysisPrCount, 1); // pr-missing-1 analyzed 0 files

  // Missing differential must be unavailable + null, never fabricated as 0 fixed!
  assert.equal(insights.overview.differential.availability, 'unavailable');
  assert.equal(insights.overview.differential.unavailableComparisonsCount, 1);
  assert.equal(insights.overview.differential.newFindingsCount, null);
  assert.equal(insights.overview.differential.fixedFindingsCount, null);
  assert.equal(insights.overview.differential.persistentFindingsCount, null);

  // Missing readiness rows counted explicitly and avgRiskScore must be null, never 0!
  assert.equal(insights.overview.readinessDistribution.missing, 2);
  assert.equal(insights.overview.readinessDistribution.totalAssessed, 0);
  assert.equal(insights.overview.readinessDistribution.avgRiskScore, null);
});

test('OrganizationInsightsView SSR renders empty DB state, missing-data indicators, and populated telemetry cleanly', () => {
  const emptyInsights = aggregateOrganizationInsights({
    reviews: [],
    standaloneContext: {
      standaloneGitHubScansCount: 0,
      standaloneLocalScansCount: 2,
      standaloneGitHubRepositories: [],
    },
  });

  const emptyHtml = renderToStaticMarkup(
    React.createElement(OrganizationInsightsView, {
      refreshSignal: 0,
      onOpenGitHubIntegration: () => {},
      onOpenReviewHistory: () => {},
      onOpenSavedReview: () => {},
      initialData: emptyInsights,
    })
  );
  assert.match(emptyHtml, /No Persisted Pull Request Reviews Yet/);
  assert.match(emptyHtml, /2 standalone local scan/);
  assert.doesNotMatch(emptyHtml, /DEMO DATA/);

  const uncomparedPr = makePrRecord({
    prReviewId: 'pr-ui-1',
    repoFullName: 'acme/app',
    pullNumber: 12,
    headSha: 'd'.repeat(40),
    analyzedAt: '2026-11-08T10:00:00.000Z',
    files: [
      makeAnalyzedPrFile(
        'acme/app',
        12,
        'api.py',
        [makeFinding('f1', 'SEC-PY-002', 'critical', 9)],
        '2026-11-08T10:00:00.000Z',
        'unavailable',
        null
      ),
    ],
    omitReadiness: true,
  });

  const populatedInsights = aggregateOrganizationInsights({ reviews: [uncomparedPr] });
  const populatedHtml = renderToStaticMarkup(
    React.createElement(OrganizationInsightsView, {
      refreshSignal: 0,
      onOpenGitHubIntegration: () => {},
      onOpenReviewHistory: () => {},
      onOpenSavedReview: () => {},
      initialData: populatedInsights,
    })
  );

  assert.match(populatedHtml, /acme\/app/);
  assert.match(populatedHtml, /SEC-PY-002/);
  assert.match(populatedHtml, /Unavailable/);
  assert.match(populatedHtml, /Missing Readiness Assessment/);
  assert.match(populatedHtml, /PRism never marks any pull request APPROVED or MERGED/);
});
