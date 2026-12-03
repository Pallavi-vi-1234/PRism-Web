import React, { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { RuleCategory, RuleDefinition, Severity } from '../../types';
import { SeverityIndicator } from '../SeverityIndicator';

interface RuleEngineViewProps {
  rules: RuleDefinition[];
  enabledRuleIds: string[];
  onToggleRule: (ruleId: string) => void;
  onChangeSeverity: (ruleId: string, severity: Severity) => void;
}

export const RuleEngineView: React.FC<RuleEngineViewProps> = ({
  rules,
  enabledRuleIds,
  onToggleRule,
  onChangeSeverity,
}) => {
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<'All' | RuleCategory>('All');

  const enabledSet = useMemo(() => new Set(enabledRuleIds), [enabledRuleIds]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rules.filter((r) => {
      if (categoryFilter !== 'All' && r.category !== categoryFilter) return false;
      if (!q) return true;
      return (
        r.id.toLowerCase().includes(q) ||
        r.name.toLowerCase().includes(q) ||
        r.description.toLowerCase().includes(q)
      );
    });
  }, [rules, search, categoryFilter]);

  const enabledCount = useMemo(
    () => rules.filter((r) => enabledSet.has(r.id)).length,
    [rules, enabledSet]
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div className="space-y-1">
          <div className="text-xs font-mono text-[#38BDF8]">
            Active Rule Configuration · Synced with Code Review
          </div>
          <h2 className="font-display text-2xl font-bold text-slate-50">
            Rule Engine
          </h2>
          <p className="text-sm text-slate-400">
            Toggle active rule IDs and severities passed to the Python AST analysis endpoint.
          </p>
        </div>

        <div
          data-testid="enabled-rules-counter"
          className="text-xs font-mono tabular-nums text-slate-200 bg-[#0F172A] border border-[#1E293B] rounded-lg px-3.5 py-2 whitespace-nowrap self-start md:self-auto"
        >
          <span className="text-[#38BDF8] font-semibold">{enabledCount}</span> of {rules.length} rules enabled
        </div>
      </div>

      {/* Filters */}
      <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-3 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-md">
          <Search className="h-4 w-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter by rule ID or description..."
            aria-label="Filter rules"
            className="w-full bg-[#0B0F19] border border-[#1E293B] rounded-lg pl-9 pr-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
          />
        </div>

        <div className="flex items-center gap-1 p-1 bg-[#0B0F19] rounded-lg border border-[#1E293B] overflow-x-auto">
          {(['All', 'Security', 'Reliability', 'Performance', 'Maintainability'] as const).map((cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => setCategoryFilter(cat)}
              className={`px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap transition-colors ${
                categoryFilter === cat
                  ? 'bg-[#6366F1]/20 text-slate-100 border border-[#6366F1]/45'
                  : 'text-slate-400 hover:text-slate-200 border border-transparent'
              }`}
            >
              {cat}
            </button>
          ))}
        </div>
      </div>

      {/* Rules Table */}
      <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#1E293B] text-xs font-medium text-slate-400 bg-[#0B0F19]/60">
                <th className="py-3 px-4 whitespace-nowrap">Rule</th>
                <th className="py-3 px-4 whitespace-nowrap">Category</th>
                <th className="py-3 px-4 whitespace-nowrap">Languages</th>
                <th className="py-3 px-4 whitespace-nowrap">Severity</th>
                <th className="py-3 px-4 whitespace-nowrap text-right">30d Hits (DEMO DATA)</th>
                <th className="py-3 px-4 whitespace-nowrap text-right">Enabled</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E293B] text-sm">
              {filtered.map((rule) => {
                const isEnabled = enabledSet.has(rule.id);
                return (
                  <tr
                    key={rule.id}
                    className={`transition-colors ${
                      isEnabled ? 'hover:bg-[#1E293B]/40' : 'bg-[#0B0F19]/40 hover:bg-[#1E293B]/25'
                    }`}
                  >
                    <td className={`py-3.5 px-4 max-w-md ${isEnabled ? '' : 'opacity-60'}`}>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-xs text-[#38BDF8]">{rule.id}</span>
                        <span className="font-medium text-slate-100">{rule.name}</span>
                      </div>
                      <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                        {rule.description}
                      </p>
                    </td>
                    <td className="py-3.5 px-4 text-xs text-slate-300 whitespace-nowrap">
                      {rule.category}
                    </td>
                    <td className="py-3.5 px-4 font-mono text-xs text-slate-400 whitespace-nowrap">
                      {rule.languages.join(', ')}
                    </td>
                    <td className="py-3.5 px-4 whitespace-nowrap">
                      <div className="flex items-center gap-2">
                        <SeverityIndicator severity={rule.severity} compact />
                        <select
                          aria-label={`Severity for ${rule.id}`}
                          value={rule.severity}
                          onChange={(e) => onChangeSeverity(rule.id, e.target.value as Severity)}
                          className="bg-[#0B0F19] border border-[#1E293B] rounded-md px-2 py-1 text-xs text-slate-200 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
                        >
                          <option value="critical">Critical</option>
                          <option value="high">High</option>
                          <option value="medium">Medium</option>
                          <option value="low">Low</option>
                        </select>
                      </div>
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono text-xs tabular-nums text-slate-300 whitespace-nowrap">
                      {rule.triggersLast30d}
                    </td>
                    <td className="py-3.5 px-4 text-right whitespace-nowrap">
                      <div className="inline-flex items-center justify-end gap-2.5">
                        <span
                          className={`font-mono text-xs ${
                            isEnabled ? 'text-[#38BDF8]' : 'text-slate-500'
                          }`}
                        >
                          {isEnabled ? 'Enabled' : 'Disabled'}
                        </span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={isEnabled}
                          aria-label={`Toggle ${rule.id}`}
                          onClick={() => onToggleRule(rule.id)}
                          className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8] ${
                            isEnabled
                              ? 'bg-[#6366F1] border-[#6366F1]'
                              : 'bg-[#0B0F19] border-slate-600'
                          }`}
                        >
                          <span
                            className={`inline-block h-4 w-4 transform rounded-full transition-transform ${
                              isEnabled ? 'translate-x-6 bg-white' : 'translate-x-1 bg-slate-400'
                            }`}
                          />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
