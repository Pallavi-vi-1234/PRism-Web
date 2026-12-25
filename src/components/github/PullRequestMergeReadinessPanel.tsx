import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Info,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import {
  AiReviewExplanationState,
  AnalysisRun,
  MergeReadinessFindingRef,
  PullRequestAnalyzeResponse,
  PullRequestFileAnalysisResult,
} from '../../types';
import {
  assessPullRequestMergeReadiness,
  getMergeReadinessFactorImpactClasses,
  getMergeReadinessStatusMeta,
  getReadinessPriorityBadgeClasses,
  MERGE_READINESS_THRESHOLDS,
} from '../../utils/prMergeReadiness';
import {
  buildAiStateFromPullRequestOutcome,
  getGeminiErrorDisplayMeta,
} from '../../utils/pullRequestWorkflow';
import { SeverityIndicator } from '../SeverityIndicator';

interface PullRequestMergeReadinessPanelProps {
  analysisResult: PullRequestAnalyzeResponse;
  readinessAiLoading?: boolean;
  onGenerateReadinessRecommendations?: () => void;
  onOpenFileResults: (run: AnalysisRun, aiState?: AiReviewExplanationState) => void;
  onOpenInEditor?: (run: AnalysisRun, targetLine?: number, findingId?: string) => void;
}

