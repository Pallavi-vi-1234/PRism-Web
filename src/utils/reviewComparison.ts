import {
  AnalysisRun,
  CodeFinding,
  ReviewComparisonFindingRef,
  ReviewComparisonPersistentFinding,
  ReviewComparisonResult,
  ReviewComparisonSeverityChange,
  SavedReviewSummary,
  SeverityCounts,
} from '../types';

export function computeSeverityCounts(findings: readonly CodeFinding[]): SeverityCounts {
  const counts: SeverityCounts = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
  };
  for (const finding of findings) {
    counts[finding.severity]++;
  }
  return counts;
}

export function normalizeFindingContext(lineContent: string): string {
  return lineContent.replace(/\s+/g, ' ').trim();
}

export interface KeyedFinding {
  matchKey: string;
  finding: CodeFinding;
}

/**
 * Assigns deterministic match keys based on (ruleId, normalized lineContent, occurrenceIndex)
 * rather than line numbers alone, so shifted lines still match accurately across revisions.
 */
export function buildDeterministicFindingKeys(
  findings: readonly CodeFinding[]
): KeyedFinding[] {
  const sorted = [...findings].sort((a, b) => {
    if (a.line !== b.line) return a.line - b.line;
    if (a.column !== b.column) return a.column - b.column;
    if (a.ruleId !== b.ruleId) return a.ruleId.localeCompare(b.ruleId);
    return a.id.localeCompare(b.id);
  });

  const occurrenceMap = new Map<string, number>();
  return sorted.map((finding) => {
    const context = normalizeFindingContext(finding.lineContent);
    const baseKey = `${finding.ruleId}::${context}`;
    const idx = occurrenceMap.get(baseKey) ?? 0;
    occurrenceMap.set(baseKey, idx + 1);
    return {
      matchKey: `${baseKey}::${idx}`,
      finding,
    };
  });
}

export function toSavedReviewSummary(
  run: AnalysisRun,
  createdAtIso?: string,
  aiExplanationCount = 0,
  aiModel?: string
): SavedReviewSummary {
  const severityCounts = computeSeverityCounts(run.findings);
  return {
    analysisId: run.id,
    title: run.title,
    fileName: run.fileName,
    language: run.language,
    source: run.source,
    engine: run.engine || run.source,
    timestamp: run.timestamp,
    createdAtIso: createdAtIso || new Date().toISOString(),
    linesAnalyzed: run.linesAnalyzed,
    durationMs: run.durationMs,
    analysisScore: run.qualityScore,
    status: run.status,
    severityCounts,
    findingsCount: run.findings.length,
    aiExplanationCount,
    ...(aiModel ? { aiModel } : {}),
    sourceType: run.sourceType || 'local',
    ...(run.repoFullName ? { repoFullName: run.repoFullName } : {}),
    ...(run.repoOwner ? { repoOwner: run.repoOwner } : {}),
    ...(run.repoName ? { repoName: run.repoName } : {}),
    ...(run.pullNumber !== undefined ? { pullNumber: run.pullNumber } : {}),
    ...(run.branch ? { branch: run.branch } : {}),
    ...(run.baseBranch ? { baseBranch: run.baseBranch } : {}),
    ...(run.headBranch ? { headBranch: run.headBranch } : {}),
    ...(run.commitSha ? { commitSha: run.commitSha } : {}),
    ...(run.baseSha ? { baseSha: run.baseSha } : {}),
    ...(run.headSha ? { headSha: run.headSha } : {}),
    ...(run.filePath ? { filePath: run.filePath } : {}),
    ...(run.sourceRevision ? { sourceRevision: run.sourceRevision } : {}),
    ...(run.prComparison ? { prComparison: run.prComparison } : {}),
  };
}

export function compareSavedReviews(
  baselineRun: AnalysisRun,
  targetRun: AnalysisRun,
  baselineMeta?: SavedReviewSummary,
  targetMeta?: SavedReviewSummary
): ReviewComparisonResult {
  const baselineSummary = baselineMeta ?? toSavedReviewSummary(baselineRun);
  const targetSummary = targetMeta ?? toSavedReviewSummary(targetRun);

  const baselineKeyed = buildDeterministicFindingKeys(baselineRun.findings);
  const targetKeyed = buildDeterministicFindingKeys(targetRun.findings);

  const baselineByKey = new Map<string, CodeFinding>();
  for (const item of baselineKeyed) {
    baselineByKey.set(item.matchKey, item.finding);
  }

  const matchedBaselineKeys = new Set<string>();
  const newFindings: ReviewComparisonFindingRef[] = [];
  const persistentFindings: ReviewComparisonPersistentFinding[] = [];
  const severityChanges: ReviewComparisonSeverityChange[] = [];

  for (const item of targetKeyed) {
    const matchedBaseline = baselineByKey.get(item.matchKey);
    if (!matchedBaseline) {
      newFindings.push({
        matchKey: item.matchKey,
        finding: item.finding,
      });
      continue;
    }

    matchedBaselineKeys.add(item.matchKey);
    const lineDelta = item.finding.line - matchedBaseline.line;

    if (matchedBaseline.severity !== item.finding.severity) {
      severityChanges.push({
        matchKey: item.matchKey,
        ruleId: item.finding.ruleId,
        title: item.finding.title,
        category: item.finding.category,
        previousSeverity: matchedBaseline.severity,
        currentSeverity: item.finding.severity,
        baselineFinding: matchedBaseline,
        targetFinding: item.finding,
        lineDelta,
      });
    } else {
      persistentFindings.push({
        matchKey: item.matchKey,
        ruleId: item.finding.ruleId,
        title: item.finding.title,
        severity: item.finding.severity,
        category: item.finding.category,
        baselineFinding: matchedBaseline,
        targetFinding: item.finding,
        lineDelta,
      });
    }
  }

  const resolvedFindings: ReviewComparisonFindingRef[] = [];
  for (const item of baselineKeyed) {
    if (!matchedBaselineKeys.has(item.matchKey)) {
      resolvedFindings.push({
        matchKey: item.matchKey,
        finding: item.finding,
      });
    }
  }

  return {
    baseline: baselineSummary,
    target: targetSummary,
    summary: {
      baselineTotal: baselineRun.findings.length,
      targetTotal: targetRun.findings.length,
      newCount: newFindings.length,
      resolvedCount: resolvedFindings.length,
      persistentCount: persistentFindings.length,
      severityChangedCount: severityChanges.length,
      qualityScoreDelta: targetRun.qualityScore - baselineRun.qualityScore,
    },
    newFindings,
    resolvedFindings,
    persistentFindings,
    severityChanges,
  };
}
