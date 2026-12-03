import type {
  UnifiedDiffHunk,
  UnifiedDiffLine,
  UnifiedDiffParseResult,
} from '../src/types';

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s?(.*))?$/;
const BINARY_PATCH_RE = /^(?:GIT binary patch|Binary files .+ differ)$/m;
const FILE_HEADER_PREFIXES = [
  'diff --git ',
  'index ',
  'new file mode ',
  'deleted file mode ',
  'old mode ',
  'new mode ',
  'similarity index ',
  'dissimilarity index ',
  'rename from ',
  'rename to ',
  'copy from ',
  'copy to ',
  '--- ',
  '+++ ',
];

export class UnifiedDiffParseError extends Error {
  code = 'INVALID_UNIFIED_DIFF';

  constructor(message: string) {
    super(message);
    this.name = 'UnifiedDiffParseError';
  }
}

export function isBinaryDiffPatch(rawPatch: string): boolean {
  if (typeof rawPatch !== 'string' || !rawPatch) return false;
  return BINARY_PATCH_RE.test(rawPatch.replace(/\r\n/g, '\n'));
}

function sortedUniqueNumbers(values: number[]): number[] {
  return Array.from(new Set(values)).sort((a, b) => a - b);
}

export function parseUnifiedDiff(rawPatch: string): UnifiedDiffParseResult {
  if (typeof rawPatch !== 'string') {
    throw new UnifiedDiffParseError('Unified diff patch must be a string.');
  }

  if (!rawPatch.trim()) {
    return {
      hunks: [],
      addedLineNumbers: [],
      modifiedLineNumbers: [],
      changedLineNumbers: [],
      deletedLineNumbers: [],
      hasNoNewlineMarker: false,
    };
  }

  const normalized = rawPatch.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (isBinaryDiffPatch(normalized)) {
    throw new UnifiedDiffParseError('Binary diff patches cannot be parsed as text hunks.');
  }

  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const hunks: UnifiedDiffHunk[] = [];
  let currentHunk: UnifiedDiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  let remainingOld = 0;
  let remainingNew = 0;
  let pendingDeleteCount = 0;
  let hasNoNewlineMarker = false;

  const finalizeCurrentHunk = () => {
    if (!currentHunk) return;
    currentHunk.addedLineNumbers = sortedUniqueNumbers(currentHunk.addedLineNumbers);
    currentHunk.modifiedLineNumbers = sortedUniqueNumbers(currentHunk.modifiedLineNumbers);
    currentHunk.changedLineNumbers = sortedUniqueNumbers([
      ...currentHunk.addedLineNumbers,
      ...currentHunk.modifiedLineNumbers,
    ]);
    currentHunk.deletedLineNumbers = sortedUniqueNumbers(currentHunk.deletedLineNumbers);
    hunks.push(currentHunk);
    currentHunk = null;
    pendingDeleteCount = 0;
  };

  for (const line of lines) {
    if (line.startsWith('@@')) {
      const match = HUNK_HEADER_RE.exec(line);
      if (!match) {
        throw new UnifiedDiffParseError(`Malformed unified diff hunk header: ${line.slice(0, 120)}`);
      }
      finalizeCurrentHunk();
      const oldStart = Number(match[1]);
      const oldCount = match[2] !== undefined ? Number(match[2]) : 1;
      const newStart = Number(match[3]);
      const newCount = match[4] !== undefined ? Number(match[4]) : 1;
      const headerContext = (match[5] ?? '').trimEnd();

      if (
        !Number.isSafeInteger(oldStart) ||
        !Number.isSafeInteger(oldCount) ||
        !Number.isSafeInteger(newStart) ||
        !Number.isSafeInteger(newCount)
      ) {
        throw new UnifiedDiffParseError('Unified diff hunk header contains invalid line counts.');
      }

      oldLine = oldStart;
      newLine = newStart;
      remainingOld = oldCount;
      remainingNew = newCount;
      pendingDeleteCount = 0;

      currentHunk = {
        header: line,
        headerContext,
        oldStart,
        oldCount,
        newStart,
        newCount,
        lines: [],
        addedLineNumbers: [],
        modifiedLineNumbers: [],
        changedLineNumbers: [],
        deletedLineNumbers: [],
        hasNoNewlineMarker: false,
      };
      continue;
    }

    if (!currentHunk) {
      if (!line.trim() || FILE_HEADER_PREFIXES.some((prefix) => line.startsWith(prefix))) {
        continue;
      }
      throw new UnifiedDiffParseError(
        `Unexpected unified diff content before hunk header: ${line.slice(0, 80)}`
      );
    }

    if (line.startsWith('\\')) {
      // e.g. "\ No newline at end of file" — must not advance line numbers or break -/+ replacement pairing
      hasNoNewlineMarker = true;
      currentHunk.hasNoNewlineMarker = true;
      if (currentHunk.lines.length > 0) {
        currentHunk.lines[currentHunk.lines.length - 1].noNewlineAtEndOfFile = true;
      }
      continue;
    }

    if (line.startsWith('+')) {
      const isModified = pendingDeleteCount > 0;
      if (isModified) {
        pendingDeleteCount -= 1;
        currentHunk.modifiedLineNumbers.push(newLine);
      } else {
        currentHunk.addedLineNumbers.push(newLine);
      }
      const entry: UnifiedDiffLine = {
        type: 'add',
        isModified,
        oldLineNumber: null,
        newLineNumber: newLine,
        content: line.slice(1),
      };
      currentHunk.lines.push(entry);
      newLine += 1;
      if (remainingNew > 0) remainingNew -= 1;
      continue;
    }

    if (line.startsWith('-')) {
      pendingDeleteCount += 1;
      currentHunk.deletedLineNumbers.push(oldLine);
      const entry: UnifiedDiffLine = {
        type: 'delete',
        isModified: false,
        oldLineNumber: oldLine,
        newLineNumber: null,
        content: line.slice(1),
      };
      currentHunk.lines.push(entry);
      oldLine += 1;
      if (remainingOld > 0) remainingOld -= 1;
      continue;
    }

    if (line.startsWith(' ') || (line === '' && remainingOld > 0 && remainingNew > 0)) {
      pendingDeleteCount = 0;
      const entry: UnifiedDiffLine = {
        type: 'context',
        isModified: false,
        oldLineNumber: oldLine,
        newLineNumber: newLine,
        content: line.length > 0 ? line.slice(1) : '',
      };
      currentHunk.lines.push(entry);
      oldLine += 1;
      newLine += 1;
      if (remainingOld > 0) remainingOld -= 1;
      if (remainingNew > 0) remainingNew -= 1;
      continue;
    }

    throw new UnifiedDiffParseError(
      `Unsupported line prefix inside unified diff hunk: ${line.slice(0, 80)}`
    );
  }

  finalizeCurrentHunk();

  const addedLineNumbers = sortedUniqueNumbers(hunks.flatMap((h) => h.addedLineNumbers));
  const modifiedLineNumbers = sortedUniqueNumbers(hunks.flatMap((h) => h.modifiedLineNumbers));
  const changedLineNumbers = sortedUniqueNumbers([...addedLineNumbers, ...modifiedLineNumbers]);
  const deletedLineNumbers = sortedUniqueNumbers(hunks.flatMap((h) => h.deletedLineNumbers));

  return {
    hunks,
    addedLineNumbers,
    modifiedLineNumbers,
    changedLineNumbers,
    deletedLineNumbers,
    hasNoNewlineMarker,
  };
}
