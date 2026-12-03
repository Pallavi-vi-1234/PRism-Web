import {
  CodeFinding,
  MergeReadinessStatus,
  OrganizationFrequentRuleItem,
  OrganizationHotspotFileItem,
  OrganizationInsightsData,
  OrganizationInsightsFilters,
  OrganizationReadinessDistribution,
  OrganizationRepositorySummary,
  OrganizationTrendPoint,
  OrganizationUnresolvedHighRiskFinding,
  PullRequestAnalyzeResponse,
  PullRequestFileAnalysisResult,
  PullRequestMergeReadinessAssessment,
  RuleCategory,
  Severity,
  SeverityCounts,
} from '../types';

export interface PersistedPrReviewRecordForInsights {
  prReviewId: string;
  repoOwner: string;
  repoName: string;
  repoFullName: string;
  pullNumber: number;
  title: string;
  state: 'open' | 'closed';
  baseBranch: string;
  headBranch: string;
  baseSha: string;
  headSha: string;
  analyzedAt: string;
  summary: PullRequestAnalyzeResponse['summary'];
  files: PullRequestFileAnalysisResult[];
  hasTruncatedPagination?: boolean;
  mergeReadiness: PullRequestMergeReadinessAssessment | null;
}

export interface AggregateOrganizationInsightsInput {
  reviews: PersistedPrReviewRecordForInsights[];
  filters?: OrganizationInsightsFilters;
  availableRepositoriesOverride?: string[];
  dateBoundsOverride?: {
    earliestDate: string | null;
    latestDate: string | null;
  };
  totalPersistedPrReviewsInDb?: number;
  standaloneContext?: {
    standaloneGitHubScansCount: number;
    standaloneLocalScansCount: number;
    standaloneGitHubRepositories: string[];
  };
  nowIso?: string;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const SEVERITY_RANK: Record<Severity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

export function isValidIsoCalendarDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return false;
  return parsed.toISOString().slice(0, 10) === value;
}

export function normalizeOrganizationInsightsFilters(filters: OrganizationInsightsFilters = {}): {
  repoFullName: string | null;
  dateFrom: string | null;
  dateTo: string | null;
  validationError: string | null;
} {
  const rawRepo = typeof filters.repoFullName === 'string' ? filters.repoFullName.trim() : '';
  const repoFullName = rawRepo && rawRepo.toLowerCase() !== 'all' ? rawRepo.slice(0, 260) : null;

  const rawFrom = typeof filters.dateFrom === 'string' ? filters.dateFrom.trim() : '';
  const rawTo = typeof filters.dateTo === 'string' ? filters.dateTo.trim() : '';

  if (rawFrom && !isValidIsoCalendarDate(rawFrom)) {
    return {
      repoFullName,
      dateFrom: null,
      dateTo: null,
      validationError: 'dateFrom must be a valid calendar date in YYYY-MM-DD format.',
    };
  }

  if (rawTo && !isValidIsoCalendarDate(rawTo)) {
    return {
      repoFullName,
      dateFrom: null,
      dateTo: null,
      validationError: 'dateTo must be a valid calendar date in YYYY-MM-DD format.',
    };
  }

  if (rawFrom && rawTo && rawFrom > rawTo) {
    return {
      repoFullName,
      dateFrom: rawFrom,
      dateTo: rawTo,
      validationError: 'dateFrom cannot be later than dateTo.',
    };
  }

  return {
    repoFullName,
    dateFrom: rawFrom || null,
    dateTo: rawTo || null,
    validationError: null,
  };
}

export function extractUtcDateString(isoTimestamp: string): string | null {
  if (typeof isoTimestamp !== 'string' || !isoTimestamp.trim()) return null;
  const trimmed = isoTimestamp.trim();
  const ms = Date.parse(trimmed);
  if (Number.isFinite(ms)) {
    return new Date(ms).toISOString().slice(0, 10);
  }
  const prefix = trimmed.slice(0, 10);
  return isValidIsoCalendarDate(prefix) ? prefix : null;
}

function createEmptyReadinessDistribution(): OrganizationReadinessDistribution {
  return {
    readyForHumanReview: 0,
    needsAttention: 0,
    highRisk: 0,
    insufficientEvidence: 0,
    missing: 0,
  };
}

function incrementReadinessDistribution(
  dist: OrganizationReadinessDistribution,
  status: MergeReadinessStatus | null | undefined
): void {
  if (status === 'READY FOR HUMAN REVIEW') dist.readyForHumanReview += 1;
  else if (status === 'NEEDS ATTENTION') dist.needsAttention += 1;
  else if (status === 'HIGH RISK') dist.highRisk += 1;
  else if (status === 'INSUFFICIENT EVIDENCE') dist.insufficientEvidence += 1;
  else dist.missing += 1;
}

function isDeletedSkippedFile(file: PullRequestFileAnalysisResult): boolean {
  return (
    file.analysisStatus === 'skipped' &&
    (Boolean(file.isDeleted) || file.skipOrErrorCode === 'DELETED_FILE')
  );
}

