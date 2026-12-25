import React, { useMemo } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  CheckCircle2,
  Code2,
  FileWarning,
  GitBranch,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import {
  AiReviewExplanationState,
  AnalysisRun,
  PullRequestAnalyzeResponse,
  Severity,
} from '../../types';
import {
  buildPrSummaryViewState,
  collectPullRequestCoverageNotices,
  collectPullRequestResolvedEntries,
  computePullRequestOverallSummary,
  getDifferentialToneClasses,
  getFindingDiffScopeMeta,
  groupPullRequestFindingsBySeverity,
  PullRequestSeverityFindingEntry,
} from '../../utils/pullRequestWorkflow';
import { SeverityIndicator, StatusLabel } from '../SeverityIndicator';

interface PullRequestReviewSummaryCardProps {
  analysisResult: PullRequestAnalyzeResponse;
  aiSummaryLoading?: boolean;
  onGenerateAiSummary?: () => void;
  onOpenFileResults: (run: AnalysisRun, aiState?: AiReviewExplanationState) => void;
  onOpenInEditor?: (run: AnalysisRun, targetLine?: number, findingId?: string) => void;
}

function formatUtcTimestamp(iso: string | null | undefined): string {
  if (!iso) return 'Unknown date';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

function getSeverityHeaderClasses(severity: Severity): string {
  switch (severity) {
    case 'critical':
      return 'border-rose-500/35 bg-rose-500/10 text-rose-200';
    case 'high':
      return 'border-amber-500/35 bg-amber-500/10 text-amber-200';
    case 'medium':
      return 'border-[#38BDF8]/35 bg-[#38BDF8]/10 text-[#38BDF8]';
    case 'low':
    default:
      return 'border-slate-600/50 bg-[#0F172A] text-slate-300';
  }
}

export const PullRequestReviewSummaryCard: React.FC<PullRequestReviewSummaryCardProps> = ({
  analysisResult,
  aiSummaryLoading = false,
  onGenerateAiSummary,
  onOpenFileResults,
  onOpenInEditor,
}) => {
  const overallSummary = useMemo(
    () => computePullRequestOverallSummary(analysisResult),
    [analysisResult]
  );

  const severityGroups = useMemo(
    () => groupPullRequestFindingsBySeverity(analysisResult),
    [analysisResult]
  );

  const resolvedEntries = useMemo(
    () => collectPullRequestResolvedEntries(analysisResult),
    [analysisResult]
  );

  const coverageNotices = useMemo(
    () => collectPullRequestCoverageNotices(analysisResult),
    [analysisResult]
  );

  const aiSummaryView = useMemo(
    () => buildPrSummaryViewState(analysisResult.aiReviewSummary, aiSummaryLoading),
    [analysisResult.aiReviewSummary, aiSummaryLoading]
  );

  const entryByFindingId = useMemo(() => {
    const map = new Map<string, PullRequestSeverityFindingEntry>();
    for (const group of severityGroups) {
      for (const entry of group.entries) {
        map.set(entry.finding.id, entry);
      }
    }
    return map;
  }, [severityGroups]);

  const navigateToFindingLocation = (entry: PullRequestSeverityFindingEntry) => {
    if (onOpenInEditor) {
      onOpenInEditor(entry.analysisRun, entry.finding.line, entry.finding.id);
    } else {
      onOpenFileResults(entry.analysisRun, entry.aiState);
    }
  };

  const nonEmptySeverityGroups = severityGroups.filter((g) => g.entries.length > 0);

  return (
    <div
      data-testid="pr-professional-review-summary"
      className="bg-[#0B0F19] border border-[#6366F1]/50 rounded-lg p-4 sm:p-5 space-y-5"
    >
      {/* Header: Repo, PR Number, Branches, Immutable SHAs & Overall Score */}
      <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4 border-b border-[#1E293B] pb-4">
        <div className="space-y-2 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-emerald-400 shrink-0" aria-hidden="true" />
            <h4 className="font-display text-sm sm:text-base font-semibold text-slate-100 break-words">
              {analysisResult.repoFullName} · PR #{analysisResult.pullNumber}: {analysisResult.title}
            </h4>
            <span className="px-2 py-0.5 rounded border border-[#1E293B] bg-[#0F172A] text-[10px] font-mono uppercase text-slate-300">
              {analysisResult.state}
            </span>
            <span className="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/35 text-[10px] font-mono text-emerald-300">
              READ-ONLY · PINNED SHAs
            </span>
            {analysisResult.persisted && (
              <span className="px-2 py-0.5 rounded bg-[#38BDF8]/15 border border-[#38BDF8]/35 text-[10px] font-mono text-[#38BDF8]">
                SAVED TO PERSISTENT HISTORY
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-mono text-slate-300">
            <span className="inline-flex items-center gap-1.5 text-[#38BDF8]">
              <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                {analysisResult.baseBranch} ← {analysisResult.headBranch}
              </span>
            </span>
            <span className="text-slate-500">·</span>
            <span className="text-slate-400">
              Analyzed: {formatUtcTimestamp(analysisResult.analyzedAt)}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1 text-[11px] font-mono">
            <div className="bg-[#0F172A] border border-[#1E293B] rounded px-2.5 py-1.5 break-all">
              <span className="text-slate-400">Base Commit SHA: </span>
              <span data-testid="pr-summary-base-sha" className="text-slate-200">
                {analysisResult.baseSha}
              </span>
            </div>
            <div className="bg-[#0F172A] border border-[#1E293B] rounded px-2.5 py-1.5 break-all">
              <span className="text-slate-400">Head Commit SHA: </span>
              <span data-testid="pr-summary-head-sha" className="text-[#38BDF8]">
                {analysisResult.headSha}
              </span>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap lg:flex-col items-start lg:items-end gap-2 shrink-0">
          <div className="flex flex-wrap items-center gap-2">
            {overallSummary.gateDecision && <StatusLabel status={overallSummary.gateDecision} />}
            <span
              data-testid="pr-overall-score"
              className="px-3 py-1.5 rounded-lg bg-[#0F172A] border border-[#1E293B] font-mono text-xs font-semibold text-[#38BDF8] tabular-nums"
            >
              {overallSummary.overallScore !== null
                ? `Overall Score: ${overallSummary.overallScore}/100`
                : 'Score: N/A (0 Python files analyzed)'}
            </span>
          </div>
          <span className="text-[11px] font-mono text-slate-400">
            Review ID: {analysisResult.prReviewId}
          </span>
        </div>
      </div>

      {/* Zero Analyzed Python Files Explicit Disclosure */}
      {analysisResult.summary.analyzedFilesCount === 0 && (
        <div
          data-testid="pr-no-analyzed-files-banner"
          className="rounded-lg border border-amber-500/45 bg-amber-500/10 px-4 py-3 text-xs text-amber-200 flex items-start gap-2.5"
        >
          <FileWarning className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
          <div className="space-y-1">
            <div className="font-semibold">
              No Supported Python Files Were Analyzed — Code Is Not Verified Clean
            </div>
            <p className="text-slate-300 leading-relaxed">
              {analysisResult.summary.changedFilesInspected === 0
                ? 'This pull request analysis inspected 0 changed files.'
                : `${analysisResult.summary.skippedFilesCount} skipped and ${analysisResult.summary.errorFilesCount} errored changed file(s) could not be analyzed by the Python 3.11 AST engine. Unanalyzed files must not be treated as safe or clean.`}
            </p>
          </div>
        </div>
      )}

      {/* Non-fatal Per-File Gemini Warnings */}
      {overallSummary.aiErrorFilesCount > 0 && overallSummary.firstAiError && (
        <div
          data-testid="pr-ai-nonfatal-warning"
          className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200 flex items-start gap-2.5"
        >
          <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
          <div className="space-y-1">
            <div>
              <span className="font-semibold">
                Per-file Gemini explanations unavailable for {overallSummary.aiErrorFilesCount} file(s):{' '}
              </span>
              <span className="font-mono">
                {overallSummary.firstAiError.code}: {overallSummary.firstAiError.message}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-amber-100">
              {overallSummary.aiTimeoutFilesCount > 0 && (
                <span className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/40">
                  Timeout / Canceled: {overallSummary.aiTimeoutFilesCount}
                </span>
              )}
              {overallSummary.aiQuotaFilesCount > 0 && (
                <span className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/40">
                  Quota / Rate Limit: {overallSummary.aiQuotaFilesCount}
                </span>
              )}
              {overallSummary.aiAuthErrorFilesCount > 0 && (
                <span className="px-1.5 py-0.5 rounded bg-rose-500/20 border border-rose-500/40 text-rose-200">
                  Auth / Config: {overallSummary.aiAuthErrorFilesCount}
                </span>
              )}
              {overallSummary.aiProviderErrorFilesCount > 0 && (
                <span className="px-1.5 py-0.5 rounded bg-rose-500/20 border border-rose-500/40 text-rose-200">
                  Provider Error: {overallSummary.aiProviderErrorFilesCount}
                </span>
              )}
            </div>
            <span className="block text-slate-300">
              Deterministic Python AST findings, differential comparison results, and persistent review history remain complete.
            </span>
          </div>
        </div>
      )}

      {/* Deterministic Metrics Grids: Differential Counts, Severity Counts, Diff Classification */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3 text-xs">
        <div className="bg-[#0F172A] border border-[#1E293B] rounded-lg p-3.5 space-y-2">
          <div className="text-[11px] font-mono text-slate-400">
            DIFFERENTIAL VS BASE ({analysisResult.baseSha.slice(0, 7)})
          </div>
          <div className="grid grid-cols-4 gap-2 font-mono tabular-nums text-center">
            <div className="bg-[#0B0F19] border border-[#1E293B] rounded py-1.5">
              <div className="text-[10px] text-slate-500">NEW</div>
              <div data-testid="pr-diff-new" className="text-sm font-bold text-rose-300">
                {analysisResult.summary.differentialSummary.newFindingsCount}
              </div>
            </div>
            <div className="bg-[#0B0F19] border border-[#1E293B] rounded py-1.5">
              <div className="text-[10px] text-slate-500">FIXED</div>
              <div data-testid="pr-diff-resolved" className="text-sm font-bold text-emerald-300">
                {analysisResult.summary.differentialSummary.resolvedFindingsCount}
              </div>
            </div>
            <div className="bg-[#0B0F19] border border-[#1E293B] rounded py-1.5">
              <div className="text-[10px] text-slate-500">PERSIST</div>
              <div data-testid="pr-diff-persistent" className="text-sm font-bold text-[#38BDF8]">
                {analysisResult.summary.differentialSummary.persistentFindingsCount}
              </div>
            </div>
            <div className="bg-[#0B0F19] border border-[#1E293B] rounded py-1.5">
              <div className="text-[10px] text-slate-500">SEV Δ</div>
              <div data-testid="pr-diff-sev-changed" className="text-sm font-bold text-amber-300">
                {analysisResult.summary.differentialSummary.severityChangedCount}
              </div>
            </div>
          </div>
        </div>

        <div className="bg-[#0F172A] border border-[#1E293B] rounded-lg p-3.5 space-y-2">
          <div className="text-[11px] font-mono text-slate-400">DETERMINISTIC SEVERITY</div>
          <div className="grid grid-cols-4 gap-2 font-mono tabular-nums text-center">
            <div className="bg-[#0B0F19] border border-[#1E293B] rounded py-1.5">
              <div className="text-[10px] text-slate-500">CRIT</div>
              <div data-testid="pr-sev-critical" className="text-sm font-bold text-rose-400">
                {overallSummary.severityCounts.critical}
              </div>
            </div>
            <div className="bg-[#0B0F19] border border-[#1E293B] rounded py-1.5">
              <div className="text-[10px] text-slate-500">HIGH</div>
              <div data-testid="pr-sev-high" className="text-sm font-bold text-amber-400">
                {overallSummary.severityCounts.high}
              </div>
            </div>
            <div className="bg-[#0B0F19] border border-[#1E293B] rounded py-1.5">
              <div className="text-[10px] text-slate-500">MED</div>
              <div data-testid="pr-sev-medium" className="text-sm font-bold text-[#38BDF8]">
                {overallSummary.severityCounts.medium}
              </div>
            </div>
            <div className="bg-[#0B0F19] border border-[#1E293B] rounded py-1.5">
              <div className="text-[10px] text-slate-500">LOW</div>
              <div data-testid="pr-sev-low" className="text-sm font-bold text-slate-300">
                {overallSummary.severityCounts.low}
              </div>
            </div>
          </div>
        </div>

        <div className="bg-[#0F172A] border border-[#1E293B] rounded-lg p-3.5 space-y-2">
          <div className="text-[11px] font-mono text-slate-400">DIFF CLASSIFICATION</div>
          <div className="grid grid-cols-3 gap-2 font-mono tabular-nums text-center">
            <div className="bg-[#0B0F19] border border-[#1E293B] rounded py-1.5">
              <div className="text-[10px] text-slate-500">IN-DIFF</div>
              <div data-testid="pr-count-indiff" className="text-sm font-bold text-rose-300">
                {analysisResult.summary.inDiffFindingsCount}
              </div>
            </div>
            <div className="bg-[#0B0F19] border border-[#1E293B] rounded py-1.5">
              <div className="text-[10px] text-slate-500">CONTEXT</div>
              <div data-testid="pr-count-context" className="text-sm font-bold text-slate-300">
                {analysisResult.summary.contextPreexistingFindingsCount}
              </div>
            </div>
            <div className="bg-[#0B0F19] border border-[#1E293B] rounded py-1.5">
              <div className="text-[10px] text-slate-500">NO PATCH</div>
              <div
                data-testid="pr-count-patch-unavail"
                className="text-sm font-bold text-amber-300"
              >
                {analysisResult.summary.patchUnavailableFindingsCount}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Advisory Gemini AI PR Review Summary (Clearly Distinct From Deterministic AST) */}
      <section
        aria-label="Advisory AI Pull Request Review Summary"
        data-testid="pr-ai-review-summary-card"
        className="bg-[#0F172A] border border-[#6366F1]/40 rounded-lg p-4 space-y-3"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 border-b border-[#1E293B] pb-3">
          <div className="flex flex-wrap items-center gap-2">
            <Bot className="h-4 w-4 text-[#6366F1] shrink-0" aria-hidden="true" />
            <h5 className="font-display text-xs sm:text-sm font-semibold text-slate-100">
              AI Executive PR Review Summary
            </h5>
            <span className="px-2 py-0.5 rounded bg-[#6366F1]/20 border border-[#6366F1]/45 text-[10px] font-mono text-indigo-200">
              ADVISORY · GEMINI SERVER-SIDE
            </span>
          </div>

          {onGenerateAiSummary && aiSummaryView.status !== 'loading' && (
            <button
              type="button"
              data-testid={
                aiSummaryView.status === 'idle'
                  ? 'pr-generate-ai-summary-btn'
                  : aiSummaryView.status === 'error'
                  ? 'pr-retry-ai-summary-btn'
                  : 'pr-regenerate-ai-summary-btn'
              }
              disabled={analysisResult.summary.analyzedFilesCount === 0}
              onClick={onGenerateAiSummary}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#6366F1]/60 bg-[#6366F1]/15 hover:bg-[#6366F1]/25 text-indigo-100 text-xs font-medium transition-colors disabled:opacity-45 disabled:cursor-not-allowed shrink-0 self-start sm:self-auto"
            >
              {aiSummaryView.status === 'error' ? (
                <RefreshCw className="h-3.5 w-3.5 text-[#38BDF8]" aria-hidden="true" />
              ) : (
                <Sparkles className="h-3.5 w-3.5 text-[#38BDF8]" aria-hidden="true" />
              )}
              <span>
                {aiSummaryView.status === 'idle'
                  ? 'Generate AI Summary'
                  : aiSummaryView.status === 'error'
                  ? 'Retry AI Summary'
                  : 'Refresh AI Summary'}
              </span>
            </button>
          )}
        </div>

        {aiSummaryView.status === 'loading' ? (
          <div
            data-testid="pr-ai-summary-loading"
            className="flex items-center gap-2.5 text-xs font-mono text-[#38BDF8] bg-[#0B0F19] border border-[#38BDF8]/30 rounded px-3.5 py-3"
          >
            <Loader2 className="h-4 w-4 animate-spin shrink-0" aria-hidden="true" />
            <span>
              Generating server-side Gemini PR review summary from verified AST evidence...
            </span>
          </div>
        ) : aiSummaryView.status === 'idle' ? (
          <div data-testid="pr-ai-summary-idle" className="text-xs text-slate-400 leading-relaxed">
            AI summary was not requested yet for this PR review. Deterministic Python AST findings,
            severity counts, and differential comparisons above are already complete. Click{' '}
            <strong className="text-slate-200">Generate AI Summary</strong> to produce a concise,
            evidence-grounded Gemini overview, risk notes, and remediation plan.
          </div>
        ) : aiSummaryView.status === 'insufficient-evidence' ? (
          <div
            data-testid="pr-ai-summary-insufficient-evidence"
            className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200 flex items-start gap-2.5"
          >
            <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="space-y-1">
              <div className="font-semibold">AI Summary Unavailable · Insufficient Evidence</div>
              <p className="text-slate-200 leading-relaxed">{aiSummaryView.message}</p>
            </div>
          </div>
        ) : aiSummaryView.status === 'error' ? (
          <div
            role="alert"
            data-testid="pr-ai-summary-error"
            className={`rounded-lg border px-3.5 py-2.5 text-xs flex items-start gap-2.5 ${
              aiSummaryView.errorMeta.tone === 'amber'
                ? 'border-amber-500/40 bg-amber-500/10 text-amber-200'
                : 'border-rose-500/40 bg-rose-500/10 text-rose-200'
            }`}
          >
            <AlertTriangle
              className={`h-4 w-4 shrink-0 mt-0.5 ${
                aiSummaryView.errorMeta.tone === 'amber' ? 'text-amber-400' : 'text-rose-400'
              }`}
              aria-hidden="true"
            />
            <div className="space-y-1 min-w-0">
              <div className="font-semibold">
                {aiSummaryView.errorMeta.title}{' '}
                <span className="font-mono text-[11px] opacity-90">
                  ({aiSummaryView.errorMeta.code})
                </span>
              </div>
              <div className="font-mono text-[11px] break-words opacity-95">
                {aiSummaryView.errorMeta.detail}
              </div>
              <div className="text-[11px] text-slate-300">{aiSummaryView.errorMeta.hint}</div>
            </div>
          </div>
        ) : (
          <div data-testid="pr-ai-summary-content" className="space-y-4 text-xs">
            <div className="space-y-1.5">
              <p className="text-slate-200 leading-relaxed">{aiSummaryView.summary.overview}</p>
              <p
                data-testid="pr-ai-summary-evidence-note"
                className="text-[11px] font-mono text-slate-400 bg-[#0B0F19] border border-[#1E293B] rounded px-3 py-2"
              >
                Evidence Scope: {aiSummaryView.summary.evidenceScopeNote}
              </p>
            </div>

            {aiSummaryView.summary.keyFindings.length > 0 && (
              <div className="space-y-2">
                <div className="text-[11px] font-mono text-slate-400">
                  HIGHLIGHTED AST FINDINGS (EVIDENCE-LINKED)
                </div>
                <div className="space-y-2">
                  {aiSummaryView.summary.keyFindings.map((kf) => {
                    const matchedEntry = entryByFindingId.get(kf.findingId);
                    return (
                      <div
                        key={kf.findingId}
                        className="bg-[#0B0F19] border border-[#1E293B] rounded p-3 space-y-1.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <SeverityIndicator severity={kf.severity} />
                            <span className="font-mono text-[#38BDF8]">{kf.ruleId}</span>
                            {matchedEntry ? (
                              <button
                                type="button"
                                onClick={() => navigateToFindingLocation(matchedEntry)}
                                className="inline-flex items-center gap-1 font-mono text-[11px] text-[#38BDF8] hover:underline"
                              >
                                <span>
                                  {kf.filePath}:{kf.line}
                                </span>
                                <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                              </button>
                            ) : (
                              <span className="font-mono text-[11px] text-slate-400">
                                {kf.filePath}:{kf.line}
                              </span>
                            )}
                          </div>
                        </div>
                        <p className="text-slate-300 leading-relaxed">{kf.summary}</p>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
              {aiSummaryView.summary.potentialRisks.length > 0 && (
                <div className="bg-[#0B0F19] border border-[#1E293B] rounded p-3 space-y-1.5">
                  <div className="text-[11px] font-mono text-amber-300">POTENTIAL RISKS</div>
                  <ul className="space-y-1.5 list-disc list-inside text-slate-300 leading-relaxed">
                    {aiSummaryView.summary.potentialRisks.map((risk, idx) => (
                      <li key={`${idx}-${risk.slice(0, 20)}`}>{risk}</li>
                    ))}
                  </ul>
                </div>
              )}

              {aiSummaryView.summary.recommendedFixes.length > 0 && (
                <div className="bg-[#0B0F19] border border-[#1E293B] rounded p-3 space-y-2">
                  <div className="text-[11px] font-mono text-emerald-300">RECOMMENDED FIXES</div>
                  <div className="space-y-2">
                    {aiSummaryView.summary.recommendedFixes.map((rec, idx) => (
                      <div key={`${idx}-${rec.title}`} className="space-y-0.5">
                        <div className="font-semibold text-slate-100">{rec.title}</div>
                        <p className="text-slate-300 leading-relaxed">{rec.action}</p>
                        {rec.targetFiles.length > 0 && (
                          <div className="font-mono text-[11px] text-[#38BDF8]">
                            Targets: {rec.targetFiles.join(', ')}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="text-[11px] font-mono text-slate-500">
              Generated by {aiSummaryView.summary.model} at{' '}
              {formatUtcTimestamp(aiSummaryView.summary.generatedAt)} · Advisory guidance only;
              never overrides deterministic AST findings.
            </div>
          </div>
        )}
      </section>

      {/* Coverage Gaps: Unsupported / Skipped / Errored Files & Unavailable Base Comparisons */}
      {coverageNotices.hasCoverageGaps && (
        <section
          aria-label="Coverage Gaps and Skipped Files"
          data-testid="pr-coverage-gaps-panel"
          className="bg-[#0F172A] border border-amber-500/40 rounded-lg p-4 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-amber-200">
              <FileWarning className="h-4 w-4 text-amber-400 shrink-0" aria-hidden="true" />
              <span>
                Coverage Gaps: Skipped Files &amp; Unavailable Base Comparisons (Not Verified Clean)
              </span>
            </div>
            <span className="px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/35 text-[10px] font-mono text-amber-200">
              {coverageNotices.unanalyzedFiles.length} UNANALYZED ·{' '}
              {coverageNotices.uncomparedFiles.length} BASE-UNCOMPARED
            </span>
          </div>

          <div className="space-y-2 text-xs">
            {coverageNotices.unanalyzedFiles.map((item) => (
              <div
                key={`unanalyzed-${item.filename}`}
                data-testid={`pr-coverage-skipped-${item.filename}`}
                className="bg-[#0B0F19] border border-[#1E293B] rounded px-3 py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
              >
                <div className="space-y-0.5 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-semibold text-slate-100 break-all">
                      {item.filename}
                    </span>
                    <span
                      className={`px-1.5 py-0.5 rounded border text-[10px] font-mono uppercase ${
                        item.analysisStatus === 'error'
                          ? 'bg-rose-500/15 text-rose-200 border-rose-500/35'
                          : 'bg-amber-500/15 text-amber-200 border-amber-500/35'
                      }`}
                    >
                      {item.analysisStatus === 'error'
                        ? 'ERROR · NOT VERIFIED CLEAN'
                        : 'SKIPPED · NOT VERIFIED CLEAN'}
                    </span>
                    <span className="text-[11px] font-mono text-slate-400">
                      {item.languageLabel} · {item.fileStatus}
                    </span>
                  </div>
                  <p className="text-slate-300 font-mono text-[11px]">{item.message}</p>
                </div>
                <span className="font-mono text-[10px] text-amber-300 shrink-0">{item.code}</span>
              </div>
            ))}

            {coverageNotices.uncomparedFiles.map((item) => (
              <div
                key={`uncompared-${item.filename}`}
                data-testid={`pr-coverage-uncompared-${item.filename}`}
                className="bg-[#0B0F19] border border-[#1E293B] rounded px-3 py-2 space-y-0.5"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono font-semibold text-slate-100 break-all">
                    {item.filename}
                  </span>
                  <span className="px-1.5 py-0.5 rounded border border-amber-500/35 bg-amber-500/15 text-[10px] font-mono uppercase text-amber-200">
                    BASE COMPARISON {item.status.toUpperCase()} ({item.reason})
                  </span>
                </div>
                <p className="text-slate-300 font-mono text-[11px]">{item.message}</p>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Deterministic AST Findings Grouped By Severity */}
      <section
        aria-label="Deterministic AST Findings Grouped by Severity"
        data-testid="pr-findings-by-severity"
        className="space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1E293B] pb-2">
          <div className="flex flex-wrap items-center gap-2">
            <h5 className="font-display text-xs sm:text-sm font-semibold text-slate-100">
              Deterministic AST Findings by Severity
            </h5>
            <span className="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/35 text-[10px] font-mono text-emerald-300">
              DETERMINISTIC PYTHON 3.11 AST
            </span>
          </div>
          <span className="text-xs font-mono text-slate-400 tabular-nums">
            {overallSummary.totalFindings} finding
            {overallSummary.totalFindings === 1 ? '' : 's'} across{' '}
            {analysisResult.summary.analyzedFilesCount} analyzed file(s)
          </span>
        </div>

        {analysisResult.summary.analyzedFilesCount === 0 ? (
          <div
            data-testid="pr-findings-empty-no-files"
            className="bg-[#0F172A] border border-[#1E293B] rounded-lg px-4 py-3 text-xs text-slate-300"
          >
            No findings available because 0 supported Python files were analyzed. Review skipped/error
            files above before merging.
          </div>
        ) : overallSummary.totalFindings === 0 ? (
          <div
            data-testid="pr-findings-empty-clean"
            className="bg-emerald-500/10 border border-emerald-500/35 rounded-lg px-4 py-3 text-xs text-emerald-200"
          >
            Zero deterministic Python AST findings triggered across{' '}
            {analysisResult.summary.analyzedFilesCount} analyzed Python file(s) at pinned head{' '}
            <code className="font-mono">{analysisResult.headSha.slice(0, 7)}</code>.
          </div>
        ) : (
          <div className="space-y-4">
            {nonEmptySeverityGroups.map((group) => (
              <div
                key={group.severity}
                data-testid={`pr-severity-group-${group.severity}`}
                className="space-y-2"
              >
                <div
                  className={`flex items-center justify-between px-3 py-1.5 rounded border text-xs font-mono ${getSeverityHeaderClasses(
                    group.severity
                  )}`}
                >
                  <span className="font-semibold uppercase">{group.label}</span>
                  <span className="tabular-nums">
                    {group.entries.length} finding{group.entries.length === 1 ? '' : 's'}
                  </span>
                </div>

                <div className="space-y-2.5">
                  {group.entries.map((entry) => {
                    const { finding } = entry;
                    const scopeMeta = getFindingDiffScopeMeta(
                      finding.diffScope,
                      finding.diffLineKind
                    );

                    return (
                      <div
                        key={finding.id}
                        data-testid={`pr-severity-finding-${finding.id}`}
                        className="bg-[#0F172A] border border-[#1E293B] rounded-lg p-3.5 space-y-2"
                      >
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <SeverityIndicator severity={finding.severity} />
                            <span className="font-mono text-[#38BDF8]">{finding.ruleId}</span>
                            <span className="font-semibold text-slate-100">{finding.title}</span>
                            {scopeMeta && (
                              <span
                                className={`px-1.5 py-0.5 rounded border text-[10px] font-mono ${
                                  scopeMeta.tone === 'rose'
                                    ? 'bg-rose-500/15 text-rose-200 border-rose-500/35'
                                    : scopeMeta.tone === 'amber'
                                    ? 'bg-amber-500/15 text-amber-200 border-amber-500/35'
                                    : 'bg-[#0B0F19] text-slate-300 border-[#1E293B]'
                                }`}
                              >
                                {scopeMeta.label}
                              </span>
                            )}
                            {entry.differentialBadge && (
                              <span
                                className={`px-1.5 py-0.5 rounded border text-[10px] font-mono uppercase ${getDifferentialToneClasses(
                                  entry.differentialBadge.status
                                )}`}
                              >
                                {entry.differentialBadge.label}
                              </span>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center gap-2 shrink-0">
                            <button
                              type="button"
                              data-testid={`pr-summary-jump-location-${finding.id}`}
                              onClick={() => navigateToFindingLocation(entry)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#0B0F19] border border-[#1E293B] hover:border-[#38BDF8] text-[11px] font-mono text-[#38BDF8] transition-colors tabular-nums"
                            >
                              <Code2 className="h-3 w-3" aria-hidden="true" />
                              <span>
                                {entry.filename}:{finding.line}:{finding.column}
                              </span>
                            </button>
                            <button
                              type="button"
                              data-testid={`pr-summary-open-report-${finding.id}`}
                              onClick={() => onOpenFileResults(entry.analysisRun, entry.aiState)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#6366F1]/20 border border-[#6366F1]/45 hover:bg-[#6366F1]/30 text-[11px] font-mono text-indigo-200 transition-colors"
                            >
                              <span>Report</span>
                              <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                            </button>
                          </div>
                        </div>

                        <p className="text-xs text-slate-300 leading-relaxed">
                          {finding.description}
                        </p>

                        {finding.lineContent && (
                          <pre className="p-2 rounded bg-[#0B0F19] border border-[#1E293B] font-mono text-[11px] text-slate-200 overflow-x-auto">
                            {finding.lineContent}
                          </pre>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Resolved (FIXED) Findings vs Base SHA */}
      {resolvedEntries.length > 0 && (
        <section
          aria-label="Resolved Findings Compared to Base SHA"
          data-testid="pr-resolved-findings-summary"
          className="rounded-lg border border-emerald-500/35 bg-emerald-500/5 p-3.5 space-y-2 text-xs"
        >
          <div className="flex items-center gap-2 font-semibold text-emerald-300">
            <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              Resolved (`FIXED`) Since Base Commit {analysisResult.baseSha.slice(0, 7)} (
              {resolvedEntries.length} finding{resolvedEntries.length === 1 ? '' : 's'})
            </span>
          </div>
          <div className="space-y-1.5">
            {resolvedEntries.map((item) => (
              <div
                key={`${item.filename}-${item.matchKey}`}
                className="font-mono text-[11px] text-slate-200 flex flex-wrap items-center gap-2"
              >
                <span className="px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 uppercase">
                  FIXED
                </span>
                <span className="text-[#38BDF8]">{item.filename}</span>
                <span>
                  {item.finding.ruleId} · {item.finding.title} (was line {item.finding.line})
                </span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
};
