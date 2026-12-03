import React from 'react';
import { AlertOctagon, CheckCircle2, Clock, RotateCw, Trash2 } from 'lucide-react';
import { MergeQueueEntry } from '../../types';

interface MergeQueueViewProps {
  queue: MergeQueueEntry[];
  onRecheckEntry: (id: string) => void;
  onRemoveEntry: (id: string) => void;
}

export const MergeQueueView: React.FC<MergeQueueViewProps> = ({
  queue,
  onRecheckEntry,
  onRemoveEntry,
}) => {
  const blockedCount = queue.filter((q) => q.prismGate === 'blocked').length;

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div className="space-y-1">
          <div className="text-xs font-mono text-[#38BDF8]">DEMO DATA · Sample merge queue</div>
          <h2 className="font-display text-2xl font-bold text-slate-50">
            Merge Queue
          </h2>
          <p className="text-sm text-slate-400">
            Sample pull request queue displaying CI checks and PRism static gate states (DEMO DATA).
          </p>
        </div>

        <div className="text-xs font-mono tabular-nums text-slate-300">
          {queue.length} queued · {blockedCount} paused by gate
        </div>
      </div>

      <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl overflow-hidden">
        {queue.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <p className="text-sm font-medium text-slate-200">Merge queue is empty</p>
            <p className="text-xs text-slate-400">
              All sample pull requests have been removed in this session.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-[#1E293B]">
            {queue.map((entry, idx) => (
              <div
                key={entry.id}
                className="p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4 hover:bg-[#1E293B]/35 transition-colors"
              >
                <div className="flex items-start gap-4 min-w-0">
                  <span className="font-mono text-sm tabular-nums text-slate-500 pt-0.5 shrink-0">
                    #{idx + 1}
                  </span>
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
                      <span className="font-mono text-[#38BDF8]">{entry.prNumber}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono">{entry.repository}</span>
                      <span aria-hidden="true">·</span>
                      <span>{entry.author}</span>
                    </div>
                    <h3 className="text-sm font-semibold text-slate-100 truncate">
                      {entry.title}
                    </h3>
                    {entry.blockedReason && (
                      <p className="text-xs text-rose-400 font-mono">
                        {entry.blockedReason}
                      </p>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-5 shrink-0">
                  <div className="text-xs space-y-0.5">
                    <div className="text-slate-500">CI Suite</div>
                    <div className="font-mono text-slate-200 capitalize">{entry.ciStatus}</div>
                  </div>

                  <div className="text-xs space-y-0.5">
                    <div className="text-slate-500">PRism Gate</div>
                    <div className="flex items-center gap-1.5 font-medium">
                      {entry.prismGate === 'passed' && (
                        <>
                          <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                          <span className="text-emerald-400">Passed</span>
                        </>
                      )}
                      {entry.prismGate === 'blocked' && (
                        <>
                          <AlertOctagon className="h-3.5 w-3.5 text-rose-400" aria-hidden="true" />
                          <span className="text-rose-400">Blocked</span>
                        </>
                      )}
                      {entry.prismGate === 'pending' && (
                        <>
                          <Clock className="h-3.5 w-3.5 text-[#38BDF8]" aria-hidden="true" />
                          <span className="text-[#38BDF8]">Pending</span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="text-xs space-y-0.5 min-w-[56px]">
                    <div className="text-slate-500">ETA</div>
                    <div className="font-mono tabular-nums text-slate-300">
                      {entry.estimatedWait}
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => onRecheckEntry(entry.id)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#1E293B] bg-[#0B0F19] hover:bg-[#1E293B] text-xs font-medium text-slate-200 whitespace-nowrap"
                    >
                      <RotateCw className="h-3.5 w-3.5 text-[#38BDF8]" aria-hidden="true" />
                      <span>Demo Re-check</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => onRemoveEntry(entry.id)}
                      aria-label={`Remove ${entry.prNumber} from queue`}
                      className="p-2 rounded-lg border border-[#1E293B] hover:border-rose-500/40 text-slate-400 hover:text-rose-400 transition-colors"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
