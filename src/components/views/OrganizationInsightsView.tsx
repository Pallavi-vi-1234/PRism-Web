import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  BarChart3,
  CheckCircle2,
  Database,
  FileWarning,
  Filter,
  GitBranch,
  GitPullRequest,
  Info,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import {
  MergeReadinessStatus,
  OrganizationInsightsData,
  OrganizationTrendPoint,
} from '../../types';
import { fetchOrganizationInsights } from '../../services/prismApi';
import { getMergeReadinessStatusMeta } from '../../utils/prMergeReadiness';
import { SeverityIndicator } from '../SeverityIndicator';

interface OrganizationInsightsViewProps {
  refreshSignal: number;
  onOpenGitHubIntegration: () => void;
  onOpenReviewHistory: () => void;
  onOpenSavedReview: (
    analysisId: string,
    destination: 'analysis-results' | 'code-review'
  ) => void;
  initialData?: OrganizationInsightsData | null;
}

function addUtcDays(baseDateStr: string, deltaDays: number): string {
  const baseMs = Date.parse(`${baseDateStr}T00:00:00.000Z`);
  if (!Number.isFinite(baseMs)) return baseDateStr;
  return new Date(baseMs + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

function formatUtcTimestamp(iso: string | null | undefined): string {
  if (!iso) return 'Unavailable';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

function ReadinessStatusTag({ status }: { status: MergeReadinessStatus | null }) {
  if (!status) {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[#1E293B] bg-[#0B0F19] text-[11px] font-mono text-slate-400 whitespace-nowrap">
        MISSING READINESS
      </span>
    );
  }
  const meta = getMergeReadinessStatusMeta(status);
  return (
    <span
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] font-mono font-medium whitespace-nowrap ${meta.badgeClasses}`}
    >
      {meta.shortLabel}
    </span>
  );
}

function buildSegmentedPath(
  points: Array<{ x: number; value: number | null }>,
  toY: (val: number) => number
): string[] {
  const segments: string[] = [];
  let current = '';
  for (const pt of points) {
    if (pt.value === null) {
      if (current) {
        segments.push(current);
        current = '';
      }
      continue;
    }
    const y = toY(pt.value);
    current += current ? ` L ${pt.x.toFixed(1)} ${y.toFixed(1)}` : `M ${pt.x.toFixed(1)} ${y.toFixed(1)}`;
  }
  if (current) segments.push(current);
  return segments;
}

function TrendsSection({ trends }: { trends: OrganizationTrendPoint[] }) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  if (trends.length === 0) {
    return null;
  }

  const activePoint =
    hoveredIdx !== null && trends[hoveredIdx]
      ? trends[hoveredIdx]
      : trends[trends.length - 1];

  // SVG layout
  const chartW = 640;
  const chartH = 200;
  const padL = 38;
  const padR = 16;
  const padT = 18;
  const padB = 30;
  const plotW = chartW - padL - padR;
  const plotH = chartH - padT - padB;

  const maxFindingTick = Math.max(
    4,
    ...trends.map((t) =>
      Math.max(
        t.criticalCount + t.highCount,
        t.newFindingsCount ?? 0,
        t.fixedFindingsCount ?? 0,
        t.totalFindings
      )
    )
  );
  const roundedMaxFinding = Math.ceil(maxFindingTick / 4) * 4;

  const groupW = plotW / Math.max(1, trends.length);
  const getPointX = (idx: number) =>
    trends.length === 1
      ? padL + plotW / 2
      : padL + (idx / Math.max(1, trends.length - 1)) * plotW;

  const qualitySegments = buildSegmentedPath(
    trends.map((t, idx) => ({ x: getPointX(idx), value: t.avgAnalysisScore })),
    (val) => padT + plotH - (Math.min(100, Math.max(0, val)) / 100) * plotH
  );
  const riskSegments = buildSegmentedPath(
    trends.map((t, idx) => ({ x: getPointX(idx), value: t.avgRiskScore })),
    (val) => padT + plotH - (Math.min(100, Math.max(0, val)) / 100) * plotH
  );

  const labelStep = trends.length > 8 ? Math.ceil(trends.length / 6) : 1;

  return (
    <section
      aria-label="Security and code-quality trends over time"
      data-testid="org-insights-trends-section"
      className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 space-y-5"
    >
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-[#1E293B] pb-4">
        <div className="space-y-1">
          <h3 className="font-display text-base font-semibold text-slate-100">
            Security, Fixed-Finding &amp; Quality Trends Over Time
          </h3>
          <p className="text-xs text-slate-400">
            Grouped by UTC review date using commit-deduplicated persisted PR runs. Missing differential or score values remain unplotted.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs font-mono tabular-nums text-slate-300">
          <span className="text-[#38BDF8] font-semibold">{activePoint.date}</span>
          <span aria-hidden="true" className="text-slate-600">
            ·
          </span>
          <span>{activePoint.prsReviewedCount} PR(s)</span>
          <span aria-hidden="true" className="text-slate-600">
            ·
          </span>
          <span className="text-rose-300">
            {activePoint.criticalCount + activePoint.highCount} C/H
          </span>
          <span aria-hidden="true" className="text-slate-600">
            ·
          </span>
          <span className="text-emerald-300">
            {activePoint.fixedFindingsCount !== null
              ? `${activePoint.fixedFindingsCount} fixed`
              : 'Fixed: N/A'}
          </span>
          <span aria-hidden="true" className="text-slate-600">
            ·
          </span>
          <span>
            Quality:{' '}
            {activePoint.avgAnalysisScore !== null
              ? `${activePoint.avgAnalysisScore}/100`
              : 'N/A'}
          </span>
          <span aria-hidden="true" className="text-slate-600">
            ·
          </span>
          <span>
            Risk:{' '}
            {activePoint.avgRiskScore !== null ? `${activePoint.avgRiskScore}/100` : 'N/A'}
          </span>
        </div>
      </div>

      {trends.length === 1 && (
        <div className="flex items-start gap-2.5 rounded-lg border border-[#1E293B] bg-[#0B0F19] px-3.5 py-2.5 text-xs text-slate-300">
          <Info className="h-4 w-4 text-[#38BDF8] shrink-0 mt-0.5" aria-hidden="true" />
          <span>
            Only 1 review date recorded ({trends[0].date}). Analyze pull requests across multiple dates to observe multi-day historical progression.
          </span>
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        {/* Chart 1: Findings & Fixed-Finding Trend */}
        <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-slate-200">
              Findings vs Fixed-Finding Trend
            </span>
            <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-400">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm bg-rose-500" aria-hidden="true" />
                <span>Critical/High</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm bg-amber-400" aria-hidden="true" />
                <span>New</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm bg-emerald-500" aria-hidden="true" />
                <span>Fixed</span>
              </span>
            </div>
          </div>

          <svg
            viewBox={`0 0 ${chartW} ${chartH}`}
            className="w-full h-auto overflow-visible"
            role="img"
            aria-label="Security findings, new findings, and fixed findings trend over time"
          >
            {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
              const tick = Math.round(roundedMaxFinding * ratio);
              const y = padT + plotH - ratio * plotH;
              return (
                <g key={ratio}>
                  <line
                    x1={padL}
                    x2={chartW - padR}
                    y1={y}
                    y2={y}
                    stroke="#1E293B"
                    strokeDasharray="3 3"
                  />
                  <text
                    x={padL - 8}
                    y={y + 4}
                    textAnchor="end"
                    className="fill-slate-500 font-mono text-[10px]"
                  >
                    {tick}
                  </text>
                </g>
              );
            })}

            {trends.map((t, idx) => {
              const centerX = padL + idx * groupW + groupW / 2;
              const barW = Math.min(14, Math.max(5, groupW * 0.2));
              const critHigh = t.criticalCount + t.highCount;
              const hCritHigh = (critHigh / roundedMaxFinding) * plotH;
              const hNew =
                t.newFindingsCount !== null
                  ? (t.newFindingsCount / roundedMaxFinding) * plotH
                  : 0;
              const hFixed =
                t.fixedFindingsCount !== null
                  ? (t.fixedFindingsCount / roundedMaxFinding) * plotH
                  : 0;
              const isHovered = hoveredIdx === idx;
              const showLabel = idx % labelStep === 0 || idx === trends.length - 1;

              return (
                <g
                  key={t.date}
                  onMouseEnter={() => setHoveredIdx(idx)}
                  onMouseLeave={() => setHoveredIdx(null)}
                  className="cursor-pointer"
                >
                  <rect
                    x={centerX - groupW * 0.45}
                    y={padT}
                    width={groupW * 0.9}
                    height={plotH}
                    rx={4}
                    fill={isHovered ? 'rgba(56, 189, 248, 0.08)' : 'transparent'}
                  />
                  <rect
                    x={centerX - barW * 1.65}
                    y={padT + plotH - hCritHigh}
                    width={barW}
                    height={hCritHigh}
                    rx={2}
                    fill="#F43F5E"
                  />
                  {t.newFindingsCount !== null && (
                    <rect
                      x={centerX - barW * 0.5}
                      y={padT + plotH - hNew}
                      width={barW}
                      height={hNew}
                      rx={2}
                      fill="#FBBF24"
                    />
                  )}
                  {t.fixedFindingsCount !== null && (
                    <rect
                      x={centerX + barW * 0.65}
                      y={padT + plotH - hFixed}
                      width={barW}
                      height={hFixed}
                      rx={2}
                      fill="#10B981"
                    />
                  )}
                  {t.fixedFindingsCount === null && (
                    <text
                      x={centerX + barW * 0.9}
                      y={padT + plotH - 5}
                      textAnchor="middle"
                      className="fill-slate-500 font-mono text-[8px]"
                    >
                      N/A
                    </text>
                  )}
                  {showLabel && (
                    <text
                      x={centerX}
                      y={chartH - 8}
                      textAnchor="middle"
                      className="fill-slate-400 font-mono text-[10px]"
                    >
                      {t.date.slice(5)}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
        </div>

        {/* Chart 2: Quality Score & Risk Score Trend */}
        <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-slate-200">
              Code Quality vs Merge Risk Score Trend
            </span>
            <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-400">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm bg-[#38BDF8]" aria-hidden="true" />
                <span>Quality Score (0–100)</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm bg-[#6366F1]" aria-hidden="true" />
                <span>Risk Score (0–100)</span>
              </span>
            </div>
          </div>

          <svg
            viewBox={`0 0 ${chartW} ${chartH}`}
            className="w-full h-auto overflow-visible"
            role="img"
            aria-label="Average code quality score and deterministic risk score over time"
          >
            {[0, 25, 50, 75, 100].map((tick) => {
              const y = padT + plotH - (tick / 100) * plotH;
              return (
                <g key={tick}>
                  <line
                    x1={padL}
                    x2={chartW - padR}
                    y1={y}
                    y2={y}
                    stroke="#1E293B"
                    strokeDasharray="3 3"
                  />
                  <text
                    x={padL - 8}
                    y={y + 4}
                    textAnchor="end"
                    className="fill-slate-500 font-mono text-[10px]"
                  >
                    {tick}
                  </text>
                </g>
              );
            })}

            {qualitySegments.map((d, i) => (
              <path
                key={`q-seg-${i}`}
                d={d}
                fill="none"
                stroke="#38BDF8"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ))}

            {riskSegments.map((d, i) => (
              <path
                key={`r-seg-${i}`}
                d={d}
                fill="none"
                stroke="#6366F1"
                strokeWidth="2.2"
                strokeDasharray="5 3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ))}

            {trends.map((t, idx) => {
              const x = getPointX(idx);
              const showLabel = idx % labelStep === 0 || idx === trends.length - 1;
              const isHovered = hoveredIdx === idx;
              const qY =
                t.avgAnalysisScore !== null
                  ? padT + plotH - (Math.min(100, Math.max(0, t.avgAnalysisScore)) / 100) * plotH
                  : null;
              const rY =
                t.avgRiskScore !== null
                  ? padT + plotH - (Math.min(100, Math.max(0, t.avgRiskScore)) / 100) * plotH
                  : null;

              return (
                <g
                  key={`score-pt-${t.date}`}
                  onMouseEnter={() => setHoveredIdx(idx)}
                  onMouseLeave={() => setHoveredIdx(null)}
                  className="cursor-pointer"
                >
                  <rect
                    x={x - 16}
                    y={padT}
                    width={32}
                    height={plotH}
                    fill={isHovered ? 'rgba(99, 102, 241, 0.08)' : 'transparent'}
                  />
                  {qY !== null && (
                    <circle
                      cx={x}
                      cy={qY}
                      r={isHovered ? 5 : 3.5}
                      fill="#38BDF8"
                      stroke="#0B0F19"
                      strokeWidth="1.5"
                    />
                  )}
                  {rY !== null && (
                    <circle
                      cx={x}
                      cy={rY}
                      r={isHovered ? 5 : 3.5}
                      fill="#6366F1"
                      stroke="#0B0F19"
                      strokeWidth="1.5"
                    />
                  )}
                  {showLabel && (
                    <text
                      x={x}
                      y={chartH - 8}
                      textAnchor="middle"
                      className="fill-slate-400 font-mono text-[10px]"
                    >
                      {t.date.slice(5)}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
        </div>
      </div>
    </section>
  );
}

export const OrganizationInsightsView: React.FC<OrganizationInsightsViewProps> = ({
  refreshSignal,
  onOpenGitHubIntegration,
  onOpenReviewHistory,
  onOpenSavedReview,
  initialData = null,
}) => {
  const [selectedRepo, setSelectedRepo] = useState<string>('all');
  const [dateFrom, setDateFrom] = useState<string>('');
  const [dateTo, setDateTo] = useState<string>('');
  const [manualReloadCount, setManualReloadCount] = useState<number>(0);

  const [data, setData] = useState<OrganizationInsightsData | null>(initialData);
  const [loading, setLoading] = useState<boolean>(initialData === null);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const invalidDateRange = Boolean(dateFrom && dateTo && dateFrom > dateTo);

  useEffect(() => {
    if (initialData !== null && refreshSignal === 0 && manualReloadCount === 0 && selectedRepo === 'all' && !dateFrom && !dateTo) {
      return;
    }

    if (invalidDateRange) {
      return;
    }

    const seq = ++requestSeqRef.current;
    const controller = new AbortController();

    const load = async () => {
      setLoading(true);
      setError(null);
      const res = await fetchOrganizationInsights(
        {
          repoFullName: selectedRepo !== 'all' ? selectedRepo : undefined,
          dateFrom: dateFrom || undefined,
          dateTo: dateTo || undefined,
        },
        { signal: controller.signal }
      );
      if (seq !== requestSeqRef.current || controller.signal.aborted) return;

      if (res.ok) {
        setData(res.insights);
        setError(null);
      } else if (res.code !== 'REQUEST_ABORTED') {
        setError(res.message);
      }
      setLoading(false);
    };

    void load();
    return () => controller.abort();
  }, [
    selectedRepo,
    dateFrom,
    dateTo,
    refreshSignal,
    manualReloadCount,
    invalidDateRange,
    initialData,
  ]);

  const hasActiveFilters =
    selectedRepo !== 'all' || Boolean(dateFrom) || Boolean(dateTo);

  const handleResetFilters = () => {
    setSelectedRepo('all');
    setDateFrom('');
    setDateTo('');
  };

  const applyQuickRange = (days: number | 'all') => {
    if (days === 'all') {
      setDateFrom('');
      setDateTo('');
      return;
    }
    const anchorDate =
      data?.dateBounds.latestDate || new Date().toISOString().slice(0, 10);
    setDateFrom(addUtcDays(anchorDate, -(days - 1)));
    setDateTo(anchorDate);
  };

  const readinessBarItems = useMemo(() => {
    if (!data) return [];
    const dist = data.overview.readinessDistribution;
    const total =
      dist.readyForHumanReview +
      dist.needsAttention +
      dist.highRisk +
      dist.insufficientEvidence +
      dist.missing;
    if (total === 0) return [];
    return [
      {
        key: 'ready',
        label: 'Ready for Human Review',
        count: dist.readyForHumanReview,
        pct: Math.round((dist.readyForHumanReview / total) * 100),
        barClass: 'bg-emerald-500',
        textClass: 'text-emerald-300',
      },
      {
        key: 'needs-attention',
        label: 'Needs Attention',
        count: dist.needsAttention,
        pct: Math.round((dist.needsAttention / total) * 100),
        barClass: 'bg-amber-400',
        textClass: 'text-amber-300',
      },
      {
        key: 'high-risk',
        label: 'High Risk',
        count: dist.highRisk,
        pct: Math.round((dist.highRisk / total) * 100),
        barClass: 'bg-rose-500',
        textClass: 'text-rose-300',
      },
      {
        key: 'insufficient',
        label: 'Insufficient Evidence',
        count: dist.insufficientEvidence,
        pct: Math.round((dist.insufficientEvidence / total) * 100),
        barClass: 'bg-[#38BDF8]',
        textClass: 'text-[#38BDF8]',
      },
      ...(dist.missing > 0
        ? [
            {
              key: 'missing',
              label: 'Missing Readiness Assessment',
              count: dist.missing,
              pct: Math.round((dist.missing / total) * 100),
              barClass: 'bg-slate-600',
              textClass: 'text-slate-400',
            },
          ]
        : []),
    ];
  }, [data]);

  const overview = data?.overview;
  const isDbCompletelyEmpty =
    data !== null && overview?.standaloneContext.totalPersistedPrReviewsInDb === 0;
  const isFilteredEmpty =
    data !== null &&
    (overview?.standaloneContext.totalPersistedPrReviewsInDb ?? 0) > 0 &&
    overview?.reviewedPullRequestsCount === 0;

  return (
    <div className="space-y-6" data-testid="organization-insights-view">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div className="space-y-1">
          <div className="inline-flex items-center gap-2 text-xs font-mono text-[#38BDF8]">
            <Database className="h-3.5 w-3.5" aria-hidden="true" />
            <span>SQLite Persisted Telemetry · Strictly Read-Only GitHub Provenance</span>
          </div>
          <h2 className="font-display text-2xl font-bold text-slate-50">
            Organization Security &amp; Code Quality Insights
          </h2>
          <p className="text-sm text-slate-400 max-w-3xl">
            Reproducible organization metrics aggregated exclusively from persisted pull request AST analyses, differential comparisons, and deterministic readiness records.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => setManualReloadCount((c) => c + 1)}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#1E293B] bg-[#0F172A] hover:bg-[#1E293B] text-slate-200 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8]"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 text-[#38BDF8] ${loading ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            onClick={onOpenGitHubIntegration}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#6366F1] hover:bg-indigo-500 text-white text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8]"
          >
            <GitPullRequest className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>Analyze GitHub PR</span>
          </button>
        </div>
      </div>

      {/* Filter Bar */}
      <section
        aria-label="Organization insights filters"
        className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-4 space-y-3"
      >
        <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 flex-1">
            <div className="space-y-1">
              <label
                htmlFor="org-insights-repo-filter"
                className="flex items-center gap-1.5 text-[11px] font-medium text-slate-400"
              >
                <Filter className="h-3 w-3 text-[#38BDF8]" aria-hidden="true" />
                <span>Repository</span>
              </label>
              <select
                id="org-insights-repo-filter"
                value={selectedRepo}
                onChange={(e) => setSelectedRepo(e.target.value)}
                className="w-full bg-[#0B0F19] border border-[#1E293B] rounded-lg px-3 py-2 text-xs font-mono text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
              >
                <option value="all">
                  All Repositories ({data?.availableRepositories.length ?? 0})
                </option>
                {(data?.availableRepositories ?? []).map((repoName) => (
                  <option key={repoName} value={repoName}>
                    {repoName}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label
                htmlFor="org-insights-date-from"
                className="block text-[11px] font-medium text-slate-400"
              >
                From Date (UTC)
              </label>
              <input
                id="org-insights-date-from"
                type="date"
                value={dateFrom}
                onChange={(e) => setDateFrom(e.target.value)}
                className="w-full bg-[#0B0F19] border border-[#1E293B] rounded-lg px-3 py-2 text-xs font-mono text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="org-insights-date-to"
                className="block text-[11px] font-medium text-slate-400"
              >
                To Date (UTC)
              </label>
              <input
                id="org-insights-date-to"
                type="date"
                value={dateTo}
                onChange={(e) => setDateTo(e.target.value)}
                className="w-full bg-[#0B0F19] border border-[#1E293B] rounded-lg px-3 py-2 text-xs font-mono text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 xl:pt-4 shrink-0">
            <div className="inline-flex items-center gap-1 p-1 bg-[#0B0F19] border border-[#1E293B] rounded-lg">
              <button
                type="button"
                onClick={() => applyQuickRange('all')}
                className={`px-2.5 py-1 rounded text-xs font-medium whitespace-nowrap transition-colors ${
                  !dateFrom && !dateTo
                    ? 'bg-[#6366F1] text-white'
                    : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                All Time
              </button>
              <button
                type="button"
                onClick={() => applyQuickRange(7)}
                className="px-2.5 py-1 rounded text-xs font-medium text-slate-400 hover:text-slate-100 whitespace-nowrap transition-colors"
              >
                Last 7d
              </button>
              <button
                type="button"
                onClick={() => applyQuickRange(30)}
                className="px-2.5 py-1 rounded text-xs font-medium text-slate-400 hover:text-slate-100 whitespace-nowrap transition-colors"
              >
                Last 30d
              </button>
              <button
                type="button"
                onClick={() => applyQuickRange(90)}
                className="px-2.5 py-1 rounded text-xs font-medium text-slate-400 hover:text-slate-100 whitespace-nowrap transition-colors"
              >
                Last 90d
              </button>
            </div>

            {hasActiveFilters && (
              <button
                type="button"
                onClick={handleResetFilters}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#1E293B] bg-[#0B0F19] hover:bg-[#1E293B] text-xs font-medium text-slate-200 whitespace-nowrap shrink-0"
              >
                <RotateCcw className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                <span>Reset</span>
              </button>
            )}
          </div>
        </div>

        {invalidDateRange && (
          <div
            role="alert"
            className="flex items-center gap-2 text-xs text-amber-200 bg-amber-500/10 border border-amber-500/35 rounded-lg px-3 py-2"
          >
            <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0" aria-hidden="true" />
            <span>From date ({dateFrom}) cannot be later than To date ({dateTo}).</span>
          </div>
        )}

        {overview && !invalidDateRange && (
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400 font-mono tabular-nums pt-1 border-t border-[#1E293B]">
            <span>
              Scope: {overview.reviewedPullRequestsCount} unique PR(s) across{' '}
              {overview.analyzedRepositoriesCount} repo(s)
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {overview.rawReviewRunsCount} persisted run(s)
              {overview.duplicateRunsCollapsed > 0
                ? ` (${overview.duplicateRunsCollapsed} duplicate/superseded collapsed)`
                : ''}
            </span>
            {data.dateBounds.earliestDate && data.dateBounds.latestDate && (
              <>
                <span aria-hidden="true">·</span>
                <span>
                  Recorded span: {data.dateBounds.earliestDate} to {data.dateBounds.latestDate}
                </span>
              </>
            )}
          </div>
        )}
      </section>

      {/* Error State */}
      {error && (
        <div
          role="alert"
          data-testid="org-insights-error"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-500/35 bg-rose-500/10 px-4 py-3 text-xs text-rose-200"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 text-rose-400 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={() => setManualReloadCount((c) => c + 1)}
            className="px-3 py-1.5 rounded-lg border border-rose-400/40 bg-rose-500/15 hover:bg-rose-500/25 text-rose-100 font-medium whitespace-nowrap"
          >
            Retry
          </button>
        </div>
      )}

      {/* Initial Loading Skeleton */}
      {loading && !data && (
        <div className="space-y-4" data-testid="org-insights-loading">
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-4">
            {[1, 2, 3, 4, 5].map((n) => (
              <div
                key={n}
                className="h-32 bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 flex flex-col justify-between"
              >
                <div className="h-3 w-28 bg-[#1E293B] rounded" />
                <div className="h-8 w-20 bg-[#1E293B] rounded" />
                <div className="h-3 w-36 bg-[#1E293B] rounded" />
              </div>
            ))}
          </div>
          <div className="h-64 bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 flex items-center justify-center text-xs font-mono text-slate-400">
            Aggregating persisted SQLite security and quality telemetry...
          </div>
        </div>
      )}

      {/* Empty Database State */}
      {isDbCompletelyEmpty && (
        <section
          data-testid="org-insights-empty-db"
          className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-8 text-center space-y-4"
        >
          <div className="mx-auto w-12 h-12 rounded-xl bg-[#0B0F19] border border-[#1E293B] flex items-center justify-center">
            <BarChart3 className="h-6 w-6 text-[#38BDF8]" aria-hidden="true" />
          </div>
          <div className="space-y-1.5 max-w-xl mx-auto">
            <h3 className="font-display text-lg font-semibold text-slate-100">
              No Persisted Pull Request Reviews Yet
            </h3>
            <p className="text-xs text-slate-400 leading-relaxed">
              Organization Insights aggregates verified data from SQLite pull request reviews without inventing demo numbers. Connect GitHub in read-only mode and analyze a pull request to populate repository security, coverage, differential, and merge readiness metrics.
            </p>
            {(overview?.standaloneContext.standaloneGitHubScansCount ?? 0) +
              (overview?.standaloneContext.standaloneLocalScansCount ?? 0) >
              0 && (
              <p className="text-xs font-mono text-slate-300 pt-1">
                SQLite currently holds{' '}
                {overview?.standaloneContext.standaloneLocalScansCount ?? 0} standalone local scan(s) and{' '}
                {overview?.standaloneContext.standaloneGitHubScansCount ?? 0} single-file GitHub scan(s), which do not include PR differential or merge readiness metrics.
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
            <button
              type="button"
              onClick={onOpenGitHubIntegration}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#6366F1] hover:bg-indigo-500 text-white text-xs font-medium transition-colors whitespace-nowrap"
            >
              <GitPullRequest className="h-4 w-4" aria-hidden="true" />
              <span>Analyze First Pull Request</span>
            </button>
            <button
              type="button"
              onClick={onOpenReviewHistory}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg border border-[#1E293B] bg-[#0B0F19] hover:bg-[#1E293B] text-slate-200 text-xs font-medium transition-colors whitespace-nowrap"
            >
              <span>Open Review History</span>
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </section>
      )}

      {/* Filtered Empty State */}
      {isFilteredEmpty && (
        <section
          data-testid="org-insights-empty-filtered"
          className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-8 text-center space-y-4"
        >
          <div className="mx-auto w-12 h-12 rounded-xl bg-[#0B0F19] border border-[#1E293B] flex items-center justify-center">
            <Filter className="h-6 w-6 text-amber-400" aria-hidden="true" />
          </div>
          <div className="space-y-1.5 max-w-lg mx-auto">
            <h3 className="font-display text-lg font-semibold text-slate-100">
              No Pull Request Reviews Match Active Filters
            </h3>
            <p className="text-xs text-slate-400 leading-relaxed">
              SQLite contains {overview?.standaloneContext.totalPersistedPrReviewsInDb} persisted pull request review run(s), but none match the selected repository or UTC date range.
            </p>
          </div>
          <button
            type="button"
            onClick={handleResetFilters}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#6366F1] hover:bg-indigo-500 text-white text-xs font-medium transition-colors whitespace-nowrap"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Reset Filters</span>
          </button>
        </section>
      )}

      {/* Populated Dashboard */}
      {data && overview && overview.reviewedPullRequestsCount > 0 && (
        <div className="space-y-6">
          {/* 1. Primary KPI Strip */}
          <section aria-label="Organization overview metrics" className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-4">
            <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 space-y-2">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>Analyzed Repositories</span>
                <GitBranch className="h-4 w-4 text-[#6366F1]" aria-hidden="true" />
              </div>
              <div
                data-testid="kpi-analyzed-repos"
                className="font-display text-3xl font-bold text-slate-50 tabular-nums"
              >
                {overview.analyzedRepositoriesCount}
              </div>
              <div className="text-xs font-mono text-slate-400 tabular-nums">
                {data.availableRepositories.length} total in SQLite history
              </div>
            </div>

            <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 space-y-2">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>Reviewed Pull Requests</span>
                <GitPullRequest className="h-4 w-4 text-[#38BDF8]" aria-hidden="true" />
              </div>
              <div
                data-testid="kpi-reviewed-prs"
                className="font-display text-3xl font-bold text-[#38BDF8] tabular-nums"
              >
                {overview.reviewedPullRequestsCount}
              </div>
              <div className="text-xs font-mono text-slate-400 tabular-nums">
                {overview.verifiedCleanPrCount} verified clean · {overview.unverifiedOrEmptyAnalysisPrCount} incomplete
              </div>
            </div>

            <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 space-y-2">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>Findings by Severity</span>
                <ShieldAlert className="h-4 w-4 text-rose-400" aria-hidden="true" />
              </div>
              <div
                data-testid="kpi-total-findings"
                className="font-display text-3xl font-bold text-slate-50 tabular-nums"
              >
                {overview.findingsBySeverity.total}
              </div>
              <div className="text-xs font-mono tabular-nums text-slate-300 flex flex-wrap gap-x-2">
                <span className={overview.findingsBySeverity.critical > 0 ? 'text-rose-400 font-semibold' : 'text-slate-400'}>
                  {overview.findingsBySeverity.critical}C
                </span>
                <span className={overview.findingsBySeverity.high > 0 ? 'text-amber-400 font-semibold' : 'text-slate-400'}>
                  {overview.findingsBySeverity.high}H
                </span>
                <span className="text-sky-300">{overview.findingsBySeverity.medium}M</span>
                <span className="text-slate-400">{overview.findingsBySeverity.low}L</span>
                {overview.findingsBySeverity.total === 0 && (
                  <span className="text-slate-400">
                    {overview.coverage.analyzedFilesCount > 0 ? '(verified zero)' : '(no code scanned)'}
                  </span>
                )}
              </div>
            </div>

            <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 space-y-2">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>Differential Flow</span>
                {(overview.differential.netFindingDelta ?? 0) <= 0 ? (
                  <TrendingDown className="h-4 w-4 text-emerald-400" aria-hidden="true" />
                ) : (
                  <TrendingUp className="h-4 w-4 text-amber-400" aria-hidden="true" />
                )}
              </div>
              {overview.differential.availability === 'unavailable' ? (
                <>
                  <div
                    data-testid="kpi-differential-unavailable"
                    className="font-display text-2xl font-bold text-slate-300"
                  >
                    Unavailable
                  </div>
                  <div className="text-xs font-mono text-amber-300 tabular-nums">
                    {overview.differential.unavailableComparisonsCount} unavailable comparison(s)
                  </div>
                </>
              ) : (
                <>
                  <div
                    data-testid="kpi-differential-counts"
                    className="font-display text-xl font-bold tabular-nums flex flex-wrap items-baseline gap-x-2.5 gap-y-1 pt-1"
                  >
                    <span className="text-amber-300">+{overview.differential.newFindingsCount} new</span>
                    <span className="text-emerald-400">-{overview.differential.fixedFindingsCount} fixed</span>
                  </div>
                  <div className="text-xs font-mono text-slate-400 tabular-nums">
                    {overview.differential.persistentFindingsCount} persistent ·{' '}
                    {overview.differential.comparedFilesCount} compared file(s)
                  </div>
                </>
              )}
            </div>

            <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 space-y-2">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>Analysis Coverage</span>
                <CheckCircle2 className="h-4 w-4 text-[#38BDF8]" aria-hidden="true" />
              </div>
              <div
                data-testid="kpi-analysis-coverage"
                className="font-display text-3xl font-bold text-slate-50 tabular-nums"
              >
                {overview.coverage.analysisCoveragePct !== null
                  ? `${overview.coverage.analysisCoveragePct}%`
                  : 'No Data'}
              </div>
              <div className="text-xs font-mono text-slate-400 tabular-nums">
                {overview.coverage.analyzedFilesCount}/{overview.coverage.inspectableFilesCount} inspectable ·{' '}
                {overview.differential.unavailableComparisonsCount} uncompared
              </div>
            </div>
          </section>

          {/* 2. Readiness Status Distribution & Coverage Breakdown + Repository Table */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            {/* Readiness Distribution & Coverage Details */}
            <section
              aria-label="Readiness status distribution and coverage integrity"
              className="lg:col-span-5 bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 space-y-5"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="space-y-1">
                  <h3 className="font-display text-base font-semibold text-slate-100">
                    Readiness Status Distribution
                  </h3>
                  <p className="text-xs text-slate-400">
                    Deterministic merge readiness across {overview.reviewedPullRequestsCount} unique PR(s)
                  </p>
                </div>
                <div className="text-right shrink-0">
                  <div className="text-[11px] font-mono text-slate-400">Avg Risk Score</div>
                  <div className="font-display text-xl font-bold text-slate-100 tabular-nums">
                    {overview.readinessDistribution.avgRiskScore !== null
                      ? `${overview.readinessDistribution.avgRiskScore}/100`
                      : 'N/A'}
                  </div>
                </div>
              </div>

              {/* Proportional Horizontal Bar */}
              {readinessBarItems.length > 0 && (
                <div className="h-3 w-full rounded-full overflow-hidden flex bg-[#0B0F19] border border-[#1E293B]">
                  {readinessBarItems.map((item) => (
                    <div
                      key={item.key}
                      style={{ width: `${item.pct}%` }}
                      className={item.barClass}
                      title={`${item.label}: ${item.count} (${item.pct}%)`}
                    />
                  ))}
                </div>
              )}

              <div className="space-y-2.5">
                {readinessBarItems.map((item) => (
                  <div
                    key={item.key}
                    className="flex items-center justify-between text-xs py-1 border-b border-[#1E293B]/60 last:border-b-0"
                  >
                    <span className={`font-medium ${item.textClass}`}>{item.label}</span>
                    <span className="font-mono tabular-nums text-slate-300">
                      {item.count} PR(s) · {item.pct}%
                    </span>
                  </div>
                ))}
              </div>

              {/* Coverage & Missing Data Integrity Box */}
              <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-3.5 space-y-2 text-xs">
                <div className="font-medium text-slate-200 flex items-center justify-between">
                  <span>Coverage &amp; Missing Evidence Accounting</span>
                  <span className="font-mono tabular-nums text-[#38BDF8]">
                    Avg Quality:{' '}
                    {overview.coverage.avgAnalysisScore !== null
                      ? `${overview.coverage.avgAnalysisScore}/100`
                      : 'N/A'}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 font-mono text-[11px] tabular-nums text-slate-400">
                  <div>Changed files inspected: {overview.coverage.changedFilesInspected}</div>
                  <div>Analyzed files: {overview.coverage.analyzedFilesCount}</div>
                  <div>Skipped (non-deleted): {overview.coverage.skippedNonDeletedCount}</div>
                  <div>Deleted files: {overview.coverage.deletedFilesCount}</div>
                  <div className={overview.coverage.errorFilesCount > 0 ? 'text-rose-300' : ''}>
                    Failed analysis: {overview.coverage.errorFilesCount}
                  </div>
                  <div
                    className={
                      overview.differential.unavailableComparisonsCount > 0
                        ? 'text-amber-300'
                        : ''
                    }
                  >
                    Unavailable comparisons: {overview.differential.unavailableComparisonsCount}
                  </div>
                </div>
                <p className="text-[11px] text-slate-500 pt-1">
                  Deterministic advisory metrics only — PRism never marks any pull request APPROVED or MERGED.
                </p>
              </div>
            </section>

            {/* Repository Health Breakdown */}
            <section
              aria-label="Analyzed repositories breakdown"
              className="lg:col-span-7 bg-[#0F172A] border border-[#1E293B] rounded-xl overflow-hidden flex flex-col"
            >
              <div className="px-5 py-4 border-b border-[#1E293B] flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="font-display text-base font-semibold text-slate-100">
                    Repository Security &amp; Quality Breakdown
                  </h3>
                  <p className="text-xs text-slate-400">
                    Click a repository row to scope all dashboard charts and tables
                  </p>
                </div>
                {selectedRepo !== 'all' && (
                  <button
                    type="button"
                    onClick={() => setSelectedRepo('all')}
                    className="text-xs font-mono text-[#38BDF8] hover:text-sky-300 whitespace-nowrap"
                  >
                    Show All Repositories
                  </button>
                )}
              </div>

              <div className="overflow-x-auto flex-1">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[#1E293B] text-[11px] font-medium text-slate-400 bg-[#0B0F19]/60">
                      <th className="py-2.5 px-4 whitespace-nowrap">Repository</th>
                      <th className="py-2.5 px-3 whitespace-nowrap text-right">PRs</th>
                      <th className="py-2.5 px-3 whitespace-nowrap text-right">Crit / High</th>
                      <th className="py-2.5 px-3 whitespace-nowrap text-right">Fixed</th>
                      <th className="py-2.5 px-3 whitespace-nowrap text-right">Coverage</th>
                      <th className="py-2.5 px-4 whitespace-nowrap text-right">Avg Risk</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1E293B] text-xs">
                    {data.repositories.map((repo) => {
                      const isSelected =
                        selectedRepo.toLowerCase() === repo.repoFullName.toLowerCase();
                      return (
                        <tr
                          key={repo.repoFullName}
                          onClick={() =>
                            setSelectedRepo(isSelected ? 'all' : repo.repoFullName)
                          }
                          className={`cursor-pointer transition-colors ${
                            isSelected ? 'bg-[#6366F1]/15' : 'hover:bg-[#1E293B]/40'
                          }`}
                        >
                          <td className="py-2.5 px-4">
                            <div className="font-mono text-slate-100 font-medium truncate max-w-[240px]">
                              {repo.repoFullName}
                            </div>
                            <div className="text-[11px] font-mono text-slate-500">
                              Latest: {formatUtcTimestamp(repo.latestAnalyzedAt)}
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-200 whitespace-nowrap">
                            {repo.reviewedPrCount}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                            <span
                              className={
                                repo.criticalCount > 0
                                  ? 'text-rose-400 font-semibold'
                                  : 'text-slate-400'
                              }
                            >
                              {repo.criticalCount}C
                            </span>
                            <span className="text-slate-600 mx-1">/</span>
                            <span
                              className={
                                repo.highCount > 0
                                  ? 'text-amber-400 font-semibold'
                                  : 'text-slate-400'
                              }
                            >
                              {repo.highCount}H
                            </span>
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                            {repo.fixedFindingsCount !== null ? (
                              <span className="text-emerald-400">{repo.fixedFindingsCount}</span>
                            ) : (
                              <span className="text-slate-500">N/A</span>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap">
                            {repo.analysisCoveragePct !== null
                              ? `${repo.analysisCoveragePct}%`
                              : 'N/A'}
                          </td>
                          <td className="py-2.5 px-4 text-right font-mono tabular-nums whitespace-nowrap">
                            {repo.avgRiskScore !== null ? (
                              <span
                                className={
                                  repo.avgRiskScore >= 60
                                    ? 'text-rose-400 font-semibold'
                                    : repo.avgRiskScore >= 20
                                    ? 'text-amber-300'
                                    : 'text-emerald-400'
                                }
                              >
                                {repo.avgRiskScore}/100
                              </span>
                            ) : (
                              <span className="text-slate-500">Missing</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          </div>

          {/* 3. Trends Over Time */}
          <TrendsSection trends={data.trends} />

          {/* 4. Frequently Occurring Rules & Repeated-Finding Files */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Frequent Rules */}
            <section
              aria-label="Frequently occurring rule IDs"
              className="bg-[#0F172A] border border-[#1E293B] rounded-xl overflow-hidden"
            >
              <div className="px-5 py-4 border-b border-[#1E293B]">
                <h3 className="font-display text-base font-semibold text-slate-100">
                  Frequently Occurring Rule IDs
                </h3>
                <p className="text-xs text-slate-400">
                  Most common deterministic AST rules triggered across deduplicated PRs
                </p>
              </div>

              {data.frequentRules.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-400">
                  {overview.coverage.analyzedFilesCount > 0
                    ? '0 rule violations detected across analyzed pull request files.'
                    : 'No analyzed files available to compute rule frequencies.'}
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-[#1E293B] text-[11px] font-medium text-slate-400 bg-[#0B0F19]/60">
                        <th className="py-2.5 px-4 whitespace-nowrap">Rule</th>
                        <th className="py-2.5 px-3 whitespace-nowrap">Severity</th>
                        <th className="py-2.5 px-3 whitespace-nowrap text-right">Hits</th>
                        <th className="py-2.5 px-4 whitespace-nowrap text-right">PRs / Repos</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#1E293B] text-xs">
                      {data.frequentRules.slice(0, 10).map((rule) => (
                        <tr key={rule.ruleId} className="hover:bg-[#1E293B]/40">
                          <td className="py-2.5 px-4">
                            <div className="font-mono font-semibold text-[#38BDF8]">
                              {rule.ruleId}
                            </div>
                            <div className="text-slate-200 truncate max-w-[260px]">
                              {rule.title}
                            </div>
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <SeverityIndicator severity={rule.highestSeverity} />
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold text-slate-100 whitespace-nowrap">
                            {rule.totalOccurrences}
                          </td>
                          <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-400 whitespace-nowrap">
                            {rule.affectedPrCount} PR · {rule.affectedRepoCount} repo
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* Hotspot Files with Repeated Findings */}
            <section
              aria-label="Files with repeated findings"
              className="bg-[#0F172A] border border-[#1E293B] rounded-xl overflow-hidden"
            >
              <div className="px-5 py-4 border-b border-[#1E293B]">
                <h3 className="font-display text-base font-semibold text-slate-100">
                  Files with Repeated Findings
                </h3>
                <p className="text-xs text-slate-400">
                  Source paths accumulating recurring AST issues across pull requests
                </p>
              </div>

              {data.hotspotFiles.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-400">
                  {overview.coverage.analyzedFilesCount > 0
                    ? 'No source files reported findings in the selected scope.'
                    : 'No analyzed files available to identify file hotspots.'}
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-[#1E293B] text-[11px] font-medium text-slate-400 bg-[#0B0F19]/60">
                        <th className="py-2.5 px-4 whitespace-nowrap">File Path</th>
                        <th className="py-2.5 px-3 whitespace-nowrap text-right">Findings</th>
                        <th className="py-2.5 px-3 whitespace-nowrap text-right">PRs</th>
                        <th className="py-2.5 px-4 whitespace-nowrap">Top Rules</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#1E293B] text-xs">
                      {data.hotspotFiles.slice(0, 10).map((file) => (
                        <tr
                          key={`${file.repoFullName}::${file.filePath}`}
                          className="hover:bg-[#1E293B]/40"
                        >
                          <td className="py-2.5 px-4">
                            <div className="font-mono text-slate-100 truncate max-w-[260px]">
                              {file.filePath}
                            </div>
                            <div className="text-[11px] font-mono text-slate-500">
                              {file.repoFullName}
                              {file.prCount >= 2 && ' · Repeated across PRs'}
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                            <span className="text-slate-100 font-semibold">{file.totalFindings}</span>
                            <span className="text-slate-500 ml-1.5">
                              ({file.criticalCount}C/{file.highCount}H)
                            </span>
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap">
                            {file.prCount}
                          </td>
                          <td className="py-2.5 px-4 font-mono text-[11px] text-[#38BDF8] whitespace-nowrap">
                            {file.topRuleIds.join(', ')}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>

          {/* 5. Unresolved High-Risk Findings */}
          <section
            aria-label="Unresolved high-risk findings"
            className="bg-[#0F172A] border border-[#1E293B] rounded-xl overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-[#1E293B] flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <FileWarning className="h-4 w-4 text-rose-400" aria-hidden="true" />
                  <h3 className="font-display text-base font-semibold text-slate-100">
                    Unresolved Critical &amp; High-Risk Findings
                  </h3>
                </div>
                <p className="text-xs text-slate-400">
                  Active critical and high-severity findings remaining in the latest analyzed head commit of each PR
                </p>
              </div>
              <span className="font-mono text-xs tabular-nums text-slate-300">
                {data.unresolvedHighRiskFindings.length} active finding(s)
              </span>
            </div>

            {data.unresolvedHighRiskFindings.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-400 flex items-center justify-center gap-2">
                <ShieldCheck className="h-4 w-4 text-emerald-400" aria-hidden="true" />
                <span>
                  {overview.coverage.analyzedFilesCount > 0
                    ? 'No unresolved critical or high-severity findings in the selected scope.'
                    : 'No analyzed files available to verify absence of high-risk findings.'}
                </span>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[#1E293B] text-[11px] font-medium text-slate-400 bg-[#0B0F19]/60">
                      <th className="py-2.5 px-4 whitespace-nowrap">Severity</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">Rule &amp; Finding</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">Repository / PR</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">Location</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">Diff Origin</th>
                      <th className="py-2.5 px-3 whitespace-nowrap">PR Readiness</th>
                      <th className="py-2.5 px-4 whitespace-nowrap text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1E293B] text-xs">
                    {data.unresolvedHighRiskFindings.slice(0, 25).map((item) => (
                      <tr
                        key={`${item.prReviewId}::${item.filename}::${item.findingId}`}
                        className="hover:bg-[#1E293B]/40"
                      >
                        <td className="py-2.5 px-4 whitespace-nowrap">
                          <SeverityIndicator severity={item.severity} />
                        </td>
                        <td className="py-2.5 px-3">
                          <div className="font-mono text-[11px] text-[#38BDF8]">{item.ruleId}</div>
                          <div className="text-slate-100 font-medium truncate max-w-[240px]">
                            {item.title}
                          </div>
                        </td>
                        <td className="py-2.5 px-3">
                          <div className="font-mono text-slate-200 whitespace-nowrap">
                            {item.repoFullName} #{item.pullNumber}
                          </div>
                          <div className="text-[11px] text-slate-400 truncate max-w-[200px]">
                            {item.prTitle} · {item.headSha.slice(0, 7)}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 font-mono text-slate-300 whitespace-nowrap">
                          {item.filename}:{item.line}
                        </td>
                        <td className="py-2.5 px-3 font-mono text-[11px] text-slate-300 whitespace-nowrap">
                          {item.differentialStatus === 'new'
                            ? 'New in PR'
                            : item.differentialStatus === 'severity-worse'
                            ? 'Escalated'
                            : item.differentialStatus === 'persistent'
                            ? 'Persistent'
                            : 'Uncompared'}
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <ReadinessStatusTag status={item.readinessStatus} />
                        </td>
                        <td className="py-2.5 px-4 text-right whitespace-nowrap">
                          {item.analysisId ? (
                            <button
                              type="button"
                              onClick={() =>
                                onOpenSavedReview(item.analysisId!, 'analysis-results')
                              }
                              className="inline-flex items-center gap-1 text-xs font-medium text-[#38BDF8] hover:text-sky-300 whitespace-nowrap"
                            >
                              <span>Inspect</span>
                              <ArrowRight className="h-3 w-3" aria-hidden="true" />
                            </button>
                          ) : (
                            <span className="text-[11px] font-mono text-slate-500">No Report ID</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
};
