import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const currentDir = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(currentDir, '..');
const analyzerScriptPath = resolve(rootDir, 'backend/analyzer.py');
const ANALYSIS_TIMEOUT_MS = 5000;
const MAX_OUTPUT_BYTES = 1_000_000;

export interface PythonSubprocessResponse {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: {
    code: string;
    message: string;
    statusCode?: number;
    line?: number;
    column?: number;
  };
}

export interface AnalyzePythonPayload {
  code: string;
  language: string;
  file_name: string;
  enabled_rule_ids?: string[];
  rule_severities?: Record<string, string>;
}

export function runPythonAstAnalyzer(
  payload: AnalyzePythonPayload
): Promise<PythonSubprocessResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    const pythonBin = process.env.PYTHON_BIN || 'python3';
    const child = spawn(pythonBin, [analyzerScriptPath], {
      cwd: rootDir,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      rejectPromise(new Error('ANALYSIS_TIMEOUT'));
    }, ANALYSIS_TIMEOUT_MS);

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length + chunk.length > MAX_OUTPUT_BYTES) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          child.kill('SIGKILL');
          rejectPromise(new Error('OUTPUT_LIMIT_EXCEEDED'));
        }
        return;
      }
      stdout += chunk.toString('utf-8');
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 16_384) {
        stderr += chunk.toString('utf-8');
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });

    child.on('close', (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      if (exitCode !== 0 && !stdout.trim()) {
        rejectPromise(new Error(`PYTHON_EXITED_${exitCode}: ${stderr.trim()}`));
        return;
      }

      try {
        const parsed = JSON.parse(stdout) as PythonSubprocessResponse;
        resolvePromise(parsed);
      } catch {
        rejectPromise(new Error(`INVALID_ANALYZER_OUTPUT: ${stderr.trim()}`));
      }
    });

    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

function normalizeHttpOrigin(raw: string | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function addSiblingAiStudioOrigins(originSet: Set<string>, origin: string): void {
  try {
    const parsed = new URL(origin);
    const devMatch = parsed.hostname.match(/^ais-dev-(.+)$/);
    if (devMatch) {
      originSet.add(`${parsed.protocol}//ais-pre-${devMatch[1]}${parsed.port ? `:${parsed.port}` : ''}`);
    }
    const preMatch = parsed.hostname.match(/^ais-pre-(.+)$/);
    if (preMatch) {
      originSet.add(`${parsed.protocol}//ais-dev-${preMatch[1]}${parsed.port ? `:${parsed.port}` : ''}`);
    }
  } catch {
    // ignore invalid origins
  }
}

export function resolveExternalFastApiUrl(
  env: NodeJS.ProcessEnv = process.env,
  explicitUrl?: string
): string {
  const raw = (explicitUrl ?? env.PRISM_FASTAPI_URL ?? '').trim().replace(/\/+$/, '');
  if (!raw) return '';

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return '';
  }

  const selfOrigins = new Set<string>();
  const port = (env.PORT || '3000').trim() || '3000';
  selfOrigins.add(`http://localhost:${port}`);
  selfOrigins.add(`http://127.0.0.1:${port}`);
  selfOrigins.add(`http://0.0.0.0:${port}`);

  for (const envOrigin of [normalizeHttpOrigin(env.APP_URL), normalizeHttpOrigin(env.SHARED_APP_URL)]) {
    if (envOrigin) {
      selfOrigins.add(envOrigin);
      addSiblingAiStudioOrigins(selfOrigins, envOrigin);
    }
  }

  if (selfOrigins.has(parsed.origin)) {
    return '';
  }

  return `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '')}`;
}

function formatFastApiErrorDetail(
  upstreamBody: Record<string, unknown> | null,
  fallbackStatus: number
): { code: string; message: string; line?: number; column?: number } {
  if (!upstreamBody) {
    return {
      code: 'FASTAPI_INVALID_RESPONSE',
      message: `External FastAPI analyzer returned a non-JSON response (HTTP ${fallbackStatus}).`,
    };
  }

  const detail = upstreamBody.detail;
  if (Array.isArray(detail) && detail.length > 0) {
    const first = detail[0] as { msg?: unknown; loc?: unknown };
    const loc = Array.isArray(first?.loc) ? first.loc.join('.') : '';
    const msg = typeof first?.msg === 'string' ? first.msg : 'Request validation failed.';
    return {
      code: 'VALIDATION_ERROR',
      message: loc ? `${loc}: ${msg}` : msg,
    };
  }

  const obj = (detail && typeof detail === 'object' ? detail : upstreamBody) as {
    code?: unknown;
    message?: unknown;
    line?: unknown;
    column?: unknown;
  };

  return {
    code: typeof obj.code === 'string' && obj.code ? obj.code : 'ANALYSIS_ERROR',
    message:
      typeof obj.message === 'string' && obj.message
        ? obj.message
        : `FastAPI analyzer returned an error (HTTP ${fallbackStatus}).`,
    line: typeof obj.line === 'number' ? obj.line : undefined,
    column: typeof obj.column === 'number' ? obj.column : undefined,
  };
}

export async function executePythonAnalysisBridge(
  payload: AnalyzePythonPayload,
  externalFastApiUrl?: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | {
      ok: false;
      statusCode: number;
      code: string;
      message: string;
      line?: number;
      column?: number;
    }
> {
  const resolvedFastApiUrl = resolveExternalFastApiUrl(env, externalFastApiUrl);

  if (resolvedFastApiUrl) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const upstream = await fetchImpl(`${resolvedFastApiUrl}/api/v1/reviews/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const contentType = upstream.headers.get('content-type') || '';
      const rawText = await upstream.text();
      let upstreamBody: Record<string, unknown> | null = null;
      if (rawText.trim() && (contentType.includes('application/json') || rawText.trim().startsWith('{'))) {
        try {
          const parsed = JSON.parse(rawText) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            upstreamBody = parsed as Record<string, unknown>;
          }
        } catch {
          upstreamBody = null;
        }
      }

      if (!upstream.ok || !upstreamBody || !Array.isArray(upstreamBody.findings)) {
        const formatted = formatFastApiErrorDetail(upstreamBody, upstream.status || 502);
        return {
          ok: false,
          statusCode: upstream.ok ? 502 : upstream.status || 502,
          code: !upstreamBody ? 'FASTAPI_INVALID_RESPONSE' : formatted.code,
          message: formatted.message,
          line: formatted.line,
          column: formatted.column,
        };
      }
      return { ok: true, data: upstreamBody };
    } catch {
      return {
        ok: false,
        statusCode: 502,
        code: 'FASTAPI_UNREACHABLE',
        message: 'Configured FastAPI backend is unreachable.',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  try {
    const result = await runPythonAstAnalyzer(payload);
    if (!result.ok || !result.data) {
      return {
        ok: false,
        statusCode: result.error?.statusCode || 422,
        code: result.error?.code || 'ANALYSIS_ERROR',
        message: result.error?.message || 'Python AST analyzer returned an error.',
        line: result.error?.line,
        column: result.error?.column,
      };
    }
    return { ok: true, data: result.data };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown analyzer error';
    console.error('[PRism Python Bridge Error]', message);
    if (message === 'ANALYSIS_TIMEOUT') {
      return {
        ok: false,
        statusCode: 504,
        code: 'ANALYSIS_TIMEOUT',
        message: 'Python 3.11 AST Engine exceeded the 5s execution timeout.',
      };
    }
    return {
      ok: false,
      statusCode: 500,
      code: 'BRIDGE_ERROR',
      message: 'Failed to execute Python 3.11 AST Engine.',
    };
  }
}