function formatUtcTimestamp(iso: string | null | undefined): string {
  if (!iso) return 'Unknown date';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

export const PullRequestMergeReadinessPanel: React.FC<PullRequestMergeReadinessPanelProps> = ({
  analysisResult,
  readinessAiLoading = false,
  onGenerateReadinessRecommendations,
  onOpenFileResults,
  onOpenInEditor,
}) => {
  const [showScoringTable, setShowScoringTable] = useState(false);

  const assessment = useMemo(
    () =>
      analysisResult.mergeReadiness ??
      assessPullRequestMergeReadiness(analysisResult, {
        existingAiRecommendations: { status: 'not-requested' },
      }),
    [analysisResult]
  );

  const statusMeta = useMemo(
    () => getMergeReadinessStatusMeta(assessment.status),
    [assessment.status]
  );

  const fileMap = useMemo(() => {
    const map = new Map<string, PullRequestFileAnalysisResult>();
    for (const f of analysisResult.files) {
      map.set(f.filename, f);
    }
    return map;
  }, [analysisResult.files]);

  const navigateToFindingRef = (ref: MergeReadinessFindingRef) => {
    const fileResult = fileMap.get(ref.filename);
    const run = fileResult?.analysisRun;
    if (!run) return;
    const aiState = buildAiStateFromPullRequestOutcome(
      fileResult.aiExplanations,
      run.findings
    );
    if (onOpenInEditor) {
      onOpenInEditor(run, ref.line, ref.findingId);
    } else {
      onOpenFileResults(run, aiState);
    }
  };

  const navigateToAffectedFile = (filename: string) => {
    const fileResult = fileMap.get(filename);
    const run = fileResult?.analysisRun;
    if (!run) return;
    const aiState = buildAiStateFromPullRequestOutcome(
      fileResult.aiExplanations,
      run.findings
    );
    if (onOpenInEditor) {
      onOpenInEditor(run, 1);
    } else {
      onOpenFileResults(run, aiState);
    }
  };

  const aiOutcome = assessment.aiRecommendations ?? { status: 'not-requested' as const };
  const aiErrorMeta =
    aiOutcome.status === 'error'
      ? getGeminiErrorDisplayMeta(aiOutcome.code, aiOutcome.message, aiOutcome.model)
      : null;

  return (
    <section
      aria-label="Pull Request Merge Readiness & Risk Assessment"
      data-testid="pr-merge-readiness-panel"
      className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-4 sm:p-5 space-y-5"
    >
      {/* Header Row: Status Badge, Risk Score, Non-Approval Notice */}
      <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4 border-b border-[#1E293B] pb-4">
        <div className="space-y-2 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            {assessment.status === 'READY FOR HUMAN REVIEW' ? (
              <ShieldCheck className="h-4 w-4 text-emerald-400 shrink-0" aria-hidden="true" />
            ) : assessment.status === 'HIGH RISK' ? (
              <ShieldAlert className="h-4 w-4 text-rose-400 shrink-0" aria-hidden="true" />
            ) : assessment.status === 'INSUFFICIENT EVIDENCE' ? (
              <Info className="h-4 w-4 text-[#38BDF8] shrink-0" aria-hidden="true" />
            ) : (
              <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0" aria-hidden="true" />
            )}
            <h4 className="font-display text-sm sm:text-base font-semibold text-slate-100">
              Merge Readiness &amp; Risk Assessment
            </h4>
            <span className="px-2 py-0.5 rounded border border-[#1E293B] bg-[#0F172A] text-[10px] font-mono text-[#38BDF8]">
              DETERMINISTIC ENGINE
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <span
              data-testid="pr-readiness-status-badge"
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded border text-xs font-mono font-semibold tracking-wide ${statusMeta.badgeClasses}`}
            >
              {statusMeta.shortLabel}
            </span>
            <span className="text-[11px] font-mono text-slate-400">
              {assessment.repoFullName} · PR #{assessment.pullNumber} · head{' '}
              {assessment.headSha.slice(0, 7)}
            </span>
          </div>

          <p
            data-testid="pr-readiness-summary-explanation"
            className="text-xs text-slate-300 leading-relaxed max-w-3xl"
          >
            {assessment.summaryExplanation}
          </p>

          <p
            data-testid="pr-readiness-human-notice"
            className="text-[11px] font-mono text-slate-400 flex items-center gap-1.5"
          >
            <CheckCircle2 className="h-3.5 w-3.5 text-slate-500 shrink-0" aria-hidden="true" />
            <span>{assessment.humanReviewNotice}</span>
          </p>
        </div>

        {/* Deterministic Risk Score Gauge */}
        <div className="bg-[#0F172A] border border-[#1E293B] rounded-lg px-4 py-3 shrink-0 min-w-[210px] space-y-2">
          <div className="flex items-baseline justify-between gap-4">
            <span className="text-[11px] font-mono uppercase tracking-wider text-slate-400">
              Risk Score
            </span>
            <div
              data-testid="pr-readiness-risk-score"
              className={`font-display text-xl font-semibold tabular-nums ${statusMeta.accentTextClass}`}
            >
              {assessment.riskScore}
              <span className="text-xs font-mono text-slate-500">/100</span>
            </div>
          </div>
          <div className="h-2 w-full rounded bg-[#0B0F19] border border-[#1E293B] overflow-hidden">
            <div
              className={`h-full transition-all ${statusMeta.barColorClass}`}
              style={{ width: `${Math.max(2, assessment.riskScore)}%` }}
            />
          </div>
          <div className="flex items-center justify-between text-[10px] font-mono text-slate-500 tabular-nums">
            <span>0–{MERGE_READINESS_THRESHOLDS.NEEDS_ATTENTION_MIN_SCORE - 1} Low</span>
            <span>
              {MERGE_READINESS_THRESHOLDS.NEEDS_ATTENTION_MIN_SCORE}–
              {MERGE_READINESS_THRESHOLDS.HIGH_RISK_MIN_SCORE - 1} Attn
            </span>
            <span>{MERGE_READINESS_THRESHOLDS.HIGH_RISK_MIN_SCORE}+ High</span>
          </div>
        </div>
      </div>

      {/* Deterministic Metrics Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
        <div className="bg-[#0F172A] border border-[#1E293B] rounded-lg px-3 py-2.5">
          <div className="text-[10px] font-mono uppercase text-slate-400">Critical / High</div>
          <div
            data-testid="pr-readiness-metric-crit-high"
            className="mt-1 font-mono text-sm font-semibold text-slate-100 tabular-nums"
          >
            {assessment.metrics.criticalCount} / {assessment.metrics.highCount}
          </div>
        </div>
        <div className="bg-[#0F172A] border border-[#1E293B] rounded-lg px-3 py-2.5">
          <div className="text-[10px] font-mono uppercase text-slate-400">New vs Base</div>
          <div
            data-testid="pr-readiness-metric-new"
            className="mt-1 font-mono text-sm font-semibold text-rose-300 tabular-nums"
          >
            {assessment.metrics.newFindingsCount}
          </div>
        </div>
        <div className="bg-[#0F172A] border border-[#1E293B] rounded-lg px-3 py-2.5">
          <div className="text-[10px] font-mono uppercase text-slate-400">Persistent</div>
          <div
            data-testid="pr-readiness-metric-persistent"
            className="mt-1 font-mono text-sm font-semibold text-amber-300 tabular-nums"
          >
            {assessment.metrics.persistentFindingsCount}
          </div>
        </div>
        <div className="bg-[#0F172A] border border-[#1E293B] rounded-lg px-3 py-2.5">
          <div className="text-[10px] font-mono uppercase text-slate-400">AST Coverage</div>
          <div
            data-testid="pr-readiness-metric-coverage"
            className="mt-1 font-mono text-sm font-semibold text-[#38BDF8] tabular-nums"
          >
            {assessment.metrics.analysisCoveragePct}% ({assessment.metrics.analyzedFilesCount}/
            {assessment.metrics.inspectableFilesCount})
          </div>
        </div>
        <div className="bg-[#0F172A] border border-[#1E293B] rounded-lg px-3 py-2.5">
          <div className="text-[10px] font-mono uppercase text-slate-400">
            Unavail / Skip / Err
          </div>
          <div
            data-testid="pr-readiness-metric-gaps"
            className="mt-1 font-mono text-sm font-semibold text-slate-200 tabular-nums"
          >
            {assessment.metrics.unavailableBaseCount} / {assessment.metrics.skippedNonDeletedCount}{' '}
            / {assessment.metrics.errorFilesCount}
          </div>
        </div>
      </div>

      {/* Exact Factors Explaining Status & Evidence Links */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h5 className="text-xs font-mono uppercase tracking-wider text-slate-300">
            Factors Affecting Readiness ({assessment.factors.length})
          </h5>
          <button
            type="button"
            data-testid="pr-readiness-toggle-rules"
            onClick={() => setShowScoringTable((v) => !v)}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-[#1E293B] bg-[#0F172A] hover:bg-[#1E293B] text-[11px] font-mono text-slate-300 transition-colors"
          >
            <span>{showScoringTable ? 'Hide' : 'View'} Deterministic Scoring Rules</span>
            {showScoringTable ? (
              <ChevronUp className="h-3.5 w-3.5 text-[#38BDF8]" aria-hidden="true" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5 text-[#38BDF8]" aria-hidden="true" />
            )}
          </button>
        </div>

        <div data-testid="pr-readiness-factors-list" className="space-y-2">
          {assessment.factors.map((factor) => (
            <div
              key={factor.id}
              data-testid={`pr-readiness-factor-${factor.id}`}
              className="bg-[#0F172A] border border-[#1E293B] rounded-lg px-3.5 py-3 space-y-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <span
                    className={`px-1.5 py-0.5 rounded border text-[10px] font-mono uppercase ${getMergeReadinessFactorImpactClasses(
                      factor.impact
                    )}`}
                  >
                    {factor.impact}
                  </span>
                  <span className="text-xs font-semibold text-slate-100">{factor.title}</span>
                </div>
                <span className="font-mono text-[11px] text-slate-300 tabular-nums shrink-0">
                  {factor.points > 0 ? `+${factor.points} pts` : '0 pts'}
                </span>
              </div>

              <p className="text-xs text-slate-400 leading-relaxed">{factor.detail}</p>

              {factor.findingRefs && factor.findingRefs.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                  {factor.findingRefs.slice(0, 6).map((ref) => {
                    const hasRun = Boolean(fileMap.get(ref.filename)?.analysisRun);
                    return (
                      <button
                        key={`${factor.id}-${ref.findingId}`}
                        type="button"
                        disabled={!hasRun}
                        onClick={() => navigateToFindingRef(ref)}
                        className="inline-flex items-center gap-1.5 px-2 py-1 rounded border border-[#1E293B] bg-[#0B0F19] hover:border-[#38BDF8]/60 text-[11px] font-mono text-slate-200 transition-colors disabled:opacity-50"
                      >
                        <SeverityIndicator severity={ref.severity} />
                        <span>
                          {ref.ruleId} · {ref.filename}:{ref.line}
                        </span>
                        {hasRun && <ArrowUpRight className="h-3 w-3 text-[#38BDF8]" aria-hidden="true" />}
                      </button>
                    );
                  })}
                  {factor.findingRefs.length > 6 && (
                    <span className="text-[11px] font-mono text-slate-500">
                      +{factor.findingRefs.length - 6} more finding(s)
                    </span>
                  )}
                </div>
              )}

              {(!factor.findingRefs || factor.findingRefs.length === 0) &&
                factor.affectedFiles.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    {factor.affectedFiles.slice(0, 6).map((fname) => {
                      const hasRun = Boolean(fileMap.get(fname)?.analysisRun);
                      return hasRun ? (
                        <button
                          key={`${factor.id}-file-${fname}`}
                          type="button"
                          onClick={() => navigateToAffectedFile(fname)}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[#1E293B] bg-[#0B0F19] hover:border-[#38BDF8]/60 text-[11px] font-mono text-[#38BDF8]"
                        >
                          <span>{fname}</span>
                          <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                        </button>
                      ) : (
                        <span
                          key={`${factor.id}-file-${fname}`}
                          className="px-2 py-0.5 rounded border border-[#1E293B] bg-[#0B0F19] text-[11px] font-mono text-slate-400"
                        >
                          {fname}
                        </span>
                      );
                    })}
                  </div>
                )}
            </div>
          ))}
        </div>
      </div>

      {/* Transparent Deterministic Scoring Rules Table */}
      {showScoringTable && (
        <div
          data-testid="pr-readiness-scoring-rules-table"
          className="bg-[#0F172A] border border-[#1E293B] rounded-lg overflow-hidden"
        >
          <div className="px-3.5 py-2.5 border-b border-[#1E293B] flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-mono font-semibold text-slate-200">
              Deterministic Risk Scoring Rules (Capped at 100)
            </span>
            <span className="font-mono text-slate-400 tabular-nums">
              Raw: {assessment.rawRiskScore} pts → Final: {assessment.riskScore}/100
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-[#1E293B] text-[11px] font-mono text-slate-400 bg-[#0B0F19]/60">
                  <th className="py-2 px-3">Rule</th>
                  <th className="py-2 px-3 text-right">Weight</th>
                  <th className="py-2 px-3 text-right">Count</th>
                  <th className="py-2 px-3 text-right">Points</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1E293B]">
                {assessment.scoringRules.map((rule) => (
                  <tr
                    key={rule.ruleKey}
                    className={rule.units > 0 ? 'text-slate-200' : 'text-slate-500'}
                  >
                    <td className="py-2 px-3">
                      <div className="font-medium">{rule.label}</div>
                      <div className="text-[11px] text-slate-500">{rule.description}</div>
                    </td>
                    <td className="py-2 px-3 text-right font-mono tabular-nums">
                      +{rule.pointsPerUnit}
                    </td>
                    <td className="py-2 px-3 text-right font-mono tabular-nums">{rule.units}</td>
                    <td className="py-2 px-3 text-right font-mono font-semibold tabular-nums">
                      +{rule.totalPoints}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Clearly Separated Optional Gemini Readiness Recommendations */}
      <div
        data-testid="pr-readiness-ai-section"
        className="bg-[#0F172A] border border-[#1E293B] rounded-lg p-4 space-y-3"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 border-b border-[#1E293B] pb-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Bot className="h-4 w-4 text-[#6366F1]" aria-hidden="true" />
              <h5 className="text-xs sm:text-sm font-semibold text-slate-100">
                Optional AI Merge Readiness Recommendations
              </h5>
              <span className="px-2 py-0.5 rounded border border-[#6366F1]/40 bg-[#6366F1]/15 text-[10px] font-mono text-indigo-200">
                ADVISORY · GEMINI SERVER-SIDE
              </span>
            </div>
            <p className="text-[11px] text-slate-400">
              AI provides reviewer guidance only. It never calculates, approves, or overrides the deterministic readiness status or risk score.
            </p>
          </div>

          {onGenerateReadinessRecommendations && (
            <button
              type="button"
              data-testid="pr-readiness-ai-generate-btn"
              disabled={readinessAiLoading}
              onClick={onGenerateReadinessRecommendations}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#6366F1]/50 bg-[#6366F1]/15 hover:bg-[#6366F1]/25 text-xs font-medium text-indigo-100 transition-colors disabled:opacity-50 shrink-0"
            >
              {readinessAiLoading ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  <span>Generating AI Guidance...</span>
                </>
              ) : aiOutcome.status === 'success' || aiOutcome.status === 'error' ? (
                <>
                  <RefreshCw className="h-3.5 w-3.5 text-[#38BDF8]" aria-hidden="true" />
                  <span>{aiOutcome.status === 'error' ? 'Retry AI Recommendations' : 'Regenerate AI Recommendations'}</span>
                </>
              ) : (
                <>
                  <Sparkles className="h-3.5 w-3.5 text-[#38BDF8]" aria-hidden="true" />
                  <span>Generate AI Recommendations</span>
                </>
              )}
            </button>
          )}
        </div>

        {readinessAiLoading ? (
          <div
            data-testid="pr-readiness-ai-loading"
            className="flex items-center gap-2.5 text-xs font-mono text-[#38BDF8] py-2"
          >
            <Loader2 className="h-4 w-4 animate-spin shrink-0" aria-hidden="true" />
            <span>
              Requesting optional Gemini recommendations grounded in deterministic readiness facts...
            </span>
          </div>
        ) : aiOutcome.status === 'not-requested' ? (
          <div
            data-testid="pr-readiness-ai-idle"
            className="text-xs text-slate-400 leading-relaxed"
          >
            AI readiness recommendations were not requested yet. Deterministic status (
            <span className="font-mono text-slate-200">{assessment.status}</span>) and risk score (
           <span className="font-mono text-slate-200">{assessment.riskScore}/100</span>) are already complete and saved in persistent storage.
          </div>
        ) : aiOutcome.status === 'insufficient-evidence' ? (
          <div
            data-testid="pr-readiness-ai-insufficient"
            className="rounded-lg border border-[#38BDF8]/35 bg-[#38BDF8]/10 px-3 py-2.5 text-xs text-slate-200 flex items-start gap-2"
          >
            <Info className="h-4 w-4 text-[#38BDF8] shrink-0 mt-0.5" aria-hidden="true" />
            <span>{aiOutcome.message}</span>
          </div>
        ) : aiErrorMeta ? (
          <div
            role="alert"
            data-testid="pr-readiness-ai-error"
            className={`rounded-lg border px-3 py-2.5 text-xs flex items-start gap-2 ${
              aiErrorMeta.tone === 'amber'
                ? 'border-amber-500/35 bg-amber-500/10 text-amber-200'
                : 'border-rose-500/35 bg-rose-500/10 text-rose-200'
            }`}
          >
            <AlertTriangle
              className={`h-4 w-4 shrink-0 mt-0.5 ${
                aiErrorMeta.tone === 'amber' ? 'text-amber-400' : 'text-rose-400'
              }`}
              aria-hidden="true"
            />
            <div className="space-y-0.5 min-w-0">
              <div className="font-semibold">
                {aiErrorMeta.title}{' '}
                <span className="font-mono text-[11px] opacity-90">({aiErrorMeta.code})</span>
              </div>
              <p className="text-slate-200 leading-relaxed">{aiErrorMeta.detail}</p>
              {aiErrorMeta.hint && (
                <p className="text-[11px] text-slate-400 leading-relaxed">{aiErrorMeta.hint}</p>
              )}
            </div>
          </div>
        ) : aiOutcome.status === 'success' ? (
          <div data-testid="pr-readiness-ai-success" className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-slate-400">
              <span>Model: {aiOutcome.recommendations.model}</span>
              <span>Generated: {formatUtcTimestamp(aiOutcome.recommendations.generatedAt)}</span>
            </div>

            <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-3 space-y-1">
              <div className="text-[11px] font-mono uppercase tracking-wider text-[#38BDF8]">
                Reviewer Focus
              </div>
              <p className="text-xs text-slate-200 leading-relaxed">
                {aiOutcome.recommendations.reviewerFocus}
              </p>
            </div>

            {aiOutcome.recommendations.recommendedActions.length > 0 && (
              <div className="space-y-2">
                <div className="text-[11px] font-mono uppercase tracking-wider text-slate-400">
                  Prioritized Recommendations
                </div>
                {aiOutcome.recommendations.recommendedActions.map((act, idx) => (
                  <div
                    key={`${act.title}-${idx}`}
                    className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-3 space-y-1.5"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`px-1.5 py-0.5 rounded border text-[10px] font-mono uppercase ${getReadinessPriorityBadgeClasses(
                          act.priority
                        )}`}
                      >
                        {act.priority}
                      </span>
                      <span className="text-xs font-semibold text-slate-100">{act.title}</span>
                    </div>
                    <p className="text-xs text-slate-300 leading-relaxed">{act.rationale}</p>
                    {act.targetFiles.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        {act.targetFiles.map((f) => (
                          <span
                            key={f}
                            className="px-1.5 py-0.5 rounded bg-[#0F172A] border border-[#1E293B] text-[10px] font-mono text-slate-300"
                          >
                            {f}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {aiOutcome.recommendations.caveats.length > 0 && (
              <div className="space-y-1 text-[11px] text-slate-400">
                <div className="font-mono uppercase tracking-wider text-slate-500">Caveats</div>
                <ul className="list-disc pl-4 space-y-0.5">
                  {aiOutcome.recommendations.caveats.map((c, idx) => (
                    <li key={idx}>{c}</li>
                  ))}
                </ul>
              </div>
            )}

            <div className="text-[11px] font-mono text-slate-500">
              {aiOutcome.recommendations.note}
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
};
