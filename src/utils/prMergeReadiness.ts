import {
  MergeReadinessFactor,
  MergeReadinessFindingRef,
  MergeReadinessMetricsSnapshot,
  MergeReadinessScoringRule,
  MergeReadinessStatus,
  PullRequestAnalyzeResponse,
  PullRequestFileAnalysisResult,
  PullRequestMergeReadinessAssessment,
  PullRequestReadinessAiOutcome,
  Severity,
} from '../types';

export const MERGE_READINESS_RULE_WEIGHTS = {
  CRITICAL_FINDING: 40,
  HIGH_FINDING: 20,
  MEDIUM_FINDING: 10,
  LOW_FINDING: 4,
  NEW_FINDING: 10,
  PERSISTENT_FINDING: 5,
  SEVERITY_WORSE_FINDING: 8,
  UNAVAILABLE_BASE_COMPARISON: 12,
  FAILED_FILE_ANALYSIS: 15,
  SKIPPED_NON_DELETED_FILE: 10,
  LOW_COVERAGE_UNDER_50: 10,
  PAGINATION_TRUNCATED: 10,
  ZERO_ANALYZED_FILES: 25,
} as const;

export const MERGE_READINESS_THRESHOLDS = {
  HIGH_RISK_MIN_SCORE: 60,
  NEEDS_ATTENTION_MIN_SCORE: 20,
  MIN_COVERAGE_PCT_SUFFICIENT: 50,
} as const;

export const MERGE_READINESS_HUMAN_REVIEW_NOTICE =
  'Deterministic AST readiness assessment only — PRism never marks a pull request APPROVED or MERGED. Human maintainer review is required.';

const SEVERITY_RANK: Record<Severity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

const SEVERITY_SORT_ORDER: Record<Severity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

function isDeletedSkippedFile(file: PullRequestFileAnalysisResult): boolean {
  return (
    file.analysisStatus === 'skipped' &&
    (file.isDeleted || file.skipOrErrorCode === 'DELETED_FILE')
  );
}

function buildDeterministicAssessmentId(prReviewId: string, headSha: string): string {
  const cleanReview = prReviewId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48) || 'pr-rev';
  const shortSha = headSha.replace(/[^0-9a-fA-F]/g, '').slice(0, 8) || '00000000';
  return `readiness-${cleanReview}-${shortSha}`;
}

