import React from 'react';
import { AlertOctagon, AlertTriangle, CheckCircle2, Info, ShieldAlert } from 'lucide-react';
import { Severity } from '../types';

interface SeverityIndicatorProps {
  severity: Severity;
  compact?: boolean;
}

const SEVERITY_META: Record<
  Severity,
  { label: string; colorClass: string; Icon: React.ComponentType<{ className?: string }> }
> = {
  critical: {
    label: 'Critical',
    colorClass: 'text-rose-400',
    Icon: AlertOctagon,
  },
  high: {
    label: 'High',
    colorClass: 'text-amber-400',
    Icon: ShieldAlert,
  },
  medium: {
    label: 'Medium',
    colorClass: 'text-sky-400',
    Icon: AlertTriangle,
  },
  low: {
    label: 'Low',
    colorClass: 'text-slate-400',
    Icon: Info,
  },
};

export const SeverityIndicator: React.FC<SeverityIndicatorProps> = ({ severity, compact = false }) => {
  const meta = SEVERITY_META[severity];
  const Icon = meta.Icon;
  return (
    <span className={`inline-flex items-center gap-1.5 font-mono text-xs font-medium whitespace-nowrap shrink-0 ${meta.colorClass}`}>
      <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{compact ? meta.label : `${meta.label} severity`}</span>
    </span>
  );
};

export const StatusLabel: React.FC<{ status: 'blocked' | 'changes-requested' | 'passed' }> = ({ status }) => {
  if (status === 'blocked') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-rose-400 whitespace-nowrap shrink-0">
        <AlertOctagon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>Blocked</span>
      </span>
    );
  }
  if (status === 'changes-requested') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-400 whitespace-nowrap shrink-0">
        <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>Changes Requested</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-400 whitespace-nowrap shrink-0">
      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>Passed</span>
    </span>
  );
};
