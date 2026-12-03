import React from 'react';
import {
  Activity,
  BarChart3,
  Code2,
  FileSearch,
  GitBranch,
  GitMerge,
  History,
  KeyRound,
  Settings,
  ShieldCheck,
  X,
} from 'lucide-react';
import { NavSectionId } from '../types';
import { BackendHealth } from '../services/prismApi';

export interface NavItem {
  id: NavSectionId;
  label: string;
  index: string;
  Icon: React.ComponentType<{ className?: string }>;
}

export const NAV_ITEMS: NavItem[] = [
  { id: 'dashboard', label: 'Dashboard', index: '01', Icon: Activity },
  { id: 'organization-insights', label: 'Organization Insights', index: '02', Icon: BarChart3 },
  { id: 'code-review', label: 'Code Review', index: '03', Icon: Code2 },
  { id: 'analysis-results', label: 'Analysis Results', index: '04', Icon: FileSearch },
  { id: 'review-history', label: 'Review History', index: '05', Icon: History },
  { id: 'rule-engine', label: 'Rule Engine', index: '06', Icon: ShieldCheck },
  { id: 'github-integration', label: 'GitHub Integration', index: '07', Icon: GitBranch },
  { id: 'merge-queue', label: 'Merge Queue', index: '08', Icon: GitMerge },
  { id: 'api-webhooks', label: 'API & Webhooks', index: '09', Icon: KeyRound },
  { id: 'organization-settings', label: 'Organization Settings', index: '10', Icon: Settings },
];

interface SidebarProps {
  activeSection: NavSectionId;
  backendHealth: BackendHealth;
  onSelectSection: (section: NavSectionId) => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  openFindingsCount: number;
}

export const Sidebar: React.FC<SidebarProps> = ({
  activeSection,
  backendHealth,
  onSelectSection,
  mobileOpen,
  onCloseMobile,
  openFindingsCount,
}) => {
  const handleNav = (id: NavSectionId) => {
    onSelectSection(id);
    onCloseMobile();
  };

  const sidebarContent = (
    <div className="flex h-full flex-col bg-[#0F172A] border-r border-[#1E293B]">
      {/* Brand Header */}
      <div className="flex h-16 items-center justify-between px-5 border-b border-[#1E293B] shrink-0">
        <button
          type="button"
          onClick={() => handleNav('dashboard')}
          className="flex items-center gap-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8] rounded-md"
        >
          <svg
            width="28"
            height="28"
            viewBox="0 0 28 28"
            fill="none"
            aria-hidden="true"
            className="shrink-0"
          >
            <polygon
              points="14,2 25,21 3,21"
              stroke="#6366F1"
              strokeWidth="2"
              fill="rgba(99, 102, 241, 0.16)"
            />
            <polygon
              points="14,8 20.5,19 7.5,19"
              stroke="#38BDF8"
              strokeWidth="1.5"
              fill="none"
            />
          </svg>
          <span className="font-display text-lg font-bold tracking-tight text-slate-50 whitespace-nowrap">
            PRism
          </span>
        </button>

        <button
          type="button"
          onClick={onCloseMobile}
          aria-label="Close navigation menu"
          className="lg:hidden p-2 text-slate-400 hover:text-slate-100 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8]"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      {/* Navigation List */}
      <nav aria-label="Primary" className="flex-1 overflow-y-auto px-3 py-4 space-y-1">
        {NAV_ITEMS.map(({ id, label, index, Icon }) => {
          const isActive = activeSection === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => handleNav(id)}
              aria-current={isActive ? 'page' : undefined}
              className={`w-full flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8] ${
                isActive
                  ? 'bg-[#6366F1]/18 text-slate-50 border border-[#6366F1]/45'
                  : 'text-slate-400 hover:text-slate-100 hover:bg-[#1E293B]/60 border border-transparent'
              }`}
            >
              <span className="flex items-center gap-3 min-w-0">
                <Icon
                  className={`h-4 w-4 shrink-0 ${
                    isActive ? 'text-[#38BDF8]' : 'text-slate-500'
                  }`}
                />
                <span className="truncate whitespace-nowrap">{label}</span>
              </span>
              {id === 'analysis-results' && openFindingsCount > 0 ? (
                <span className="font-mono text-xs tabular-nums text-[#38BDF8] shrink-0">
                  {openFindingsCount}
                </span>
              ) : (
                <span className="font-mono text-[11px] tabular-nums text-slate-600 shrink-0">
                  {index}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {/* Quiet Workspace Context Footer */}
      <div className="px-5 py-4 border-t border-[#1E293B] text-xs text-slate-500 space-y-1">
        <div className="font-medium text-slate-300 truncate">{backendHealth.engine}</div>
        <div className="text-slate-400">
          {backendHealth.fastapiRunning
            ? 'FastAPI/Uvicorn connected'
            : 'Subprocess bridge · FastAPI offline'}
        </div>
      </div>
    </div>
  );

  return (
    <>
      <aside className="hidden lg:block w-64 shrink-0 h-screen sticky top-0">
        {sidebarContent}
      </aside>

      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/70"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <aside className="relative z-10 w-72 max-w-[85vw] h-full">
            {sidebarContent}
          </aside>
        </div>
      )}
    </>
  );
};