export function assessPullRequestMergeReadiness(
  prAnalysis: PullRequestAnalyzeResponse,
  options?: {
    assessmentId?: string;
    assessedAt?: string;
    existingAiRecommendations?: PullRequestReadinessAiOutcome;
  }
): PullRequestMergeReadinessAssessment {
  let criticalCount = 0;
  let highCount = 0;
  let mediumCount = 0;
  let lowCount = 0;

  let newFindingsCount = 0;
  let persistentFindingsCount = 0;
  let resolvedFindingsCount = 0;
  let severityChangedCount = 0;
  let severityWorseCount = 0;

  let analyzedFilesCount = 0;
  let deletedFilesCount = 0;
  let skippedNonDeletedCount = 0;
  let errorFilesCount = 0;

  let comparedBaseCount = 0;
  let notApplicableBaseCount = 0;
  let unavailableBaseCount = 0;

  const criticalRefs: MergeReadinessFindingRef[] = [];
  const highRefs: MergeReadinessFindingRef[] = [];
  const mediumRefs: MergeReadinessFindingRef[] = [];
  const lowRefs: MergeReadinessFindingRef[] = [];
  const newRefs: MergeReadinessFindingRef[] = [];
  const persistentRefs: MergeReadinessFindingRef[] = [];
  const severityWorseRefs: MergeReadinessFindingRef[] = [];

  const unavailableBaseFiles: string[] = [];
  const failedFiles: Array<{ filename: string; code?: string; message?: string }> = [];
  const skippedNonDeletedFiles: Array<{ filename: string; code?: string; languageLabel: string }> =
    [];

  for (const file of prAnalysis.files) {
    if (file.analysisStatus === 'analyzed') {
      analyzedFilesCount += 1;

      const diffStatus = file.differential?.status;
      if (diffStatus === 'compared') {
        comparedBaseCount += 1;
      } else if (diffStatus === 'unavailable') {
        unavailableBaseCount += 1;
        unavailableBaseFiles.push(file.filename);
      } else if (diffStatus === 'not-applicable') {
        notApplicableBaseCount += 1;
      }

      const comparison = file.differential?.comparison;
      const newIdSet = new Set<string>();
      const persistentTargetMap = new Map<string, 'persistent' | 'severity-worse'>();

      if (comparison) {
        newFindingsCount += comparison.summary.newCount;
        persistentFindingsCount += comparison.summary.persistentCount;
        resolvedFindingsCount += comparison.summary.resolvedCount;
        severityChangedCount += comparison.summary.severityChangedCount;

        for (const item of comparison.newFindings) {
          newIdSet.add(item.finding.id);
        }
        for (const item of comparison.persistentFindings) {
          persistentTargetMap.set(item.targetFinding.id, 'persistent');
        }
        for (const item of comparison.severityChanges) {
          if (SEVERITY_RANK[item.currentSeverity] > SEVERITY_RANK[item.previousSeverity]) {
            severityWorseCount += 1;
            persistentTargetMap.set(item.targetFinding.id, 'severity-worse');
          }
        }
      }

      const findings = file.analysisRun?.findings ?? [];
      for (const finding of findings) {
        const ref: MergeReadinessFindingRef = {
          findingId: finding.id,
          filename: file.filename,
          ruleId: finding.ruleId,
          severity: finding.severity,
          line: finding.line,
          column: finding.column,
          diffScope: finding.diffScope,
          differentialStatus: newIdSet.has(finding.id)
            ? 'new'
            : persistentTargetMap.get(finding.id),
        };

        if (finding.severity === 'critical') {
          criticalCount += 1;
          criticalRefs.push(ref);
        } else if (finding.severity === 'high') {
          highCount += 1;
          highRefs.push(ref);
        } else if (finding.severity === 'medium') {
          mediumCount += 1;
          mediumRefs.push(ref);
        } else {
          lowCount += 1;
          lowRefs.push(ref);
        }

        if (newIdSet.has(finding.id)) {
          newRefs.push(ref);
        } else if (persistentTargetMap.has(finding.id)) {
          persistentRefs.push(ref);
          if (persistentTargetMap.get(finding.id) === 'severity-worse') {
            severityWorseRefs.push(ref);
          }
        }
      }
    } else if (file.analysisStatus === 'error') {
      errorFilesCount += 1;
      failedFiles.push({
        filename: file.filename,
        code: file.skipOrErrorCode,
        message: file.skipOrErrorMessage,
      });
    } else {
      if (isDeletedSkippedFile(file)) {
        deletedFilesCount += 1;
      } else {
        skippedNonDeletedCount += 1;
        skippedNonDeletedFiles.push({
          filename: file.filename,
          code: file.skipOrErrorCode,
          languageLabel: file.languageLabel,
        });
      }
    }
  }

  const totalFindings = criticalCount + highCount + mediumCount + lowCount;
  const changedFilesInspected = prAnalysis.files.length;
  const inspectableFilesCount = Math.max(0, changedFilesInspected - deletedFilesCount);
  const analysisCoveragePct =
    inspectableFilesCount > 0
      ? Math.round((analyzedFilesCount / inspectableFilesCount) * 100)
      : 0;
  const hasTruncatedPagination = Boolean(prAnalysis.pagination?.hasNextPage);
  const isLowCoverageUnder50 =
    analyzedFilesCount > 0 && analysisCoveragePct < MERGE_READINESS_THRESHOLDS.MIN_COVERAGE_PCT_SUFFICIENT;
  const isZeroAnalyzed = analyzedFilesCount === 0;

  const scoringRules: MergeReadinessScoringRule[] = [
    {
      ruleKey: 'CRITICAL_FINDING',
      label: 'Critical AST findings',
      description: 'Severe security or safety flaw verified by Python AST analysis.',
      pointsPerUnit: MERGE_READINESS_RULE_WEIGHTS.CRITICAL_FINDING,
      units: criticalCount,
      totalPoints: criticalCount * MERGE_READINESS_RULE_WEIGHTS.CRITICAL_FINDING,
    },
    {
      ruleKey: 'HIGH_FINDING',
      label: 'High-severity AST findings',
      description: 'High-impact security or reliability risk in analyzed head source.',
      pointsPerUnit: MERGE_READINESS_RULE_WEIGHTS.HIGH_FINDING,
      units: highCount,
      totalPoints: highCount * MERGE_READINESS_RULE_WEIGHTS.HIGH_FINDING,
    },
    {
      ruleKey: 'MEDIUM_FINDING',
      label: 'Medium-severity AST findings',
      description: 'Moderate bug or code-hygiene finding in analyzed head source.',
      pointsPerUnit: MERGE_READINESS_RULE_WEIGHTS.MEDIUM_FINDING,
      units: mediumCount,
      totalPoints: mediumCount * MERGE_READINESS_RULE_WEIGHTS.MEDIUM_FINDING,
    },
    {
      ruleKey: 'LOW_FINDING',
      label: 'Low-severity AST findings',
      description: 'Low-severity maintainability or style finding in analyzed head source.',
      pointsPerUnit: MERGE_READINESS_RULE_WEIGHTS.LOW_FINDING,
      units: lowCount,
      totalPoints: lowCount * MERGE_READINESS_RULE_WEIGHTS.LOW_FINDING,
    },
    {
      ruleKey: 'NEW_FINDING',
      label: 'Newly introduced findings vs base',
      description: 'Findings absent at base SHA and introduced at PR head SHA.',
      pointsPerUnit: MERGE_READINESS_RULE_WEIGHTS.NEW_FINDING,
      units: newFindingsCount,
      totalPoints: newFindingsCount * MERGE_READINESS_RULE_WEIGHTS.NEW_FINDING,
    },
    {
      ruleKey: 'PERSISTENT_FINDING',
      label: 'Persistent unresolved findings',
      description: 'Findings already present at base SHA that remain unresolved at head.',
      pointsPerUnit: MERGE_READINESS_RULE_WEIGHTS.PERSISTENT_FINDING,
      units: persistentFindingsCount,
      totalPoints: persistentFindingsCount * MERGE_READINESS_RULE_WEIGHTS.PERSISTENT_FINDING,
    },
    {
      ruleKey: 'SEVERITY_WORSE_FINDING',
      label: 'Severity escalations vs base',
      description: 'Persistent findings whose severity increased between base and head.',
      pointsPerUnit: MERGE_READINESS_RULE_WEIGHTS.SEVERITY_WORSE_FINDING,
      units: severityWorseCount,
      totalPoints: severityWorseCount * MERGE_READINESS_RULE_WEIGHTS.SEVERITY_WORSE_FINDING,
    },
    {
      ruleKey: 'UNAVAILABLE_BASE_COMPARISON',
      label: 'Unavailable base comparisons',
      description: 'Analyzed files whose base revision could not be compared for regressions.',
      pointsPerUnit: MERGE_READINESS_RULE_WEIGHTS.UNAVAILABLE_BASE_COMPARISON,
      units: unavailableBaseCount,
      totalPoints: unavailableBaseCount * MERGE_READINESS_RULE_WEIGHTS.UNAVAILABLE_BASE_COMPARISON,
    },
    {
      ruleKey: 'FAILED_FILE_ANALYSIS',
      label: 'Failed file analyses',
      description: 'Changed files that failed head source retrieval or Python AST parsing.',
      pointsPerUnit: MERGE_READINESS_RULE_WEIGHTS.FAILED_FILE_ANALYSIS,
      units: errorFilesCount,
      totalPoints: errorFilesCount * MERGE_READINESS_RULE_WEIGHTS.FAILED_FILE_ANALYSIS,
    },
    {
      ruleKey: 'SKIPPED_NON_DELETED_FILE',
      label: 'Skipped non-deleted files',
      description:
        'Non-deleted files skipped (unsupported language, binary, or per-PR analysis limit).',
      pointsPerUnit: MERGE_READINESS_RULE_WEIGHTS.SKIPPED_NON_DELETED_FILE,
      units: skippedNonDeletedCount,
      totalPoints: skippedNonDeletedCount * MERGE_READINESS_RULE_WEIGHTS.SKIPPED_NON_DELETED_FILE,
    },
    {
      ruleKey: 'LOW_COVERAGE_UNDER_50',
      label: 'Partial analysis coverage (<50%)',
      description: 'Fewer than half of non-deleted changed files received AST verification.',
      pointsPerUnit: MERGE_READINESS_RULE_WEIGHTS.LOW_COVERAGE_UNDER_50,
      units: isLowCoverageUnder50 ? 1 : 0,
      totalPoints: isLowCoverageUnder50 ? MERGE_READINESS_RULE_WEIGHTS.LOW_COVERAGE_UNDER_50 : 0,
    },
    {
      ruleKey: 'PAGINATION_TRUNCATED',
      label: 'Uninspected trailing PR file pages',
      description: 'Additional changed file pages exist beyond the currently analyzed page.',
      pointsPerUnit: MERGE_READINESS_RULE_WEIGHTS.PAGINATION_TRUNCATED,
      units: hasTruncatedPagination ? 1 : 0,
      totalPoints: hasTruncatedPagination ? MERGE_READINESS_RULE_WEIGHTS.PAGINATION_TRUNCATED : 0,
    },
    {
      ruleKey: 'ZERO_ANALYZED_FILES',
      label: 'Zero analyzed Python files',
      description: 'No changed Python files were AST-analyzed in this PR run.',
      pointsPerUnit: MERGE_READINESS_RULE_WEIGHTS.ZERO_ANALYZED_FILES,
      units: isZeroAnalyzed ? 1 : 0,
      totalPoints: isZeroAnalyzed ? MERGE_READINESS_RULE_WEIGHTS.ZERO_ANALYZED_FILES : 0,
    },
  ];

  const rawRiskScore = scoringRules.reduce((sum, rule) => sum + rule.totalPoints, 0);
  const riskScore = Math.min(100, Math.max(0, rawRiskScore));

  // Deterministic status precedence (immune to Gemini)
  const allBaseUnavailableWithNoFindings =
    analyzedFilesCount > 0 && unavailableBaseCount === analyzedFilesCount && totalFindings === 0;

  let status: MergeReadinessStatus;
  if (isZeroAnalyzed) {
    status = 'INSUFFICIENT EVIDENCE';
  } else if (
    criticalCount > 0 ||
    riskScore >= MERGE_READINESS_THRESHOLDS.HIGH_RISK_MIN_SCORE
  ) {
    status = 'HIGH RISK';
  } else if (
    errorFilesCount > 0 ||
    hasTruncatedPagination ||
    isLowCoverageUnder50 ||
    allBaseUnavailableWithNoFindings
  ) {
    status = 'INSUFFICIENT EVIDENCE';
  } else if (
    riskScore >= MERGE_READINESS_THRESHOLDS.NEEDS_ATTENTION_MIN_SCORE ||
    highCount > 0 ||
    mediumCount > 0 ||
    lowCount > 0 ||
    newFindingsCount > 0 ||
    persistentFindingsCount > 0 ||
    skippedNonDeletedCount > 0 ||
    unavailableBaseCount > 0
  ) {
    status = 'NEEDS ATTENTION';
  } else {
    status = 'READY FOR HUMAN REVIEW';
  }

  // Build exact contributing factors explaining why the status & score were assigned
  const factors: MergeReadinessFactor[] = [];

  const uniqueFilesFromRefs = (refs: readonly MergeReadinessFindingRef[]) =>
    Array.from(new Set(refs.map((r) => r.filename)));

  const sortRefs = (refs: readonly MergeReadinessFindingRef[]) =>
    [...refs].sort(
      (a, b) =>
        SEVERITY_SORT_ORDER[a.severity] - SEVERITY_SORT_ORDER[b.severity] ||
        a.filename.localeCompare(b.filename) ||
        a.line - b.line
    );

  if (criticalCount > 0) {
    factors.push({
      id: 'factor-critical-findings',
      category: 'severity',
      impact: 'blocking',
      points: criticalCount * MERGE_READINESS_RULE_WEIGHTS.CRITICAL_FINDING,
      title: `${criticalCount} critical AST finding${criticalCount === 1 ? '' : 's'} detected`,
      detail: `Critical findings immediately escalate readiness to HIGH RISK (${MERGE_READINESS_RULE_WEIGHTS.CRITICAL_FINDING} pts each).`,
      affectedFiles: uniqueFilesFromRefs(criticalRefs),
      findingRefs: sortRefs(criticalRefs),
    });
  }

  if (highCount > 0) {
    factors.push({
      id: 'factor-high-findings',
      category: 'severity',
      impact:
        status === 'HIGH RISK' && criticalCount === 0
          ? 'blocking'
          : 'warning',
      points: highCount * MERGE_READINESS_RULE_WEIGHTS.HIGH_FINDING,
      title: `${highCount} high-severity AST finding${highCount === 1 ? '' : 's'} detected`,
      detail: `High-severity issues require attention before merge (${MERGE_READINESS_RULE_WEIGHTS.HIGH_FINDING} pts each).`,
      affectedFiles: uniqueFilesFromRefs(highRefs),
      findingRefs: sortRefs(highRefs),
    });
  }

  if (mediumCount > 0) {
    factors.push({
      id: 'factor-medium-findings',
      category: 'severity',
      impact: 'warning',
      points: mediumCount * MERGE_READINESS_RULE_WEIGHTS.MEDIUM_FINDING,
      title: `${mediumCount} medium-severity AST finding${mediumCount === 1 ? '' : 's'} detected`,
      detail: `Medium-severity defects add ${MERGE_READINESS_RULE_WEIGHTS.MEDIUM_FINDING} risk points each.`,
      affectedFiles: uniqueFilesFromRefs(mediumRefs),
      findingRefs: sortRefs(mediumRefs),
    });
  }

  if (lowCount > 0) {
    factors.push({
      id: 'factor-low-findings',
      category: 'severity',
      impact: 'warning',
      points: lowCount * MERGE_READINESS_RULE_WEIGHTS.LOW_FINDING,
      title: `${lowCount} low-severity AST finding${lowCount === 1 ? '' : 's'} detected`,
      detail: `Low-severity maintainability findings add ${MERGE_READINESS_RULE_WEIGHTS.LOW_FINDING} risk points each.`,
      affectedFiles: uniqueFilesFromRefs(lowRefs),
      findingRefs: sortRefs(lowRefs),
    });
  }

  if (newFindingsCount > 0) {
    factors.push({
      id: 'factor-new-findings',
      category: 'differential',
      impact: criticalRefs.some((r) => r.differentialStatus === 'new') ? 'blocking' : 'warning',
      points: newFindingsCount * MERGE_READINESS_RULE_WEIGHTS.NEW_FINDING,
      title: `${newFindingsCount} newly introduced finding${newFindingsCount === 1 ? '' : 's'} vs base SHA`,
      detail: `Introduced between base ${prAnalysis.baseSha.slice(0, 7)} and head ${prAnalysis.headSha.slice(0, 7)} (+${MERGE_READINESS_RULE_WEIGHTS.NEW_FINDING} pts each).`,
      affectedFiles: uniqueFilesFromRefs(newRefs),
      findingRefs: sortRefs(newRefs),
    });
  }

  if (persistentFindingsCount > 0) {
    factors.push({
      id: 'factor-persistent-findings',
      category: 'differential',
      impact: 'warning',
      points: persistentFindingsCount * MERGE_READINESS_RULE_WEIGHTS.PERSISTENT_FINDING,
      title: `${persistentFindingsCount} persistent unresolved finding${persistentFindingsCount === 1 ? '' : 's'}`,
      detail: `Preexisting issues carried forward from base ${prAnalysis.baseSha.slice(0, 7)} without remediation (+${MERGE_READINESS_RULE_WEIGHTS.PERSISTENT_FINDING} pts each).`,
      affectedFiles: uniqueFilesFromRefs(persistentRefs),
      findingRefs: sortRefs(persistentRefs),
    });
  }

  if (severityWorseCount > 0) {
    factors.push({
      id: 'factor-severity-escalations',
      category: 'differential',
      impact: 'warning',
      points: severityWorseCount * MERGE_READINESS_RULE_WEIGHTS.SEVERITY_WORSE_FINDING,
      title: `${severityWorseCount} finding${severityWorseCount === 1 ? '' : 's'} escalated in severity`,
      detail: `Severity increased relative to the pinned base commit (+${MERGE_READINESS_RULE_WEIGHTS.SEVERITY_WORSE_FINDING} pts each).`,
      affectedFiles: uniqueFilesFromRefs(severityWorseRefs),
      findingRefs: sortRefs(severityWorseRefs),
    });
  }

  if (unavailableBaseCount > 0) {
    factors.push({
      id: 'factor-unavailable-base',
      category: 'base-comparison',
      impact: allBaseUnavailableWithNoFindings ? 'blocking' : 'warning',
      points: unavailableBaseCount * MERGE_READINESS_RULE_WEIGHTS.UNAVAILABLE_BASE_COMPARISON,
      title: `${unavailableBaseCount} analyzed file${unavailableBaseCount === 1 ? '' : 's'} unavailable for base comparison`,
      detail: `Base commit ${prAnalysis.baseSha.slice(0, 7)} source could not be retrieved or parsed for differential verification (+${MERGE_READINESS_RULE_WEIGHTS.UNAVAILABLE_BASE_COMPARISON} pts each).`,
      affectedFiles: unavailableBaseFiles,
    });
  }

  if (errorFilesCount > 0) {
    factors.push({
      id: 'factor-failed-files',
      category: 'file-coverage',
      impact: 'blocking',
      points: errorFilesCount * MERGE_READINESS_RULE_WEIGHTS.FAILED_FILE_ANALYSIS,
      title: `${errorFilesCount} file${errorFilesCount === 1 ? '' : 's'} failed head AST analysis`,
      detail: `Files with fetch errors or Python syntax failures leave head behavior unverified (${failedFiles
        .map((f) => `${f.filename}${f.code ? ` [${f.code}]` : ''}`)
        .join(', ')}).`,
      affectedFiles: failedFiles.map((f) => f.filename),
    });
  }

  if (skippedNonDeletedCount > 0) {
    factors.push({
      id: 'factor-skipped-files',
      category: 'file-coverage',
      impact: isLowCoverageUnder50 || isZeroAnalyzed ? 'blocking' : 'warning',
      points: skippedNonDeletedCount * MERGE_READINESS_RULE_WEIGHTS.SKIPPED_NON_DELETED_FILE,
      title: `${skippedNonDeletedCount} non-deleted file${skippedNonDeletedCount === 1 ? '' : 's'} skipped without AST coverage`,
      detail: `Skipped files are NOT verified clean (${skippedNonDeletedFiles
        .map((f) => `${f.filename} [${f.languageLabel}]`)
        .join(', ')}).`,
      affectedFiles: skippedNonDeletedFiles.map((f) => f.filename),
    });
  }

  if (isLowCoverageUnder50) {
    factors.push({
      id: 'factor-low-coverage',
      category: 'file-coverage',
      impact: 'blocking',
      points: MERGE_READINESS_RULE_WEIGHTS.LOW_COVERAGE_UNDER_50,
      title: `Partial AST coverage (${analysisCoveragePct}% of inspectable files)`,
      detail: `Only ${analyzedFilesCount} of ${inspectableFilesCount} non-deleted changed file(s) were analyzed, falling below the ${MERGE_READINESS_THRESHOLDS.MIN_COVERAGE_PCT_SUFFICIENT}% threshold for sufficient evidence.`,
      affectedFiles: skippedNonDeletedFiles.map((f) => f.filename),
    });
  }

  if (hasTruncatedPagination) {
    factors.push({
      id: 'factor-pagination-truncated',
      category: 'pagination',
      impact: 'blocking',
      points: MERGE_READINESS_RULE_WEIGHTS.PAGINATION_TRUNCATED,
      title: 'Additional unanalyzed PR file pages remain',
      detail: `Only page ${prAnalysis.pagination.page} of changed files was inspected; remaining files were not verified by AST analysis.`,
      affectedFiles: [],
    });
  }

  if (isZeroAnalyzed) {
    factors.push({
      id: 'factor-zero-analyzed',
      category: 'file-coverage',
      impact: 'blocking',
      points: MERGE_READINESS_RULE_WEIGHTS.ZERO_ANALYZED_FILES,
      title: 'No Python files were AST-analyzed',
      detail:
        changedFilesInspected === 0
          ? 'No changed files were present in this analysis scope.'
          : `All ${changedFilesInspected} inspected file(s) were skipped, deleted, or errored; deterministic AST safety cannot be established.`,
      affectedFiles: prAnalysis.files.map((f) => f.filename),
    });
  }

  if (resolvedFindingsCount > 0) {
    factors.push({
      id: 'factor-resolved-findings',
      category: 'differential',
      impact: 'informational',
      points: 0,
      title: `${resolvedFindingsCount} finding${resolvedFindingsCount === 1 ? '' : 's'} resolved vs base SHA`,
      detail: `Fixed between base ${prAnalysis.baseSha.slice(0, 7)} and head ${prAnalysis.headSha.slice(0, 7)} (0 risk points).`,
      affectedFiles: [],
    });
  }

  if (notApplicableBaseCount > 0 && unavailableBaseCount === 0) {
    factors.push({
      id: 'factor-added-clean-baseline',
      category: 'base-comparison',
      impact: 'informational',
      points: 0,
      title: `${notApplicableBaseCount} newly added file${notApplicableBaseCount === 1 ? '' : 's'} analyzed at head`,
      detail:
        'Base comparison is not applicable because these files did not exist at the base commit (head AST analysis completed).',
      affectedFiles: prAnalysis.files
        .filter((f) => f.analysisStatus === 'analyzed' && f.differential?.status === 'not-applicable')
        .map((f) => f.filename),
    });
  }

  if (status === 'READY FOR HUMAN REVIEW' && factors.every((f) => f.points === 0)) {
    factors.unshift({
      id: 'factor-clean-ast-verified',
      category: 'file-coverage',
      impact: 'informational',
      points: 0,
      title: `100% AST coverage across ${analyzedFilesCount} Python file${analyzedFilesCount === 1 ? '' : 's'} with 0 findings`,
      detail: `All inspectable files passed deterministic Python 3.11 AST verification at ${prAnalysis.headSha.slice(0, 7)} with 0 new, persistent, or high/critical findings.`,
      affectedFiles: prAnalysis.files
        .filter((f) => f.analysisStatus === 'analyzed')
        .map((f) => f.filename),
    });
  }

  const summaryExplanation = buildDeterministicStatusExplanation({
    status,
    riskScore,
    criticalCount,
    highCount,
    totalFindings,
    newFindingsCount,
    persistentFindingsCount,
    analyzedFilesCount,
    inspectableFilesCount,
    skippedNonDeletedCount,
    errorFilesCount,
    unavailableBaseCount,
    analysisCoveragePct,
    hasTruncatedPagination,
  });

  const metrics: MergeReadinessMetricsSnapshot = {
    criticalCount,
    highCount,
    mediumCount,
    lowCount,
    totalFindings,
    newFindingsCount,
    persistentFindingsCount,
    resolvedFindingsCount,
    severityChangedCount,
    changedFilesInspected,
    inspectableFilesCount,
    analyzedFilesCount,
    skippedNonDeletedCount,
    deletedFilesCount,
    errorFilesCount,
    comparedBaseCount,
    notApplicableBaseCount,
    unavailableBaseCount,
    analysisCoveragePct,
    hasTruncatedPagination,
  };

  return {
    assessmentId:
      options?.assessmentId ||
      buildDeterministicAssessmentId(prAnalysis.prReviewId, prAnalysis.headSha),
    prReviewId: prAnalysis.prReviewId,
    repoOwner: prAnalysis.owner,
    repoName: prAnalysis.repo,
    repoFullName: prAnalysis.repoFullName,
    pullNumber: prAnalysis.pullNumber,
    baseBranch: prAnalysis.baseBranch,
    headBranch: prAnalysis.headBranch,
    baseSha: prAnalysis.baseSha,
    headSha: prAnalysis.headSha,
    assessedAt: options?.assessedAt || prAnalysis.analyzedAt,
    status,
    riskScore,
    maxRiskScore: 100,
    rawRiskScore,
    summaryExplanation,
    humanReviewNotice: MERGE_READINESS_HUMAN_REVIEW_NOTICE,
    metrics,
    scoringRules,
    factors,
    ...(options?.existingAiRecommendations
      ? { aiRecommendations: options.existingAiRecommendations }
      : {}),
  };
}

