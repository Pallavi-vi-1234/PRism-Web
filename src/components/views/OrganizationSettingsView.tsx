import React, { useState } from 'react';
import { Check, Save } from 'lucide-react';
import { CodeLanguage, OrgSettings, Severity } from '../../types';

interface OrganizationSettingsViewProps {
  settings: OrgSettings;
  onSaveSettings: (next: OrgSettings) => void;
}

export const OrganizationSettingsView: React.FC<OrganizationSettingsViewProps> = ({
  settings,
  onSaveSettings,
}) => {
  const [draft, setDraft] = useState<OrgSettings>(settings);
  const [savedBanner, setSavedBanner] = useState(false);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSaveSettings(draft);
    setSavedBanner(true);
    setTimeout(() => setSavedBanner(false), 2200);
  };

  return (
    <div className="space-y-6 max-w-4xl">
      <div className="space-y-1">
        <div className="text-xs font-mono text-[#38BDF8]">DEMO DATA · Local session preferences</div>
        <h2 className="font-display text-2xl font-bold text-slate-50">
          Organization Settings
        </h2>
        <p className="text-sm text-slate-400">
          Configure workspace defaults (persisted locally until the FastAPI backend is connected).
        </p>
      </div>

      <form
        onSubmit={handleSubmit}
        className="bg-[#0F172A] border border-[#1E293B] rounded-xl divide-y divide-[#1E293B]"
      >
        <div className="p-6 grid grid-cols-1 sm:grid-cols-2 gap-5">
          <label className="space-y-1.5 block">
            <span className="text-xs font-medium text-slate-300">Organization Name</span>
            <input
              type="text"
              value={draft.orgName}
              onChange={(e) => setDraft({ ...draft, orgName: e.target.value })}
              className="w-full bg-[#0B0F19] border border-[#1E293B] rounded-lg px-3 py-2 text-sm text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
            />
          </label>

          <label className="space-y-1.5 block">
            <span className="text-xs font-medium text-slate-300">Workspace Slug</span>
            <input
              type="text"
              value={draft.slug}
              onChange={(e) => setDraft({ ...draft, slug: e.target.value })}
              className="w-full bg-[#0B0F19] border border-[#1E293B] rounded-lg px-3 py-2 font-mono text-sm text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
            />
          </label>

          <label className="space-y-1.5 block">
            <span className="text-xs font-medium text-slate-300">Default Review Language</span>
            <select
              value={draft.defaultLanguage}
              onChange={(e) =>
                setDraft({ ...draft, defaultLanguage: e.target.value as CodeLanguage })
              }
              className="w-full bg-[#0B0F19] border border-[#1E293B] rounded-lg px-3 py-2 text-sm text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
            >
              <option value="python">Python</option>
              <option value="typescript">TypeScript</option>
              <option value="go">Go</option>
              <option value="sql">SQL</option>
            </select>
          </label>

          <label className="space-y-1.5 block">
            <span className="text-xs font-medium text-slate-300">Fail Merge Gate Threshold</span>
            <select
              value={draft.failThreshold}
              onChange={(e) =>
                setDraft({ ...draft, failThreshold: e.target.value as Severity | 'none' })
              }
              className="w-full bg-[#0B0F19] border border-[#1E293B] rounded-lg px-3 py-2 text-sm text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
            >
              <option value="critical">Critical only</option>
              <option value="high">High and Critical</option>
              <option value="medium">Medium and above</option>
              <option value="none">Advisory only (never block)</option>
            </select>
          </label>

          <label className="space-y-1.5 block">
            <span className="text-xs font-medium text-slate-300">Report Retention (Days)</span>
            <input
              type="number"
              min={7}
              max={365}
              value={draft.retentionDays}
              onChange={(e) =>
                setDraft({ ...draft, retentionDays: Math.max(7, Number(e.target.value) || 30) })
              }
              className="w-full bg-[#0B0F19] border border-[#1E293B] rounded-lg px-3 py-2 font-mono tabular-nums text-sm text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
            />
          </label>

          <label className="space-y-1.5 block">
            <span className="text-xs font-medium text-slate-300">Summary Digest</span>
            <select
              value={draft.digestFrequency}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  digestFrequency: e.target.value as OrgSettings['digestFrequency'],
                })
              }
              className="w-full bg-[#0B0F19] border border-[#1E293B] rounded-lg px-3 py-2 text-sm text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
            >
              <option value="daily">Daily summary</option>
              <option value="weekly">Weekly summary</option>
              <option value="off">Disabled</option>
            </select>
          </label>
        </div>

        <div className="p-6 space-y-4">
          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-sm font-medium text-slate-100">
                Post inline code suggestions on pull requests
              </div>
              <div className="text-xs text-slate-400">
                Attaches patch diffs directly to flagged line numbers once backend is connected.
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={draft.inlineComments}
              aria-label="Toggle inline comments"
              onClick={() => setDraft({ ...draft, inlineComments: !draft.inlineComments })}
              className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                draft.inlineComments ? 'bg-[#6366F1]' : 'bg-[#1E293B]'
              }`}
            >
              <span
                className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                  draft.inlineComments ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </button>
          </div>

          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-sm font-medium text-slate-100">
                Scan pull request diffs only
              </div>
              <div className="text-xs text-slate-400">
                Skip untouched baseline files when computing PR merge gates.
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={draft.scanPullRequestsOnly}
              aria-label="Toggle scan pull requests only"
              onClick={() =>
                setDraft({ ...draft, scanPullRequestsOnly: !draft.scanPullRequestsOnly })
              }
              className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                draft.scanPullRequestsOnly ? 'bg-[#6366F1]' : 'bg-[#1E293B]'
              }`}
            >
              <span
                className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                  draft.scanPullRequestsOnly ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </button>
          </div>
        </div>

        <div className="px-6 py-4 flex flex-wrap items-center justify-between gap-4 bg-[#0B0F19]/60 rounded-b-xl">
          <div className="text-xs text-slate-400">
            DEMO DATA · Backend Not Connected
          </div>

          <div className="flex items-center gap-3">
            {savedBanner && (
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-400">
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Saved locally</span>
              </span>
            )}
            <button
              type="submit"
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#6366F1] hover:bg-indigo-500 text-white text-sm font-medium transition-colors whitespace-nowrap"
            >
              <Save className="h-4 w-4" aria-hidden="true" />
              <span>Save Settings</span>
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};
