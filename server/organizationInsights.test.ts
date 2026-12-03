import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import { ReviewStore } from './reviewStore.ts';
import { registerOrganizationInsightsRoutes } from './organizationInsightsRoutes.ts';
import { assessPullRequestMergeReadiness } from '../src/utils/prMergeReadiness.ts';
import type {
  AnalysisRun,
  CodeFinding,
  OrganizationInsightsData,
  PullRequestAnalyzeResponse,
  PullRequestFileAnalysisResult,
  SavedReviewSummary,
} from '../src/types.ts';

function buildFinding(id: string, ruleId: string, severity: CodeFinding['severity'], line: number): CodeFinding {
  return {
    id,
    ruleId,
    title: `${ruleId} issue`,
    severity,
    category: 'Security',
    line,
    column: 1,
    lineContent: 'eval(data)',
    description: 'Unsafe call.',
    recommendation: 'Replace unsafe call.',
    diffScope: 'in-diff',
    diffLineKind: 'added',
  };
}

function buildPrPayload(opts: {
  prReviewId: string;
  owner: string;
  repo: string;
  pullNumber: number;
  headSha: string;
  analyzedAt: string;
  findings: CodeFinding[];
  resolvedList?: CodeFinding[];
  omitReadiness?: boolean;
  unavailableDiff?: boolean;
}): PullRequestAnalyzeResponse {
  const repoFullName = `${opts.owner}/${opts.repo}`;
  const runId = `run-${opts.prReviewId}`;
  const run: AnalysisRun = {
    id: runId,
    title: `service.py (python)`,
    fileName: 'service.py',
    language: 'python',
    source: 'Python 3.11 AST Engine',
    timestamp: opts.analyzedAt,
    linesAnalyzed: 30,
    durationMs: 9,
    qualityScore: opts.findings.length > 0 ? 55 : 100,
    code: 'def handle(x):\n    return eval(x)\n',
    findings: opts.findings,
    status: opts.findings.some((f) => f.severity === 'critical')
      ? 'blocked'
      : opts.findings.length > 0
      ? 'changes-requested'
      : 'passed',
    sourceType: 'github',
    repoFullName,
    repoOwner: opts.owner,
    repoName: opts.repo,
    pullNumber: opts.pullNumber,
    headSha: opts.headSha,
    baseSha: '0'.repeat(40),
    filePath: 'service.py',
  };

  const baseSummary: SavedReviewSummary = {
    analysisId: `${runId}-base`,
    title: run.title,
    fileName: 'service.py',
    language: 'python',
    source: 'Python 3.11 AST Engine',
    engine: 'Python 3.11 AST Engine',
    timestamp: opts.analyzedAt,
    createdAtIso: opts.analyzedAt,
    linesAnalyzed: 30,
    durationMs: 8,
    analysisScore: 70,
    status: 'changes-requested',
    severityCounts: { critical: 0, high: 0, medium: 0, low: 0 },
    findingsCount: (opts.resolvedList ?? []).length,
    aiExplanationCount: 0,
  };
  const targetSummary: SavedReviewSummary = {
    ...baseSummary,
    analysisId: runId,
    findingsCount: opts.findings.length,
  };

  const fileResult: PullRequestFileAnalysisResult = {
    filename: 'service.py',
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
    changedLineNumbers: [2],
    addedLineNumbers: [2],
    modifiedLineNumbers: [],
    analysisStatus: 'analyzed',
    analysisRun: run,
    findingCounts: {
      total: opts.findings.length,
      inDiff: opts.findings.length,
      contextPreexisting: 0,
      patchUnavailable: 0,
    },
    differential: opts.unavailableDiff
      ? {
          status: 'unavailable',
          reason: 'base-analysis-error',
          message: 'Base failed.',
          baseFilePath: 'service.py',
          headFilePath: 'service.py',
          baseCommitSha: '0'.repeat(40),
          headCommitSha: opts.headSha,
          baseBlobSha: null,
          comparison: null,
        }
      : {
          status: 'compared',
          reason: 'compared',
          message: 'Compared.',
          baseFilePath: 'service.py',
          headFilePath: 'service.py',
          baseCommitSha: '0'.repeat(40),
          headCommitSha: opts.headSha,
          baseBlobSha: 'b'.repeat(40),
          comparison: {
            baseline: baseSummary,
            target: targetSummary,
            summary: {
              baselineTotal: (opts.resolvedList ?? []).length,
              targetTotal: opts.findings.length,
              newCount: opts.findings.length,
              resolvedCount: (opts.resolvedList ?? []).length,
              persistentCount: 0,
              severityChangedCount: 0,
              qualityScoreDelta: 0,
            },
            newFindings: opts.findings.map((f) => ({
              finding: f,
              matchKey: `${f.ruleId}::${f.lineContent}::0`,
            })),
            resolvedFindings: (opts.resolvedList ?? []).map((f) => ({
              finding: f,
              matchKey: `${f.ruleId}::${f.lineContent}::0`,
            })),
            persistentFindings: [],
            severityChanges: [],
          },
        },
    aiExplanations: { status: 'not-requested' },
  };

  const resp: PullRequestAnalyzeResponse = {
    prReviewId: opts.prReviewId,
    owner: opts.owner,
    repo: opts.repo,
    repoFullName,
    pullNumber: opts.pullNumber,
    title: `PR #${opts.pullNumber}`,
    state: 'open',
    baseBranch: 'main',
    headBranch: `feat-${opts.pullNumber}`,
    baseSha: '0'.repeat(40),
    headSha: opts.headSha,
    pinnedAt: opts.analyzedAt,
    analyzedAt: opts.analyzedAt,
    summary: {
      changedFilesInspected: 1,
      analyzedFilesCount: 1,
      skippedFilesCount: 0,
      errorFilesCount: 0,
      totalFindings: opts.findings.length,
      inDiffFindingsCount: opts.findings.length,
      contextPreexistingFindingsCount: 0,
      patchUnavailableFindingsCount: 0,
      differentialSummary: {
        comparedFilesCount: opts.unavailableDiff ? 0 : 1,
        newFindingsCount: opts.unavailableDiff ? 0 : opts.findings.length,
        resolvedFindingsCount: opts.unavailableDiff ? 0 : (opts.resolvedList ?? []).length,
        persistentFindingsCount: 0,
        severityChangedCount: 0,
      },
    },
    files: [fileResult],
    pagination: {
      page: 1,
      perPage: 30,
      hasNextPage: false,
      hasPrevPage: false,
      nextPage: null,
      prevPage: null,
      lastPage: 1,
    },
    rateLimit: { remaining: 5000, resetAt: null },
    persisted: true,
  };

  if (!opts.omitReadiness) {
    resp.mergeReadiness = assessPullRequestMergeReadiness(resp, {
      assessedAt: opts.analyzedAt,
    });
  }

  return resp;
}