function buildDeterministicStatusExplanation(args: {
  status: MergeReadinessStatus;
  riskScore: number;
  criticalCount: number;
  highCount: number;
  totalFindings: number;
  newFindingsCount: number;
  persistentFindingsCount: number;
  analyzedFilesCount: number;
  inspectableFilesCount: number;
  skippedNonDeletedCount: number;
  errorFilesCount: number;
  unavailableBaseCount: number;
  analysisCoveragePct: number;
  hasTruncatedPagination: boolean;
}): string {
  switch (args.status) {
    case 'HIGH RISK': {
      const reasons: string[] = [];
      if (args.criticalCount > 0) {
        reasons.push(
          `${args.criticalCount} critical AST finding${args.criticalCount === 1 ? '' : 's'}`
        );
      }
      if (args.highCount > 0) {
        reasons.push(`${args.highCount} high-severity finding${args.highCount === 1 ? '' : 's'}`);
      }
      if (args.newFindingsCount > 0) {
        reasons.push(`${args.newFindingsCount} newly introduced finding${args.newFindingsCount === 1 ? '' : 's'}`);
      }
      return `Risk score ${args.riskScore}/100 classifies this PR as HIGH RISK due to ${
        reasons.length > 0 ? reasons.join(', ') : `${args.totalFindings} accumulated AST/coverage risk factors`
      }. Remediate blocking findings before merging.`;
    }
    case 'INSUFFICIENT EVIDENCE': {
      const gaps: string[] = [];
      if (args.analyzedFilesCount === 0) {
        gaps.push('0 Python files received AST analysis');
      } else {
        gaps.push(
          `${args.analysisCoveragePct}% AST coverage (${args.analyzedFilesCount}/${args.inspectableFilesCount} inspectable files)`
        );
      }
      if (args.errorFilesCount > 0) {
        gaps.push(`${args.errorFilesCount} failed file analys${args.errorFilesCount === 1 ? 'is' : 'es'}`);
      }
      if (args.unavailableBaseCount > 0) {
        gaps.push(`${args.unavailableBaseCount} unavailable base comparison${args.unavailableBaseCount === 1 ? '' : 's'}`);
      }
      if (args.hasTruncatedPagination) {
        gaps.push('uninspected trailing PR file pages');
      }
      return `Insufficient AST evidence to establish merge readiness (${gaps.join('; ')}). Unanalyzed files or failed comparisons cannot be treated as clean.`;
    }
    case 'NEEDS ATTENTION': {
      const notes: string[] = [];
      if (args.totalFindings > 0) {
        notes.push(`${args.totalFindings} AST finding${args.totalFindings === 1 ? '' : 's'}`);
      }
      if (args.newFindingsCount > 0) {
        notes.push(`${args.newFindingsCount} new vs base`);
      }
      if (args.persistentFindingsCount > 0) {
        notes.push(`${args.persistentFindingsCount} persistent`);
      }
      if (args.unavailableBaseCount > 0) {
        notes.push(`${args.unavailableBaseCount} unavailable base comparison${args.unavailableBaseCount === 1 ? '' : 's'}`);
      }
      if (args.skippedNonDeletedCount > 0) {
        notes.push(`${args.skippedNonDeletedCount} skipped non-deleted file${args.skippedNonDeletedCount === 1 ? '' : 's'}`);
      }
      return `Risk score ${args.riskScore}/100 requires reviewer attention (${notes.join(', ')}). Inspect flagged locations and coverage notes before approving in GitHub.`;
    }
    case 'READY FOR HUMAN REVIEW':
      return `Risk score 0/100 across ${args.analyzedFilesCount} Python file${
        args.analyzedFilesCount === 1 ? '' : 's'
      } (100% inspectable coverage) with 0 AST findings, 0 failed files, and 0 unavailable base comparisons. Proceed with human code review.`;
  }
}

