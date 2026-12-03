import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import {
  decryptGitHubToken,
  encryptGitHubToken,
  FALLBACK_SESSION_HEADER,
  SESSION_COOKIE_NAME,
  signSessionId,
} from './githubAuth.ts';
import {
  classifyFindingsAgainstDiff,
  classifyRepoFile,
  comparePullRequestFileRevisions,
  getRepositoryFileSource,
  getRepositoryPullRequest,
  getRepositoryPullRequestFiles,
  getRepositoryTree,
  GITHUB_API_BASE,
  GitHubApiError,
  listBranchCommits,
  listRepositoryBranches,
  listRepositoryPullRequests,
  listUserRepositories,
  MAX_FILE_PATCH_BYTES,
  MAX_GITHUB_API_RESPONSE_BYTES,
  MAX_PR_ANALYZE_FILES,
  MAX_PR_FILES_PAGE,
  MAX_PR_FILES_PER_PAGE,
  MAX_PR_FILES_RESPONSE_BYTES,
  MAX_PR_PAGE,
  MAX_PR_PER_PAGE,
  MAX_SOURCE_FILE_BYTES,
  parseGitHubLinkHeader,
  parsePaginationParams,
  registerGitHubBrowseRoutes,
  validateBranchName,
  validateCommitSha,
  validateOwnerOrRepoName,
  validatePullRequestNumber,
  validatePullRequestState,
  validateRepoFilePath,
} from './githubClient.ts';
import type { AnalysisRun, CodeFinding, PullRequestAnalyzeResponse } from '../src/types.ts';
import { GeminiExplainerError } from './geminiExplainer.ts';
import {
  isBinaryDiffPatch,
  parseUnifiedDiff,
  UnifiedDiffParseError,
} from './unifiedDiffParser.ts';
import { executePythonAnalysisBridge, resolveExternalFastApiUrl } from './pythonBridge.ts';
import { ReviewStore, type StoredGitHubSessionRecord } from './reviewStore.ts';

function makeTestEnv(overrides: Partial<NodeJS.ProcessEnv> = {}): NodeJS.ProcessEnv {
  return {
    APP_URL: 'https://ais-dev-antfiqu6rutekbvyw3z2b7-597128614665.asia-east1.run.app',
    SHARED_APP_URL: 'https://ais-pre-antfiqu6rutekbvyw3z2b7-597128614665.asia-east1.run.app',
    GITHUB_CLIENT_ID: 'Iv1.testclientid123',
    GITHUB_CLIENT_SECRET: 'test-client-secret-value',
    GITHUB_TOKEN_SECRET: 'dedicated-token-encryption-secret-32chars-min',
    SESSION_SECRET: 'separate-hmac-session-signing-secret-32chars',
    ...overrides,
  };
}

async function createStoreAndSession(opts?: {
  accessToken?: string;
  refreshToken?: string | null;
  tokenExpiresAt?: string | null;
}): Promise<{
  dir: string;
  store: ReviewStore;
  env: NodeJS.ProcessEnv;
  session: StoredGitHubSessionRecord;
  signedSessionToken: string;
}> {
  const dir = mkdtempSync(join(tmpdir(), 'prism-gh-client-test-'));
  const store = new ReviewStore(join(dir, 'reviews.db'));
  const env = makeTestEnv();
  const now = new Date();
  const expires = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
  const accessToken = opts?.accessToken ?? 'ghu_secretReadOnlyGitHubToken_12345';

  const session: StoredGitHubSessionRecord = {
    sessionId: 'sess-phase2-test-001',
    githubUserId: 4242,
    login: 'octo-reviewer',
    displayName: 'Octo Reviewer',
    avatarUrl: 'https://avatars.githubusercontent.com/u/4242?v=4',
    tokenType: 'bearer',
    accessTokenEnc: encryptGitHubToken(
      accessToken,
      env.GITHUB_TOKEN_SECRET!,
      env.SESSION_SECRET!
    ),
    refreshTokenEnc:
      opts?.refreshToken === undefined || opts?.refreshToken === null
        ? null
        : encryptGitHubToken(
            opts.refreshToken,
            env.GITHUB_TOKEN_SECRET!,
            env.SESSION_SECRET!
          ),
    scopes: ['contents:read', 'metadata:read'],
    tokenExpiresAt: opts?.tokenExpiresAt ?? null,
    expiresAt: expires,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };

  await store.upsertGitHubSession(session);
  const signedSessionToken = signSessionId(session.sessionId, env.SESSION_SECRET!);
  return { dir, store, env, session, signedSessionToken };
}

test('Phase 2 input validators reject traversal, slashes, control chars, and invalid pagination', () => {
  assert.equal(validateOwnerOrRepoName('octo-org', 'owner'), 'octo-org');
  assert.equal(validateOwnerOrRepoName('prism.py_v2', 'repo'), 'prism.py_v2');

  for (const bad of ['', '.', '..', 'a..b', 'org/repo', 'org\\repo', '-leading']) {
    assert.throws(
      () => validateOwnerOrRepoName(bad, 'repo'),
      (err: unknown) => err instanceof GitHubApiError && err.code === 'INVALID_REPOSITORY_IDENTIFIER'
    );
  }

  assert.equal(validateBranchName('main'), 'main');
  assert.equal(validateBranchName('feature/phase-2.1'), 'feature/phase-2.1');

  for (const badBranch of ['', '/main', 'main/', 'a..b', 'foo\\bar', 'main?x=1', 'main#frag', 'bad branch']) {
    assert.throws(
      () => validateBranchName(badBranch),
      (err: unknown) => err instanceof GitHubApiError && err.code === 'INVALID_BRANCH_NAME'
    );
  }

  assert.deepEqual(parsePaginationParams({ page: '2', perPage: '15' }), { page: 2, perPage: 15 });
  assert.throws(
    () => parsePaginationParams({ page: '0' }),
    (err: unknown) => err instanceof GitHubApiError && err.code === 'INVALID_PAGINATION'
  );
  assert.throws(
    () => parsePaginationParams({ perPage: '500', maxPerPage: 100 }),
    (err: unknown) => err instanceof GitHubApiError && err.code === 'INVALID_PAGINATION'
  );
});

test('parseGitHubLinkHeader extracts next, prev, and last page numbers cleanly', () => {
  const link =
    '<https://api.github.com/user/repos?page=3&per_page=10>; rel="next", ' +
    '<https://api.github.com/user/repos?page=5&per_page=10>; rel="last", ' +
    '<https://api.github.com/user/repos?page=1&per_page=10>; rel="prev"';

  const mid = parseGitHubLinkHeader(link, 2, 10);
  assert.equal(mid.page, 2);
  assert.equal(mid.perPage, 10);
  assert.equal(mid.hasNextPage, true);
  assert.equal(mid.hasPrevPage, true);
  assert.equal(mid.nextPage, 3);
  assert.equal(mid.prevPage, 1);
  assert.equal(mid.lastPage, 5);

  const end = parseGitHubLinkHeader(
    '<https://api.github.com/user/repos?page=4&per_page=10>; rel="prev"',
    5,
    10
  );
  assert.equal(end.hasNextPage, false);
  assert.equal(end.hasPrevPage, true);
  assert.equal(end.nextPage, null);
  assert.equal(end.prevPage, 4);
});

