import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  CheckCircle2,
  Code2,
  Download,
  GitPullRequest,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
} from 'lucide-react';
import { AiReviewExplanationState, AnalysisRun } from '../../types';
import {
  CATEGORY_OPTIONS,
  CategoryFilter,
  filterFindings,
  SEVERITY_OPTIONS,
  SeverityFilter,
  summarizeFindings,
} from '../../utils/findingsFilter';
import {
  buildFindingDifferentialMap,
  getDifferentialToneClasses,
  getFindingDiffScopeMeta,
  getGeminiErrorDisplayMeta,
} from '../../utils/pullRequestWorkflow';
import { SeverityIndicator, StatusLabel } from '../SeverityIndicator';

interface AnalysisResultsViewProps {
  analysis: AnalysisRun;
  aiState: AiReviewExplanationState;
  aiConfigured: boolean;
  aiModel: string;
  onGenerateAiExplanations: () => void;
  onOpenInEditor: (analysis: AnalysisRun, targetLine?: number, findingId?: string) => void;
}

export const AnalysisResultsView: React.FC<AnalysisResultsViewProps> = ({
  analysis,
  aiState,
  aiConfigured,
  aiModel,
  onGenerateAiExplanations,
  onOpenInEditor,
}) => {
  const [query, setQuery] = useState('');
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>('all');
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all');

  useEffect(() => {
    setQuery('');
    setSeverityFilter('all');
    setCategoryFilter('all');
  }, [analysis.id]);

  const fullSummary = useMemo(
    () => summarizeFindings(analysis.findings),
    [analysis.findings]
  );

  const applicableCategories = useMemo(
    () =>
      CATEGORY_OPTIONS.filter(
        (cat) => cat === 'all' || fullSummary.byCategory[cat] > 0
      ),
    [fullSummary]
  );

  const severityScopeSummary = useMemo(
    () =>
      summarizeFindings(
        filterFindings(analysis.findings, {
          severity: 'all',
          category: categoryFilter,
          query,
        })
      ),
    [analysis.findings, categoryFilter, query]
  );

  const categoryScopeSummary = useMemo(
    () =>
      summarizeFindings(
        filterFindings(analysis.findings, {
          severity: severityFilter,
          category: 'all',
          query,
        })
      ),
    [analysis.findings, severityFilter, query]
  );

  const filtered = useMemo(
    () =>
      filterFindings(analysis.findings, {
        severity: severityFilter,
        category: categoryFilter,
        query,
      }),
    [analysis.findings, severityFilter, categoryFilter, query]
  );

  const filteredSummary = useMemo(() => summarizeFindings(filtered), [filtered]);

  const differentialByFindingId = useMemo(
    () => buildFindingDifferentialMap(analysis.prComparison),
    [analysis.prComparison]
  );

  const aiErrorMeta = useMemo(
    () =>
      aiState.status === 'error'
        ? getGeminiErrorDisplayMeta(aiState.code, aiState.message, aiState.model || aiModel)
        : null,
    [aiState, aiModel]
  );

  const isFiltered =
    severityFilter !== 'all' || categoryFilter !== 'all' || query.trim().length > 0;

  const handleResetFilters = () => {
    setQuery('');
    setSeverityFilter('all');
    setCategoryFilter('all');
  };

  const handleExportJson = () => {
    const blob = new Blob([JSON.stringify(analysis, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `prism-report-${analysis.id}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleFindingCardClick = (line: number, findingId: string) => {
    const selection = typeof window !== 'undefined' ? window.getSelection()?.toString() : '';
    if (selection && selection.length > 0) return;
    onOpenInEditor(analysis, line, findingId);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
            <span className="font-mono text-[#38BDF8]">{analysis.source}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono text-slate-300">{analysis.fileName}</span>
            <span aria-hidden="true">·</span>
            <span className="capitalize">{analysis.language}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">{analysis.timestamp}</span>
          </div>
          <h2 className="font-display text-2xl font-bold text-slate-50">
            {analysis.title}
          </h2>
          {analysis.sourceType === 'github' && (
            <div
              data-testid="github-provenance-banner"
              className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 text-xs font-mono text-slate-300"
            >
              <span className="px-2 py-0.5 rounded bg-[#6366F1]/20 border border-[#6366F1]/40 text-indigo-200">
                GITHUB PROVENANCE
              </span>
              {analysis.pullNumber !== undefined && (
                <span
                  data-testid="github-pr-provenance-badge"
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#38BDF8]/15 border border-[#38BDF8]/40 text-[#38BDF8]"
                >
                  <GitPullRequest className="h-3 w-3" aria-hidden="true" />
                  <span>PR #{analysis.pullNumber}</span>
                </span>
              )}
              {analysis.repoFullName && (
                <span>
                  repo: <strong className="text-[#38BDF8]">{analysis.repoFullName}</strong>
                </span>
              )}
              {analysis.baseBranch && analysis.headBranch ? (
                <span>
                  branches:{' '}
                  <strong className="text-slate-100">
                    {analysis.baseBranch} → {analysis.headBranch}
                  </strong>
                </span>
              ) : analysis.branch ? (
                <span>
                  branch: <strong className="text-slate-100">{analysis.branch}</strong>
                </span>
              ) : null}
              {analysis.baseSha && analysis.headSha ? (
                <span title={`base ${analysis.baseSha} → head ${analysis.headSha}`}>
                  SHAs:{' '}
                  <strong className="text-slate-100">
                    {analysis.baseSha.slice(0, 7)} → {analysis.headSha.slice(0, 7)}
                  </strong>
                </span>
              ) : analysis.commitSha ? (
                <span title={analysis.commitSha}>
                  commit: <strong className="text-slate-100">{analysis.commitSha.slice(0, 7)}</strong>
                </span>
              ) : null}
              {analysis.filePath && (
                <span>
                  path: <strong className="text-slate-100">{analysis.filePath}</strong>
                </span>
              )}
              {analysis.sourceRevision && (
                <span title={analysis.sourceRevision}>
                  rev: <strong className="text-slate-100">{analysis.sourceRevision.slice(0, 7)}</strong>
                </span>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => onOpenInEditor(analysis)}
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg border border-[#1E293B] bg-[#0F172A] hover:bg-[#1E293B] text-slate-100 text-xs font-medium transition-colors whitespace-nowrap"
          >
            <Code2 className="h-3.5 w-3.5 text-[#38BDF8]" aria-hidden="true" />
            <span>Load in Code Review</span>
          </button>
          <button
            type="button"
            onClick={handleExportJson}
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg bg-[#6366F1] hover:bg-indigo-500 text-white text-xs font-medium transition-colors whitespace-nowrap"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Export JSON</span>
          </button>
        </div>
      </div>

      {/* Primary Report & Accurate Filtered Finding Summary */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-4 space-y-1">
          <div className="text-xs text-slate-400">Gate Decision</div>
          <div className="pt-1">
            <StatusLabel status={analysis.status} />
          </div>
        </div>
        <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-4 space-y-1">
          <div className="text-xs text-slate-400">
            {isFiltered ? 'Matching Findings' : 'Total Findings'}
          </div>
          <div className="flex items-baseline gap-2">
            <span
              data-testid="summary-total-count"
              className="font-display text-2xl font-bold text-slate-50 tabular-nums"
            >
              {filteredSummary.total}
            </span>
            {isFiltered && (
              <span className="text-xs font-mono text-slate-400 tabular-nums">
                of {fullSummary.total}
              </span>
            )}
          </div>
        </div>
        <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-4 space-y-1">
          <div className="text-xs text-slate-400">Quality Score</div>
          <div className="font-display text-2xl font-bold text-[#6366F1] tabular-nums">
            {analysis.qualityScore}/100
          </div>
        </div>
        <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-4 space-y-1">
          <div className="text-xs text-slate-400">Lines Scanned</div>
          <div className="font-display text-2xl font-bold text-slate-100 tabular-nums">
            {analysis.linesAnalyzed}
          </div>
        </div>
      </div>

      {/* Severity Summary Strip (Updates Accurately When Filters Are Applied) */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-4 space-y-1">
          <div className="text-xs text-slate-400">Critical</div>
          <div
            data-testid="summary-critical-count"
            className="font-display text-2xl font-bold text-rose-400 tabular-nums"
          >
            {filteredSummary.critical}
          </div>
        </div>
        <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-4 space-y-1">
          <div className="text-xs text-slate-400">High</div>
          <div
            data-testid="summary-high-count"
            className="font-display text-2xl font-bold text-amber-400 tabular-nums"
          >
            {filteredSummary.high}
          </div>
        </div>
        <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-4 space-y-1">
          <div className="text-xs text-slate-400">Medium</div>
          <div
            data-testid="summary-medium-count"
            className="font-display text-2xl font-bold text-[#38BDF8] tabular-nums"
          >
            {filteredSummary.medium}
          </div>
        </div>
        <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-4 space-y-1">
          <div className="text-xs text-slate-400">Low</div>
          <div
            data-testid="summary-low-count"
            className="font-display text-2xl font-bold text-slate-300 tabular-nums"
          >
            {filteredSummary.low}
          </div>
        </div>
      </div>

      {/* PR Base-vs-Head Differential Comparison Strip (when PR comparison metadata exists) */}
      {analysis.prComparison && (
        <div
          data-testid="pr-differential-summary-strip"
          className="bg-[#0F172A] border border-[#6366F1]/40 rounded-xl p-4 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-mono text-[#38BDF8]">
              <GitPullRequest className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                Pull Request Differential vs Pinned Base SHA (
                {analysis.baseSha ? analysis.baseSha.slice(0, 7) : 'base'} →{' '}
                {analysis.headSha ? analysis.headSha.slice(0, 7) : 'head'})
              </span>
            </div>
            <span className="font-mono text-xs tabular-nums text-slate-300">
              Score Delta:{' '}
              {analysis.prComparison.summary.qualityScoreDelta > 0
                ? `+${analysis.prComparison.summary.qualityScoreDelta}`
                : analysis.prComparison.summary.qualityScoreDelta}{' '}
              pts
            </span>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
            <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg px-3 py-2 flex items-center justify-between">
              <span className="text-slate-400">New</span>
              <span className="font-mono font-bold text-rose-300 tabular-nums">
                {analysis.prComparison.summary.newCount}
              </span>
            </div>
            <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg px-3 py-2 flex items-center justify-between">
              <span className="text-slate-400">Resolved</span>
              <span className="font-mono font-bold text-emerald-300 tabular-nums">
                {analysis.prComparison.summary.resolvedCount}
              </span>
            </div>
            <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg px-3 py-2 flex items-center justify-between">
              <span className="text-slate-400">Persistent</span>
              <span className="font-mono font-bold text-[#38BDF8] tabular-nums">
                {analysis.prComparison.summary.persistentCount}
              </span>
            </div>
            <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg px-3 py-2 flex items-center justify-between">
              <span className="text-slate-400">Severity Changed</span>
              <span className="font-mono font-bold text-amber-300 tabular-nums">
                {analysis.prComparison.summary.severityChangedCount}
              </span>
            </div>
          </div>

          {analysis.prComparison.resolvedFindings.length > 0 && (
            <div className="bg-[#0B0F19] border border-emerald-500/30 rounded-lg p-3 space-y-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-300">
                <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>
                  Resolved Since Base ({analysis.prComparison.resolvedFindings.length})
                </span>
              </div>
              <div className="space-y-1.5">
                {analysis.prComparison.resolvedFindings.map((item) => (
                  <div
                    key={item.matchKey}
                    className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono text-slate-300"
                  >
                    <span>
                      <span className="text-emerald-300 mr-2">[RESOLVED]</span>
                      {item.finding.ruleId} · {item.finding.title}
                    </span>
                    <span className="text-slate-500">Was line {item.finding.line}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Interactive Severity, Category, and Search Filters */}
      <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-4 space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="relative flex-1 max-w-md">
            <Search
              className="h-4 w-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2"
              aria-hidden="true"
            />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter findings by rule ID, keyword, or line..."
              aria-label="Filter findings"
              className="w-full bg-[#0B0F19] border border-[#1E293B] rounded-lg pl-9 pr-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
            />
          </div>

          <div
            role="group"
            aria-label="Severity filter"
            className="flex items-center gap-1 p-1 bg-[#0B0F19] rounded-lg border border-[#1E293B] overflow-x-auto"
          >
            {SEVERITY_OPTIONS.map((lvl) => {
              const count =
                lvl === 'all' ? severityScopeSummary.total : severityScopeSummary[lvl];
              const active = severityFilter === lvl;
              return (
                <button
                  key={lvl}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setSeverityFilter(lvl)}
                  className={`px-3 py-1.5 rounded-md text-xs font-medium capitalize whitespace-nowrap transition-colors ${
                    active
                      ? 'bg-[#6366F1]/20 text-slate-100 border border-[#6366F1]/45'
                      : 'text-slate-400 hover:text-slate-200 border border-transparent'
                  }`}
                >
                  {lvl}{' '}
                  <span className="font-mono tabular-nums text-[11px] opacity-80">
                    ({count})
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[#1E293B]">
          <div
            role="group"
            aria-label="Category filter"
            className="flex flex-wrap items-center gap-1.5"
          >
            <span className="text-xs text-slate-400 mr-1">Category:</span>
            {applicableCategories.map((cat) => {
              const count =
                cat === 'all'
                  ? categoryScopeSummary.total
                  : categoryScopeSummary.byCategory[cat];
              const active = categoryFilter === cat;
              return (
                <button
                  key={cat}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setCategoryFilter(cat)}
                  className={`px-2.5 py-1.5 rounded-md text-xs font-medium whitespace-nowrap transition-colors ${
                    active
                      ? 'bg-[#38BDF8]/15 text-[#38BDF8] border border-[#38BDF8]/40'
                      : 'bg-[#0B0F19] text-slate-400 hover:text-slate-200 border border-[#1E293B]'
                  }`}
                >
                  {cat === 'all' ? 'All Categories' : cat}{' '}
                  <span className="font-mono tabular-nums text-[11px] opacity-80">
                    ({count})
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-3 text-xs text-slate-400 font-mono tabular-nums">
            <span>
              Showing {filteredSummary.total} of {fullSummary.total} findings
            </span>
            {isFiltered && (
              <button
                type="button"
                onClick={handleResetFilters}
                className="inline-flex items-center gap-1 font-sans font-medium text-[#38BDF8] hover:text-sky-300"
              >
                <RotateCcw className="h-3 w-3" aria-hidden="true" />
                <span>Reset filters</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Gemini AI Explanation Controls & Status (Separate from Deterministic AST Findings) */}
      <div
        data-testid="ai-explanation-toolbar"
        className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-4 space-y-3"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Sparkles className="h-4 w-4 text-[#38BDF8]" aria-hidden="true" />
              <h3 className="font-display text-sm font-semibold text-slate-100">
                Gemini AI Code Review Explanations
              </h3>
              <span className="font-mono text-[11px] px-2 py-0.5 rounded bg-[#0B0F19] border border-[#1E293B] text-[#38BDF8]">
                {aiModel}
              </span>
            </div>
            <p className="text-xs text-slate-400">
              AI explanations enrich existing deterministic AST findings ({analysis.source}) without altering finding IDs, severities, line numbers, or rule categories.
            </p>
          </div>

          <button
            type="button"
            data-testid="generate-ai-explanations-btn"
            disabled={analysis.findings.length === 0 || aiState.status === 'loading'}
            onClick={onGenerateAiExplanations}
            className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg bg-[#6366F1] hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-medium transition-colors whitespace-nowrap shrink-0"
          >
            {aiState.status === 'loading' ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                <span>Generating AI Explanations...</span>
              </>
            ) : aiState.status === 'success' ? (
              <>
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Regenerate AI Explanations</span>
              </>
            ) : aiState.status === 'error' ? (
              <>
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Retry AI Explanations</span>
              </>
            ) : (
              <>
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Explain Findings with Gemini</span>
              </>
            )}
          </button>
        </div>

        {!aiConfigured && aiState.status === 'idle' && analysis.findings.length > 0 && (
          <div className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">
            Server-side Gemini explanation service is currently not active. Deterministic AST findings remain fully operational.
          </div>
        )}

        {aiState.status === 'error' && aiErrorMeta && (
          <div
            role="alert"
            data-testid="ai-explanation-error-banner"
            className={`flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs rounded-lg px-3 py-2.5 border ${
              aiErrorMeta.tone === 'amber'
                ? 'text-amber-200 bg-amber-500/10 border-amber-500/35'
                : 'text-rose-200 bg-rose-500/10 border-rose-500/35'
            }`}
          >
            <div className="flex items-start gap-2">
              <AlertCircle
                className={`h-4 w-4 shrink-0 mt-0.5 ${
                  aiErrorMeta.tone === 'amber' ? 'text-amber-400' : 'text-rose-400'
                }`}
                aria-hidden="true"
              />
              <div className="space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold">{aiErrorMeta.title}</span>
                  <span
                    className={`px-1.5 py-0.5 rounded border text-[10px] font-mono ${
                      aiErrorMeta.tone === 'amber'
                        ? 'bg-amber-500/20 border-amber-500/40 text-amber-100'
                        : 'bg-rose-500/20 border-rose-500/40 text-rose-100'
                    }`}
                  >
                    {aiErrorMeta.label}
                  </span>
                </div>
                <div>
                  <span className="font-mono font-semibold">{aiState.code}: </span>
                  <span>{aiErrorMeta.detail}</span>
                </div>
                <div className="text-slate-300">{aiErrorMeta.hint}</div>
              </div>
            </div>
            <button
              type="button"
              onClick={onGenerateAiExplanations}
              className={`self-start sm:self-center inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-[#0B0F19] border font-medium whitespace-nowrap ${
                aiErrorMeta.tone === 'amber'
                  ? 'border-amber-500/40 hover:border-amber-400 text-amber-200'
                  : 'border-rose-500/40 hover:border-rose-400 text-rose-200'
              }`}
            >
              <RefreshCw className="h-3 w-3" aria-hidden="true" />
              <span>Retry</span>
            </button>
          </div>
        )}

        {aiState.status === 'success' && (
          <div
            data-testid="ai-explanation-success-banner"
            className="flex flex-wrap items-center justify-between gap-2 text-xs text-cyan-200 bg-[#38BDF8]/10 border border-[#38BDF8]/30 rounded-lg px-3 py-2"
          >
            <span>
              Generated AI explanations for{' '}
              <span className="font-mono font-semibold">
                {Object.keys(aiState.byFindingId).length}
              </span>{' '}
              of <span className="font-mono font-semibold">{analysis.findings.length}</span>{' '}
              deterministic AST findings via <span className="font-mono">{aiState.model}</span>.
            </span>
            <span className="font-mono text-[11px] text-slate-400">
              {new Date(aiState.generatedAt).toLocaleTimeString()}
            </span>
          </div>
        )}
      </div>

      {/* Findings List */}
      <div className="space-y-4">
        {filtered.length === 0 ? (
          <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-10 text-center space-y-3">
            <p className="text-sm font-medium text-slate-200">
              {fullSummary.total === 0
                ? 'No findings detected in this analysis run'
                : 'No findings match the current filter'}
            </p>
            <p className="text-xs text-slate-400">
              {fullSummary.total === 0
                ? 'All enabled rules passed for this source file.'
                : 'Reset active severity, category, or search filters to inspect remaining findings.'}
            </p>
            {isFiltered && (
              <button
                type="button"
                onClick={handleResetFilters}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#1E293B] hover:bg-slate-700 text-xs font-medium text-slate-100 transition-colors"
              >
                <RotateCcw className="h-3.5 w-3.5 text-[#38BDF8]" aria-hidden="true" />
                <span>Reset Filters</span>
              </button>
            )}
          </div>
        ) : (
          filtered.map((finding) => {
            const diffScopeMeta = getFindingDiffScopeMeta(
              finding.diffScope,
              finding.diffLineKind
            );
            const diffBadge = differentialByFindingId.get(finding.id);

            return (
            <article
              key={finding.id}
              onClick={() => handleFindingCardClick(finding.line, finding.id)}
              className="group bg-[#0F172A] border border-[#1E293B] hover:border-[#38BDF8]/50 rounded-xl p-5 space-y-3 transition-colors cursor-pointer"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <SeverityIndicator severity={finding.severity} />
                  <span className="text-slate-600" aria-hidden="true">
                    ·
                  </span>
                  <span className="font-mono text-slate-300">{finding.ruleId}</span>
                  <span className="text-slate-600" aria-hidden="true">
                    ·
                  </span>
                  <span className="text-slate-400">{finding.category}</span>
                  {diffScopeMeta && (
                    <span
                      data-testid={`finding-diff-scope-${finding.id}`}
                      className={`px-2 py-0.5 rounded border text-[10px] font-mono ${
                        diffScopeMeta.tone === 'rose'
                          ? 'bg-rose-500/15 text-rose-200 border-rose-500/35'
                          : diffScopeMeta.tone === 'amber'
                          ? 'bg-amber-500/15 text-amber-200 border-amber-500/35'
                          : 'bg-[#0B0F19] text-slate-300 border-[#1E293B]'
                      }`}
                    >
                      {diffScopeMeta.label}
                    </span>
                  )}
                  {diffBadge && (
                    <span
                      data-testid={`finding-differential-${finding.id}`}
                      className={`px-2 py-0.5 rounded border text-[10px] font-mono uppercase ${getDifferentialToneClasses(
                        diffBadge.status
                      )}`}
                    >
                      {diffBadge.label}
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenInEditor(analysis, finding.line, finding.id);
                  }}
                  aria-label={`Open ${analysis.fileName} line ${finding.line} in Code Review editor`}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-[#0B0F19] border border-[#1E293B] group-hover:border-[#38BDF8]/50 hover:border-[#38BDF8] font-mono text-xs tabular-nums text-[#38BDF8] transition-colors"
                >
                  <span>
                    {analysis.fileName}:{finding.line}:{finding.column}
                  </span>
                  <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>

              <h3 className="font-display text-base font-semibold text-slate-50 group-hover:text-white transition-colors">
                {finding.title}
              </h3>

              <p className="text-sm text-slate-300 leading-relaxed">
                {finding.description}
              </p>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 pt-1">
                <div className="space-y-1">
                  <div className="text-xs font-medium text-rose-400">Flagged Line</div>
                  <pre
                    onClick={(e) => e.stopPropagation()}
                    className="p-3 rounded-lg bg-[#0B0F19] border border-[#1E293B] font-mono text-xs text-slate-200 overflow-x-auto cursor-text"
                  >
                    {finding.lineContent}
                  </pre>
                </div>

                {finding.suggestedFix && (
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-[#38BDF8]">Suggested Replacement</div>
                    <pre
                      onClick={(e) => e.stopPropagation()}
                      className="p-3 rounded-lg bg-[#0B0F19] border border-[#1E293B] font-mono text-xs text-cyan-300 overflow-x-auto cursor-text"
                    >
                      {finding.suggestedFix}
                    </pre>
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400 pt-1">
                <div>
                  <span className="font-medium text-slate-200">AST Remediation: </span>
                  {finding.recommendation}
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenInEditor(analysis, finding.line, finding.id);
                  }}
                  className="inline-flex items-center gap-1 text-[#38BDF8] hover:text-sky-300 font-medium whitespace-nowrap"
                >
                  <span>Jump to Line {finding.line} in Code Review</span>
                  <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>

              {/* Dedicated AI Explanation Section (Strictly Separate from Deterministic AST Finding) */}
              <div
                data-testid={`ai-explanation-${finding.id}`}
                onClick={(e) => e.stopPropagation()}
                className="mt-2 pt-3 border-t border-[#1E293B] cursor-default"
              >
                <div className="rounded-lg bg-[#0B0F19] border border-[#6366F1]/30 p-3.5 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs font-medium text-[#38BDF8]">
                      <Sparkles className="h-3.5 w-3.5 text-[#6366F1]" aria-hidden="true" />
                      <span>AI Explanation</span>
                      <span className="text-slate-600" aria-hidden="true">
                        ·
                      </span>
                      <span className="font-mono text-[11px] text-slate-400">
                        Gemini ({aiState.status === 'success' ? aiState.model : aiModel})
                      </span>
                    </div>
                    <span className="text-[11px] font-mono text-slate-500">
                      Explains {finding.ruleId} (Line {finding.line})
                    </span>
                  </div>

                  {aiState.status === 'idle' && (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
                      <span>
                        AI explanation has not been generated for this deterministic AST finding yet.
                      </span>
                      <button
                        type="button"
                        onClick={onGenerateAiExplanations}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-[#0F172A] border border-[#1E293B] hover:border-[#6366F1]/60 text-slate-200 font-medium transition-colors"
                      >
                        <Sparkles className="h-3 w-3 text-[#38BDF8]" aria-hidden="true" />
                        <span>Explain with Gemini</span>
                      </button>
                    </div>
                  )}

                  {aiState.status === 'loading' && (
                    <div className="flex items-center gap-2 text-xs text-slate-300 py-1">
                      <Loader2 className="h-3.5 w-3.5 text-[#38BDF8] animate-spin" aria-hidden="true" />
                      <span>Generating Gemini explanation and remediation guidance...</span>
                    </div>
                  )}

                  {aiState.status === 'error' && aiErrorMeta && (
                    <div
                      className={`text-xs space-y-1 ${
                        aiErrorMeta.tone === 'amber' ? 'text-amber-300' : 'text-rose-300'
                      }`}
                    >
                      <div className="font-semibold">
                        {aiErrorMeta.title} ({aiErrorMeta.label})
                      </div>
                      <div>
                        <span className="font-mono font-semibold">{aiState.code}: </span>
                        <span>{aiErrorMeta.detail}</span>
                      </div>
                      <div className="text-slate-400">
                        {aiErrorMeta.hint}
                      </div>
                    </div>
                  )}

                  {aiState.status === 'success' && (() => {
                    const aiExplanation = aiState.byFindingId[finding.id];
                    if (!aiExplanation) {
                      return (
                        <div className="text-xs text-amber-300">
                          Gemini did not return an explanation entry for finding ID{' '}
                          <span className="font-mono">{finding.id}</span>.
                        </div>
                      );
                    }
                    return (
                      <div className="space-y-2.5 text-xs">
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                          <div className="space-y-1">
                            <div className="font-medium text-slate-200">Simple Explanation</div>
                            <p className="text-slate-300 leading-relaxed">
                              {aiExplanation.simpleExplanation}
                            </p>
                          </div>
                          <div className="space-y-1">
                            <div className="font-medium text-slate-200">Why It Matters</div>
                            <p className="text-slate-300 leading-relaxed">
                              {aiExplanation.whyItMatters}
                            </p>
                          </div>
                        </div>

                        <div className="space-y-1">
                          <div className="font-medium text-slate-200">Practical Remediation Approach</div>
                          <p className="text-slate-300 leading-relaxed">
                            {aiExplanation.remediationApproach}
                          </p>
                        </div>

                        {aiExplanation.correctedCodeExample && (
                          <div className="space-y-1">
                            <div className="font-medium text-[#38BDF8]">
                              AI Corrected Code Example (Review before applying)
                            </div>
                            <pre className="p-3 rounded-md bg-[#0F172A] border border-[#1E293B] font-mono text-xs text-cyan-300 overflow-x-auto cursor-text">
                              {aiExplanation.correctedCodeExample}
                            </pre>
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>
              </div>
            </article>
            );
          })
        )}
      </div>
    </div>
  );
};