export interface MergeReadinessStatusMeta {
  status: MergeReadinessStatus;
  badgeClasses: string;
  barColorClass: string;
  accentTextClass: string;
  shortLabel: string;
}

export function getMergeReadinessStatusMeta(status: MergeReadinessStatus): MergeReadinessStatusMeta {
  switch (status) {
    case 'READY FOR HUMAN REVIEW':
      return {
        status,
        badgeClasses: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35',
        barColorClass: 'bg-emerald-500',
        accentTextClass: 'text-emerald-300',
        shortLabel: 'READY FOR HUMAN REVIEW',
      };
    case 'NEEDS ATTENTION':
      return {
        status,
        badgeClasses: 'bg-amber-500/15 text-amber-300 border-amber-500/35',
        barColorClass: 'bg-amber-500',
        accentTextClass: 'text-amber-300',
        shortLabel: 'NEEDS ATTENTION',
      };
    case 'HIGH RISK':
      return {
        status,
        badgeClasses: 'bg-rose-500/15 text-rose-300 border-rose-500/35',
        barColorClass: 'bg-rose-500',
        accentTextClass: 'text-rose-300',
        shortLabel: 'HIGH RISK',
      };
    case 'INSUFFICIENT EVIDENCE':
    default:
      return {
        status: 'INSUFFICIENT EVIDENCE',
        badgeClasses: 'bg-[#38BDF8]/15 text-[#38BDF8] border-[#38BDF8]/35',
        barColorClass: 'bg-[#38BDF8]',
        accentTextClass: 'text-[#38BDF8]',
        shortLabel: 'INSUFFICIENT EVIDENCE',
      };
  }
}

export function getMergeReadinessFactorImpactClasses(
  impact: MergeReadinessFactor['impact']
): string {
  switch (impact) {
    case 'blocking':
      return 'bg-rose-500/15 text-rose-300 border-rose-500/35';
    case 'warning':
      return 'bg-amber-500/15 text-amber-300 border-amber-500/35';
    case 'informational':
    default:
      return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35';
  }
}

export function getReadinessPriorityBadgeClasses(priority: 'p0' | 'p1' | 'p2'): string {
  switch (priority) {
    case 'p0':
      return 'bg-rose-500/15 text-rose-300 border-rose-500/35';
    case 'p1':
      return 'bg-amber-500/15 text-amber-300 border-amber-500/35';
    case 'p2':
    default:
      return 'bg-[#38BDF8]/15 text-[#38BDF8] border-[#38BDF8]/35';
  }
}