test('listUserRepositories maps metadata, preserves Link pagination, and filters via search query', async () => {
  const { dir, store, env, session } = await createStoreAndSession();
  try {
    const seenUrls: string[] = [];
    const seenMethods: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      seenUrls.push(url);
      seenMethods.push(init?.method || 'GET');
      assert.equal(
        (init?.headers as Record<string, string>)?.Authorization,
        'Bearer ghu_secretReadOnlyGitHubToken_12345'
      );

      if (url.includes('per_page=100')) {
        return new Response(
          JSON.stringify([
            {
              id: 1,
              name: 'prism-engine',
              full_name: 'octo-org/prism-engine',
              owner: { login: 'octo-org' },
              description: 'Deterministic Python AST reviewer',
              visibility: 'private',
              private: true,
              default_branch: 'main',
              updated_at: '2026-03-15T10:00:00Z',
              html_url: 'https://github.com/octo-org/prism-engine',
              language: 'Python',
            },
            {
              id: 2,
              name: 'marketing-site',
              full_name: 'octo-org/marketing-site',
              owner: { login: 'octo-org' },
              description: 'Static landing site',
              visibility: 'public',
              private: false,
              default_branch: 'main',
              updated_at: '2026-03-14T10:00:00Z',
              html_url: 'https://github.com/octo-org/marketing-site',
              language: 'TypeScript',
            },
            {
              id: 3,
              name: 'ast-rules',
              full_name: 'octo-org/ast-rules',
              owner: { login: 'octo-org' },
              description: 'Custom AST policy definitions',
              visibility: 'internal',
              private: true,
              default_branch: 'develop',
              updated_at: '2026-03-13T10:00:00Z',
              html_url: 'https://github.com/octo-org/ast-rules',
              language: 'Python',
            },
          ]),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'x-ratelimit-remaining': '4991',
              'x-ratelimit-reset': '1770000000',
            },
          }
        );
      }

      return new Response(
        JSON.stringify([
          {
            id: 101,
            name: 'api-gateway',
            full_name: 'octo-reviewer/api-gateway',
            owner: { login: 'octo-reviewer' },
            description: 'FastAPI gateway',
            visibility: 'private',
            private: true,
            default_branch: 'main',
            updated_at: '2026-03-16T08:00:00Z',
            html_url: 'https://github.com/octo-reviewer/api-gateway',
            language: 'Python',
          },
        ]),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            Link: `<${GITHUB_API_BASE}/user/repos?page=2&per_page=10>; rel="next", <${GITHUB_API_BASE}/user/repos?page=3&per_page=10>; rel="last"`,
            'x-ratelimit-remaining': '4992',
          },
        }
      );
    };

    // Unfiltered page 1
    const page1 = await listUserRepositories({
      store,
      session,
      page: 1,
      perPage: 10,
      env,
      fetchImpl: mockFetch,
    });
    assert.deepEqual(seenMethods, ['GET']);
    assert.equal(page1.filteredByQuery, false);
    assert.equal(page1.repositories.length, 1);
    assert.equal(page1.repositories[0].fullName, 'octo-reviewer/api-gateway');
    assert.equal(page1.repositories[0].visibility, 'private');
    assert.equal(page1.repositories[0].defaultBranch, 'main');
    assert.equal(page1.pagination.hasNextPage, true);
    assert.equal(page1.pagination.lastPage, 3);
    assert.equal(page1.rateLimit.remaining, 4992);

    // Filtered query search
    const searched = await listUserRepositories({
      store,
      session,
      q: 'AST',
      page: 1,
      perPage: 1,
      env,
      fetchImpl: mockFetch,
    });
    assert.equal(searched.filteredByQuery, true);
    assert.equal(searched.pagination.totalCount, 2);
    assert.equal(searched.pagination.lastPage, 2);
    assert.equal(searched.pagination.hasNextPage, true);
    assert.equal(searched.repositories[0].fullName, 'octo-org/prism-engine');

    const searchedPage2 = await listUserRepositories({
      store,
      session,
      q: 'AST',
      page: 2,
      perPage: 1,
      env,
      fetchImpl: mockFetch,
    });
    assert.equal(searchedPage2.repositories[0].fullName, 'octo-org/ast-rules');
    assert.equal(searchedPage2.repositories[0].visibility, 'internal');
    assert.equal(searchedPage2.pagination.hasNextPage, false);
    assert.equal(searchedPage2.pagination.hasPrevPage, true);
    assert.ok(seenUrls.every((u) => u.startsWith(GITHUB_API_BASE)));
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('listRepositoryBranches and listBranchCommits map real GitHub metadata cleanly', async () => {
  const { dir, store, env, session } = await createStoreAndSession();
  try {
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/branches?')) {
        return new Response(
          JSON.stringify([
            { name: 'main', commit: { sha: 'abc1234567890' }, protected: true },
            { name: 'feature/ast-rules', commit: { sha: 'def9876543210' }, protected: false },
          ]),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'x-ratelimit-remaining': '4980',
            },
          }
        );
      }
      assert.ok(url.includes('/commits?'));
      assert.ok(url.includes('sha=feature%2Fast-rules'));
      return new Response(
        JSON.stringify([
          {
            sha: 'def9876543210abcdef',
            html_url: 'https://github.com/octo-org/prism-engine/commit/def9876543210abcdef',
            commit: {
              message: 'feat: add deterministic AST rule\n\nExtended body details',
              author: {
                name: 'Ada Lovelace',
                date: '2026-03-16T12:34:56Z',
              },
            },
            author: {
              login: 'ada-lovelace',
            },
          },
        ]),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            Link: `<${GITHUB_API_BASE}/repos/octo-org/prism-engine/commits?sha=feature%2Fast-rules&page=2>; rel="next"`,
            'x-ratelimit-remaining': '4979',
          },
        }
      );
    };

    const branchRes = await listRepositoryBranches({
      store,
      session,
      owner: 'octo-org',
      repo: 'prism-engine',
      env,
      fetchImpl: mockFetch,
    });
    assert.equal(branchRes.branches.length, 2);
    assert.equal(branchRes.branches[0].name, 'main');
    assert.equal(branchRes.branches[0].isProtected, true);
    assert.equal(branchRes.branches[1].name, 'feature/ast-rules');

    const commitRes = await listBranchCommits({
      store,
      session,
      owner: 'octo-org',
      repo: 'prism-engine',
      branch: 'feature/ast-rules',
      env,
      fetchImpl: mockFetch,
    });
    assert.equal(commitRes.branch, 'feature/ast-rules');
    assert.equal(commitRes.commits.length, 1);
    assert.equal(commitRes.commits[0].shortSha, 'def9876');
    assert.equal(commitRes.commits[0].headline, 'feat: add deterministic AST rule');
    assert.equal(commitRes.commits[0].authorName, 'Ada Lovelace');
    assert.equal(commitRes.commits[0].authorLogin, 'ada-lovelace');
    assert.equal(commitRes.commits[0].date, '2026-03-16T12:34:56Z');
    assert.equal(commitRes.pagination.hasNextPage, true);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 2 error handling: refreshes 401 when refreshToken exists, deletes expired session otherwise, and maps 429/403/404', async () => {
  // Case 1: Refresh succeeds transparently
  {
    const { dir, store, env, session } = await createStoreAndSession({
      accessToken: 'ghu_staleToken',
      refreshToken: 'ghr_validRefresh',
    });
    try {
      let apiCalls = 0;
      const mockFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === 'https://github.com/login/oauth/access_token') {
          return new Response(
            JSON.stringify({
              access_token: 'ghu_freshToken999',
              refresh_token: 'ghr_rotatedRefresh999',
              token_type: 'bearer',
              expires_in: 28800,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        apiCalls += 1;
        if (apiCalls === 1) {
          return new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 });
        }
        assert.equal(
          (init?.headers as Record<string, string>)?.Authorization,
          'Bearer ghu_freshToken999'
        );
        return new Response(JSON.stringify([]), { status: 200 });
      };

      const res = await listUserRepositories({ store, session, env, fetchImpl: mockFetch });
      assert.equal(res.repositories.length, 0);
      assert.equal(apiCalls, 2);

      const updated = await store.getGitHubSession(session.sessionId);
      assert.ok(updated);
      assert.equal(
        decryptGitHubToken(updated.accessTokenEnc, env.GITHUB_TOKEN_SECRET!, env.SESSION_SECRET!),
        'ghu_freshToken999'
      );
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Case 2: Unrecoverable 401 deletes SQLite session and throws GITHUB_TOKEN_EXPIRED
  {
    const { dir, store, env, session } = await createStoreAndSession({ refreshToken: null });
    try {
      const mockFetch: typeof fetch = async () =>
        new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 });
      await assert.rejects(
        () => listUserRepositories({ store, session, env, fetchImpl: mockFetch }),
        (err: unknown) => err instanceof GitHubApiError && err.code === 'GITHUB_TOKEN_EXPIRED'
      );
      assert.equal(await store.getGitHubSession(session.sessionId), null);
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Case 3: Rate limit (403 with remaining=0), Permission Denied (403), Not Found (404)
  {
    const { dir, store, env, session } = await createStoreAndSession();
    try {
      await assert.rejects(
        () =>
          listUserRepositories({
            store,
            session,
            env,
            fetchImpl: async () =>
              new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
                status: 403,
                headers: {
                  'x-ratelimit-remaining': '0',
                  'x-ratelimit-reset': '1770003600',
                },
              }),
          }),
        (err: unknown) =>
          err instanceof GitHubApiError &&
          err.statusCode === 429 &&
          err.code === 'GITHUB_RATE_LIMITED' &&
          Boolean(err.rateLimitResetAt)
      );

      await assert.rejects(
        () =>
          listRepositoryBranches({
            store,
            session,
            owner: 'octo-org',
            repo: 'locked-repo',
            env,
            fetchImpl: async () =>
              new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), {
                status: 403,
                headers: { 'x-ratelimit-remaining': '4000' },
              }),
          }),
        (err: unknown) =>
          err instanceof GitHubApiError &&
          err.statusCode === 403 &&
          err.code === 'GITHUB_PERMISSION_DENIED'
      );

      await assert.rejects(
        () =>
          listBranchCommits({
            store,
            session,
            owner: 'octo-org',
            repo: 'missing-repo',
            branch: 'main',
            env,
            fetchImpl: async () =>
              new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 }),
          }),
        (err: unknown) =>
          err instanceof GitHubApiError &&
          err.statusCode === 404 &&
          err.code === 'GITHUB_RESOURCE_NOT_FOUND'
      );
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('Express HTTP API enforces authentication, supports cookie + fallback header, and never exposes tokens', async () => {
  const { dir, store, env, session, signedSessionToken } = await createStoreAndSession({
    accessToken: 'ghu_superSecretDoNotLeakInHttpResponses',
  });

  const app = express();
  registerGitHubBrowseRoutes(app, store, {
    env,
    fetchImpl: async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/branches?')) {
        return new Response(
          JSON.stringify([{ name: 'main', commit: { sha: '111122223333' }, protected: true }]),
          { status: 200 }
        );
      }
      if (url.includes('/commits?')) {
        return new Response(
          JSON.stringify([
            {
              sha: '1111222233334444',
              commit: {
                message: 'chore: verify phase 2 api',
                author: { name: 'PRism Bot', date: '2026-03-16T09:00:00Z' },
              },
              author: { login: 'prism-bot' },
            },
          ]),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify([
          {
            id: 77,
            name: 'demo-py',
            full_name: 'octo-reviewer/demo-py',
            owner: { login: 'octo-reviewer' },
            description: 'Live test repository',
            visibility: 'private',
            private: true,
            default_branch: 'main',
            updated_at: '2026-03-16T09:00:00Z',
          },
        ]),
        { status: 200, headers: { 'x-ratelimit-remaining': '4999' } }
      );
    },
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolvePromise) => {
    const s = app.listen(0, '127.0.0.1', () => resolvePromise(s));
  });

  try {
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Disconnected -> 401 GITHUB_SESSION_REQUIRED
    const unauthRes = await fetch(`${baseUrl}/api/v1/github/repositories`);
    assert.equal(unauthRes.status, 401);
    const unauthBody = (await unauthRes.json()) as { code: string };
    assert.equal(unauthBody.code, 'GITHUB_SESSION_REQUIRED');

    // 2. Cookie authentication -> 200, no GitHub token leaked
    const cookieRes = await fetch(`${baseUrl}/api/v1/github/repositories`, {
      headers: {
        Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}`,
      },
    });
    assert.equal(cookieRes.status, 200);
    const cookieText = await cookieRes.text();
    assert.ok(!cookieText.includes('ghu_superSecretDoNotLeakInHttpResponses'));
    assert.ok(!cookieText.includes(session.accessTokenEnc));
    const parsedRepos = JSON.parse(cookieText) as {
      repositories: Array<{ fullName: string }>;
    };
    assert.equal(parsedRepos.repositories[0].fullName, 'octo-reviewer/demo-py');

    // 3. Fallback header authentication -> 200 for branches & commits
    const branchesRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/octo-reviewer/demo-py/branches`,
      {
        headers: {
          [FALLBACK_SESSION_HEADER]: signedSessionToken,
        },
      }
    );
    assert.equal(branchesRes.status, 200);
    const branchesBody = (await branchesRes.json()) as {
      branches: Array<{ name: string; isProtected: boolean }>;
    };
    assert.equal(branchesBody.branches[0].name, 'main');
    assert.equal(branchesBody.branches[0].isProtected, true);

    const commitsRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/octo-reviewer/demo-py/commits?branch=main`,
      {
        headers: {
          [FALLBACK_SESSION_HEADER]: signedSessionToken,
        },
      }
    );
    assert.equal(commitsRes.status, 200);
    const commitsBody = (await commitsRes.json()) as {
      commits: Array<{ shortSha: string; headline: string }>;
    };
    assert.equal(commitsBody.commits[0].shortSha, '1111222');
    assert.equal(commitsBody.commits[0].headline, 'chore: verify phase 2 api');

    // 4. Missing branch param returns 400
    const badBranchRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/octo-reviewer/demo-py/commits`,
      {
        headers: {
          [FALLBACK_SESSION_HEADER]: signedSessionToken,
        },
      }
    );
    assert.equal(badBranchRes.status, 400);
  } finally {
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const SAMPLE_COMMIT_SHA = 'a'.repeat(40);
const SAMPLE_BLOB_SHA = 'b'.repeat(40);

test('Phase 3 SHA, path traversal, and file classification validators reject unsafe inputs', () => {
  assert.equal(validateCommitSha(SAMPLE_COMMIT_SHA.toUpperCase()), SAMPLE_COMMIT_SHA);
  assert.equal(validateCommitSha('0123456789abcdef'.repeat(4)), '0123456789abcdef'.repeat(4));

  for (const badSha of ['', 'main', 'HEAD', 'refs/heads/main', 'abc1234', 'z'.repeat(40)]) {
    assert.throws(
      () => validateCommitSha(badSha),
      (err: unknown) => err instanceof GitHubApiError && err.code === 'INVALID_COMMIT_SHA'
    );
  }

  assert.equal(validateRepoFilePath('scripts/parser.py'), 'scripts/parser.py');
  for (const badPath of [
    '',
    '/etc/passwd',
    'scripts/',
    '../secrets.py',
    'scripts/../main.py',
    'scripts\\main.py',
    'scripts/%2e%2e/main.py',
    'scripts/main.py?raw=1',
    'scripts/main.py#L1',
    'scripts/\x00evil.py',
  ]) {
    assert.throws(
      () => validateRepoFilePath(badPath),
      (err: unknown) => err instanceof GitHubApiError && err.code === 'INVALID_FILE_PATH'
    );
  }

  assert.deepEqual(classifyRepoFile('scripts/analyzer.py'), {
    isSupportedPython: true,
    isBinaryExtension: false,
    languageLabel: 'Python',
  });
  assert.deepEqual(classifyRepoFile('app/MainActivity.kt'), {
    isSupportedPython: false,
    isBinaryExtension: false,
    languageLabel: 'Kotlin',
  });
  assert.deepEqual(classifyRepoFile('assets/logo.png'), {
    isSupportedPython: false,
    isBinaryExtension: true,
    languageLabel: 'Binary',
  });
});

test('Phase 3 getRepositoryTree sorts entries, counts Python files, supports lazy subtrees, and enforces 5 MB limit', async () => {
  const { dir, store, env, session } = await createStoreAndSession();
  try {
    const seenUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      seenUrls.push(url);

      if (url.includes('recursive=1') && url.includes(SAMPLE_COMMIT_SHA)) {
        return new Response(
          JSON.stringify({
            sha: 'c'.repeat(40),
            truncated: false,
            tree: [
              { path: 'README.md', mode: '100644', type: 'blob', sha: '1'.repeat(40), size: 320 },
              { path: 'scripts', mode: '040000', type: 'tree', sha: '2'.repeat(40) },
              { path: 'scripts/vuln.py', mode: '100644', type: 'blob', sha: SAMPLE_BLOB_SHA, size: 512 },
              { path: 'app/MainActivity.kt', mode: '100644', type: 'blob', sha: '3'.repeat(40), size: 900 },
              { path: 'assets/logo.png', mode: '100644', type: 'blob', sha: '4'.repeat(40), size: 4096 },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json', 'x-ratelimit-remaining': '4950' } }
        );
      }

      if (url.includes(`/git/trees/${'2'.repeat(40)}`) && !url.includes('recursive=1')) {
        return new Response(
          JSON.stringify({
            sha: '2'.repeat(40),
            truncated: false,
            tree: [
              { path: 'nested.py', mode: '100644', type: 'blob', sha: '5'.repeat(40), size: 120 },
            ],
          }),
          { status: 200 }
        );
      }

      return new Response('x'.repeat(MAX_GITHUB_API_RESPONSE_BYTES + 100), {
        status: 200,
        headers: { 'Content-Length': String(MAX_GITHUB_API_RESPONSE_BYTES + 100) },
      });
    };

    const tree = await getRepositoryTree({
      store,
      session,
      owner: 'octo-org',
      repo: 'DocuMind-Android',
      commitSha: SAMPLE_COMMIT_SHA,
      env,
      fetchImpl: mockFetch,
    });

    assert.equal(tree.totalCount, 5);
    assert.equal(tree.pythonFileCount, 1);
    assert.equal(tree.entries[0].type, 'tree');
    assert.equal(tree.entries[0].path, 'scripts');
    assert.equal(tree.entries.find((e) => e.path === 'scripts/vuln.py')?.isSupportedPython, true);
    assert.equal(tree.entries.find((e) => e.path === 'app/MainActivity.kt')?.languageLabel, 'Kotlin');
    assert.equal(tree.entries.find((e) => e.path === 'assets/logo.png')?.languageLabel, 'Binary');

    // Lazy non-recursive subtree call
    const lazyTree = await getRepositoryTree({
      store,
      session,
      owner: 'octo-org',
      repo: 'DocuMind-Android',
      commitSha: SAMPLE_COMMIT_SHA,
      treeSha: '2'.repeat(40),
      recursive: false,
      env,
      fetchImpl: mockFetch,
    });
    assert.equal(lazyTree.entries.length, 1);
    assert.equal(lazyTree.entries[0].path, 'nested.py');

    // Oversized upstream response rejected cleanly
    await assert.rejects(
      () =>
        getRepositoryTree({
          store,
          session,
          owner: 'octo-org',
          repo: 'DocuMind-Android',
          commitSha: '9'.repeat(40),
          env,
          fetchImpl: mockFetch,
        }),
      (err: unknown) => err instanceof GitHubApiError && err.code === 'GITHUB_RESPONSE_TOO_LARGE'
    );
    assert.ok(seenUrls[0].includes(`/git/trees/${SAMPLE_COMMIT_SHA}?recursive=1`));
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 3 getRepositoryFileSource pins commitSha and enforces Python-only, UTF-8/binary, directory, and 200 KB limits', async () => {
  const { dir, store, env, session } = await createStoreAndSession();
  try {
    await assert.rejects(
      () =>
        getRepositoryFileSource({
          store,
          session,
          owner: 'octo-org',
          repo: 'DocuMind-Android',
          commitSha: SAMPLE_COMMIT_SHA,
          path: 'app/MainActivity.kt',
          env,
        }),
      (err: unknown) => err instanceof GitHubApiError && err.statusCode === 422 && err.code === 'UNSUPPORTED_FILE_LANGUAGE'
    );

    await assert.rejects(
      () =>
        getRepositoryFileSource({
          store,
          session,
          owner: 'octo-org',
          repo: 'DocuMind-Android',
          commitSha: SAMPLE_COMMIT_SHA,
          path: 'assets/logo.png',
          env,
        }),
      (err: unknown) => err instanceof GitHubApiError && err.statusCode === 422 && err.code === 'BINARY_FILE_UNSUPPORTED'
    );

    // Oversized > 200 KB Python file rejected
    await assert.rejects(
      () =>
        getRepositoryFileSource({
          store,
          session,
          owner: 'octo-org',
          repo: 'DocuMind-Android',
          commitSha: SAMPLE_COMMIT_SHA,
          path: 'scripts/oversized.py',
          env,
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                type: 'file',
                encoding: 'base64',
                size: MAX_SOURCE_FILE_BYTES + 1,
                path: 'scripts/oversized.py',
                sha: SAMPLE_BLOB_SHA,
              }),
              { status: 200 }
            ),
        }),
      (err: unknown) => err instanceof GitHubApiError && err.statusCode === 413 && err.code === 'FILE_TOO_LARGE'
    );

    // NUL byte inside .py rejected as binary
    await assert.rejects(
      () =>
        getRepositoryFileSource({
          store,
          session,
          owner: 'octo-org',
          repo: 'DocuMind-Android',
          commitSha: SAMPLE_COMMIT_SHA,
          path: 'scripts/nul.py',
          env,
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                type: 'file',
                encoding: 'base64',
                size: 5,
                content: Buffer.from([0x61, 0x00, 0x62]).toString('base64'),
                sha: SAMPLE_BLOB_SHA,
              }),
              { status: 200 }
            ),
        }),
      (err: unknown) => err instanceof GitHubApiError && err.statusCode === 422 && err.code === 'BINARY_FILE_UNSUPPORTED'
    );

    // Directory array response rejected
    await assert.rejects(
      () =>
        getRepositoryFileSource({
          store,
          session,
          owner: 'octo-org',
          repo: 'DocuMind-Android',
          commitSha: SAMPLE_COMMIT_SHA,
          path: 'scripts/dir.py',
          env,
          fetchImpl: async () => new Response(JSON.stringify([{ name: 'a.py' }]), { status: 200 }),
        }),
      (err: unknown) => err instanceof GitHubApiError && err.statusCode === 400 && err.code === 'PATH_NOT_A_FILE'
    );

    // Valid .py source fetched strictly via ?ref=<commitSha>
    let fetchedUrl = '';
    const sourceCode = 'def run(x):\n    return eval(x)\n';
    const fileRes = await getRepositoryFileSource({
      store,
      session,
      owner: 'octo-org',
      repo: 'DocuMind-Android',
      commitSha: SAMPLE_COMMIT_SHA,
      path: 'scripts/vuln.py',
      branch: 'main',
      env,
      fetchImpl: async (input) => {
        fetchedUrl = typeof input === 'string' ? input : input.toString();
        return new Response(
          JSON.stringify({
            type: 'file',
            encoding: 'base64',
            size: Buffer.byteLength(sourceCode, 'utf-8'),
            name: 'vuln.py',
            path: 'scripts/vuln.py',
            sha: SAMPLE_BLOB_SHA,
            content: Buffer.from(sourceCode, 'utf-8').toString('base64'),
            html_url: `https://github.com/octo-org/DocuMind-Android/blob/${SAMPLE_COMMIT_SHA}/scripts/vuln.py`,
          }),
          { status: 200, headers: { 'x-ratelimit-remaining': '4910' } }
        );
      },
    });

    assert.ok(fetchedUrl.includes(`?ref=${SAMPLE_COMMIT_SHA}`));
    assert.equal(fileRes.repoFullName, 'octo-org/DocuMind-Android');
    assert.equal(fileRes.commitSha, SAMPLE_COMMIT_SHA);
    assert.equal(fileRes.sha, SAMPLE_BLOB_SHA);
    assert.equal(fileRes.branch, 'main');
    assert.equal(fileRes.content, sourceCode);
    assert.equal(fileRes.linesCount, 3);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 3 Express HTTP endpoints execute real Python AST analysis, respect rules, stamp SQLite provenance, and never leak tokens', async () => {
  const { dir, store, env, session, signedSessionToken } = await createStoreAndSession({
    accessToken: 'ghu_phase3SecretTokenMustNeverLeak',
  });

  const vulnerablePy = [
    'import sqlite3',
    '',
    'def get_user(conn, user_input):',
    '    cursor = conn.cursor()',
    '    cursor.execute(f"SELECT * FROM users WHERE name = \'{user_input}\'")',
    '    try:',
    '        return eval(user_input)',
    '    except:',
    '        return None',
    '',
  ].join('\n');

  const app = express();
  app.use(express.json());
  registerGitHubBrowseRoutes(app, store, {
    env,
    analyzePython: executePythonAnalysisBridge,
    fetchImpl: async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes(`/git/trees/${SAMPLE_COMMIT_SHA}`)) {
        return new Response(
          JSON.stringify({
            sha: 'c'.repeat(40),
            truncated: false,
            tree: [
              { path: 'scripts/vuln.py', mode: '100644', type: 'blob', sha: SAMPLE_BLOB_SHA, size: vulnerablePy.length },
              { path: 'app/MainActivity.kt', mode: '100644', type: 'blob', sha: '3'.repeat(40), size: 200 },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.includes(`/contents/scripts/vuln.py?ref=${SAMPLE_COMMIT_SHA}`)) {
        return new Response(
          JSON.stringify({
            type: 'file',
            encoding: 'base64',
            size: Buffer.byteLength(vulnerablePy, 'utf-8'),
            name: 'vuln.py',
            path: 'scripts/vuln.py',
            sha: SAMPLE_BLOB_SHA,
            content: Buffer.from(vulnerablePy, 'utf-8').toString('base64'),
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ message: 'Unexpected URL' }), { status: 404 });
    },
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolvePromise) => {
    const s = app.listen(0, '127.0.0.1', () => resolvePromise(s));
  });

  try {
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Unauthenticated analyze blocked
    const unauthAnalyze = await fetch(
      `${baseUrl}/api/v1/github/repositories/octo-reviewer/DocuMind-Android/analyze`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ commitSha: SAMPLE_COMMIT_SHA, path: 'scripts/vuln.py' }),
      }
    );
    assert.equal(unauthAnalyze.status, 401);

    // Tree fetch works with cookie
    const treeRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/octo-reviewer/DocuMind-Android/tree?commitSha=${SAMPLE_COMMIT_SHA}`,
      {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}` },
      }
    );
    assert.equal(treeRes.status, 200);
    const treeBody = (await treeRes.json()) as { pythonFileCount: number; entries: unknown[] };
    assert.equal(treeBody.pythonFileCount, 1);
    assert.equal(treeBody.entries.length, 2);

    // Reject unpinned branch ref in /file
    const badRefRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/octo-reviewer/DocuMind-Android/file?commitSha=main&path=scripts/vuln.py`,
      {
        headers: { [FALLBACK_SESSION_HEADER]: signedSessionToken },
      }
    );
    assert.equal(badRefRes.status, 400);

    // Run full AST analysis with SEC-PY-002 + REL-PY-001 enabled, SQL rule omitted
    const analyzeRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/octo-reviewer/DocuMind-Android/analyze`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}`,
        },
        body: JSON.stringify({
          commitSha: SAMPLE_COMMIT_SHA,
          path: 'scripts/vuln.py',
          branch: 'main',
          enabled_rule_ids: ['SEC-PY-002', 'REL-PY-011'],
          rule_severities: { 'SEC-PY-002': 'critical', 'REL-PY-011': 'high' },
        }),
      }
    );
    assert.equal(analyzeRes.status, 200);
    const rawBody = await analyzeRes.text();
    assert.ok(!rawBody.includes('ghu_phase3SecretTokenMustNeverLeak'));
    assert.ok(!rawBody.includes(session.accessTokenEnc));

    const run = JSON.parse(rawBody) as {
      id: string;
      fileName: string;
      sourceType: string;
      repoFullName: string;
      branch: string;
      commitSha: string;
      filePath: string;
      sourceRevision: string;
      findings: Array<{ ruleId: string; severity: string; line: number }>;
    };

    assert.equal(run.sourceType, 'github');
    assert.equal(run.repoFullName, 'octo-reviewer/DocuMind-Android');
    assert.equal(run.branch, 'main');
    assert.equal(run.commitSha, SAMPLE_COMMIT_SHA);
    assert.equal(run.filePath, 'scripts/vuln.py');
    assert.equal(run.fileName, 'scripts/vuln.py');
    assert.equal(run.sourceRevision, SAMPLE_BLOB_SHA);

    const ruleIds = run.findings.map((f) => f.ruleId);
    assert.ok(ruleIds.includes('SEC-PY-002'));
    assert.ok(ruleIds.includes('REL-PY-011'));
    assert.ok(!ruleIds.includes('SEC-PY-001')); // disabled in enabled_rule_ids
    assert.equal(run.findings.find((f) => f.ruleId === 'REL-PY-011')?.severity, 'high');

    // Verify persisted in DB with full provenance
    const restored = await store.getReviewById(run.id);
    assert.ok(restored);
    assert.equal(restored.summary.sourceType, 'github');
    assert.equal(restored.summary.repoFullName, 'octo-reviewer/DocuMind-Android');
    assert.equal(restored.summary.commitSha, SAMPLE_COMMIT_SHA);
    assert.equal(restored.summary.sourceRevision, SAMPLE_BLOB_SHA);
    assert.equal(restored.analysisRun.filePath, 'scripts/vuln.py');
  } finally {
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Regression: resolveExternalFastApiUrl rejects self-proxy APP_URL / sibling preview / localhost origins', () => {
  const appUrl = 'https://ais-dev-antfiqu6rutekbvyw3z2b7-597128614665.asia-east1.run.app';
  const preUrl = 'https://ais-pre-antfiqu6rutekbvyw3z2b7-597128614665.asia-east1.run.app';

  assert.equal(
    resolveExternalFastApiUrl({
      APP_URL: appUrl,
      PRISM_FASTAPI_URL: appUrl,
      PORT: '3000',
    }),
    ''
  );
  assert.equal(
    resolveExternalFastApiUrl({
      APP_URL: appUrl,
      PRISM_FASTAPI_URL: preUrl,
      PORT: '3000',
    }),
    ''
  );
  assert.equal(
    resolveExternalFastApiUrl({
      APP_URL: appUrl,
      PRISM_FASTAPI_URL: 'http://127.0.0.1:3000/',
      PORT: '3000',
    }),
    ''
  );
  assert.equal(
    resolveExternalFastApiUrl({
      APP_URL: appUrl,
      PRISM_FASTAPI_URL: 'https://fastapi.internal.example.com/',
      PORT: '3000',
    }),
    'https://fastapi.internal.example.com'
  );
});

test('Regression: executePythonAnalysisBridge handles non-JSON HTML responses and FastAPI 422 array errors without returning HTTP 200', async () => {
  const htmlErr = await executePythonAnalysisBridge(
    { code: 'print(1)\n', language: 'python', file_name: 'test.py' },
    'https://external-fastapi.example.com',
    {},
    async () =>
      new Response('<html><body>302 cookie check</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
  );
  assert.equal(htmlErr.ok, false);
  if (!htmlErr.ok) {
    assert.equal(htmlErr.statusCode, 502);
    assert.equal(htmlErr.code, 'FASTAPI_INVALID_RESPONSE');
  }

  const validationErr = await executePythonAnalysisBridge(
    { code: 'print(1)\n', language: 'python', file_name: 'test.py' },
    'https://external-fastapi.example.com',
    {},
    async () =>
      new Response(
        JSON.stringify({
          detail: [{ loc: ['body', 'rule_severities'], msg: 'Input should be critical/high/medium/low' }],
        }),
        {
          status: 422,
          headers: { 'content-type': 'application/json' },
        }
      )
  );
  assert.equal(validationErr.ok, false);
  if (!validationErr.ok) {
    assert.equal(validationErr.statusCode, 422);
    assert.equal(validationErr.code, 'VALIDATION_ERROR');
    assert.match(validationErr.message, /body\.rule_severities/);
  }
});

test('Regression: GitHub Analyze File succeeds for test.py even when PRISM_FASTAPI_URL is misconfigured to APP_URL', async () => {
  const { dir, store, env, signedSessionToken } = await createStoreAndSession();
  const prevFastApi = process.env.PRISM_FASTAPI_URL;
  const prevAppUrl = process.env.APP_URL;
  process.env.APP_URL = env.APP_URL;
  process.env.PRISM_FASTAPI_URL = env.APP_URL;

  const commitSha88 = '88b4b16' + 'a'.repeat(33);
  const testPySource = [
    'import pickle',
    'def load_age_model(blob):',
    '    print("loading model")',
    '    return pickle.loads(blob)',
    '',
  ].join('\n');

  const app = express();
  app.use(express.json());
  registerGitHubBrowseRoutes(app, store, {
    env,
    fetchImpl: async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes(`/contents/test.py?ref=${commitSha88}`)) {
        return new Response(
          JSON.stringify({
            type: 'file',
            encoding: 'base64',
            size: Buffer.byteLength(testPySource, 'utf-8'),
            name: 'test.py',
            path: 'test.py',
            sha: '9'.repeat(40),
            content: Buffer.from(testPySource, 'utf-8').toString('base64'),
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 });
    },
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolvePromise) => {
    const s = app.listen(0, '127.0.0.1', () => resolvePromise(s));
  });

  try {
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const res = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/AGEPREDICTIONPROJECT/analyze`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}`,
        },
        body: JSON.stringify({
          commitSha: commitSha88,
          path: 'test.py',
          branch: 'main',
          enabled_rule_ids: ['SEC-PY-006', 'STYLE-GEN-031'],
        }),
      }
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      repoFullName: string;
      branch: string;
      commitSha: string;
      filePath: string;
      findings: Array<{ ruleId: string; line: number }>;
    };
    assert.equal(body.repoFullName, 'Pallavi-vi-1234/AGEPREDICTIONPROJECT');
    assert.equal(body.branch, 'main');
    assert.equal(body.commitSha, commitSha88);
    assert.equal(body.filePath, 'test.py');
    assert.deepEqual(
      body.findings.map((f) => f.ruleId),
      ['SEC-PY-006', 'STYLE-GEN-031']
    );
  } finally {
    if (prevFastApi === undefined) delete process.env.PRISM_FASTAPI_URL;
    else process.env.PRISM_FASTAPI_URL = prevFastApi;
    if (prevAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = prevAppUrl;
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 4.1 validators enforce PR number, state filter, and strict pagination caps', () => {
  assert.equal(validatePullRequestNumber(42), 42);
  assert.equal(validatePullRequestNumber('108'), 108);

  for (const badNumber of ['', '0', '-5', '1.5', '12abc', '1/files', '2147483648', null]) {
    assert.throws(
      () => validatePullRequestNumber(badNumber),
      (err: unknown) => err instanceof GitHubApiError && err.statusCode === 400 && err.code === 'INVALID_PULL_REQUEST_NUMBER'
    );
  }

  assert.equal(validatePullRequestState(undefined), 'open');
  assert.equal(validatePullRequestState(''), 'open');
  assert.equal(validatePullRequestState('OPEN'), 'open');
  assert.equal(validatePullRequestState('closed'), 'closed');
  assert.equal(validatePullRequestState('all'), 'all');

  for (const badState of ['merged', 'draft', 'open;drop', 123]) {
    assert.throws(
      () => validatePullRequestState(badState),
      (err: unknown) => err instanceof GitHubApiError && err.statusCode === 400 && err.code === 'INVALID_PULL_REQUEST_STATE'
    );
  }

  assert.deepEqual(
    parsePaginationParams({ page: '2', perPage: String(MAX_PR_PER_PAGE), maxPerPage: MAX_PR_PER_PAGE, maxPage: MAX_PR_PAGE }),
    { page: 2, perPage: MAX_PR_PER_PAGE }
  );
  assert.throws(
    () => parsePaginationParams({ perPage: String(MAX_PR_PER_PAGE + 1), maxPerPage: MAX_PR_PER_PAGE, maxPage: MAX_PR_PAGE }),
    (err: unknown) => err instanceof GitHubApiError && err.code === 'INVALID_PAGINATION'
  );
  assert.throws(
    () => parsePaginationParams({ page: String(MAX_PR_PAGE + 1), maxPerPage: MAX_PR_PER_PAGE, maxPage: MAX_PR_PAGE }),
    (err: unknown) => err instanceof GitHubApiError && err.code === 'INVALID_PAGINATION'
  );
});

test('Phase 4.1 listRepositoryPullRequests & getRepositoryPullRequest map metadata, pin SHAs, and reject malformed SHAs', async () => {
  const { dir, store, env, session } = await createStoreAndSession();
  const baseSha = '1'.repeat(40);
  const headSha = 'A'.repeat(40);

  try {
    const seenRequests: Array<{ url: string; method: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      seenRequests.push({ url, method: init?.method || 'GET' });

      if (url.includes('/pulls?')) {
        return new Response(
          JSON.stringify([
            {
              id: 5001,
              number: 17,
              title: 'Harden SQLite query sanitization',
              body: 'Adds parameterized queries across handlers.',
              state: 'open',
              draft: true,
              merged_at: null,
              created_at: '2026-04-01T10:00:00Z',
              updated_at: '2026-04-02T11:30:00Z',
              html_url: 'https://github.com/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pull/17',
              user: {
                login: 'Pallavi-vi-1234',
                avatar_url: 'https://avatars.githubusercontent.com/u/999?v=4',
                html_url: 'https://github.com/Pallavi-vi-1234',
              },
              base: {
                ref: 'main',
                sha: baseSha,
                repo: { full_name: 'Pallavi-vi-1234/AGEPREDICTIONPROJECT' },
              },
              head: {
                ref: 'feat/sqlite-hardening',
                sha: headSha,
                repo: { full_name: 'Pallavi-vi-1234/AGEPREDICTIONPROJECT' },
              },
            },
          ]),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              Link: `<${GITHUB_API_BASE}/repos/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pulls?state=all&sort=updated&direction=desc&per_page=10&page=2>; rel="next"`,
              'x-ratelimit-remaining': '4950',
            },
          }
        );
      }

      if (url.endsWith('/pulls/17')) {
        return new Response(
          JSON.stringify({
            id: 5001,
            number: 17,
            title: 'Harden SQLite query sanitization',
            body: 'Adds parameterized queries across handlers.',
            state: 'closed',
            draft: false,
            merged_at: '2026-04-03T09:00:00Z',
            created_at: '2026-04-01T10:00:00Z',
            updated_at: '2026-04-03T09:00:00Z',
            html_url: 'javascript:alert(1)', // Must be rejected and sanitized to fallback GitHub PR URL
            user: {
              login: 'Pallavi-vi-1234',
              avatar_url: 'https://evil.example/avatar.png',
              html_url: 'https://github.com/Pallavi-vi-1234',
            },
            base: { ref: 'main', sha: baseSha },
            head: { ref: 'feat/sqlite-hardening', sha: headSha },
            changed_files: 3,
            additions: 42,
            deletions: 7,
            commits: 2,
          }),
          { status: 200, headers: { 'x-ratelimit-remaining': '4949' } }
        );
      }

      if (url.endsWith('/pulls/99')) {
        return new Response(
          JSON.stringify({
            id: 5099,
            number: 99,
            title: 'Malformed PR missing SHAs',
            state: 'open',
            base: { ref: 'main', sha: 'not-a-sha' },
            head: { ref: 'feat', sha: headSha },
          }),
          { status: 200 }
        );
      }

      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    };

    const listRes = await listRepositoryPullRequests({
      store,
      session,
      owner: 'Pallavi-vi-1234',
      repo: 'AGEPREDICTIONPROJECT',
      state: 'all',
      page: 1,
      perPage: 10,
      env,
      fetchImpl: mockFetch,
    });

    assert.equal(listRes.state, 'all');
    assert.equal(listRes.pullRequests.length, 1);
    const pr = listRes.pullRequests[0];
    assert.equal(pr.number, 17);
    assert.equal(pr.title, 'Harden SQLite query sanitization');
    assert.equal(pr.body, 'Adds parameterized queries across handlers.');
    assert.equal(pr.author.login, 'Pallavi-vi-1234');
    assert.equal(pr.state, 'open');
    assert.equal(pr.draft, true);
    assert.equal(pr.baseBranch, 'main');
    assert.equal(pr.headBranch, 'feat/sqlite-hardening');
    assert.equal(pr.baseSha, baseSha);
    assert.equal(pr.headSha, headSha.toLowerCase());
    assert.ok(Date.parse(pr.pinnedAt) > 0);
    assert.equal(listRes.pagination.hasNextPage, true);
    assert.equal(listRes.pagination.nextPage, 2);

    const detailRes = await getRepositoryPullRequest({
      store,
      session,
      owner: 'Pallavi-vi-1234',
      repo: 'AGEPREDICTIONPROJECT',
      pullNumber: 17,
      env,
      fetchImpl: mockFetch,
    });

    assert.equal(detailRes.pullRequest.isMerged, true);
    assert.equal(detailRes.pullRequest.state, 'closed');
    assert.equal(detailRes.pullRequest.changedFiles, 3);
    assert.equal(detailRes.pullRequest.additions, 42);
    assert.equal(detailRes.pullRequest.deletions, 7);
    assert.equal(detailRes.pullRequest.commitsCount, 2);
    assert.equal(
      detailRes.pullRequest.htmlUrl,
      'https://github.com/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pull/17'
    );
    assert.equal(detailRes.pullRequest.author.avatarUrl, null);

    // Must never invoke diff/files endpoints or non-GET methods
    assert.ok(seenRequests.every((r) => r.method === 'GET'));
    assert.ok(seenRequests.every((r) => !r.url.includes('/files')));

    // Missing/invalid SHAs from upstream must fail safely
    await assert.rejects(
      () =>
        getRepositoryPullRequest({
          store,
          session,
          owner: 'Pallavi-vi-1234',
          repo: 'AGEPREDICTIONPROJECT',
          pullNumber: 99,
          env,
          fetchImpl: mockFetch,
        }),
      (err: unknown) => err instanceof GitHubApiError && err.code === 'GITHUB_INVALID_PR_METADATA'
    );
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 4.1 Express HTTP endpoints enforce auth, handle 401/403/404/422/429, validate inputs, and never leak tokens', async () => {
  const secretToken = 'ghu_phase41SecretTokenNeverExpose';
  const { dir, store, env, session, signedSessionToken } = await createStoreAndSession({
    accessToken: secretToken,
    refreshToken: null,
  });

  const baseSha = '2'.repeat(40);
  const headSha = '3'.repeat(40);

  const app = express();
  app.use(express.json());
  registerGitHubBrowseRoutes(app, store, {
    env,
    fetchImpl: async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/forbidden-repo/pulls')) {
        return new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), {
          status: 403,
          headers: { 'x-ratelimit-remaining': '4900' },
        });
      }
      if (url.includes('/missing-repo/pulls')) {
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      }
      if (url.includes('/unprocessable-repo/pulls')) {
        return new Response(JSON.stringify({ message: 'Validation Failed' }), { status: 422 });
      }
      if (url.includes('/ratelimit-repo/pulls')) {
        return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
          status: 429,
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': '1770003600',
          },
        });
      }
      if (url.includes('/revoked-repo/pulls')) {
        return new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 });
      }
      if (url.includes('/AGEPREDICTIONPROJECT/pulls/5')) {
        return new Response(
          JSON.stringify({
            id: 805,
            number: 5,
            title: 'Pin dependencies safely',
            body: 'Read-only metadata check.',
            state: 'open',
            draft: false,
            created_at: '2026-04-01T08:00:00Z',
            updated_at: '2026-04-02T09:00:00Z',
            html_url: 'https://github.com/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pull/5',
            user: { login: 'Pallavi-vi-1234' },
            base: { ref: 'main', sha: baseSha },
            head: { ref: 'chore/deps', sha: headSha },
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify([
          {
            id: 805,
            number: 5,
            title: 'Pin dependencies safely',
            body: 'Read-only metadata check.',
            state: 'open',
            draft: false,
            created_at: '2026-04-01T08:00:00Z',
            updated_at: '2026-04-02T09:00:00Z',
            html_url: 'https://github.com/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pull/5',
            user: { login: 'Pallavi-vi-1234' },
            base: { ref: 'main', sha: baseSha },
            head: { ref: 'chore/deps', sha: headSha },
          },
        ]),
        { status: 200, headers: { 'x-ratelimit-remaining': '4995' } }
      );
    },
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolvePromise) => {
    const s = app.listen(0, '127.0.0.1', () => resolvePromise(s));
  });

  try {
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Unauthenticated -> 401 GITHUB_SESSION_REQUIRED
    const unauthRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pulls`
    );
    assert.equal(unauthRes.status, 401);

    // 2. Invalid PR number & state & perPage -> 400
    const badPrNum = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pulls/not-a-number`,
      { headers: { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}` } }
    );
    assert.equal(badPrNum.status, 400);
    assert.equal(((await badPrNum.json()) as { code: string }).code, 'INVALID_PULL_REQUEST_NUMBER');

    const badState = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pulls?state=bogus`,
      { headers: { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}` } }
    );
    assert.equal(badState.status, 400);
    assert.equal(((await badState.json()) as { code: string }).code, 'INVALID_PULL_REQUEST_STATE');

    const overLimit = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pulls?perPage=99`,
      { headers: { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}` } }
    );
    assert.equal(overLimit.status, 400);
    assert.equal(((await overLimit.json()) as { code: string }).code, 'INVALID_PAGINATION');

    // 3. Successful PR listing & individual metadata without token leakage
    const listRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pulls?state=open&page=1&perPage=20`,
      { headers: { [FALLBACK_SESSION_HEADER]: signedSessionToken } }
    );
    assert.equal(listRes.status, 200);
    const listText = await listRes.text();
    assert.ok(!listText.includes(secretToken));
    assert.ok(!listText.includes(session.accessTokenEnc));
    const listJson = JSON.parse(listText) as { pullRequests: Array<{ number: number; baseSha: string; headSha: string }> };
    assert.equal(listJson.pullRequests[0].number, 5);
    assert.equal(listJson.pullRequests[0].baseSha, baseSha);
    assert.equal(listJson.pullRequests[0].headSha, headSha);

    const detailRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pulls/5`,
      { headers: { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}` } }
    );
    assert.equal(detailRes.status, 200);
    const detailText = await detailRes.text();
    assert.ok(!detailText.includes(secretToken));
    assert.ok(!detailText.includes(session.accessTokenEnc));

    // 4. 403 Missing PR permissions
    const forbiddenRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/forbidden-repo/pulls`,
      { headers: { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}` } }
    );
    assert.equal(forbiddenRes.status, 403);
    const forbiddenBody = (await forbiddenRes.json()) as { code: string; message: string };
    assert.equal(forbiddenBody.code, 'GITHUB_PERMISSION_DENIED');
    assert.match(forbiddenBody.message, /Pull requests \(Read-only\)/);

    // 5. 404 Missing repo / PR
    const notFoundRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/missing-repo/pulls`,
      { headers: { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}` } }
    );
    assert.equal(notFoundRes.status, 404);
    assert.equal(((await notFoundRes.json()) as { code: string }).code, 'GITHUB_RESOURCE_NOT_FOUND');

    // 6. 422 Unprocessable
    const unprocRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/unprocessable-repo/pulls`,
      { headers: { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}` } }
    );
    assert.equal(unprocRes.status, 422);
    assert.equal(((await unprocRes.json()) as { code: string }).code, 'GITHUB_UNPROCESSABLE_ENTITY');

    // 7. 429 Rate limited
    const rateRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/ratelimit-repo/pulls`,
      { headers: { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}` } }
    );
    assert.equal(rateRes.status, 429);
    const rateBody = (await rateRes.json()) as { code: string; rateLimitResetAt: string };
    assert.equal(rateBody.code, 'GITHUB_RATE_LIMITED');
    assert.ok(rateBody.rateLimitResetAt);

    // 8. 401 Revoked deletes session & clears cookie
    const revokedRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/revoked-repo/pulls`,
      { headers: { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}` } }
    );
    assert.equal(revokedRes.status, 401);
    assert.match(revokedRes.headers.get('set-cookie') || '', /Max-Age=0/);
    assert.equal(await store.getGitHubSession(session.sessionId), null);
  } finally {
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 4.2 unified diff parser handles multi-hunk patches, added vs modified lines, omitted counts, deletions, CRLF, and no-newline markers', () => {
  const multiHunkPatch = [
    '@@ -1,4 +1,5 @@ import os',
    ' import os',
    '-mode = "debug"',
    '+mode = "release"',
    '+strict = True',
    ' ',
    ' def init():',
    '@@ -20 +21,3 @@ def run(cmd):',
    '-    return os.system(cmd)',
    '\\ No newline at end of file',
    '+    # safe subprocess',
    '+    return 0',
    '+',
  ].join('\r\n');

  const parsed = parseUnifiedDiff(multiHunkPatch);
  assert.equal(parsed.hunks.length, 2);
  assert.equal(parsed.hasNoNewlineMarker, true);

  // Hunk 1: line 2 modified (-/+), line 3 purely added (+)
  assert.equal(parsed.hunks[0].headerContext, 'import os');
  assert.deepEqual(parsed.hunks[0].modifiedLineNumbers, [2]);
  assert.deepEqual(parsed.hunks[0].addedLineNumbers, [3]);
  assert.deepEqual(parsed.hunks[0].changedLineNumbers, [2, 3]);
  assert.deepEqual(parsed.hunks[0].deletedLineNumbers, [2]);

  // Hunk 2: omitted oldCount defaults to 1; "\ No newline at end of file" sits between - and +
  // so line 21 is modified, while lines 22 and 23 are pure additions
  assert.equal(parsed.hunks[1].oldStart, 20);
  assert.equal(parsed.hunks[1].oldCount, 1);
  assert.equal(parsed.hunks[1].newStart, 21);
  assert.equal(parsed.hunks[1].newCount, 3);
  assert.equal(parsed.hunks[1].hasNoNewlineMarker, true);
  assert.equal(parsed.hunks[1].lines[0].noNewlineAtEndOfFile, true);
  assert.deepEqual(parsed.hunks[1].modifiedLineNumbers, [21]);
  assert.deepEqual(parsed.hunks[1].addedLineNumbers, [22, 23]);
  assert.deepEqual(parsed.hunks[1].changedLineNumbers, [21, 22, 23]);
  assert.deepEqual(parsed.hunks[1].deletedLineNumbers, [20]);

  assert.deepEqual(parsed.modifiedLineNumbers, [2, 21]);
  assert.deepEqual(parsed.addedLineNumbers, [3, 22, 23]);
  assert.deepEqual(parsed.changedLineNumbers, [2, 3, 21, 22, 23]);
  assert.deepEqual(parsed.deletedLineNumbers, [2, 20]);

  // Deleted file diff has 0 new lines and accurate old deleted lines
  const deletedDiff = parseUnifiedDiff('@@ -1,3 +0,0 @@\n-line1\n-line2\n-line3\n\\ No newline at end of file\n');
  assert.deepEqual(deletedDiff.changedLineNumbers, []);
  assert.deepEqual(deletedDiff.addedLineNumbers, []);
  assert.deepEqual(deletedDiff.modifiedLineNumbers, []);
  assert.deepEqual(deletedDiff.deletedLineNumbers, [1, 2, 3]);
  assert.equal(deletedDiff.hasNoNewlineMarker, true);

  // Binary diff detection & malformed hunk rejection
  assert.equal(isBinaryDiffPatch('Binary files a/img.png and b/img.png differ'), true);
  assert.equal(isBinaryDiffPatch('GIT binary patch\nliteral 10\n'), true);
  assert.throws(
    () => parseUnifiedDiff('Binary files a/img.png and b/img.png differ'),
    (err: unknown) => err instanceof UnifiedDiffParseError && err.code === 'INVALID_UNIFIED_DIFF'
  );
  assert.throws(
    () => parseUnifiedDiff('@@ -bad +header @@\n+x\n'),
    (err: unknown) => err instanceof UnifiedDiffParseError && err.code === 'INVALID_UNIFIED_DIFF'
  );
});

test('Phase 4.2 getRepositoryPullRequestFiles maps diffs, handles binary/deleted/renamed/missing-patch, pins SHAs, and enforces path & size limits', async () => {
  const { dir, store, env, session } = await createStoreAndSession();
  const baseSha = '4'.repeat(40);
  const headSha = '5'.repeat(40);
  const seenRequests: Array<{ url: string; method: string }> = [];

  try {
    const mockFilesPayload = [
      {
        sha: 'a'.repeat(40),
        filename: 'src/analyzer.py',
        status: 'modified',
        additions: 2,
        deletions: 1,
        changes: 3,
        raw_url: 'https://evil.example/should-be-ignored',
        contents_url: 'https://evil.example/contents-ignored',
        patch: '@@ -10,3 +10,4 @@ def check():\n x = 1\n-y = eval(x)\n+y = int(x)\n+return y\n',
      },
      {
        sha: 'b'.repeat(40),
        filename: 'src/new_helper.py',
        previous_filename: 'src/old_helper.py',
        status: 'renamed',
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: '@@ -1,2 +1,3 @@\n def helper():\n+    log = True\n     return 1\n',
      },
      {
        sha: 'c'.repeat(40),
        filename: 'src/moved_only.py',
        previous_filename: 'legacy/moved_only.py',
        status: 'renamed',
        additions: 0,
        deletions: 0,
        changes: 0,
      },
      {
        sha: 'd'.repeat(40),
        filename: 'obsolete/old_script.py',
        status: 'removed',
        additions: 0,
        deletions: 2,
        changes: 2,
        patch: '@@ -1,2 +0,0 @@\n-print("bye")\n-exit(0)\n',
      },
      {
        sha: 'e'.repeat(40),
        filename: 'assets/diagram.png',
        status: 'added',
        additions: 0,
        deletions: 0,
        changes: 0,
      },
      {
        sha: 'f'.repeat(40),
        filename: 'data/huge_generated.py',
        status: 'modified',
        additions: 9000,
        deletions: 0,
        changes: 9000,
        // GitHub omits patch when diff exceeds its size threshold
      },
    ];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      seenRequests.push({ url, method: init?.method || 'GET' });

      if (url.endsWith('/pulls/12')) {
        return new Response(
          JSON.stringify({
            id: 9012,
            number: 12,
            title: 'Refactor analyzer & rename helper',
            state: 'open',
            base: { ref: 'main', sha: baseSha },
            head: { ref: 'feat/pr42', sha: headSha },
          }),
          { status: 200, headers: { 'x-ratelimit-remaining': '4900' } }
        );
      }

      if (url.includes('/pulls/12/files?')) {
        return new Response(JSON.stringify(mockFilesPayload), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            Link: `<${GITHUB_API_BASE}/repos/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pulls/12/files?per_page=30&page=2>; rel="next"`,
            'x-ratelimit-remaining': '4899',
          },
        });
      }

      if (url.endsWith('/pulls/13')) {
        return new Response(
          JSON.stringify({
            id: 9013,
            number: 13,
            title: 'Traversal attempt',
            state: 'open',
            base: { ref: 'main', sha: baseSha },
            head: { ref: 'feat/traversal', sha: headSha },
          }),
          { status: 200 }
        );
      }

      if (url.includes('/pulls/13/files?')) {
        return new Response(
          JSON.stringify([
            {
              sha: '1'.repeat(40),
              filename: '../../etc/passwd',
              status: 'added',
              additions: 1,
              deletions: 0,
              changes: 1,
              patch: '@@ -0,0 +1,1 @@\n+root:x:0:0\n',
            },
          ]),
          { status: 200 }
        );
      }

      if (url.endsWith('/pulls/14')) {
        return new Response(
          JSON.stringify({
            id: 9014,
            number: 14,
            title: 'Previous filename traversal',
            state: 'open',
            base: { ref: 'main', sha: baseSha },
            head: { ref: 'feat/prev-traversal', sha: headSha },
          }),
          { status: 200 }
        );
      }

      if (url.includes('/pulls/14/files?')) {
        return new Response(
          JSON.stringify([
            {
              sha: '1'.repeat(40),
              filename: 'src/ok.py',
              previous_filename: 'src/%2e%2e/secret.py',
              status: 'renamed',
              additions: 0,
              deletions: 0,
              changes: 0,
            },
          ]),
          { status: 200 }
        );
      }

      if (url.endsWith('/pulls/15')) {
        return new Response(
          JSON.stringify({
            id: 9015,
            number: 15,
            title: 'Oversized patch & oversized payload',
            state: 'open',
            base: { ref: 'main', sha: baseSha },
            head: { ref: 'feat/oversized', sha: headSha },
          }),
          { status: 200 }
        );
      }

      if (url.includes('/pulls/15/files?page=1') || url.includes('per_page=30&page=1')) {
        const bigSinglePatch = '@@ -1,1 +1,2 @@\n a\n+' + 'x'.repeat(MAX_FILE_PATCH_BYTES + 10) + '\n';
        return new Response(
          JSON.stringify([
            {
              sha: '1'.repeat(40),
              filename: 'big_single.py',
              status: 'modified',
              additions: 1,
              deletions: 0,
              changes: 1,
              patch: bigSinglePatch,
            },
          ]),
          { status: 200 }
        );
      }

      if (url.includes('/pulls/15/files?per_page=30&page=2')) {
        // 5 files * 450KB raw patch -> > 2MB serialized JSON output with parsed lines
        const chunkLines = Array.from({ length: 12_000 }, () => '+x = 12345678901234567890').join('\n');
        const mediumPatch = `@@ -1,0 +1,12000 @@\n${chunkLines}\n`;
        const bigFiles = Array.from({ length: 8 }, (_, idx) => ({
          sha: String(idx).repeat(40),
          filename: `src/mod_${idx}.py`,
          status: 'added',
          additions: 12000,
          deletions: 0,
          changes: 12000,
          patch: mediumPatch,
        }));
        return new Response(JSON.stringify(bigFiles), { status: 200 });
      }

      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    };

    const res = await getRepositoryPullRequestFiles({
      store,
      session,
      owner: 'Pallavi-vi-1234',
      repo: 'AGEPREDICTIONPROJECT',
      pullNumber: 12,
      page: 1,
      perPage: 30,
      env,
      fetchImpl: mockFetch,
    });

    assert.equal(res.baseSha, baseSha);
    assert.equal(res.headSha, headSha);
    assert.equal(res.baseBranch, 'main');
    assert.equal(res.headBranch, 'feat/pr42');
    assert.equal(res.files.length, 6);
    assert.equal(res.summary.fileCount, 6);
    assert.equal(res.summary.patchAvailableCount, 3);
    assert.equal(res.summary.patchUnavailableCount, 3);
    assert.equal(res.summary.pythonChangedCount, 5);
    assert.equal(res.pagination.hasNextPage, true);
    assert.equal(res.pagination.nextPage, 2);

    // Ensure raw_url / contents_url were ignored and never fetched
    assert.ok(seenRequests.every((r) => r.method === 'GET'));
    assert.ok(seenRequests.every((r) => r.url.startsWith(GITHUB_API_BASE)));
    assert.equal('raw_url' in (res.files[0] as unknown as Record<string, unknown>), false);

    // Modified file
    assert.deepEqual(res.files[0].diff?.modifiedLineNumbers, [11]);
    assert.deepEqual(res.files[0].diff?.addedLineNumbers, [12]);
    assert.deepEqual(res.files[0].diff?.changedLineNumbers, [11, 12]);
    assert.equal(res.files[0].patchAvailable, true);

    // Renamed file with edits
    assert.equal(res.files[1].isRenamed, true);
    assert.equal(res.files[1].previousFilename, 'src/old_helper.py');
    assert.deepEqual(res.files[1].diff?.addedLineNumbers, [2]);

    // Renamed file without diff
    assert.equal(res.files[2].isRenamed, true);
    assert.equal(res.files[2].patch, null);
    assert.equal(res.files[2].patchAvailable, false);
    assert.equal(res.files[2].patchUnavailableReason, 'rename-without-diff');
    assert.equal(res.files[2].diff, null);

    // Deleted file with patch
    assert.equal(res.files[3].isDeleted, true);
    assert.equal(res.files[3].patchAvailable, true);
    assert.deepEqual(res.files[3].diff?.deletedLineNumbers, [1, 2]);
    assert.deepEqual(res.files[3].diff?.changedLineNumbers, []);

    // Binary file without patch
    assert.equal(res.files[4].isBinary, true);
    assert.equal(res.files[4].patch, null);
    assert.equal(res.files[4].patchAvailable, false);
    assert.equal(res.files[4].patchUnavailableReason, 'binary-file');

    // Missing patch (GitHub omitted patch) — never fabricated
    assert.equal(res.files[5].isBinary, false);
    assert.equal(res.files[5].patch, null);
    assert.equal(res.files[5].patchAvailable, false);
    assert.equal(res.files[5].patchUnavailableReason, 'patch-omitted');
    assert.equal(res.files[5].diff, null);

    // Path traversal rejected on filename and previous_filename
    await assert.rejects(
      () =>
        getRepositoryPullRequestFiles({
          store,
          session,
          owner: 'Pallavi-vi-1234',
          repo: 'AGEPREDICTIONPROJECT',
          pullNumber: 13,
          env,
          fetchImpl: mockFetch,
        }),
      (err: unknown) => err instanceof GitHubApiError && err.statusCode === 400 && err.code === 'INVALID_FILE_PATH'
    );

    await assert.rejects(
      () =>
        getRepositoryPullRequestFiles({
          store,
          session,
          owner: 'Pallavi-vi-1234',
          repo: 'AGEPREDICTIONPROJECT',
          pullNumber: 14,
          env,
          fetchImpl: mockFetch,
        }),
      (err: unknown) => err instanceof GitHubApiError && err.statusCode === 400 && err.code === 'INVALID_FILE_PATH'
    );

    // Single file exceeding MAX_FILE_PATCH_BYTES is safely marked patch-too-large without failing page
    const singleBigRes = await getRepositoryPullRequestFiles({
      store,
      session,
      owner: 'Pallavi-vi-1234',
      repo: 'AGEPREDICTIONPROJECT',
      pullNumber: 15,
      page: 1,
      perPage: 30,
      env,
      fetchImpl: mockFetch,
    });
    assert.equal(singleBigRes.files[0].patchAvailable, false);
    assert.equal(singleBigRes.files[0].patchUnavailableReason, 'patch-too-large');
    assert.equal(singleBigRes.files[0].patch, null);

    // Total outgoing payload exceeding MAX_PR_FILES_RESPONSE_BYTES returns 413
    await assert.rejects(
      () =>
        getRepositoryPullRequestFiles({
          store,
          session,
          owner: 'Pallavi-vi-1234',
          repo: 'AGEPREDICTIONPROJECT',
          pullNumber: 15,
          page: 2,
          perPage: 30,
          env,
          fetchImpl: mockFetch,
        }),
      (err: unknown) =>
        err instanceof GitHubApiError &&
        err.statusCode === 413 &&
        err.code === 'PR_FILES_RESPONSE_TOO_LARGE'
    );
    assert.ok(MAX_PR_FILES_RESPONSE_BYTES >= 1_000_000);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 4.2 Express HTTP endpoint enforces auth, pagination/identifier limits, 403/404/429/401, and never leaks tokens', async () => {
  const secretToken = 'ghu_phase42SecretTokenNeverLeak';
  const { dir, store, env, session, signedSessionToken } = await createStoreAndSession({
    accessToken: secretToken,
    refreshToken: null,
  });

  const baseSha = '6'.repeat(40);
  const headSha = '7'.repeat(40);
  const upstreamUrls: string[] = [];

  const app = express();
  app.use(express.json());
  registerGitHubBrowseRoutes(app, store, {
    env,
    fetchImpl: async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      upstreamUrls.push(url);

      if (url.includes('/forbidden-repo/pulls')) {
        return new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), {
          status: 403,
          headers: { 'x-ratelimit-remaining': '4800' },
        });
      }
      if (url.includes('/missing-repo/pulls')) {
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      }
      if (url.includes('/ratelimit-repo/pulls')) {
        return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
          status: 429,
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': '1770003600',
          },
        });
      }
      if (url.includes('/revoked-repo/pulls')) {
        return new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 });
      }
      if (url.endsWith('/pulls/8')) {
        return new Response(
          JSON.stringify({
            id: 4208,
            number: 8,
            title: 'Verify changed files endpoint',
            state: 'open',
            base: { ref: 'main', sha: baseSha },
            head: { ref: 'feat/files', sha: headSha },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/pulls/8/files?')) {
        return new Response(
          JSON.stringify([
            {
              sha: 'a'.repeat(40),
              filename: 'app/main.py',
              status: 'modified',
              additions: 1,
              deletions: 1,
              changes: 2,
              patch: '@@ -1,2 +1,2 @@\n-x = 1\n+x = 2\n print(x)\n',
            },
          ]),
          { status: 200, headers: { 'x-ratelimit-remaining': '4888' } }
        );
      }
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    },
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolvePromise) => {
    const s = app.listen(0, '127.0.0.1', () => resolvePromise(s));
  });

  try {
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Unauthenticated -> 401
    const unauthRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pulls/8/files`
    );
    assert.equal(unauthRes.status, 401);

    // 2. Invalid PR number, owner, and pagination bounds -> 400
    const badNum = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pulls/abc/files`,
      { headers: { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}` } }
    );
    assert.equal(badNum.status, 400);
    assert.equal(((await badNum.json()) as { code: string }).code, 'INVALID_PULL_REQUEST_NUMBER');

    const badOwner = await fetch(
      `${baseUrl}/api/v1/github/repositories/bad..owner/AGEPREDICTIONPROJECT/pulls/8/files`,
      { headers: { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}` } }
    );
    assert.equal(badOwner.status, 400);
    assert.equal(((await badOwner.json()) as { code: string }).code, 'INVALID_REPOSITORY_IDENTIFIER');

    const overPerPage = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pulls/8/files?perPage=${MAX_PR_FILES_PER_PAGE + 1}`,
      { headers: { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}` } }
    );
    assert.equal(overPerPage.status, 400);
    assert.equal(((await overPerPage.json()) as { code: string }).code, 'INVALID_PAGINATION');

    const overPage = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pulls/8/files?page=${MAX_PR_FILES_PAGE + 1}`,
      { headers: { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}` } }
    );
    assert.equal(overPage.status, 400);
    assert.equal(((await overPage.json()) as { code: string }).code, 'INVALID_PAGINATION');

    // 3. Valid fetch ignores any client-supplied raw_url and never leaks token
    const validRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pulls/8/files?raw_url=https://attacker.invalid/steal`,
      { headers: { [FALLBACK_SESSION_HEADER]: signedSessionToken } }
    );
    assert.equal(validRes.status, 200);
    const validText = await validRes.text();
    assert.ok(!validText.includes(secretToken));
    assert.ok(!validText.includes(session.accessTokenEnc));
    assert.ok(upstreamUrls.every((u) => u.startsWith(GITHUB_API_BASE)));
    const validJson = JSON.parse(validText) as {
      baseSha: string;
      headSha: string;
      files: Array<{ filename: string; diff: { modifiedLineNumbers: number[]; changedLineNumbers: number[] } }>;
    };
    assert.equal(validJson.baseSha, baseSha);
    assert.equal(validJson.headSha, headSha);
    assert.equal(validJson.files[0].filename, 'app/main.py');
    assert.deepEqual(validJson.files[0].diff.modifiedLineNumbers, [1]);
    assert.deepEqual(validJson.files[0].diff.changedLineNumbers, [1]);

    // 4. 403 Permission denied
    const forbidden = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/forbidden-repo/pulls/8/files`,
      { headers: { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}` } }
    );
    assert.equal(forbidden.status, 403);
    assert.equal(((await forbidden.json()) as { code: string }).code, 'GITHUB_PERMISSION_DENIED');

    // 5. 404 Not found
    const missing = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/missing-repo/pulls/8/files`,
      { headers: { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}` } }
    );
    assert.equal(missing.status, 404);
    assert.equal(((await missing.json()) as { code: string }).code, 'GITHUB_RESOURCE_NOT_FOUND');

    // 6. 429 Rate limit
    const rateLimited = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/ratelimit-repo/pulls/8/files`,
      { headers: { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}` } }
    );
    assert.equal(rateLimited.status, 429);
    assert.equal(((await rateLimited.json()) as { code: string }).code, 'GITHUB_RATE_LIMITED');

    // 7. 401 Revoked session cleared
    const revoked = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/revoked-repo/pulls/8/files`,
      { headers: { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}` } }
    );
    assert.equal(revoked.status, 401);
    assert.match(revoked.headers.get('set-cookie') || '', /Max-Age=0/);
    assert.equal(await store.getGitHubSession(session.sessionId), null);
  } finally {
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 4.3 classifyFindingsAgainstDiff and comparePullRequestFileRevisions enforce diff scopes and same-file guards', () => {
  const patch = [
    '@@ -1,4 +1,5 @@',
    ' import os',
    '-x = eval(a)',
    '+x = ast.literal_eval(a)',
    '+y = eval(b)',
    ' print("done")',
  ].join('\n');
  const diff = parseUnifiedDiff(patch);

  const findings: CodeFinding[] = [
    {
      id: 'ast-1',
      ruleId: 'SEC-PY-002',
      title: 'eval()',
      severity: 'critical',
      category: 'Security',
      line: 3, // added line (+)
      column: 5,
      lineContent: 'y = eval(b)',
      description: 'eval',
      recommendation: 'literal_eval',
    },
    {
      id: 'ast-2',
      ruleId: 'STYLE-GEN-031',
      title: 'print()',
      severity: 'low',
      category: 'Maintainability',
      line: 2, // modified line (-/+)
      column: 1,
      lineContent: 'x = ast.literal_eval(a)',
      description: 'modified',
      recommendation: 'logger',
    },
    {
      id: 'ast-3',
      ruleId: 'STYLE-GEN-031',
      title: 'print()',
      severity: 'low',
      category: 'Maintainability',
      line: 4, // untouched context line
      column: 1,
      lineContent: 'print("done")',
      description: 'print',
      recommendation: 'logger',
    },
  ];

  const classified = classifyFindingsAgainstDiff(findings, { patchAvailable: true, diff });
  assert.equal(classified[0].diffScope, 'in-diff');
  assert.equal(classified[0].diffLineKind, 'added');
  assert.equal(classified[1].diffScope, 'in-diff');
  assert.equal(classified[1].diffLineKind, 'modified');
  assert.equal(classified[2].diffScope, 'context-preexisting');
  assert.equal(classified[2].diffLineKind, null);

  // Missing patch must NEVER fabricate changed-line mappings
  const missingPatch = classifyFindingsAgainstDiff(findings, { patchAvailable: false, diff: null });
  assert.ok(missingPatch.every((f) => f.diffScope === 'patch-unavailable' && f.diffLineKind === null));

  // Differential comparison guard rejects cross-file non-renamed comparison
  const makeRun = (filePath: string, findingList: CodeFinding[]): AnalysisRun => ({
    id: `id-${filePath}`,
    title: filePath,
    fileName: filePath,
    language: 'python',
    source: 'Python 3.11 AST Engine',
    timestamp: '2026-11-21 10:00 UTC',
    linesAnalyzed: 10,
    durationMs: 2,
    qualityScore: 80,
    code: 'x = 1\n',
    findings: findingList,
    status: 'passed',
    sourceType: 'github',
    repoFullName: 'Pallavi-vi-1234/AGEPREDICTIONPROJECT',
    filePath,
  });

  assert.throws(
    () =>
      comparePullRequestFileRevisions({
        repoFullName: 'Pallavi-vi-1234/AGEPREDICTIONPROJECT',
        baseFilePath: 'a.py',
        headFilePath: 'b.py',
        isRenamed: false,
        baseSha: '1'.repeat(40),
        headSha: '2'.repeat(40),
        baseBlobSha: '3'.repeat(40),
        baseRun: makeRun('a.py', []),
        headRun: makeRun('b.py', []),
      }),
    (err: unknown) => err instanceof GitHubApiError && err.code === 'INVALID_DIFFERENTIAL_COMPARISON'
  );
});

