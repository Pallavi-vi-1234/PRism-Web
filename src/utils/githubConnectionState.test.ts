import assert from 'node:assert/strict';
import test from 'node:test';
import type { GitHubAuthStatus } from '../types';
import { deriveGitHubConnectionUiState } from './githubConnectionState';

function baseStatus(overrides: Partial<GitHubAuthStatus> = {}): GitHubAuthStatus {
  return {
    configured: true,
    missingConfigKeys: [],
    secretSeparationValid: true,
    authenticated: false,
    sessionState: 'disconnected',
    installationStatus: 'unknown',
    prPermissionsApproved: null,
    installationSummary: null,
    authType: 'github-app',
    permissionModel: 'GitHub App (Contents: Read-only, Metadata: Read-only)',
    callbackPaths: ['/api/v1/github/auth/callback'],
    allowedOrigins: ['https://ais-dev-antfiqu6rutekbvyw3z2b7-597128614665.asia-east1.run.app'],
    sessionTransport: 'none',
    user: null,
    scopes: [],
    tokenExpiresAt: null,
    ...overrides,
  };
}

test('Disconnected state always shows Connect GitHub and neutral Not Connected badge', () => {
  const ui = deriveGitHubConnectionUiState({
    status: baseStatus(),
    loading: false,
    statusError: null,
    connecting: false,
  });

  assert.equal(ui.isAuthenticated, false);
  assert.equal(ui.isFullyConnected, false);
  assert.equal(ui.showConnectButton, true);
  assert.equal(ui.showReconnectButton, false);
  assert.equal(ui.showDisconnectButton, false);
  assert.equal(ui.connectButtonLabel, 'Connect GitHub');
  assert.equal(ui.connectButtonDisabled, false);
  assert.equal(ui.statusBadgeLabel, 'Not Connected');
  assert.equal(ui.statusBadgeTone, 'neutral');
});

test('Connect GitHub remains visible during initial loading, status errors, and unconfigured server state', () => {
  const loadingState = deriveGitHubConnectionUiState({
    status: null,
    loading: true,
    statusError: null,
    connecting: false,
  });
  assert.equal(loadingState.showConnectButton, true);
  assert.equal(loadingState.connectButtonDisabled, true);
  assert.equal(loadingState.statusBadgeLabel, 'Checking Status...');

  const errorState = deriveGitHubConnectionUiState({
    status: null,
    loading: false,
    statusError: 'Network error fetching auth status',
    connecting: false,
  });
  assert.equal(errorState.showConnectButton, true);
  assert.equal(errorState.connectButtonDisabled, false);
  assert.equal(errorState.statusBadgeLabel, 'Status Unavailable');
  assert.equal(errorState.statusBadgeTone, 'error');

  const unconfiguredState = deriveGitHubConnectionUiState({
    status: baseStatus({
      configured: false,
      missingConfigKeys: ['GITHUB_CLIENT_ID'],
    }),
    loading: false,
    statusError: null,
    connecting: false,
  });
  assert.equal(unconfiguredState.showConnectButton, true);
  assert.equal(unconfiguredState.isConfigurationBlocked, true);
  assert.equal(unconfiguredState.connectButtonDisabled, true);
});

test('Expired and invalid sessions surface Reconnect GitHub instead of false connected status', () => {
  const expiredUi = deriveGitHubConnectionUiState({
    status: baseStatus({
      authenticated: false,
      sessionState: 'expired',
      authErrorCode: 'GITHUB_SESSION_EXPIRED',
      authErrorMessage: 'Session expired',
    }),
    loading: false,
    statusError: null,
    connecting: false,
  });

  assert.equal(expiredUi.isAuthenticated, false);
  assert.equal(expiredUi.isSessionExpired, true);
  assert.equal(expiredUi.isSessionInvalid, false);
  assert.equal(expiredUi.showConnectButton, true);
  assert.equal(expiredUi.showReconnectButton, true);
  assert.equal(expiredUi.connectButtonLabel, 'Reconnect GitHub');
  assert.equal(expiredUi.statusBadgeLabel, 'Session Expired');
  assert.equal(expiredUi.statusBadgeTone, 'error');

  const invalidUi = deriveGitHubConnectionUiState({
    status: baseStatus({
      authenticated: false,
      sessionState: 'invalid',
      authErrorCode: 'GITHUB_TOKEN_UNREADABLE',
      authErrorMessage: 'Decryption failed',
    }),
    loading: false,
    statusError: null,
    connecting: false,
  });

  assert.equal(invalidUi.isSessionInvalid, true);
  assert.equal(invalidUi.showConnectButton, true);
  assert.equal(invalidUi.showReconnectButton, true);
  assert.equal(invalidUi.connectButtonLabel, 'Reconnect GitHub');
  assert.equal(invalidUi.statusBadgeLabel, 'Session Invalid');
});

