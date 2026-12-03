import type { GitHubAuthStatus } from '../types';

export const GITHUB_INSTALLATIONS_FALLBACK_URL = 'https://github.com/settings/installations';
export const GITHUB_AUTHORIZED_APPS_URL = 'https://github.com/settings/apps/authorizations';

const EXPIRED_OR_INVALID_ERROR_CODES = new Set([
  'GITHUB_SESSION_EXPIRED',
  'GITHUB_SESSION_INVALID',
  'GITHUB_TOKEN_EXPIRED',
  'GITHUB_TOKEN_REVOKED',
  'GITHUB_TOKEN_UNREADABLE',
]);

export interface GitHubConnectionUiState {
  isConfigured: boolean;
  isConfigurationBlocked: boolean;
  hasSecretReuseError: boolean;
  isAuthenticated: boolean;
  isSessionExpired: boolean;
  isSessionInvalid: boolean;
  isSessionExpiredOrInvalid: boolean;
  isInstallationMissing: boolean;
  isInstallationSuspended: boolean;
  isPermissionsRequired: boolean;
  isPrPermissionsPending: boolean;
  hasBlockingInstallationIssue: boolean;
  isFullyConnected: boolean;
  showConnectButton: boolean;
  showReconnectButton: boolean;
  showDisconnectButton: boolean;
  connectButtonLabel: string;
  connectButtonDisabled: boolean;
  statusBadgeLabel: string;
  statusBadgeTone: 'connected' | 'warning' | 'error' | 'neutral';
  installationsManageUrl: string;
}

export function deriveGitHubConnectionUiState(params: {
  status: GitHubAuthStatus | null;
  loading: boolean;
  statusError: string | null;
  connecting: boolean;
}): GitHubConnectionUiState {
  const { status, loading, statusError, connecting } = params;

  const isConfigured = Boolean(status?.configured);
  const hasSecretReuseError = status ? !status.secretSeparationValid : false;
  const isConfigurationBlocked = Boolean(status && (!status.configured || !status.secretSeparationValid));
  const isAuthenticated = Boolean(status?.authenticated && status.user);

  const authErrCode = status?.authErrorCode || '';
  const isSessionExpired =
    !isAuthenticated &&
    Boolean(
      status &&
        (status.sessionState === 'expired' ||
          authErrCode === 'GITHUB_SESSION_EXPIRED' ||
          authErrCode === 'GITHUB_TOKEN_EXPIRED' ||
          authErrCode === 'GITHUB_TOKEN_REVOKED')
    );
  const isSessionInvalid =
    !isAuthenticated &&
    Boolean(
      status &&
        !isSessionExpired &&
        (status.sessionState === 'invalid' ||
          authErrCode === 'GITHUB_SESSION_INVALID' ||
          authErrCode === 'GITHUB_TOKEN_UNREADABLE' ||
          EXPIRED_OR_INVALID_ERROR_CODES.has(authErrCode))
    );
  const isSessionExpiredOrInvalid = isSessionExpired || isSessionInvalid;

  const isInstallationMissing =
    isAuthenticated && status?.installationStatus === 'not-installed';
  const isInstallationSuspended =
    isAuthenticated && status?.installationStatus === 'suspended';
  const isPermissionsRequired =
    isAuthenticated && status?.installationStatus === 'permissions-required';
  const isPrPermissionsPending =
    isAuthenticated &&
    status?.installationStatus === 'installed' &&
    status?.prPermissionsApproved === false;

  const hasBlockingInstallationIssue =
    isInstallationMissing || isInstallationSuspended || isPermissionsRequired;
  const isFullyConnected = isAuthenticated && !hasBlockingInstallationIssue;

  const showConnectButton = !isAuthenticated;
  const showReconnectButton = isSessionExpiredOrInvalid || hasBlockingInstallationIssue;
  const showDisconnectButton = isAuthenticated;

  const connectButtonLabel = connecting
    ? 'Waiting for GitHub...'
    : isSessionExpiredOrInvalid
    ? 'Reconnect GitHub'
    : 'Connect GitHub';

  const connectButtonDisabled = connecting || (loading && !status) || isConfigurationBlocked;

  let statusBadgeLabel = 'Not Connected';
  let statusBadgeTone: GitHubConnectionUiState['statusBadgeTone'] = 'neutral';

  if (isFullyConnected) {
    statusBadgeLabel = 'Connected';
    statusBadgeTone = 'connected';
  } else if (isInstallationMissing) {
    statusBadgeLabel = 'App Not Installed';
    statusBadgeTone = 'warning';
  } else if (isInstallationSuspended) {
    statusBadgeLabel = 'Installation Suspended';
    statusBadgeTone = 'error';
  } else if (isPermissionsRequired) {
    statusBadgeLabel = 'Permissions Required';
    statusBadgeTone = 'warning';
  } else if (isSessionExpired) {
    statusBadgeLabel = 'Session Expired';
    statusBadgeTone = 'error';
  } else if (isSessionInvalid) {
    statusBadgeLabel = 'Session Invalid';
    statusBadgeTone = 'error';
  } else if (statusError && !status) {
    statusBadgeLabel = 'Status Unavailable';
    statusBadgeTone = 'error';
  } else if (loading && !status) {
    statusBadgeLabel = 'Checking Status...';
    statusBadgeTone = 'neutral';
  }

  return {
    isConfigured,
    isConfigurationBlocked,
    hasSecretReuseError,
    isAuthenticated,
    isSessionExpired,
    isSessionInvalid,
    isSessionExpiredOrInvalid,
    isInstallationMissing,
    isInstallationSuspended,
    isPermissionsRequired,
    isPrPermissionsPending,
    hasBlockingInstallationIssue,
    isFullyConnected,
    showConnectButton,
    showReconnectButton,
    showDisconnectButton,
    connectButtonLabel,
    connectButtonDisabled,
    statusBadgeLabel,
    statusBadgeTone,
    installationsManageUrl:
      status?.installationSummary?.manageUrl || GITHUB_INSTALLATIONS_FALLBACK_URL,
  };
}