test('Phase 4.3 POST /pulls/:pullNumber/analyze pins base/head SHAs, executes real AST + rule filters, classifies diffs, handles missing patches/binary/deleted/renamed/oversized/syntax/Gemini failures, and never leaks secrets', async () => {
  const secretToken = 'ghu_phase43SecretTokenMustNeverLeak';
  const geminiSecret = 'AIzaSy_fakePhase43GeminiSecretValue';
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = geminiSecret;

  const { dir, store, env, session, signedSessionToken } = await createStoreAndSession({
    accessToken: secretToken,
    refreshToken: null,
  });

  const baseSha = '1'.repeat(40);
  const headSha = '2'.repeat(40);
  const seenUpstream: Array<{ method: string; url: string }> = [];

  // Base vs head Python fixtures for differential & diffScope checks:
  // Line 1: import os (unchanged)
  // Line 2: eval resolved in head; SQL replaced with REL-PY-011 severity escalation; new print added; pre-existing pickle.loads stays outside diff
  const modBasePy = [
    'import pickle',
    'def old_fn(raw, conn):',
    '    cursor = conn.cursor()',
    '    try:',
    '        return pickle.loads(raw)',
    '    except:',
    '        return eval(raw)',
    '',
  ].join('\n');

  const modHeadPy = [
    'import pickle',
    'def old_fn(raw, conn):',
    '    cursor = conn.cursor()',
    '    print("audit start")',
    '    try:',
    '        return pickle.loads(raw)',
    '    except:',
    '        return None',
    '',
  ].join('\n');

  // Unified diff for src/service.py:
  // line 4 (`print("audit start")`) is purely added (+), line 8 (`return None`) is modified (-/+)
  const modPatch = [
    '@@ -1,7 +1,8 @@ def old_fn(raw, conn):',
    ' import pickle',
    ' def old_fn(raw, conn):',
    '     cursor = conn.cursor()',
    '+    print("audit start")',
    '     try:',
    '         return pickle.loads(raw)',
    '     except:',
    '-        return eval(raw)',
    '+        return None',
  ].join('\n');

  const renamedBasePy = 'def helper():\n    except_val = 1\n    return eval("1")\n';
  const renamedHeadPy = 'def helper():\n    log = True\n    return eval("1")\n';
  const renamedPatch = [
    '@@ -1,3 +1,3 @@ def helper():',
    ' def helper():',
    '-    except_val = 1',
    '+    log = True',
    '     return eval("1")',
  ].join('\n');

  const addedHeadPy = 'def brand_new():\n    return eval("42")\n';
  const noPatchHeadPy = 'def generated(raw):\n    return eval(raw)\n';
  const emptyBaseRenameHeadPy = 'def from_empty():\n    return eval("1+1")\n';
  const brokenBaseHeadPy = 'def clean_head():\n    return 1\n';
  const brokenBasePy = 'def broken(:\n    pass\n';
  const headSyntaxBrokenPy = 'def bad_syntax(:\n    return 1\n';

  const b64 = (text: string) => Buffer.from(text, 'utf-8').toString('base64');

  const prFiles = [
    {
      sha: 'a1'.repeat(20),
      filename: 'src/service.py',
      status: 'modified',
      additions: 2,
      deletions: 1,
      changes: 3,
      raw_url: 'https://attacker.invalid/raw/service.py',
      patch: modPatch,
    },
    {
      sha: 'b2'.repeat(20),
      filename: 'src/new_helper.py',
      previous_filename: 'src/old_helper.py',
      status: 'renamed',
      additions: 1,
      deletions: 1,
      changes: 2,
      patch: renamedPatch,
    },
    {
      sha: 'c3'.repeat(20),
      filename: 'src/from_notes.py',
      previous_filename: 'docs/notes.txt',
      status: 'renamed',
      additions: 1,
      deletions: 1,
      changes: 2,
      patch: '@@ -1 +1,2 @@\n-old\n+def ok():\n+    return eval("1")\n',
    },
    {
      sha: 'd4'.repeat(20),
      filename: 'src/added_mod.py',
      status: 'added',
      additions: 2,
      deletions: 0,
      changes: 2,
      patch: '@@ -0,0 +1,2 @@\n+def brand_new():\n+    return eval("42")\n',
    },
    {
      sha: 'e5'.repeat(20),
      filename: 'src/no_patch.py',
      status: 'modified',
      additions: 100,
      deletions: 50,
      changes: 150,
      // patch omitted by GitHub
    },
    {
      sha: 'f6'.repeat(20),
      filename: 'src/was_empty.py',
      status: 'modified',
      additions: 2,
      deletions: 0,
      changes: 2,
      patch: '@@ -0,0 +1,2 @@\n+def from_empty():\n+    return eval("1+1")\n',
    },
    {
      sha: '07'.repeat(20),
      filename: 'src/broken_base.py',
      status: 'modified',
      additions: 1,
      deletions: 1,
      changes: 2,
      patch: '@@ -1,2 +1,2 @@\n-def broken(:\n+def clean_head():\n',
    },
    {
      sha: '08'.repeat(20),
      filename: 'src/deleted.py',
      status: 'removed',
      additions: 0,
      deletions: 1,
      changes: 1,
      patch: '@@ -1 +0,0 @@\n-x = 1\n',
    },
    {
      sha: '09'.repeat(20),
      filename: 'app/Main.kt',
      status: 'modified',
      additions: 1,
      deletions: 0,
      changes: 1,
      patch: '@@ -1 +1,2 @@\n class Main\n+// hi\n',
    },
    {
      sha: '10'.repeat(20),
      filename: 'assets/chart.png',
      status: 'added',
      additions: 0,
      deletions: 0,
      changes: 0,
    },
    {
      sha: '11'.repeat(20),
      filename: 'src/oversized.py',
      status: 'modified',
      additions: 1,
      deletions: 0,
      changes: 1,
      patch: '@@ -1 +1 @@\n-x=1\n+x=2\n',
    },
    {
      sha: '12'.repeat(20),
      filename: 'src/invalid_utf8.py',
      status: 'added',
      additions: 1,
      deletions: 0,
      changes: 1,
    },
    {
      sha: '13'.repeat(20),
      filename: 'src/head_syntax_error.py',
      status: 'added',
      additions: 2,
      deletions: 0,
      changes: 2,
      patch: '@@ -0,0 +1,2 @@\n+def bad_syntax(:\n+    return 1\n',
    },
  ];

  const filePayload = (path: string, sha: string, text: string) =>
    new Response(
      JSON.stringify({
        type: 'file',
        encoding: 'base64',
        size: Buffer.byteLength(text, 'utf-8'),
        name: path.split('/').pop(),
        path,
        sha,
        content: b64(text),
      }),
      { status: 200, headers: { 'x-ratelimit-remaining': '4850' } }
    );

  let explainMode: 'success' | 'fail' | 'timeout' = 'success';

  const app = express();
  app.use(express.json());
  registerGitHubBrowseRoutes(app, store, {
    env,
    analyzePython: executePythonAnalysisBridge,
    explainFindings: async (input) => {
      if (explainMode === 'fail') {
        throw new GeminiExplainerError(
          503,
          'GEMINI_UNAVAILABLE',
          `Gemini demand spike (${geminiSecret})`
        );
      }
      if (explainMode === 'timeout') {
        throw new GeminiExplainerError(
          504,
          'GEMINI_TIMEOUT',
          'Gemini explanation request timed out after 60000ms (model=gemini-3.1-flash-lite, timeoutMs=60000).',
          'gemini-3.1-flash-lite'
        );
      }
      return {
        analysisId: input.analysisId,
        model: 'gemini-3.1-flash-lite',
        generatedAt: '2026-11-21T12:00:00.000Z',
        explanations: input.findings.map((f) => ({
          findingId: f.id,
          simpleExplanation: `Explained ${f.ruleId} on line ${f.line}`,
          whyItMatters: 'Security or reliability risk.',
          remediationApproach: 'Apply deterministic AST fix.',
        })),
        missingFindingIds: [],
      };
    },
    fetchImpl: async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      seenUpstream.push({ method: init?.method || 'GET', url });

      if (url.endsWith('/pulls/19')) {
        return new Response(
          JSON.stringify({
            id: 4319,
            number: 19,
            title: 'Phase 4.3 mixed PR analysis',
            state: 'open',
            base: { ref: 'main', sha: baseSha },
            head: { ref: 'feat/pr43-ast', sha: headSha },
          }),
          { status: 200, headers: { 'x-ratelimit-remaining': '4890' } }
        );
      }
      if (url.includes('/pulls/19/files?')) {
        return new Response(JSON.stringify(prFiles), {
          status: 200,
          headers: { 'x-ratelimit-remaining': '4889' },
        });
      }

      const contentMap: Record<string, () => Response> = {
        [`/contents/src/service.py?ref=${headSha}`]: () => filePayload('src/service.py', 'a1'.repeat(20), modHeadPy),
        [`/contents/src/service.py?ref=${baseSha}`]: () => filePayload('src/service.py', 'aa'.repeat(20), modBasePy),
        [`/contents/src/new_helper.py?ref=${headSha}`]: () => filePayload('src/new_helper.py', 'b2'.repeat(20), renamedHeadPy),
        [`/contents/src/old_helper.py?ref=${baseSha}`]: () => filePayload('src/old_helper.py', 'bb'.repeat(20), renamedBasePy),
        [`/contents/src/from_notes.py?ref=${headSha}`]: () => filePayload('src/from_notes.py', 'c3'.repeat(20), 'def ok():\n    return eval("1")\n'),
        [`/contents/src/added_mod.py?ref=${headSha}`]: () => filePayload('src/added_mod.py', 'd4'.repeat(20), addedHeadPy),
        [`/contents/src/no_patch.py?ref=${headSha}`]: () => filePayload('src/no_patch.py', 'e5'.repeat(20), noPatchHeadPy),
        [`/contents/src/no_patch.py?ref=${baseSha}`]: () =>
          new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 }),
        [`/contents/src/was_empty.py?ref=${headSha}`]: () => filePayload('src/was_empty.py', 'f6'.repeat(20), emptyBaseRenameHeadPy),
        [`/contents/src/was_empty.py?ref=${baseSha}`]: () => filePayload('src/was_empty.py', 'ff'.repeat(20), ''),
        [`/contents/src/broken_base.py?ref=${headSha}`]: () => filePayload('src/broken_base.py', '07'.repeat(20), brokenBaseHeadPy),
        [`/contents/src/broken_base.py?ref=${baseSha}`]: () => filePayload('src/broken_base.py', '77'.repeat(20), brokenBasePy),
        [`/contents/src/oversized.py?ref=${headSha}`]: () =>
          new Response(
            JSON.stringify({
              type: 'file',
              encoding: 'base64',
              size: MAX_SOURCE_FILE_BYTES + 100,
              path: 'src/oversized.py',
              sha: '11'.repeat(20),
            }),
            { status: 200 }
          ),
        [`/contents/src/invalid_utf8.py?ref=${headSha}`]: () =>
          new Response(
            JSON.stringify({
              type: 'file',
              encoding: 'base64',
              size: 4,
              content: Buffer.from([0xff, 0xfe, 0x00, 0x61]).toString('base64'),
              sha: '12'.repeat(20),
            }),
            { status: 200 }
          ),
        [`/contents/src/head_syntax_error.py?ref=${headSha}`]: () =>
          filePayload('src/head_syntax_error.py', '13'.repeat(20), headSyntaxBrokenPy),
      };

      for (const [suffix, respond] of Object.entries(contentMap)) {
        if (url.includes(suffix)) {
          return respond();
        }
      }
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    },
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolvePromise) => {
    const s = app.listen(0, '127.0.0.1', () => resolvePromise(s));
  });

  try {
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    assert.ok(MAX_PR_ANALYZE_FILES === 20);

    // 1. Unauthenticated blocked with 401
    const unauth = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pulls/19/analyze`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }
    );
    assert.equal(unauth.status, 401);

    // 2. Path traversal and unknown PR path rejected cleanly
    const traversalRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pulls/19/analyze`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}`,
        },
        body: JSON.stringify({ paths: ['../secret.py'] }),
      }
    );
    assert.equal(traversalRes.status, 400);
    assert.equal(((await traversalRes.json()) as { code: string }).code, 'INVALID_FILE_PATH');

    const missingPathRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pulls/19/analyze`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [FALLBACK_SESSION_HEADER]: signedSessionToken,
        },
        body: JSON.stringify({ paths: ['does/not/exist.py'] }),
      }
    );
    assert.equal(missingPathRes.status, 404);
    assert.equal(((await missingPathRes.json()) as { code: string }).code, 'PR_FILE_NOT_IN_PULL_REQUEST');

    // 3. Full PR analysis with client-supplied spoofed SHAs/code ignored + Gemini enabled + custom rules
    const analyzeRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pulls/19/analyze`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(signedSessionToken)}`,
        },
        body: JSON.stringify({
          code: 'spoofed_client_code = eval("evil")',
          baseSha: '9'.repeat(40),
          headSha: '8'.repeat(40),
          raw_url: 'https://attacker.invalid/steal',
          enabled_rule_ids: ['SEC-PY-002', 'SEC-PY-006', 'REL-PY-011', 'STYLE-GEN-031'],
          rule_severities: { 'REL-PY-011': 'high' },
          includeBaseComparison: true,
          includeAiExplanations: true,
        }),
      }
    );
    assert.equal(analyzeRes.status, 200);
    const rawJson = await analyzeRes.text();
    assert.ok(!rawJson.includes(secretToken));
    assert.ok(!rawJson.includes(session.accessTokenEnc));
    assert.ok(!rawJson.includes('spoofed_client_code'));

    // Every upstream GitHub request was strictly read-only GET to api.github.com with pinned commit SHAs
    assert.ok(seenUpstream.every((r) => r.method === 'GET' && r.url.startsWith(GITHUB_API_BASE)));
    const prDetailCalls = seenUpstream.filter((r) => r.url.endsWith('/pulls/19'));
    assert.equal(prDetailCalls.length, 2); // 1 each for missingPathRes and analyzeRes (traversalRes rejects before GitHub API call)
    assert.ok(
      seenUpstream
        .filter((r) => r.url.includes('/contents/'))
        .every((r) => r.url.includes(`?ref=${headSha}`) || r.url.includes(`?ref=${baseSha}`))
    );

    const payload = JSON.parse(rawJson) as PullRequestAnalyzeResponse;
    assert.equal(payload.baseSha, baseSha);
    assert.equal(payload.headSha, headSha);
    assert.equal(payload.persisted, true);
    assert.equal(payload.summary.changedFilesInspected, 13);
    assert.equal(payload.summary.analyzedFilesCount, 7);
    assert.equal(payload.summary.skippedFilesCount, 3); // deleted, Main.kt, chart.png
    assert.equal(payload.summary.errorFilesCount, 3); // oversized, invalid_utf8, head_syntax_error

    const byPath = new Map(payload.files.map((f) => [f.filename, f]));

    // 3a. Modified file src/service.py: in-diff added print + context-preexisting pickle + diff resolved eval & severity-changed REL-PY-011
    const serviceFile = byPath.get('src/service.py')!;
    assert.equal(serviceFile.analysisStatus, 'analyzed');
    const serviceFindings = serviceFile.analysisRun!.findings;
    const printFinding = serviceFindings.find((f) => f.ruleId === 'STYLE-GEN-031');
    const pickleFinding = serviceFindings.find((f) => f.ruleId === 'SEC-PY-006');
    const bareExceptFinding = serviceFindings.find((f) => f.ruleId === 'REL-PY-011');
    assert.equal(printFinding?.diffScope, 'in-diff');
    assert.equal(printFinding?.diffLineKind, 'added');
    assert.equal(pickleFinding?.diffScope, 'context-preexisting');
    assert.equal(pickleFinding?.diffLineKind, null);
    assert.equal(bareExceptFinding?.severity, 'high');
    assert.equal(bareExceptFinding?.diffScope, 'context-preexisting');
    assert.equal(serviceFile.differential?.status, 'compared');
    assert.equal(serviceFile.differential?.comparison?.summary.newCount, 1); // print added
    assert.equal(serviceFile.differential?.comparison?.summary.resolvedCount, 1); // eval resolved
    assert.equal(serviceFile.differential?.comparison?.summary.persistentCount, 2); // pickle + bare except
    assert.equal(serviceFile.aiExplanations.status, 'success');
    if (serviceFile.aiExplanations.status === 'success') {
      assert.equal(serviceFile.aiExplanations.persisted, true);
      assert.equal(serviceFile.aiExplanations.explanations.length, 3);
    }

    // 3b. Renamed .py -> .py file compares previousFilename @ baseSha vs filename @ headSha
    const renamedPy = byPath.get('src/new_helper.py')!;
    assert.equal(renamedPy.analysisStatus, 'analyzed');
    assert.equal(renamedPy.differential?.status, 'compared');
    assert.equal(renamedPy.differential?.baseFilePath, 'src/old_helper.py');
    assert.equal(renamedPy.differential?.headFilePath, 'src/new_helper.py');
    assert.equal(renamedPy.differential?.comparison?.summary.persistentCount, 1);

    // 3c. Renamed .txt -> .py marks base-unsupported-language safely
    const renamedTxt = byPath.get('src/from_notes.py')!;
    assert.equal(renamedTxt.analysisStatus, 'analyzed');
    assert.equal(renamedTxt.differential?.status, 'unavailable');
    assert.equal(renamedTxt.differential?.reason, 'base-unsupported-language');

    // 3d. Added file marks not-applicable (added-file)
    const addedMod = byPath.get('src/added_mod.py')!;
    assert.equal(addedMod.analysisStatus, 'analyzed');
    assert.equal(addedMod.differential?.status, 'not-applicable');
    assert.equal(addedMod.differential?.reason, 'added-file');

    // 3e. Missing patch file classifies findings as patch-unavailable & base 404 as base-file-missing
    const noPatch = byPath.get('src/no_patch.py')!;
    assert.equal(noPatch.analysisStatus, 'analyzed');
    assert.equal(noPatch.findingCounts.patchUnavailable, 1);
    assert.equal(noPatch.analysisRun?.findings[0].diffScope, 'patch-unavailable');
    assert.equal(noPatch.analysisRun?.findings[0].diffLineKind, null);
    assert.equal(noPatch.differential?.status, 'unavailable');
    assert.equal(noPatch.differential?.reason, 'base-file-missing');

    // 3f. Empty base file produces valid 0-finding baseline comparison
    const wasEmpty = byPath.get('src/was_empty.py')!;
    assert.equal(wasEmpty.analysisStatus, 'analyzed');
    assert.equal(wasEmpty.differential?.status, 'compared');
    assert.equal(wasEmpty.differential?.comparison?.summary.baselineTotal, 0);
    assert.equal(wasEmpty.differential?.comparison?.summary.newCount, 1);

    // 3g. Base syntax error does NOT break head analysis
    const brokenBase = byPath.get('src/broken_base.py')!;
    assert.equal(brokenBase.analysisStatus, 'analyzed');
    assert.equal(brokenBase.differential?.status, 'unavailable');
    assert.equal(brokenBase.differential?.reason, 'base-analysis-error');

    // 3h. Skipped & error files do not break valid files
    assert.equal(byPath.get('src/deleted.py')?.skipOrErrorCode, 'DELETED_FILE');
    assert.equal(byPath.get('app/Main.kt')?.skipOrErrorCode, 'UNSUPPORTED_FILE_LANGUAGE');
    assert.equal(byPath.get('assets/chart.png')?.skipOrErrorCode, 'BINARY_FILE_UNSUPPORTED');
    assert.equal(byPath.get('src/oversized.py')?.skipOrErrorCode, 'FILE_TOO_LARGE');
    assert.equal(byPath.get('src/invalid_utf8.py')?.skipOrErrorCode, 'BINARY_FILE_UNSUPPORTED');
    assert.equal(byPath.get('src/head_syntax_error.py')?.skipOrErrorCode, 'SYNTAX_ERROR');

    // 3i. Verify DB persistence of PR review & individual file review + AI explanations without token leakage
    const storedBatch = await store.getPullRequestReviewById(payload.prReviewId);
    assert.ok(storedBatch);
    assert.equal(storedBatch.baseSha, baseSha);
    assert.equal(storedBatch.headSha, headSha);
    const storedServiceReview = await store.getReviewById(serviceFile.analysisRun!.id);
    assert.ok(storedServiceReview);
    assert.equal(storedServiceReview.summary.pullNumber, 19);
    assert.equal(storedServiceReview.summary.baseSha, baseSha);
    assert.equal(storedServiceReview.summary.headSha, headSha);
    assert.equal(storedServiceReview.summary.prComparison?.summary.resolvedCount, 1);
    assert.equal(storedServiceReview.aiExplanations?.count, 3);
    assert.ok(!JSON.stringify(storedServiceReview).includes(secretToken));

    // 4. Targeted paths + Gemini failure still persists deterministic AST analysis cleanly
    explainMode = 'fail';
    const failGeminiRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pulls/19/analyze`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [FALLBACK_SESSION_HEADER]: signedSessionToken,
        },
        body: JSON.stringify({
          paths: ['src/service.py'],
          includeAiExplanations: true,
        }),
      }
    );
    assert.equal(failGeminiRes.status, 200);
    const failBodyText = await failGeminiRes.text();
    assert.ok(!failBodyText.includes(secretToken));
    const failBody = JSON.parse(failBodyText) as PullRequestAnalyzeResponse;
    assert.equal(failBody.files.length, 1);
    assert.equal(failBody.files[0].analysisStatus, 'analyzed');
    assert.equal(failBody.files[0].aiExplanations.status, 'error');
    if (failBody.files[0].aiExplanations.status === 'error') {
      assert.equal(failBody.files[0].aiExplanations.code, 'GEMINI_UNAVAILABLE');
    }
    assert.ok(await store.getReviewById(failBody.files[0].analysisRun!.id));

    // 5. Targeted files + GEMINI_TIMEOUT persists AST analysis and records per-file GEMINI_TIMEOUT status
    explainMode = 'timeout';
    const timeoutGeminiRes = await fetch(
      `${baseUrl}/api/v1/github/repositories/Pallavi-vi-1234/AGEPREDICTIONPROJECT/pulls/19/analyze`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [FALLBACK_SESSION_HEADER]: signedSessionToken,
        },
        body: JSON.stringify({
          paths: ['src/service.py'],
          includeAiExplanations: true,
        }),
      }
    );
    assert.equal(timeoutGeminiRes.status, 200);
    const timeoutBody = (await timeoutGeminiRes.json()) as PullRequestAnalyzeResponse;
    assert.equal(timeoutBody.persisted, true);
    assert.equal(timeoutBody.files.length, 1);
    assert.equal(timeoutBody.files[0].analysisStatus, 'analyzed');
    assert.ok((timeoutBody.files[0].analysisRun?.findings.length ?? 0) > 0);
    assert.equal(timeoutBody.files[0].aiExplanations.status, 'error');
    if (timeoutBody.files[0].aiExplanations.status === 'error') {
      assert.equal(timeoutBody.files[0].aiExplanations.code, 'GEMINI_TIMEOUT');
      assert.equal(timeoutBody.files[0].aiExplanations.model, 'gemini-3.1-flash-lite');
    }
    assert.ok(await store.getReviewById(timeoutBody.files[0].analysisRun!.id));
  } finally {
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});



