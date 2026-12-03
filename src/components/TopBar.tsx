import React from 'react';
import { Menu, Play } from 'lucide-react';
import { NavSectionId } from '../types';
import { BackendHealth } from '../services/prismApi';
import { NAV_ITEMS } from './Sidebar';

interface TopBarProps {
  activeSection: NavSectionId;
  backendHealth: BackendHealth;
  onOpenMobileMenu: () => void;
  onNavigateCodeReview: () => void;
}

export const TopBar: React.FC<TopBarProps> = ({
  activeSection,
  backendHealth,
  onOpenMobileMenu,
  onNavigateCodeReview,
}) => {
  const current = NAV_ITEMS.find((item) => item.id === activeSection);
  const sectionLabel = current ? current.label : 'Dashboard';

  return (
    <header className="sticky top-0 z-30 h-16 bg-[#0B0F19]/95 backdrop-blur-sm border-b border-[#1E293B] px-4 sm:px-6 lg:px-8 flex items-center justify-between gap-6">
      <div className="flex items-center gap-3 min-w-0">
        <button
          type="button"
          onClick={onOpenMobileMenu}
          aria-label="Open navigation menu"
          className="lg:hidden p-2 -ml-2 text-slate-300 hover:text-white rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8]"
        >
          <Menu className="h-5 w-5" />
        </button>

        <div className="flex items-center gap-2 text-sm min-w-0">
          <span className="font-display font-semibold text-slate-400 whitespace-nowrap shrink-0">
            PRism
          </span>
          <span className="text-slate-600 shrink-0" aria-hidden="true">
            /
          </span>
          <h1 className="font-display font-semibold text-slate-100 truncate">
            {sectionLabel}
          </h1>
          <span className="hidden sm:inline text-slate-600 shrink-0" aria-hidden="true">
            ·
          </span>
          <span
            className={`hidden sm:inline font-mono text-xs whitespace-nowrap shrink-0 ${
              backendHealth.status === 'ok' ? 'text-[#38BDF8]' : 'text-amber-400'
            }`}
          >
            {backendHealth.engine}
          </span>
        </div>
      </div>

      <div className="flex items-center shrink-0">
        <button
          type="button"
          onClick={onNavigateCodeReview}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#6366F1] hover:bg-indigo-500 text-white text-sm font-medium transition-colors duration-150 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8]"
        >
          <Play className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{activeSection === 'code-review' ? 'Code Review Active' : 'Code Review'}</span>
        </button>
      </div>
    </header>
  );
};