test('ReviewStore.getOrganizationInsights & GET /api/v1/insights/organization aggregate SQLite records reproducibly with filters, empty states, and parameter validation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prism-org-insights-'));
  const store = new ReviewStore(join(dir, 'reviews.db'));

  const app = express();
  registerOrganizationInsightsRoutes(app, store);
  const server = app.listen(0);
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Empty SQLite DB check
    const emptyRes = await fetch(`${baseUrl}/api/v1/insights/organization`);
    assert.equal(emptyRes.status, 200);
    const emptyBody = (await emptyRes.json()) as OrganizationInsightsData;
    assert.equal(emptyBody.overview.reviewedPullRequestsCount, 0);
    assert.equal(emptyBody.overview.analyzedRepositoriesCount, 0);
    assert.equal(emptyBody.overview.differential.availability, 'unavailable');
    assert.equal(emptyBody.overview.differential.newFindingsCount, null);
    assert.equal(emptyBody.overview.readinessDistribution.avgRiskScore, null);
    assert.equal(emptyBody.overview.coverage.analysisCoveragePct, null);

    // 2. Persist real PR reviews (including a duplicate commit run and a legacy missing-readiness review)
    const fCrit = buildFinding('f-1', 'SEC-PY-002', 'critical', 2);
    const fHigh = buildFinding('f-2', 'SEC-PY-001', 'high', 5);

    const pr1 = buildPrPayload({
      prReviewId: 'pr-sql-1',
      owner: 'acme',
      repo: 'backend',
      pullNumber: 1,
      headSha: 'a'.repeat(40),
      analyzedAt: '2026-11-10T10:00:00.000Z',
      findings: [fCrit],
    });
    const pr1Dup = buildPrPayload({
      prReviewId: 'pr-sql-1-dup',
      owner: 'acme',
      repo: 'backend',
      pullNumber: 1,
      headSha: 'a'.repeat(40),
      analyzedAt: '2026-11-10T10:05:00.000Z',
      findings: [fCrit],
    });
    const pr2Legacy = buildPrPayload({
      prReviewId: 'pr-sql-2',
      owner: 'acme',
      repo: 'ml-service',
      pullNumber: 2,
      headSha: 'b'.repeat(40),
      analyzedAt: '2026-11-14T15:00:00.000Z',
      findings: [],
      resolvedList: [fHigh],
      omitReadiness: true,
      unavailableDiff: true,
    });

    await store.savePullRequestReview(pr1);
    await store.savePullRequestReview(pr1Dup);
    await store.savePullRequestReview(pr2Legacy);

    // 3. Unfiltered query collapses duplicate pr-sql-1 runs and captures missing readiness on pr-sql-2
    const fullRes = await fetch(`${baseUrl}/api/v1/insights/organization`);
    assert.equal(fullRes.status, 200);
    const fullBody = (await fullRes.json()) as OrganizationInsightsData;
    assert.equal(fullBody.overview.analyzedRepositoriesCount, 2);
    assert.equal(fullBody.overview.reviewedPullRequestsCount, 2);
    assert.equal(fullBody.overview.rawReviewRunsCount, 3);
    assert.equal(fullBody.overview.duplicateRunsCollapsed, 1);
    assert.equal(fullBody.overview.findingsBySeverity.critical, 1);
    assert.equal(fullBody.overview.readinessDistribution.highRisk, 1);
    assert.equal(fullBody.overview.readinessDistribution.missing, 1);
    assert.equal(fullBody.overview.differential.availability, 'partial');
    assert.equal(fullBody.overview.differential.unavailableComparisonsCount, 1);

    // Reproducibility check: second identical call produces identical overview & trends
    const fullRes2 = await fetch(`${baseUrl}/api/v1/insights/organization`);
    const fullBody2 = (await fullRes2.json()) as OrganizationInsightsData;
    assert.deepEqual(fullBody.overview, fullBody2.overview);
    assert.deepEqual(fullBody.trends, fullBody2.trends);

    // 4. Repository + date boundary filtering preserves global availableRepositories list
    const filteredRes = await fetch(
      `${baseUrl}/api/v1/insights/organization?repo=acme/ml-service&dateFrom=2026-11-14&dateTo=2026-11-14`
    );
    assert.equal(filteredRes.status, 200);
    const filteredBody = (await filteredRes.json()) as OrganizationInsightsData;
    assert.deepEqual(filteredBody.availableRepositories, ['acme/backend', 'acme/ml-service']);
    assert.equal(filteredBody.overview.reviewedPullRequestsCount, 1);
    assert.equal(filteredBody.overview.differential.availability, 'unavailable');
    assert.equal(filteredBody.overview.differential.newFindingsCount, null);
    assert.equal(filteredBody.overview.readinessDistribution.missing, 1);
    assert.equal(filteredBody.overview.readinessDistribution.avgRiskScore, null);

    // 5. Parameter validation rejects malformed date or inverted range or injection attempt
    const badDateRes = await fetch(`${baseUrl}/api/v1/insights/organization?dateFrom=2026-02-31`);
    assert.equal(badDateRes.status, 400);
    const badRangeRes = await fetch(
      `${baseUrl}/api/v1/insights/organization?dateFrom=2026-11-20&dateTo=2026-11-01`
    );
    assert.equal(badRangeRes.status, 400);
    const badRepoRes = await fetch(
      `${baseUrl}/api/v1/insights/organization?repo=${encodeURIComponent("acme/repo' OR 1=1;--")}`
    );
    assert.equal(badRepoRes.status, 400);
  } finally {
    server.close();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
