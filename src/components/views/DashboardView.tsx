import React, { useState } from 'react';
import { ArrowRight, Code2, Database, GitBranch, Sparkles } from 'lucide-react';
import { SavedReviewSummary } from '../../types';
import {
  LANGUAGE_DISTRIBUTION_DEMO,
  REPO_ACTIVITY_DEMO,
  WEEKLY_TREND_DEMO,
} from '../../data/demoData';
import { StatusLabel } from '../SeverityIndicator';

interface DashboardViewProps {
  savedReviews: SavedReviewSummary[];
  savedReviewsLoading: boolean;
  onOpenCodeReview: () => void;
  onOpenReviewHistory: () => void;
  onOpenSavedReview: (
    analysisId: string,
    destination: 'analysis-results' | 'code-review'
  ) => void;
}

export const DashboardView: React.FC<DashboardViewProps> = ({
  savedReviews,
  savedReviewsLoading,
  onOpenCodeReview,
  onOpenReviewHistory,
  onOpenSavedReview,
}) => {
  const [hoveredWeekIdx, setHoveredWeekIdx] = useState<number | null>(null);

  const totalReviewsDemo = 406;
  const bugsDetectedDemo = 292;
  const criticalIssuesDemo = 14;
  const averageQualityScoreDemo = 84;

  // SVG Chart geometry for Repository Activity / Weekly Trend
  const chartW = 640;
  const chartH = 210;
  const padL = 36;
  const padR = 16;
  const padT = 16;
  const padB = 30;
  const plotW = chartW - padL - padR;
  const plotH = chartH - padT - padB;
  const maxVal = 65;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div className="space-y-1">
          <div className="text-xs font-mono text-[#38BDF8]">
           DEMO DATA Benchmarks · Real reviews stored in persistent database
          </div>
          <h2 className="font-display text-2xl font-bold text-slate-50">
            Dashboard Overview
          </h2>
          <p className="text-sm text-slate-400">
           Workspace benchmark charts (DEMO DATA) alongside real persistent reviews from the configured database.
          </p>
        </div>

        <button
          type="button"
          onClick={onOpenCodeReview}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#6366F1] hover:bg-indigo-500 text-white text-sm font-medium transition-colors whitespace-nowrap self-start md:self-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8]"
        >
          <Code2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Open Code Review</span>
        </button>
      </div>

      {/* 4 Required KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-slate-400">Total Reviews</span>
            <span className="font-mono text-[11px] text-slate-500">DEMO DATA</span>
          </div>
          <div className="font-display text-3xl font-bold text-slate-50 tabular-nums">
            {totalReviewsDemo}
          </div>
          <div className="text-xs text-slate-400 font-mono tabular-nums">
            Last 8 weeks · 4 repositories
          </div>
        </div>

        <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-slate-400">Bugs Detected</span>
            <span className="font-mono text-[11px] text-slate-500">DEMO DATA</span>
          </div>
          <div className="font-display text-3xl font-bold text-[#38BDF8] tabular-nums">
            {bugsDetectedDemo}
          </div>
          <div className="text-xs text-slate-400 font-mono tabular-nums">
            Security, reliability &amp; logic
          </div>
        </div>

        <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-slate-400">Critical Issues</span>
            <span className="font-mono text-[11px] text-slate-500">DEMO DATA</span>
          </div>
          <div className="font-display text-3xl font-bold text-rose-400 tabular-nums">
            {criticalIssuesDemo}
          </div>
          <div className="text-xs text-slate-400 font-mono tabular-nums">
            Merge gate holds in sample set
          </div>
        </div>

        <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-slate-400">Average Quality Score</span>
            <span className="font-mono text-[11px] text-slate-500">DEMO DATA</span>
          </div>
          <div className="font-display text-3xl font-bold text-[#6366F1] tabular-nums">
            {averageQualityScoreDemo}/100
          </div>
          <div className="text-xs text-slate-400 font-mono tabular-nums">
            Weighted sample PR benchmark
          </div>
        </div>
      </div>

      {/* Repository Activity + Programming Language Distribution */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Repository Activity */}
        <div className="lg:col-span-7 bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="font-display text-base font-semibold text-slate-100">
                Repository Activity
              </h3>
              <p className="text-xs text-slate-400">
                DEMO DATA · Weekly pull request volume and defect counts
              </p>
            </div>
            <div className="flex items-center gap-4 text-xs text-slate-300">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm bg-[#6366F1]" aria-hidden="true" />
                <span>PRs Reviewed</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm bg-[#38BDF8]" aria-hidden="true" />
                <span>Bugs Flagged</span>
              </span>
            </div>
          </div>

          <div className="relative">
            <svg
              viewBox={`0 0 ${chartW} ${chartH}`}
              className="w-full h-auto overflow-visible"
              role="img"
              aria-label="Repository activity bar chart over 8 demo weeks"
            >
              {[0, 20, 40, 60].map((tick) => {
                const y = padT + plotH - (tick / maxVal) * plotH;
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

              {WEEKLY_TREND_DEMO.map((d, idx) => {
                const groupW = plotW / WEEKLY_TREND_DEMO.length;
                const barW = Math.min(18, groupW * 0.28);
                const centerX = padL + idx * groupW + groupW / 2;

                const hPrs = (d.prsReviewed / maxVal) * plotH;
                const totalBugs = d.criticalHigh + d.mediumLow;
                const hBugs = (Math.min(maxVal, totalBugs) / maxVal) * plotH;
                const isHovered = hoveredWeekIdx === idx;

                return (
                  <g
                    key={d.week}
                    onMouseEnter={() => setHoveredWeekIdx(idx)}
                    onMouseLeave={() => setHoveredWeekIdx(null)}
                    className="cursor-pointer"
                  >
                    <rect
                      x={centerX - groupW * 0.42}
                      y={padT}
                      width={groupW * 0.84}
                      height={plotH}
                      rx={4}
                      fill={isHovered ? 'rgba(56, 189, 248, 0.07)' : 'transparent'}
                    />
                    <rect
                      x={centerX - barW - 2}
                      y={padT + plotH - hPrs}
                      width={barW}
                      height={hPrs}
                      rx={3}
                      fill="#6366F1"
                    />
                    <rect
                      x={centerX + 2}
                      y={padT + plotH - hBugs}
                      width={barW}
                      height={hBugs}
                      rx={3}
                      fill="#38BDF8"
                    />
                    <text
                      x={centerX}
                      y={chartH - 8}
                      textAnchor="middle"
                      className="fill-slate-400 font-mono text-[11px]"
                    >
                      {d.week}
                    </text>
                  </g>
                );
              })}
            </svg>

            {hoveredWeekIdx !== null && (
              <div className="mt-2 flex flex-wrap items-center gap-4 text-xs font-mono text-slate-300 tabular-nums border-t border-[#1E293B] pt-2">
                <span className="text-[#38BDF8] font-semibold">
                  {WEEKLY_TREND_DEMO[hoveredWeekIdx].week} (DEMO DATA)
                </span>
                <span>PRs reviewed: {WEEKLY_TREND_DEMO[hoveredWeekIdx].prsReviewed}</span>
                <span>
                  Bugs flagged:{' '}
                  {WEEKLY_TREND_DEMO[hoveredWeekIdx].criticalHigh +
                    WEEKLY_TREND_DEMO[hoveredWeekIdx].mediumLow}
                </span>
              </div>
            )}
          </div>

          {/* Per-Repository Activity Breakdown */}
          <div className="border-t border-[#1E293B] pt-4 space-y-2.5">
            {REPO_ACTIVITY_DEMO.map((repo) => (
              <div
                key={repo.repository}
                className="flex flex-wrap items-center justify-between gap-2 text-xs py-1"
              >
                <div className="flex items-center gap-2 font-mono text-slate-200">
                  <GitBranch className="h-3.5 w-3.5 text-[#6366F1]" aria-hidden="true" />
                  <span>{repo.repository}</span>
                </div>
                <div className="flex items-center gap-4 font-mono tabular-nums text-slate-400">
                  <span>{repo.reviewsCount} reviews</span>
                  <span>{repo.bugsDetected} bugs</span>
                  <span className="text-[#38BDF8]">Score {repo.avgQualityScore}</span>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Programming Language Distribution */}
        <div className="lg:col-span-5 bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 flex flex-col justify-between space-y-5">
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-display text-base font-semibold text-slate-100">
                Programming Language Distribution
              </h3>
              <span className="font-mono text-[11px] text-slate-500">DEMO DATA</span>
            </div>
            <p className="text-xs text-slate-400">
              Sample share across {totalReviewsDemo} repository scans
            </p>
          </div>

          {/* Stacked Bar Summary */}
          <div className="space-y-3">
            <div className="h-3 w-full rounded-full overflow-hidden flex bg-[#0B0F19] border border-[#1E293B]">
              {LANGUAGE_DISTRIBUTION_DEMO.map((lang) => (
                <div
                  key={lang.language}
                  style={{ width: `${lang.sharePct}%`, backgroundColor: lang.colorHex }}
                  title={`${lang.language}: ${lang.sharePct}%`}
                />
              ))}
            </div>

            <div className="space-y-4 pt-2">
              {LANGUAGE_DISTRIBUTION_DEMO.map((lang) => (
                <div key={lang.language} className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-slate-100">{lang.language}</span>
                    <span className="font-mono tabular-nums text-slate-400">
                      {lang.reviewsCount} reviews · {lang.sharePct}%
                    </span>
                  </div>
                  <div className="h-2 w-full rounded-full bg-[#0B0F19] overflow-hidden border border-[#1E293B]">
                    <div
                      className="h-full rounded-full"
                      style={{ width: `${lang.sharePct}%`, backgroundColor: lang.colorHex }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="pt-3 border-t border-[#1E293B] text-xs text-slate-400">
            Python workloads represent 54% of sample PR volume in this demo dataset.
          </div>
        </div>
      </div>

      {/* Recent Persistent Reviews Table (SQLite) */}
      <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-[#1E293B] flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Database className="h-4 w-4 text-[#38BDF8]" aria-hidden="true" />
              <h3 className="font-display text-base font-semibold text-slate-100">
                Recent Persistent Reviews
              </h3>
            </div>
            <p className="text-xs text-slate-400">
              SQLite Persistent · Saved AST scans &amp; linked AI explanations (distinct from DEMO DATA KPIs above)
            </p>
          </div>
          <div className="flex items-center gap-3">
            <span className="font-mono text-xs text-[#38BDF8]">SQLite Persistent</span>
            <button
              type="button"
              onClick={onOpenReviewHistory}
              className="inline-flex items-center gap-1 text-xs font-medium text-slate-300 hover:text-white"
            >
              <span>All History</span>
              <ArrowRight className="h-3 w-3" aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#1E293B] text-xs font-medium text-slate-400 bg-[#0B0F19]/60">
                <th className="py-2.5 px-4 whitespace-nowrap">Source File / Run</th>
                <th className="py-2.5 px-4 whitespace-nowrap">Engine</th>
                <th className="py-2.5 px-4 whitespace-nowrap">Language</th>
                <th className="py-2.5 px-4 whitespace-nowrap text-right">Quality</th>
                <th className="py-2.5 px-4 whitespace-nowrap text-right">Critical / High</th>
                <th className="py-2.5 px-4 whitespace-nowrap">Status</th>
                <th className="py-2.5 px-4 whitespace-nowrap text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E293B] text-sm">
              {savedReviewsLoading ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-xs text-slate-400">
                    Loading persistent SQLite reviews...
                  </td>
                </tr>
              ) : savedReviews.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 px-4 text-center text-xs text-slate-400">
                    No persistent code reviews saved yet. Run an analysis in Code Review to create your first SQLite record.
                  </td>
                </tr>
              ) : (
                savedReviews.slice(0, 6).map((item) => (
                  <tr key={item.analysisId} className="hover:bg-[#1E293B]/40 transition-colors">
                    <td className="py-2.5 px-4">
                      <div className="font-medium text-slate-100 truncate max-w-[280px]">
                        <span className="font-mono text-[#38BDF8] mr-2">{item.fileName}</span>
                        {item.title}
                      </div>
                      <div className="text-xs text-slate-400 font-mono flex items-center gap-2">
                        <span>
                          {item.analysisId} · {item.timestamp}
                        </span>
                        {item.aiExplanationCount > 0 && (
                          <span className="inline-flex items-center gap-1 text-[#38BDF8]">
                            <Sparkles className="h-3 w-3" aria-hidden="true" />
                            {item.aiExplanationCount} AI
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-2.5 px-4 font-mono text-xs text-slate-300 whitespace-nowrap">
                      {item.engine}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-xs text-slate-300 capitalize whitespace-nowrap">
                      {item.language}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono text-xs tabular-nums text-slate-200 whitespace-nowrap">
                      {item.analysisScore}/100
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono text-xs tabular-nums whitespace-nowrap">
                      <span
                        className={
                          item.severityCounts.critical > 0
                            ? 'text-rose-400 font-semibold'
                            : 'text-slate-400'
                        }
                      >
                        {item.severityCounts.critical}C
                      </span>
                      <span className="text-slate-600 mx-1">/</span>
                      <span
                        className={
                          item.severityCounts.high > 0
                            ? 'text-amber-400 font-semibold'
                            : 'text-slate-400'
                        }
                      >
                        {item.severityCounts.high}H
                      </span>
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <StatusLabel status={item.status} />
                    </td>
                    <td className="py-2.5 px-4 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-3">
                        <button
                          type="button"
                          onClick={() => onOpenSavedReview(item.analysisId, 'code-review')}
                          className="text-xs font-medium text-slate-300 hover:text-white"
                        >
                          Load Code
                        </button>
                        <button
                          type="button"
                          onClick={() => onOpenSavedReview(item.analysisId, 'analysis-results')}
                          className="inline-flex items-center gap-1 text-xs font-medium text-[#38BDF8] hover:text-sky-300"
                        >
                          <span>Report</span>
                          <ArrowRight className="h-3 w-3" aria-hidden="true" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