interface ExtractedPrMetrics {
  severityCounts: SeverityCounts;
  totalFindings: number;
  inDiffFindingsCount: number;
  contextPreexistingFindingsCount: number;
  patchUnavailableFindingsCount: number;
  changedFilesInspected: number;
  inspectableFilesCount: number;
  analyzedFilesCount: number;
  skippedNonDeletedCount: number;
  deletedFilesCount: number;
  errorFilesCount: number;
  hasTruncatedPagination: boolean;
  comparedFilesCount: number;
  addedNotApplicableFilesCount: number;
  unavailableComparisonsCount: number;
  newFindingsCount: number;
  fixedFindingsCount: number;
  persistentFindingsCount: number;
  severityChangedCount: number;
  analysisScores: number[];
  verifiedClean: boolean;
  unverifiedOrEmptyAnalysis: boolean;
  missingDifferentialData: boolean;
  findingsWithContext: Array<{
    filename: string;
    analysisId: string | null;
    finding: CodeFinding;
    differentialStatus: 'new' | 'persistent' | 'severity-worse' | 'uncompared';
  }>;
}

function extractMetricsFromPrReview(record: PersistedPrReviewRecordForInsights): ExtractedPrMetrics {
  const files = Array.isArray(record.files) ? record.files : [];
  const severityCounts: SeverityCounts = { critical: 0, high: 0, medium: 0, low: 0 };
  let totalFindings = 0;
  let inDiffFindingsCount = 0;
  let contextPreexistingFindingsCount = 0;
  let patchUnavailableFindingsCount = 0;

  let analyzedFilesCount = 0;
  let skippedNonDeletedCount = 0;
  let deletedFilesCount = 0;
  let errorFilesCount = 0;

  let comparedFilesCount = 0;
  let addedNotApplicableFilesCount = 0;
  let unavailableComparisonsCount = 0;
  let newFindingsCount = 0;
  let fixedFindingsCount = 0;
  let persistentFindingsCount = 0;
  let severityChangedCount = 0;
  const analysisScores: number[] = [];
  const findingsWithContext: ExtractedPrMetrics['findingsWithContext'] = [];

  for (const file of files) {
    if (!file || typeof file !== 'object') continue;

    if (file.analysisStatus === 'analyzed') {
      analyzedFilesCount += 1;

      if (
        file.analysisRun &&
        typeof file.analysisRun.qualityScore === 'number' &&
        Number.isFinite(file.analysisRun.qualityScore)
      ) {
        analysisScores.push(file.analysisRun.qualityScore);
      }

      const diffStatus = file.differential?.status;
      const comparison = file.differential?.comparison ?? null;
      const newIds = new Set<string>();
      const persistentMap = new Map<string, 'persistent' | 'severity-worse'>();

      if (diffStatus === 'compared' && comparison) {
        comparedFilesCount += 1;
        newFindingsCount += comparison.summary?.newCount ?? 0;
        fixedFindingsCount += comparison.summary?.resolvedCount ?? 0;
        persistentFindingsCount += comparison.summary?.persistentCount ?? 0;
        severityChangedCount += comparison.summary?.severityChangedCount ?? 0;

        for (const item of comparison.newFindings ?? []) {
          if (item?.finding?.id) newIds.add(item.finding.id);
        }
        for (const item of comparison.persistentFindings ?? []) {
          if (item?.targetFinding?.id) persistentMap.set(item.targetFinding.id, 'persistent');
        }
        for (const item of comparison.severityChanges ?? []) {
          if (item?.targetFinding?.id) {
            const worse =
              SEVERITY_RANK[item.currentSeverity] > SEVERITY_RANK[item.previousSeverity];
            persistentMap.set(item.targetFinding.id, worse ? 'severity-worse' : 'persistent');
          }
        }
      } else if (diffStatus === 'not-applicable') {
        addedNotApplicableFilesCount += 1;
      } else {
        // Either explicit 'unavailable' or missing differential object on an analyzed file
        unavailableComparisonsCount += 1;
      }

      const findings = Array.isArray(file.analysisRun?.findings)
        ? file.analysisRun.findings
        : [];
      for (const finding of findings) {
        if (!finding || typeof finding !== 'object') continue;
        totalFindings += 1;
        if (finding.severity === 'critical') severityCounts.critical += 1;
        else if (finding.severity === 'high') severityCounts.high += 1;
        else if (finding.severity === 'medium') severityCounts.medium += 1;
        else if (finding.severity === 'low') severityCounts.low += 1;

        if (finding.diffScope === 'in-diff') inDiffFindingsCount += 1;
        else if (finding.diffScope === 'context-preexisting') contextPreexistingFindingsCount += 1;
        else if (finding.diffScope === 'patch-unavailable') patchUnavailableFindingsCount += 1;

        const differentialStatus = newIds.has(finding.id)
          ? 'new'
          : persistentMap.get(finding.id) ?? 'uncompared';

        findingsWithContext.push({
          filename: file.filename,
          analysisId: file.analysisRun?.id ?? null,
          finding,
          differentialStatus,
        });
      }
    } else if (file.analysisStatus === 'error') {
      errorFilesCount += 1;
    } else if (isDeletedSkippedFile(file)) {
      deletedFilesCount += 1;
    } else if (file.analysisStatus === 'skipped') {
      skippedNonDeletedCount += 1;
    }
  }

  // Fallback ONLY if files array was omitted/empty while summary recorded counts
  const changedFilesInspected =
    files.length > 0 ? files.length : Math.max(0, record.summary?.changedFilesInspected ?? 0);
  if (files.length === 0 && record.summary) {
    analyzedFilesCount = Math.max(0, record.summary.analyzedFilesCount ?? 0);
    skippedNonDeletedCount = Math.max(0, record.summary.skippedFilesCount ?? 0);
    errorFilesCount = Math.max(0, record.summary.errorFilesCount ?? 0);
  }

  const inspectableFilesCount = Math.max(0, changedFilesInspected - deletedFilesCount);
  const hasTruncatedPagination = Boolean(
    record.hasTruncatedPagination || record.mergeReadiness?.metrics?.hasTruncatedPagination
  );

  const verifiedClean =
    analyzedFilesCount > 0 &&
    errorFilesCount === 0 &&
    totalFindings === 0 &&
    !hasTruncatedPagination;
  const unverifiedOrEmptyAnalysis = analyzedFilesCount === 0 || errorFilesCount > 0;
  const missingDifferentialData =
    analyzedFilesCount > 0 && comparedFilesCount === 0 && addedNotApplicableFilesCount === 0;

  return {
    severityCounts,
    totalFindings,
    inDiffFindingsCount,
    contextPreexistingFindingsCount,
    patchUnavailableFindingsCount,
    changedFilesInspected,
    inspectableFilesCount,
    analyzedFilesCount,
    skippedNonDeletedCount,
    deletedFilesCount,
    errorFilesCount,
    hasTruncatedPagination,
    comparedFilesCount,
    addedNotApplicableFilesCount,
    unavailableComparisonsCount,
    newFindingsCount,
    fixedFindingsCount,
    persistentFindingsCount,
    severityChangedCount,
    analysisScores,
    verifiedClean,
    unverifiedOrEmptyAnalysis,
    missingDifferentialData,
    findingsWithContext,
  };
}

