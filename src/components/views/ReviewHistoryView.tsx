import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowLeftRight,
  ArrowRight,
  CheckCircle2,
  Code2,
  Database,
  GitCompare,
  GitPullRequest,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import {
  CodeLanguage,
  ReviewComparisonResult,
  SavedReviewSummary,
  Severity,
} from '../../types';
import {
  compareReviewsWithBackend,
  fetchBackendHealth,
  fetchReviewHistory,
  BackendHealth,
  ReviewHistoryFilters,
} from '../../services/prismApi';
import { SeverityIndicator, StatusLabel } from '../SeverityIndicator';

interface ReviewHistoryViewProps {
  refreshSignal: number;
  openingReviewId: string | null;
  openReviewError: string | null;
  onOpenSavedReview: (
    analysisId: string,
    destination: 'analysis-results' | 'code-review'
  ) => void;
  onNavigateCodeReview: () => void;
}

export const ReviewHistoryView: React.FC<ReviewHistoryViewProps> = ({
  refreshSignal,
  openingReviewId,
  openReviewError,
  onOpenSavedReview,
  onNavigateCodeReview,
}) => {
  const [search, setSearch] = useState('');
  const [fileNameFilter, setFileNameFilter] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [severityFilter, setSeverityFilter] = useState<'all' | Severity>('all');
  const [langFilter, setLangFilter] = useState<'all' | CodeLanguage>('all');
  const [statusFilter, setStatusFilter] = useState<
    'all' | 'blocked' | 'changes-requested' | 'passed'
  >('all');

  const [reviews, setReviews] = useState<SavedReviewSummary[]>([]);
const [storageHealth, setStorageHealth] = useState<BackendHealth | null>(null);
const [loading, setLoading] = useState<boolean>(true);
const [error, setError] = useState<string | null>(null);
const [manualReloadCount, setManualReloadCount] = useState(0);
  // Comparison state
  const [baselineId, setBaselineId] = useState<string>('');
  const [targetId, setTargetId] = useState<string>('');
  const [comparing, setComparing] = useState(false);
  const [compareError, setCompareError] = useState<string | null>(null);
  const [comparison, setComparison] = useState<ReviewComparisonResult | null>(null);

  useEffect(() => {
  let cancelled = false;
  const timer = setTimeout(
    async () => {
      setLoading(true);
      setError(null);

      const filters: ReviewHistoryFilters = {
        q: search || undefined,
        fileName: fileNameFilter || undefined,
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
        severity: severityFilter,
        language: langFilter,
        status: statusFilter,
        limit: 100,
      };

      const res = await fetchReviewHistory(filters);
      if (cancelled) return;

      if (res.ok) {
        setReviews(res.reviews);
        setError(null);
      } else {
        setError(res.message);
      }

      setLoading(false);
    },
    search || fileNameFilter ? 180 : 0
  );

  return () => {
    cancelled = true;
    clearTimeout(timer);
  };
}, [
  search,
  fileNameFilter,
  dateFrom,
  dateTo,
  severityFilter,
  langFilter,
  statusFilter,
  refreshSignal,
  manualReloadCount,
]);

useEffect(() => {
  let cancelled = false;

  const loadStorageHealth = async () => {
    const health = await fetchBackendHealth();

    if (!cancelled) {
      setStorageHealth(health);
    }
  };

  void loadStorageHealth();

  return () => {
    cancelled = true;
  };
}, []);
  console.log('PRism storage health:', storageHealth);
  const hasActiveFilters =
    Boolean(search.trim()) ||
    Boolean(fileNameFilter.trim()) ||
    Boolean(dateFrom) ||
    Boolean(dateTo) ||
    severityFilter !== 'all' ||
    langFilter !== 'all' ||
    statusFilter !== 'all';

  const handleResetFilters = () => {
    setSearch('');
    setFileNameFilter('');
    setDateFrom('');
    setDateTo('');
    setSeverityFilter('all');
    setLangFilter('all');
    setStatusFilter('all');
  };

  const handleSelectCompareSlot = (slot: 'baseline' | 'target', analysisId: string) => {
    setCompareError(null);
    if (slot === 'baseline') {
      setBaselineId((prev) => (prev === analysisId ? '' : analysisId));
    } else {
      setTargetId((prev) => (prev === analysisId ? '' : analysisId));
    }
  };

  const handleSwapCompare = () => {
    setBaselineId(targetId);
    setTargetId(baselineId);
    setCompareError(null);
  };

  const handleRunComparison = async () => {
    if (!baselineId || !targetId) {
      setCompareError('Select both a Baseline (A) and Target (B) review to compare.');
      return;
    }
    setComparing(true);
    setCompareError(null);
    const res = await compareReviewsWithBackend(baselineId, targetId);
    setComparing(false);
    if (res.ok) {
      setComparison(res.comparison);
    } else {
      setCompareError(res.message);
      setComparison(null);
    }
  };

  return (
  <div className="space-y-6">
    {/* Header */}
    <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
      <div className="space-y-1">
        <div className="inline-flex items-center gap-2 text-xs font-mono text-[#38BDF8]">
          <Database className="h-3.5 w-3.5" aria-hidden="true" />
          <span>
            {storageHealth?.databaseReachable
              ? `${storageHealth.storage} Persistent Storage`
              : 'Database connection unavailable'}
          </span>
        </div>
        <h2 className="font-display text-2xl font-bold text-slate-50">
          Review History
        </h2>
        <p className="text-sm text-slate-400">
          {storageHealth?.databaseReachable
            ? `Persistent deterministic AST analysis runs and linked Gemini AI explanations saved in ${storageHealth.storage}.`
            : 'Database storage status is currently unavailable.'}
        </p>
      </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => setManualReloadCount((c) => c + 1)}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#1E293B] bg-[#0F172A] hover:bg-[#1E293B] text-slate-200 text-xs font-medium transition-colors"
          >
            <RefreshCw className={`h-3.5 w-3.5 text-[#38BDF8] ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            onClick={onNavigateCodeReview}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#6366F1] hover:bg-indigo-500 text-white text-xs font-medium transition-colors"
          >
            <Code2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>New Code Review</span>
          </button>
        </div>
      </div>

      {openReviewError && (
        <div
          role="alert"
          className="flex items-center gap-2 text-xs text-rose-200 bg-rose-500/10 border border-rose-500/35 rounded-xl px-4 py-3"
        >
          <AlertCircle className="h-4 w-4 text-rose-400 shrink-0" aria-hidden="true" />
          <span>{openReviewError}</span>
        </div>
      )}

      {/* Search & Filter Controls */}
      <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-4 space-y-3">
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="relative">
            <Search
              className="h-4 w-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2"
              aria-hidden="true"
            />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search title, filename, or ID..."
              aria-label="Search review history"
              className="w-full bg-[#0B0F19] border border-[#1E293B] rounded-lg pl-9 pr-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
            />
          </div>

          <input
            type="text"
            value={fileNameFilter}
            onChange={(e) => setFileNameFilter(e.target.value)}
            placeholder="Filter by filename (e.g. auth_service.py)"
            aria-label="Filter by filename"
            className="w-full bg-[#0B0F19] border border-[#1E293B] rounded-lg px-3 py-2 text-xs font-mono text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
          />

          <div className="flex items-center gap-2">
            <label className="text-[11px] text-slate-400 whitespace-nowrap" htmlFor="history-date-from">
              From
            </label>
            <input
              id="history-date-from"
              type="date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              aria-label="Filter from date"
              className="w-full bg-[#0B0F19] border border-[#1E293B] rounded-lg px-2.5 py-1.5 text-xs font-mono text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
            />
          </div>

          <div className="flex items-center gap-2">
            <label className="text-[11px] text-slate-400 whitespace-nowrap" htmlFor="history-date-to">
              To
            </label>
            <input
              id="history-date-to"
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              aria-label="Filter to date"
              className="w-full bg-[#0B0F19] border border-[#1E293B] rounded-lg px-2.5 py-1.5 text-xs font-mono text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[#1E293B]">
          <div className="flex flex-wrap items-center gap-2.5">
            <select
              aria-label="Filter by severity"
              value={severityFilter}
              onChange={(e) => setSeverityFilter(e.target.value as 'all' | Severity)}
              className="bg-[#0B0F19] border border-[#1E293B] rounded-lg px-3 py-1.5 text-xs font-medium text-slate-200 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
            >
              <option value="all">All Severities</option>
              <option value="critical">Has Critical</option>
              <option value="high">Has High</option>
              <option value="medium">Has Medium</option>
              <option value="low">Has Low</option>
            </select>

            <select
              aria-label="Filter by language"
              value={langFilter}
              onChange={(e) => setLangFilter(e.target.value as 'all' | CodeLanguage)}
              className="bg-[#0B0F19] border border-[#1E293B] rounded-lg px-3 py-1.5 text-xs font-medium text-slate-200 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
            >
              <option value="all">All Languages</option>
              <option value="python">Python</option>
              <option value="typescript">TypeScript</option>
              <option value="go">Go</option>
              <option value="sql">SQL</option>
            </select>

            <div className="flex items-center gap-1 p-1 bg-[#0B0F19] rounded-lg border border-[#1E293B]">
              {(['all', 'blocked', 'changes-requested', 'passed'] as const).map((status) => (
                <button
                  key={status}
                  type="button"
                  onClick={() => setStatusFilter(status)}
                  className={`px-2.5 py-1 rounded-md text-xs font-medium whitespace-nowrap transition-colors ${
                    statusFilter === status
                      ? 'bg-[#6366F1]/20 text-slate-100 border border-[#6366F1]/45'
                      : 'text-slate-400 hover:text-slate-200 border border-transparent'
                  }`}
                >
                  {status === 'all'
                    ? 'All'
                    : status === 'changes-requested'
                      ? 'Changes Req.'
                      : status === 'blocked'
                        ? 'Blocked'
                        : 'Passed'}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-3 text-xs text-slate-400 font-mono tabular-nums">
            <span>{reviews.length} saved review{reviews.length === 1 ? '' : 's'}</span>
            {hasActiveFilters && (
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

      {/* Comparison Selection Toolbar */}
      <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-4 space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <GitCompare className="h-4 w-4 text-[#38BDF8]" aria-hidden="true" />
            <div>
              <h3 className="font-display text-sm font-semibold text-slate-100">
                Compare Two Saved Reviews
              </h3>
              <p className="text-xs text-slate-400">
                Deterministic matching by rule ID, normalized source context, and occurrence index.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Baseline review A"
              value={baselineId}
              onChange={(e) => {
                setBaselineId(e.target.value);
                setCompareError(null);
              }}
              className="bg-[#0B0F19] border border-[#1E293B] rounded-lg px-2.5 py-1.5 text-xs font-mono text-slate-200 max-w-[230px] focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
            >
              <option value="">Baseline (A)...</option>
              {reviews.map((r) => (
                <option key={r.analysisId} value={r.analysisId}>
                  {r.fileName} · {r.analysisId}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={handleSwapCompare}
              aria-label="Swap baseline and target reviews"
              className="p-1.5 rounded-lg border border-[#1E293B] bg-[#0B0F19] hover:bg-[#1E293B] text-slate-300"
            >
              <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden="true" />
            </button>

            <select
              aria-label="Target review B"
              value={targetId}
              onChange={(e) => {
                setTargetId(e.target.value);
                setCompareError(null);
              }}
              className="bg-[#0B0F19] border border-[#1E293B] rounded-lg px-2.5 py-1.5 text-xs font-mono text-slate-200 max-w-[230px] focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
            >
              <option value="">Target (B)...</option>
              {reviews.map((r) => (
                <option key={r.analysisId} value={r.analysisId}>
                  {r.fileName} · {r.analysisId}
                </option>
              ))}
            </select>

            <button
              type="button"
              data-testid="compare-reviews-btn"
              disabled={!baselineId || !targetId || comparing}
              onClick={handleRunComparison}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#6366F1] hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-medium transition-colors"
            >
              {comparing ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  <span>Comparing...</span>
                </>
              ) : (
                <>
                  <GitCompare className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Compare Reviews</span>
                </>
              )}
            </button>
          </div>
        </div>

        {compareError && (
          <div
            role="alert"
            className="flex items-center gap-2 text-xs text-rose-200 bg-rose-500/10 border border-rose-500/35 rounded-lg px-3 py-2"
          >
            <AlertCircle className="h-3.5 w-3.5 text-rose-400 shrink-0" aria-hidden="true" />
            <span>{compareError}</span>
          </div>
        )}
      </div>

      {/* Persistent Reviews Table */}
      <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#1E293B] text-xs font-medium text-slate-400 bg-[#0B0F19]/60">
                <th className="py-3 px-4 whitespace-nowrap">Compare</th>
                <th className="py-3 px-4 whitespace-nowrap">File / Analysis ID</th>
                <th className="py-3 px-4 whitespace-nowrap">Engine</th>
                <th className="py-3 px-4 whitespace-nowrap">AI</th>
                <th className="py-3 px-4 whitespace-nowrap text-right">Score</th>
                <th className="py-3 px-4 whitespace-nowrap text-right">C / H / M / L</th>
                <th className="py-3 px-4 whitespace-nowrap">Status</th>
                <th className="py-3 px-4 whitespace-nowrap text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E293B] text-sm">
              {loading ? (
                <tr>
                  <td colSpan={8} className="py-10 text-center text-sm text-slate-400">
                    <span className="inline-flex items-center gap-2">
                      <Loader2 className="h-4 w-4 animate-spin text-[#38BDF8]" aria-hidden="true" />
                     <span>Loading persistent review history...</span>
                    </span>
                  </td>
                </tr>
              ) : error ? (
                <tr>
                  <td colSpan={8} className="py-10 text-center text-sm text-rose-300">
                    {error}
                  </td>
                </tr>
              ) : reviews.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-12 px-4 text-center space-y-2">
                    <div className="text-sm font-medium text-slate-200">
                      {hasActiveFilters
                        ? 'No saved reviews match the active filters.'
                        : 'No persistent code reviews saved yet.'}
                    </div>
                    <div className="text-xs text-slate-400">
                      {hasActiveFilters
                        ? 'Adjust or reset your filename, date, or severity filters.'
                        : 'Run a Python AST scan in Code Review to save your first review record.'}
                    </div>
                  </td>
                </tr>
              ) : (
                reviews.map((item) => {
                  const isBaseline = baselineId === item.analysisId;
                  const isTarget = targetId === item.analysisId;
                  const isOpening = openingReviewId === item.analysisId;

                  return (
                    <tr
                      key={item.analysisId}
                      data-testid={`history-row-${item.analysisId}`}
                      className="hover:bg-[#1E293B]/40 transition-colors"
                    >
                      <td className="py-3 px-4 whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => handleSelectCompareSlot('baseline', item.analysisId)}
                            aria-label={`Select ${item.analysisId} as baseline A`}
                            className={`px-2 py-1 rounded text-[11px] font-mono border transition-colors ${
                              isBaseline
                                ? 'bg-[#6366F1]/25 text-indigo-200 border-[#6366F1]'
                                : 'bg-[#0B0F19] text-slate-400 border-[#1E293B] hover:text-slate-200'
                            }`}
                          >
                            A
                          </button>
                          <button
                            type="button"
                            onClick={() => handleSelectCompareSlot('target', item.analysisId)}
                            aria-label={`Select ${item.analysisId} as target B`}
                            className={`px-2 py-1 rounded text-[11px] font-mono border transition-colors ${
                              isTarget
                                ? 'bg-[#38BDF8]/20 text-[#38BDF8] border-[#38BDF8]'
                                : 'bg-[#0B0F19] text-slate-400 border-[#1E293B] hover:text-slate-200'
                            }`}
                          >
                            B
                          </button>
                        </div>
                      </td>
                      <td className="py-3 px-4">
                        <div className="font-medium text-slate-100">
                          <span className="font-mono text-[#38BDF8] mr-2">{item.fileName}</span>
                          <span className="text-xs text-slate-300">{item.title}</span>
                        </div>
                        <div className="text-xs text-slate-400 font-mono">
                          {item.analysisId} · {item.timestamp}
                        </div>
                        {item.sourceType === 'github' && (
                          <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] font-mono text-indigo-300">
                            <span className="px-1.5 py-0.5 rounded bg-[#6366F1]/20 border border-[#6366F1]/40 text-indigo-200">
                              GitHub
                            </span>
                            {item.pullNumber !== undefined && (
                              <span
                                data-testid={`history-pr-badge-${item.analysisId}`}
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#38BDF8]/15 border border-[#38BDF8]/40 text-[#38BDF8]"
                              >
                                <GitPullRequest className="h-3 w-3" aria-hidden="true" />
                                <span>PR #{item.pullNumber}</span>
                              </span>
                            )}
                            {item.repoFullName && <span>{item.repoFullName}</span>}
                            {item.baseBranch && item.headBranch ? (
                              <span>
                                {item.baseBranch} → {item.headBranch}
                              </span>
                            ) : item.branch ? (
                              <span>branch:{item.branch}</span>
                            ) : null}
                            {item.baseSha && item.headSha ? (
                              <span title={`base ${item.baseSha} → head ${item.headSha}`}>
                                sha:{item.baseSha.slice(0, 7)}→{item.headSha.slice(0, 7)}
                              </span>
                            ) : item.commitSha ? (
                              <span title={item.commitSha}>
                                commit:{item.commitSha.slice(0, 7)}
                              </span>
                            ) : null}
                            {item.sourceRevision && (
                              <span title={item.sourceRevision}>
                                rev:{item.sourceRevision.slice(0, 7)}
                              </span>
                            )}
                            {item.prComparison && (
                              <span
                                data-testid={`history-pr-comparison-${item.analysisId}`}
                                className="px-1.5 py-0.5 rounded bg-[#0B0F19] border border-[#1E293B] text-slate-300"
                              >
                                +{item.prComparison.summary.newCount} new · -
                                {item.prComparison.summary.resolvedCount} resolved ·{' '}
                                {item.prComparison.summary.persistentCount} persistent
                                {item.prComparison.summary.severityChangedCount > 0
                                  ? ` · ${item.prComparison.summary.severityChangedCount} sev`
                                  : ''}
                              </span>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono text-xs text-slate-300 whitespace-nowrap">
                        <div>{item.engine}</div>
                        <div className="text-[11px] text-slate-500 capitalize">
                          {item.language} · {item.linesAnalyzed} lines
                        </div>
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        {item.aiExplanationCount > 0 ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#38BDF8]/10 border border-[#38BDF8]/30 font-mono text-[11px] text-[#38BDF8]">
                            <Sparkles className="h-3 w-3" aria-hidden="true" />
                            <span>{item.aiExplanationCount} AI</span>
                          </span>
                        ) : (
                          <span className="font-mono text-[11px] text-slate-500">None</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-slate-200 whitespace-nowrap">
                        {item.analysisScore}/100
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-xs tabular-nums whitespace-nowrap">
                        <span className="text-rose-400">{item.severityCounts.critical}</span>
                        <span className="text-slate-600"> / </span>
                        <span className="text-amber-400">{item.severityCounts.high}</span>
                        <span className="text-slate-600"> / </span>
                        <span className="text-[#38BDF8]">{item.severityCounts.medium}</span>
                        <span className="text-slate-600"> / </span>
                        <span className="text-slate-400">{item.severityCounts.low}</span>
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        <StatusLabel status={item.status} />
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-3">
                          <button
                            type="button"
                            disabled={Boolean(openingReviewId)}
                            onClick={() => onOpenSavedReview(item.analysisId, 'code-review')}
                            className="text-xs font-medium text-slate-300 hover:text-white disabled:opacity-50"
                          >
                            Load Code
                          </button>
                          <button
                            type="button"
                            disabled={Boolean(openingReviewId)}
                            onClick={() => onOpenSavedReview(item.analysisId, 'analysis-results')}
                            className="inline-flex items-center gap-1 text-xs font-medium text-[#38BDF8] hover:text-sky-300 disabled:opacity-50"
                          >
                            {isOpening ? (
                              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                            ) : (
                              <>
                                <span>Inspect</span>
                                <ArrowRight className="h-3 w-3" aria-hidden="true" />
                              </>
                            )}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Comparison Diff Results Panel */}
      {comparison && (
        <section
          data-testid="review-comparison-panel"
          className="bg-[#0F172A] border border-[#6366F1]/40 rounded-xl p-5 space-y-5"
        >
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-[#1E293B] pb-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-xs font-mono text-[#38BDF8]">
                <GitCompare className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Deterministic Comparison Report</span>
              </div>
              <h3 className="font-display text-lg font-semibold text-slate-50">
                {comparison.baseline.fileName} ({comparison.baseline.analysisId}) →{' '}
                {comparison.target.fileName} ({comparison.target.analysisId})
              </h3>
              <p className="text-xs text-slate-400 font-mono">
                Baseline score: {comparison.baseline.analysisScore}/100 ({comparison.summary.baselineTotal}{' '}
                findings) · Target score: {comparison.target.analysisScore}/100 (
                {comparison.summary.targetTotal} findings)
              </p>
            </div>

            <div className="flex items-center gap-2">
              <span
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-mono text-xs font-semibold border ${
                  comparison.summary.qualityScoreDelta > 0
                    ? 'bg-emerald-500/10 border-emerald-500/35 text-emerald-300'
                    : comparison.summary.qualityScoreDelta < 0
                      ? 'bg-rose-500/10 border-rose-500/35 text-rose-300'
                      : 'bg-[#0B0F19] border-[#1E293B] text-slate-300'
                }`}
              >
                {comparison.summary.qualityScoreDelta > 0 ? (
                  <TrendingUp className="h-3.5 w-3.5" aria-hidden="true" />
                ) : comparison.summary.qualityScoreDelta < 0 ? (
                  <TrendingDown className="h-3.5 w-3.5" aria-hidden="true" />
                ) : null}
                <span>
                  Score Delta: {comparison.summary.qualityScoreDelta > 0 ? '+' : ''}
                  {comparison.summary.qualityScoreDelta} pts
                </span>
              </span>

              <button
                type="button"
                onClick={() => setComparison(null)}
                className="px-3 py-1.5 rounded-lg border border-[#1E293B] bg-[#0B0F19] hover:bg-[#1E293B] text-xs text-slate-300"
              >
                Close
              </button>
            </div>
          </div>

          {/* Summary KPI Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-3.5">
              <div className="text-xs text-slate-400">New Findings</div>
              <div
                data-testid="compare-new-count"
                className="font-display text-2xl font-bold text-rose-400 tabular-nums"
              >
                {comparison.summary.newCount}
              </div>
            </div>
            <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-3.5">
              <div className="text-xs text-slate-400">Resolved Findings</div>
              <div
                data-testid="compare-resolved-count"
                className="font-display text-2xl font-bold text-emerald-400 tabular-nums"
              >
                {comparison.summary.resolvedCount}
              </div>
            </div>
            <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-3.5">
              <div className="text-xs text-slate-400">Persistent Findings</div>
              <div
                data-testid="compare-persistent-count"
                className="font-display text-2xl font-bold text-[#38BDF8] tabular-nums"
              >
                {comparison.summary.persistentCount}
              </div>
            </div>
            <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-3.5">
              <div className="text-xs text-slate-400">Severity Changes</div>
              <div
                data-testid="compare-severity-changed-count"
                className="font-display text-2xl font-bold text-amber-400 tabular-nums"
              >
                {comparison.summary.severityChangedCount}
              </div>
            </div>
          </div>

          {/* 4 Diff Sections */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* New Findings */}
            <div
              data-testid="compare-new-findings"
              className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-4 space-y-3"
            >
              <div className="flex items-center justify-between">
                <h4 className="font-display text-sm font-semibold text-rose-300">
                  New Findings ({comparison.newFindings.length})
                </h4>
                <span className="font-mono text-[11px] text-slate-500">Introduced in target</span>
              </div>
              {comparison.newFindings.length === 0 ? (
                <p className="text-xs text-slate-500">No newly introduced findings.</p>
              ) : (
                <div className="space-y-2.5">
                  {comparison.newFindings.map((item) => (
                    <div
                      key={item.finding.id}
                      className="p-3 rounded-lg bg-[#0F172A] border border-[#1E293B] space-y-1.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex items-center gap-2">
                          <SeverityIndicator severity={item.finding.severity} />
                          <span className="font-mono text-slate-300">{item.finding.ruleId}</span>
                        </div>
                        <span className="font-mono text-[#38BDF8]">Line {item.finding.line}</span>
                      </div>
                      <div className="text-xs font-medium text-slate-100">{item.finding.title}</div>
                      <pre className="p-2 rounded bg-[#0B0F19] font-mono text-[11px] text-slate-300 overflow-x-auto">
                        {item.finding.lineContent}
                      </pre>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Resolved Findings */}
            <div
              data-testid="compare-resolved-findings"
              className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-4 space-y-3"
            >
              <div className="flex items-center justify-between">
                <h4 className="font-display text-sm font-semibold text-emerald-300">
                  Resolved Findings ({comparison.resolvedFindings.length})
                </h4>
                <span className="font-mono text-[11px] text-slate-500">Fixed since baseline</span>
              </div>
              {comparison.resolvedFindings.length === 0 ? (
                <p className="text-xs text-slate-500">No resolved findings between these runs.</p>
              ) : (
                <div className="space-y-2.5">
                  {comparison.resolvedFindings.map((item) => (
                    <div
                      key={item.finding.id}
                      className="p-3 rounded-lg bg-[#0F172A] border border-[#1E293B] space-y-1.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex items-center gap-2">
                          <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                          <SeverityIndicator severity={item.finding.severity} />
                          <span className="font-mono text-slate-300">{item.finding.ruleId}</span>
                        </div>
                        <span className="font-mono text-slate-400">Was Line {item.finding.line}</span>
                      </div>
                      <div className="text-xs font-medium text-slate-100">{item.finding.title}</div>
                      <pre className="p-2 rounded bg-[#0B0F19] font-mono text-[11px] text-slate-400 overflow-x-auto">
                        {item.finding.lineContent}
                      </pre>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Severity Changes */}
            <div
              data-testid="compare-severity-changes"
              className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-4 space-y-3"
            >
              <div className="flex items-center justify-between">
                <h4 className="font-display text-sm font-semibold text-amber-300">
                  Severity Changes ({comparison.severityChanges.length})
                </h4>
                <span className="font-mono text-[11px] text-slate-500">Rule severity updates</span>
              </div>
              {comparison.severityChanges.length === 0 ? (
                <p className="text-xs text-slate-500">No severity changes detected.</p>
              ) : (
                <div className="space-y-2.5">
                  {comparison.severityChanges.map((item) => (
                    <div
                      key={item.matchKey}
                      className="p-3 rounded-lg bg-[#0F172A] border border-[#1E293B] space-y-1.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-slate-300">{item.ruleId}</span>
                          <span className="font-mono text-amber-300">
                            {item.previousSeverity} → {item.currentSeverity}
                          </span>
                        </div>
                        <span className="font-mono text-[#38BDF8]">
                          Line {item.baselineFinding.line} → {item.targetFinding.line}
                        </span>
                      </div>
                      <div className="text-xs font-medium text-slate-100">{item.title}</div>
                      <pre className="p-2 rounded bg-[#0B0F19] font-mono text-[11px] text-slate-300 overflow-x-auto">
                        {item.targetFinding.lineContent}
                      </pre>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Persistent Findings */}
            <div
              data-testid="compare-persistent-findings"
              className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-4 space-y-3"
            >
              <div className="flex items-center justify-between">
                <h4 className="font-display text-sm font-semibold text-[#38BDF8]">
                  Persistent Findings ({comparison.persistentFindings.length})
                </h4>
                <span className="font-mono text-[11px] text-slate-500">Still present across runs</span>
              </div>
              {comparison.persistentFindings.length === 0 ? (
                <p className="text-xs text-slate-500">No persistent findings across these runs.</p>
              ) : (
                <div className="space-y-2.5">
                  {comparison.persistentFindings.map((item) => (
                    <div
                      key={item.matchKey}
                      className="p-3 rounded-lg bg-[#0F172A] border border-[#1E293B] space-y-1.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex items-center gap-2">
                          <SeverityIndicator severity={item.severity} />
                          <span className="font-mono text-slate-300">{item.ruleId}</span>
                        </div>
                        <span className="font-mono text-slate-300">
                          {item.lineDelta === 0
                            ? `Line ${item.targetFinding.line}`
                            : `Line ${item.baselineFinding.line} → ${item.targetFinding.line} (${
                                item.lineDelta > 0 ? `+${item.lineDelta}` : item.lineDelta
                              })`}
                        </span>
                      </div>
                      <div className="text-xs font-medium text-slate-100">{item.title}</div>
                      <pre className="p-2 rounded bg-[#0B0F19] font-mono text-[11px] text-slate-300 overflow-x-auto">
                        {item.targetFinding.lineContent}
                      </pre>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>
      )}
    </div>
  );
};