test('Missing installation or required permission approval marks connection incomplete and offers Reconnect GitHub', () => {
  const notInstalledUi = deriveGitHubConnectionUiState({
    status: baseStatus({
      authenticated: true,
      sessionState: 'connected',
      installationStatus: 'not-installed',
      prPermissionsApproved: false,
      installationSummary: {
        installationCount: 0,
        accounts: [],
        appSlug: 'prism-pallavi-code-review',
        manageUrl: 'https://github.com/apps/prism-pallavi-code-review/installations/new',
        permissions: { contents: null, metadata: null, pullRequests: null },
        missingPermissions: ['Contents: Read-only', 'Metadata: Read-only'],
      },
      user: { id: 1, login: 'pallavi', name: 'Pallavi', avatarUrl: null },
    }),
    loading: false,
    statusError: null,
    connecting: false,
  });

  assert.equal(notInstalledUi.isAuthenticated, true);
  assert.equal(notInstalledUi.isInstallationMissing, true);
  assert.equal(notInstalledUi.hasBlockingInstallationIssue, true);
  assert.equal(notInstalledUi.isFullyConnected, false);
  assert.equal(notInstalledUi.showReconnectButton, true);
  assert.equal(notInstalledUi.showDisconnectButton, true);
  assert.equal(notInstalledUi.statusBadgeLabel, 'App Not Installed');
  assert.equal(notInstalledUi.statusBadgeTone, 'warning');
  assert.equal(
    notInstalledUi.installationsManageUrl,
    'https://github.com/apps/prism-pallavi-code-review/installations/new'
  );

  const permsRequiredUi = deriveGitHubConnectionUiState({
    status: baseStatus({
      authenticated: true,
      sessionState: 'connected',
      installationStatus: 'permissions-required',
      prPermissionsApproved: false,
      user: { id: 1, login: 'pallavi', name: 'Pallavi', avatarUrl: null },
    }),
    loading: false,
    statusError: null,
    connecting: false,
  });

  assert.equal(permsRequiredUi.isPermissionsRequired, true);
  assert.equal(permsRequiredUi.isFullyConnected, false);
  assert.equal(permsRequiredUi.showReconnectButton, true);
  assert.equal(permsRequiredUi.statusBadgeLabel, 'Permissions Required');
});

test('Valid auth + valid installation shows Connected and tracks pending PR permission approval separately', () => {
  const connectedPendingPr = deriveGitHubConnectionUiState({
    status: baseStatus({
      authenticated: true,
      sessionState: 'connected',
      installationStatus: 'installed',
      prPermissionsApproved: false,
      user: { id: 1, login: 'pallavi', name: 'Pallavi', avatarUrl: null },
    }),
    loading: false,
    statusError: null,
    connecting: false,
  });

  assert.equal(connectedPendingPr.isFullyConnected, true);
  assert.equal(connectedPendingPr.isPrPermissionsPending, true);
  assert.equal(connectedPendingPr.showConnectButton, false);
  assert.equal(connectedPendingPr.showReconnectButton, false);
  assert.equal(connectedPendingPr.showDisconnectButton, true);
  assert.equal(connectedPendingPr.statusBadgeLabel, 'Connected');
  assert.equal(connectedPendingPr.statusBadgeTone, 'connected');
});