export function aggregateOrganizationInsights(
  input: AggregateOrganizationInsightsInput
): OrganizationInsightsData {
  const normalizedFilters = normalizeOrganizationInsightsFilters(input.filters);
  const allReviews = Array.isArray(input.reviews) ? input.reviews : [];

  // Compute global metadata if not supplied by SQL layer
  const globalRepoMap = new Map<string, string>();
  let globalEarliest: string | null = null;
  let globalLatest: string | null = null;

  for (const r of allReviews) {
    if (r.repoFullName?.trim()) {
      const key = r.repoFullName.trim().toLowerCase();
      if (!globalRepoMap.has(key)) globalRepoMap.set(key, r.repoFullName.trim());
    }
    const utcDate = extractUtcDateString(r.analyzedAt);
    if (utcDate) {
      if (!globalEarliest || utcDate < globalEarliest) globalEarliest = utcDate;
      if (!globalLatest || utcDate > globalLatest) globalLatest = utcDate;
    }
  }

  const availableRepositories = input.availableRepositoriesOverride
    ? [...input.availableRepositoriesOverride].sort((a, b) =>
        a.localeCompare(b, undefined, { sensitivity: 'base' })
      )
    : Array.from(globalRepoMap.values()).sort((a, b) =>
        a.localeCompare(b, undefined, { sensitivity: 'base' })
      );

  const dateBounds = input.dateBoundsOverride ?? {
    earliestDate: globalEarliest,
    latestDate: globalLatest,
  };

  // Sort deterministically newest first, preserving input order on timestamp tie
  const indexedFiltered = allReviews
    .map((review, index) => ({
      review,
      index,
      analyzedMs: Date.parse(review.analyzedAt),
      utcDate: extractUtcDateString(review.analyzedAt),
    }))
    .filter((entry) => {
      if (normalizedFilters.validationError) return false;
      if (normalizedFilters.repoFullName) {
        if (
          entry.review.repoFullName.trim().toLowerCase() !==
          normalizedFilters.repoFullName.toLowerCase()
        ) {
          return false;
        }
      }
      if (normalizedFilters.dateFrom) {
        if (!entry.utcDate || entry.utcDate < normalizedFilters.dateFrom) return false;
      }
      if (normalizedFilters.dateTo) {
        if (!entry.utcDate || entry.utcDate > normalizedFilters.dateTo) return false;
      }
      return true;
    })
    .sort((a, b) => {
      const aMs = Number.isFinite(a.analyzedMs) ? a.analyzedMs : 0;
      const bMs = Number.isFinite(b.analyzedMs) ? b.analyzedMs : 0;
      if (bMs !== aMs) return bMs - aMs;
      return a.index - b.index;
    });

  // 1. Deduplicate exact duplicate runs (same repo + pullNumber + headSha) for trend history
  const seenCommitKeys = new Set<string>();
  const dedupedByCommit: Array<{ review: PersistedPrReviewRecordForInsights; utcDate: string | null }> =
    [];
  for (const item of indexedFiltered) {
    const commitKey = `${item.review.repoFullName.toLowerCase()}::${item.review.pullNumber}::${
      item.review.headSha?.trim() || item.review.prReviewId
    }`;
    if (seenCommitKeys.has(commitKey)) continue;
    seenCommitKeys.add(commitKey);
    dedupedByCommit.push({ review: item.review, utcDate: item.utcDate });
  }

  // 2. Deduplicate by PR (repo + pullNumber) keeping latest review for current organization snapshot
  const seenPrKeys = new Set<string>();
  const latestPerPr: PersistedPrReviewRecordForInsights[] = [];
  const rawRunCountsByRepo = new Map<string, number>();

  for (const item of indexedFiltered) {
    const repoKey = item.review.repoFullName.trim().toLowerCase();
    rawRunCountsByRepo.set(repoKey, (rawRunCountsByRepo.get(repoKey) ?? 0) + 1);
    const prKey = `${repoKey}::${item.review.pullNumber}`;
    if (seenPrKeys.has(prKey)) continue;
    seenPrKeys.add(prKey);
    latestPerPr.push(item.review);
  }

  // Extract metrics once per latest PR review
  const snapshotEntries = latestPerPr.map((review) => ({
    review,
    metrics: extractMetricsFromPrReview(review),
  }));

  const severityTotals: SeverityCounts = { critical: 0, high: 0, medium: 0, low: 0 };
  let totalFindings = 0;
  let inDiffFindingsCount = 0;
  let contextPreexistingFindingsCount = 0;
  let patchUnavailableFindingsCount = 0;
  let verifiedCleanPrCount = 0;
  let unverifiedOrEmptyAnalysisPrCount = 0;

  let comparedFilesCount = 0;
  let addedNotApplicableFilesCount = 0;
  let unavailableComparisonsCount = 0;
  let missingDifferentialPrCount = 0;
  let newFindingsSum = 0;
  let fixedFindingsSum = 0;
  let persistentFindingsSum = 0;
  let severityChangedSum = 0;

  const readinessDistribution = createEmptyReadinessDistribution();
  let riskScoreSum = 0;
  let riskScoreCount = 0;

  let changedFilesInspected = 0;
  let inspectableFilesCount = 0;
  let analyzedFilesCount = 0;
  let skippedNonDeletedCount = 0;
  let deletedFilesCount = 0;
  let errorFilesCount = 0;
  let prsWithFullCoverage = 0;
  let prsWithPartialOrMissingCoverage = 0;
  let prsWithTruncatedPagination = 0;
  const allAnalysisScores: number[] = [];

  // Per-repo accumulators
  interface RepoAccum {
    repoFullName: string;
    reviewedPrCount: number;
    criticalCount: number;
    highCount: number;
    mediumCount: number;
    lowCount: number;
    totalFindings: number;
    comparedFilesCount: number;
    unavailableComparisonsCount: number;
    newFindingsSum: number;
    fixedFindingsSum: number;
    persistentFindingsSum: number;
    latestAnalyzedAt: string;
    riskScoreSum: number;
    riskScoreCount: number;
    analysisScores: number[];
    inspectableFilesCount: number;
    analyzedFilesCount: number;
    readinessDistribution: OrganizationReadinessDistribution;
  }
  const repoMap = new Map<string, RepoAccum>();

  // Rule accumulators
  interface RuleAccum {
    ruleId: string;
    title: string;
    category: RuleCategory;
    highestSeverity: Severity;
    severityCounts: SeverityCounts;
    totalOccurrences: number;
    prs: Set<string>;
    repos: Set<string>;
    files: Set<string>;
  }
  const ruleMap = new Map<string, RuleAccum>();

  // Hotspot file accumulators
  interface FileAccum {
    repoFullName: string;
    filePath: string;
    totalFindings: number;
    criticalCount: number;
    highCount: number;
    mediumCount: number;
    lowCount: number;
    pullNumbers: Set<number>;
    ruleCounts: Map<string, number>;
    latestPullNumber: number;
    latestAnalyzedAt: string;
  }
  const fileMap = new Map<string, FileAccum>();

  const unresolvedHighRiskFindings: OrganizationUnresolvedHighRiskFinding[] = [];

  for (const { review, metrics } of snapshotEntries) {
    severityTotals.critical += metrics.severityCounts.critical;
    severityTotals.high += metrics.severityCounts.high;
    severityTotals.medium += metrics.severityCounts.medium;
    severityTotals.low += metrics.severityCounts.low;
    totalFindings += metrics.totalFindings;
    inDiffFindingsCount += metrics.inDiffFindingsCount;
    contextPreexistingFindingsCount += metrics.contextPreexistingFindingsCount;
    patchUnavailableFindingsCount += metrics.patchUnavailableFindingsCount;
    if (metrics.verifiedClean) verifiedCleanPrCount += 1;
    if (metrics.unverifiedOrEmptyAnalysis) unverifiedOrEmptyAnalysisPrCount += 1;

    comparedFilesCount += metrics.comparedFilesCount;
    addedNotApplicableFilesCount += metrics.addedNotApplicableFilesCount;
    unavailableComparisonsCount += metrics.unavailableComparisonsCount;
    if (metrics.missingDifferentialData) missingDifferentialPrCount += 1;
    newFindingsSum += metrics.newFindingsCount;
    fixedFindingsSum += metrics.fixedFindingsCount;
    persistentFindingsSum += metrics.persistentFindingsCount;
    severityChangedSum += metrics.severityChangedCount;

    const readinessStatus = review.mergeReadiness?.status ?? null;
    const riskScore =
      typeof review.mergeReadiness?.riskScore === 'number' &&
      Number.isFinite(review.mergeReadiness.riskScore)
        ? review.mergeReadiness.riskScore
        : null;
    incrementReadinessDistribution(readinessDistribution, readinessStatus);
    if (riskScore !== null) {
      riskScoreSum += riskScore;
      riskScoreCount += 1;
    }

    changedFilesInspected += metrics.changedFilesInspected;
    inspectableFilesCount += metrics.inspectableFilesCount;
    analyzedFilesCount += metrics.analyzedFilesCount;
    skippedNonDeletedCount += metrics.skippedNonDeletedCount;
    deletedFilesCount += metrics.deletedFilesCount;
    errorFilesCount += metrics.errorFilesCount;
    if (metrics.hasTruncatedPagination) prsWithTruncatedPagination += 1;
    allAnalysisScores.push(...metrics.analysisScores);

    if (
      metrics.inspectableFilesCount > 0 &&
      metrics.analyzedFilesCount === metrics.inspectableFilesCount &&
      metrics.errorFilesCount === 0
    ) {
      prsWithFullCoverage += 1;
    } else {
      prsWithPartialOrMissingCoverage += 1;
    }

    // Repo summary update
    const repoKey = review.repoFullName.trim().toLowerCase();
    let repoAcc = repoMap.get(repoKey);
    if (!repoAcc) {
      repoAcc = {
        repoFullName: review.repoFullName.trim(),
        reviewedPrCount: 0,
        criticalCount: 0,
        highCount: 0,
        mediumCount: 0,
        lowCount: 0,
        totalFindings: 0,
        comparedFilesCount: 0,
        unavailableComparisonsCount: 0,
        newFindingsSum: 0,
        fixedFindingsSum: 0,
        persistentFindingsSum: 0,
        latestAnalyzedAt: review.analyzedAt,
        riskScoreSum: 0,
        riskScoreCount: 0,
        analysisScores: [],
        inspectableFilesCount: 0,
        analyzedFilesCount: 0,
        readinessDistribution: createEmptyReadinessDistribution(),
      };
      repoMap.set(repoKey, repoAcc);
    }
    repoAcc.reviewedPrCount += 1;
    repoAcc.criticalCount += metrics.severityCounts.critical;
    repoAcc.highCount += metrics.severityCounts.high;
    repoAcc.mediumCount += metrics.severityCounts.medium;
    repoAcc.lowCount += metrics.severityCounts.low;
    repoAcc.totalFindings += metrics.totalFindings;
    repoAcc.comparedFilesCount += metrics.comparedFilesCount;
    repoAcc.unavailableComparisonsCount += metrics.unavailableComparisonsCount;
    repoAcc.newFindingsSum += metrics.newFindingsCount;
    repoAcc.fixedFindingsSum += metrics.fixedFindingsCount;
    repoAcc.persistentFindingsSum += metrics.persistentFindingsCount;
    if (Date.parse(review.analyzedAt) > Date.parse(repoAcc.latestAnalyzedAt)) {
      repoAcc.latestAnalyzedAt = review.analyzedAt;
    }
    if (riskScore !== null) {
      repoAcc.riskScoreSum += riskScore;
      repoAcc.riskScoreCount += 1;
    }
    repoAcc.analysisScores.push(...metrics.analysisScores);
    repoAcc.inspectableFilesCount += metrics.inspectableFilesCount;
    repoAcc.analyzedFilesCount += metrics.analyzedFilesCount;
    incrementReadinessDistribution(repoAcc.readinessDistribution, readinessStatus);

    // Rules, Hotspot files & Unresolved High-Risk findings
    for (const ctx of metrics.findingsWithContext) {
      const f = ctx.finding;
      const prCompositeKey = `${repoKey}::${review.pullNumber}`;

      // Frequent rule ID
      let ruleAcc = ruleMap.get(f.ruleId);
      if (!ruleAcc) {
        ruleAcc = {
          ruleId: f.ruleId,
          title: f.title,
          category: f.category,
          highestSeverity: f.severity,
          severityCounts: { critical: 0, high: 0, medium: 0, low: 0 },
          totalOccurrences: 0,
          prs: new Set(),
          repos: new Set(),
          files: new Set(),
        };
        ruleMap.set(f.ruleId, ruleAcc);
      }
      ruleAcc.totalOccurrences += 1;
      ruleAcc.severityCounts[f.severity] += 1;
      if (SEVERITY_RANK[f.severity] > SEVERITY_RANK[ruleAcc.highestSeverity]) {
        ruleAcc.highestSeverity = f.severity;
      }
      ruleAcc.prs.add(prCompositeKey);
      ruleAcc.repos.add(review.repoFullName);
      ruleAcc.files.add(`${review.repoFullName}:${ctx.filename}`);

      // File hotspots
      const fileKey = `${repoKey}::${ctx.filename}`;
      let fileAcc = fileMap.get(fileKey);
      if (!fileAcc) {
        fileAcc = {
          repoFullName: review.repoFullName,
          filePath: ctx.filename,
          totalFindings: 0,
          criticalCount: 0,
          highCount: 0,
          mediumCount: 0,
          lowCount: 0,
          pullNumbers: new Set(),
          ruleCounts: new Map(),
          latestPullNumber: review.pullNumber,
          latestAnalyzedAt: review.analyzedAt,
        };
        fileMap.set(fileKey, fileAcc);
      }
      fileAcc.totalFindings += 1;
      if (f.severity === 'critical') fileAcc.criticalCount += 1;
      else if (f.severity === 'high') fileAcc.highCount += 1;
      else if (f.severity === 'medium') fileAcc.mediumCount += 1;
      else if (f.severity === 'low') fileAcc.lowCount += 1;
      fileAcc.pullNumbers.add(review.pullNumber);
      fileAcc.ruleCounts.set(f.ruleId, (fileAcc.ruleCounts.get(f.ruleId) ?? 0) + 1);
      if (Date.parse(review.analyzedAt) > Date.parse(fileAcc.latestAnalyzedAt)) {
        fileAcc.latestAnalyzedAt = review.analyzedAt;
        fileAcc.latestPullNumber = review.pullNumber;
      }

      // Unresolved high-risk (critical or high)
      if (f.severity === 'critical' || f.severity === 'high') {
        unresolvedHighRiskFindings.push({
          prReviewId: review.prReviewId,
          repoFullName: review.repoFullName,
          pullNumber: review.pullNumber,
          prTitle: review.title,
          headSha: review.headSha,
          analyzedAt: review.analyzedAt,
          readinessStatus,
          riskScore,
          analysisId: ctx.analysisId,
          filename: ctx.filename,
          findingId: f.id,
          ruleId: f.ruleId,
          title: f.title,
          severity: f.severity,
          category: f.category,
          line: f.line,
          column: f.column,
          diffScope: f.diffScope,
          differentialStatus: ctx.differentialStatus,
        });
      }
    }
  }

  // 3. Aggregate chronological trends from dedupedByCommit
  interface TrendBucket {
    date: string;
    prsSet: Set<string>;
    reviewRunsCount: number;
    criticalCount: number;
    highCount: number;
    mediumCount: number;
    lowCount: number;
    totalFindings: number;
    newFindingsSum: number;
    fixedFindingsSum: number;
    persistentFindingsSum: number;
    comparedFilesCount: number;
    unavailableComparisonsCount: number;
    riskScoreSum: number;
    riskScoreCount: number;
    analysisScores: number[];
    inspectableFilesCount: number;
    analyzedFilesCount: number;
    readinessCounts: OrganizationReadinessDistribution;
  }
  const trendMap = new Map<string, TrendBucket>();

  for (const { review, utcDate } of dedupedByCommit) {
    if (!utcDate) continue;
    const metrics = extractMetricsFromPrReview(review);
    let bucket = trendMap.get(utcDate);
    if (!bucket) {
      bucket = {
        date: utcDate,
        prsSet: new Set(),
        reviewRunsCount: 0,
        criticalCount: 0,
        highCount: 0,
        mediumCount: 0,
        lowCount: 0,
        totalFindings: 0,
        newFindingsSum: 0,
        fixedFindingsSum: 0,
        persistentFindingsSum: 0,
        comparedFilesCount: 0,
        unavailableComparisonsCount: 0,
        riskScoreSum: 0,
        riskScoreCount: 0,
        analysisScores: [],
        inspectableFilesCount: 0,
        analyzedFilesCount: 0,
        readinessCounts: createEmptyReadinessDistribution(),
      };
      trendMap.set(utcDate, bucket);
    }

    bucket.prsSet.add(`${review.repoFullName.toLowerCase()}::${review.pullNumber}`);
    bucket.reviewRunsCount += 1;
    bucket.criticalCount += metrics.severityCounts.critical;
    bucket.highCount += metrics.severityCounts.high;
    bucket.mediumCount += metrics.severityCounts.medium;
    bucket.lowCount += metrics.severityCounts.low;
    bucket.totalFindings += metrics.totalFindings;
    bucket.newFindingsSum += metrics.newFindingsCount;
    bucket.fixedFindingsSum += metrics.fixedFindingsCount;
    bucket.persistentFindingsSum += metrics.persistentFindingsCount;
    bucket.comparedFilesCount += metrics.comparedFilesCount;
    bucket.unavailableComparisonsCount += metrics.unavailableComparisonsCount;
    if (
      typeof review.mergeReadiness?.riskScore === 'number' &&
      Number.isFinite(review.mergeReadiness.riskScore)
    ) {
      bucket.riskScoreSum += review.mergeReadiness.riskScore;
      bucket.riskScoreCount += 1;
    }
    bucket.analysisScores.push(...metrics.analysisScores);
    bucket.inspectableFilesCount += metrics.inspectableFilesCount;
    bucket.analyzedFilesCount += metrics.analyzedFilesCount;
    incrementReadinessDistribution(bucket.readinessCounts, review.mergeReadiness?.status ?? null);
  }

  const trends: OrganizationTrendPoint[] = Array.from(trendMap.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((b) => ({
      date: b.date,
      prsReviewedCount: b.prsSet.size,
      reviewRunsCount: b.reviewRunsCount,
      criticalCount: b.criticalCount,
      highCount: b.highCount,
      mediumCount: b.mediumCount,
      lowCount: b.lowCount,
      totalFindings: b.totalFindings,
      newFindingsCount: b.comparedFilesCount > 0 ? b.newFindingsSum : null,
      fixedFindingsCount: b.comparedFilesCount > 0 ? b.fixedFindingsSum : null,
      persistentFindingsCount: b.comparedFilesCount > 0 ? b.persistentFindingsSum : null,
      comparedFilesCount: b.comparedFilesCount,
      unavailableComparisonsCount: b.unavailableComparisonsCount,
      avgRiskScore:
        b.riskScoreCount > 0 ? Math.round(b.riskScoreSum / b.riskScoreCount) : null,
      avgAnalysisScore:
        b.analysisScores.length > 0
          ? Math.round(
              b.analysisScores.reduce((sum, val) => sum + val, 0) / b.analysisScores.length
            )
          : null,
      analysisCoveragePct:
        b.inspectableFilesCount > 0
          ? Math.round((b.analyzedFilesCount / b.inspectableFilesCount) * 100)
          : null,
      readinessCounts: b.readinessCounts,
    }));

  const repositories: OrganizationRepositorySummary[] = Array.from(repoMap.values())
    .map((r) => {
      const repoKey = r.repoFullName.toLowerCase();
      return {
        repoFullName: r.repoFullName,
        reviewedPrCount: r.reviewedPrCount,
        rawReviewRunsCount: rawRunCountsByRepo.get(repoKey) ?? r.reviewedPrCount,
        criticalCount: r.criticalCount,
        highCount: r.highCount,
        mediumCount: r.mediumCount,
        lowCount: r.lowCount,
        totalFindings: r.totalFindings,
        newFindingsCount: r.comparedFilesCount > 0 ? r.newFindingsSum : null,
        fixedFindingsCount: r.comparedFilesCount > 0 ? r.fixedFindingsSum : null,
        persistentFindingsCount: r.comparedFilesCount > 0 ? r.persistentFindingsSum : null,
        comparedFilesCount: r.comparedFilesCount,
        unavailableComparisonsCount: r.unavailableComparisonsCount,
        latestAnalyzedAt: r.latestAnalyzedAt,
        avgRiskScore:
          r.riskScoreCount > 0 ? Math.round(r.riskScoreSum / r.riskScoreCount) : null,
        avgAnalysisScore:
          r.analysisScores.length > 0
            ? Math.round(
                r.analysisScores.reduce((sum, val) => sum + val, 0) / r.analysisScores.length
              )
            : null,
        analysisCoveragePct:
          r.inspectableFilesCount > 0
            ? Math.round((r.analyzedFilesCount / r.inspectableFilesCount) * 100)
            : null,
        readinessDistribution: r.readinessDistribution,
      };
    })
    .sort((a, b) => {
      const riskA = a.avgRiskScore ?? -1;
      const riskB = b.avgRiskScore ?? -1;
      if (riskB !== riskA) return riskB - riskA;
      if (b.totalFindings !== a.totalFindings) return b.totalFindings - a.totalFindings;
      return a.repoFullName.localeCompare(b.repoFullName);
    });

  const frequentRules: OrganizationFrequentRuleItem[] = Array.from(ruleMap.values())
    .map((r) => ({
      ruleId: r.ruleId,
      title: r.title,
      category: r.category,
      highestSeverity: r.highestSeverity,
      severityCounts: r.severityCounts,
      totalOccurrences: r.totalOccurrences,
      affectedPrCount: r.prs.size,
      affectedRepoCount: r.repos.size,
      repositories: Array.from(r.repos).sort(),
      sampleFiles: Array.from(r.files).slice(0, 4),
    }))
    .sort((a, b) => {
      if (b.totalOccurrences !== a.totalOccurrences) return b.totalOccurrences - a.totalOccurrences;
      if (b.affectedPrCount !== a.affectedPrCount) return b.affectedPrCount - a.affectedPrCount;
      const sevDiff = SEVERITY_RANK[b.highestSeverity] - SEVERITY_RANK[a.highestSeverity];
      if (sevDiff !== 0) return sevDiff;
      return a.ruleId.localeCompare(b.ruleId);
    });

  const hotspotFiles: OrganizationHotspotFileItem[] = Array.from(fileMap.values())
    .map((f) => ({
      repoFullName: f.repoFullName,
      filePath: f.filePath,
      totalFindings: f.totalFindings,
      criticalCount: f.criticalCount,
      highCount: f.highCount,
      mediumCount: f.mediumCount,
      lowCount: f.lowCount,
      prCount: f.pullNumbers.size,
      pullNumbers: Array.from(f.pullNumbers).sort((a, b) => a - b),
      topRuleIds: Array.from(f.ruleCounts.entries())
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 3)
        .map(([ruleId]) => ruleId),
      latestPullNumber: f.latestPullNumber,
      latestAnalyzedAt: f.latestAnalyzedAt,
    }))
    .sort((a, b) => {
      const scoreA = a.criticalCount * 4 + a.highCount * 3 + a.totalFindings;
      const scoreB = b.criticalCount * 4 + b.highCount * 3 + b.totalFindings;
      if (scoreB !== scoreA) return scoreB - scoreA;
      if (b.prCount !== a.prCount) return b.prCount - a.prCount;
      return a.filePath.localeCompare(b.filePath);
    });

  unresolvedHighRiskFindings.sort((a, b) => {
    const sevDiff = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (sevDiff !== 0) return sevDiff;
    const riskDiff = (b.riskScore ?? -1) - (a.riskScore ?? -1);
    if (riskDiff !== 0) return riskDiff;
    return Date.parse(b.analyzedAt) - Date.parse(a.analyzedAt);
  });

  const differentialAvailability: 'available' | 'partial' | 'unavailable' =
    comparedFilesCount === 0
      ? 'unavailable'
      : unavailableComparisonsCount > 0 || missingDifferentialPrCount > 0
      ? 'partial'
      : 'available';

  return {
    generatedAt: input.nowIso ?? new Date().toISOString(),
    appliedFilters: {
      repoFullName: normalizedFilters.repoFullName,
      dateFrom: normalizedFilters.dateFrom,
      dateTo: normalizedFilters.dateTo,
    },
    availableRepositories,
    dateBounds,
    overview: {
      analyzedRepositoriesCount: repositories.length,
      reviewedPullRequestsCount: latestPerPr.length,
      rawReviewRunsCount: indexedFiltered.length,
      duplicateRunsCollapsed: Math.max(0, indexedFiltered.length - latestPerPr.length),
      findingsBySeverity: {
        ...severityTotals,
        total: totalFindings,
      },
      inDiffFindingsCount,
      contextPreexistingFindingsCount,
      patchUnavailableFindingsCount,
      verifiedCleanPrCount,
      unverifiedOrEmptyAnalysisPrCount,
      differential: {
        availability: differentialAvailability,
        comparedFilesCount,
        addedNotApplicableFilesCount,
        unavailableComparisonsCount,
        missingDifferentialPrCount,
        newFindingsCount: comparedFilesCount > 0 ? newFindingsSum : null,
        fixedFindingsCount: comparedFilesCount > 0 ? fixedFindingsSum : null,
        persistentFindingsCount: comparedFilesCount > 0 ? persistentFindingsSum : null,
        severityChangedCount: comparedFilesCount > 0 ? severityChangedSum : null,
        netFindingDelta: comparedFilesCount > 0 ? newFindingsSum - fixedFindingsSum : null,
      },
      readinessDistribution: {
        ...readinessDistribution,
        totalAssessed:
          readinessDistribution.readyForHumanReview +
          readinessDistribution.needsAttention +
          readinessDistribution.highRisk +
          readinessDistribution.insufficientEvidence,
        avgRiskScore: riskScoreCount > 0 ? Math.round(riskScoreSum / riskScoreCount) : null,
      },
      coverage: {
        changedFilesInspected,
        inspectableFilesCount,
        analyzedFilesCount,
        skippedNonDeletedCount,
        deletedFilesCount,
        errorFilesCount,
        analysisCoveragePct:
          inspectableFilesCount > 0
            ? Math.round((analyzedFilesCount / inspectableFilesCount) * 100)
            : null,
        avgAnalysisScore:
          allAnalysisScores.length > 0
            ? Math.round(
                allAnalysisScores.reduce((sum, val) => sum + val, 0) / allAnalysisScores.length
              )
            : null,
        prsWithFullCoverage,
        prsWithPartialOrMissingCoverage,
        prsWithTruncatedPagination,
      },
      standaloneContext: {
        totalPersistedPrReviewsInDb:
          typeof input.totalPersistedPrReviewsInDb === 'number'
            ? input.totalPersistedPrReviewsInDb
            : allReviews.length,
        standaloneGitHubScansCount: input.standaloneContext?.standaloneGitHubScansCount ?? 0,
        standaloneLocalScansCount: input.standaloneContext?.standaloneLocalScansCount ?? 0,
        standaloneGitHubRepositories:
          input.standaloneContext?.standaloneGitHubRepositories ?? [],
      },
    },
    trends,
    repositories,
    frequentRules,
    hotspotFiles,
    unresolvedHighRiskFindings,
  };
}
