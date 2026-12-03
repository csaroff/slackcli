/**
 * Keep a browser session alive the way a signed-in Slack tab does.
 *
 * Slack binds a browser session to the device with a short-lived `dbd` cookie
 * (Device Bound Session Credentials). It lasts 25 minutes, and the browser
 * renews it shortly before it lapses by signing a challenge with a key that
 * never leaves the browser. slackcli cannot sign that challenge, so it lets
 * its own browser profile do the renewal: a headless `login-auto` run starts
 * the browser, which renews the session, and the fresh cookie is captured.
 *
 * Two triggers, both at most once per command:
 * - `ensureFreshSession()` before the first call, once the stored cookie's
 *   recorded expiry has passed;
 * - `refreshSession()` after Slack answered 401/403 anyway, since the recorded
 *   expiry is only a forecast.
 *
 * Commands can run at the same time (a script plus an ad-hoc command), so the
 * browser launch is serialised with a lock file, and a command that waited for
 * the lock reuses the session the other one stored.
 */
import { getLogger } from '@logtape/logtape';
import { open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import type { WorkspaceConfig } from '../types/index.ts';
import { CliError } from './cli-errors.ts';
import { errorMessageForLog } from './tildify.ts';

const logger = getLogger(['slackcli', 'session-refresh']);

/**
 * Renew once the cookie has lapsed, not before. The browser only renews a
 * lapsed `dbd`: a headless run two minutes early returned the same cookie, so
 * an earlier margin costs a browser launch for nothing. A call that races the
 * expiry is caught by the renewal after a 403.
 */
export const REFRESH_MARGIN_MS = 0;

/** A lock older than this belongs to a run that died mid-refresh. */
const STALE_LOCK_MS = 3 * 60_000;
/** How long a command waits for another one's refresh before going on without it. */
const LOCK_WAIT_MS = 2 * 60_000;
const LOCK_POLL_MS = 500;

/**
 * Slack signed out SlackCLI's own browser profile, so a headless renewal
 * cannot work: only a sign-in in a browser window can. Thrown by `login` when
 * the headless capture finds no session, and by every later renewal while the
 * signed-out record exists, so commands fail at once instead of each waiting
 * out a capture timeout and sending Slack another refused call.
 */
export class SignedOutError extends CliError {
  constructor(workspaceUrl: string) {
    const signIn = `slackcli auth login-auto --workspace-url ${workspaceUrl || 'https://<team>.slack.com'}`;
    super(
      'auth_failed',
      `Slack signed out SlackCLI's browser profile, so the session cannot be renewed automatically. Sign in again with: ${signIn}`,
      `Run "${signIn}" and sign in in the browser window it opens.`,
    );
    this.name = 'SignedOutError';
  }
}

/** Forget a signed-out record; a successful login-auto calls this. */
export async function clearSignedOut(signedOutPath: string): Promise<void> {
  await rm(signedOutPath, { force: true });
}

async function readSignedOut(signedOutPath: string): Promise<string | null> {
  try {
    return (await readFile(signedOutPath, 'utf8')).trim();
  } catch {
    return null;
  }
}

export interface SessionRefreshDeps {
  now: () => number;
  /** Present while the browser profile needs a human sign-in. */
  signedOutPath: string;
  /** Re-read the stored profile; null when it is gone. */
  reload: () => Promise<WorkspaceConfig | null>;
  /** Renew the session in the browser and store it, verifying only `workspaceUrl`. Throws when it cannot. */
  login: (workspaceUrl: string) => Promise<void>;
  lockPath: string;
  sleep: (ms: number) => Promise<void>;
}

/** The recorded `dbd` expiry in epoch ms, or null when there is none to act on. */
function dbdExpiry(config: WorkspaceConfig): number | null {
  if (config.auth_type !== 'browser' || config.dbd_cookie === undefined || !config.dbd_expires_at) return null;
  const expiresAt = Date.parse(config.dbd_expires_at);
  return Number.isFinite(expiresAt) ? expiresAt : null;
}

/** True when the stored browser session has lapsed. */
export function sessionNeedsRefresh(config: WorkspaceConfig, now: number): boolean {
  const expiresAt = dbdExpiry(config);
  return expiresAt !== null && expiresAt - now <= REFRESH_MARGIN_MS;
}

/** The session to use for this command: `config`, or a renewed one when it is about to lapse. */
export async function ensureFreshSession(config: WorkspaceConfig, deps: SessionRefreshDeps): Promise<WorkspaceConfig> {
  if (!sessionNeedsRefresh(config, deps.now())) return config;
  await assertNotSignedOut(deps);
  return withRefreshLock(deps, async () => {
    const current = (await deps.reload()) ?? config;
    if (!sessionNeedsRefresh(current, deps.now())) {
      logger.info('Browser session already renewed by another command');
      return current;
    }
    // Another command may have found the profile signed out while this one waited.
    await assertNotSignedOut(deps);
    return renew(current, deps, 'expiring');
  });
}

/**
 * Renew a session Slack just refused. Returns the renewed session, the one
 * another command stored meanwhile, or null when nothing new could be had.
 */
export async function refreshSession(refused: WorkspaceConfig, deps: SessionRefreshDeps): Promise<WorkspaceConfig | null> {
  await assertNotSignedOut(deps);
  return withRefreshLock(deps, async () => {
    const current = await deps.reload();
    if (current && !sameSession(current, refused)) {
      logger.info('Browser session already renewed by another command');
      return current;
    }
    const renewed = await renew(current ?? refused, deps, 'refused');
    return sameSession(renewed, refused) ? null : renewed;
  });
}

function sameSession(a: WorkspaceConfig, b: WorkspaceConfig): boolean {
  if (a.auth_type !== 'browser' || b.auth_type !== 'browser') return a === b;
  return a.dbd_cookie === b.dbd_cookie && a.xoxd_token === b.xoxd_token && a.xoxc_token === b.xoxc_token;
}

async function renew(current: WorkspaceConfig, deps: SessionRefreshDeps, trigger: 'expiring' | 'refused'): Promise<WorkspaceConfig> {
  logger.info('Renewing the browser session ({trigger})', { trigger, workspace_id: current.workspace_id });
  const workspaceUrl = current.auth_type === 'browser' ? current.workspace_url : '';
  try {
    await deps.login(workspaceUrl);
  } catch (err) {
    if (err instanceof SignedOutError) {
      // Remember it, so later commands fail at once instead of retrying.
      await writeFile(deps.signedOutPath, `${workspaceUrl}\n`, { mode: 0o600 }).catch(() => {});
      logger.warn('Browser profile is signed out; renewals stop until the next sign-in', { workspace_id: current.workspace_id });
      throw err;
    }
    // Not this command's problem to solve: its call then fails with Slack's
    // own 401/403 and the login-auto hint.
    logger.warn('Browser session renewal failed: {error}', { error: errorMessageForLog(err) });
    return current;
  }
  const renewed = (await deps.reload()) ?? current;
  const expiresAt = renewed.auth_type === 'browser' ? renewed.dbd_expires_at : undefined;
  if (sameSession(renewed, current)) {
    logger.warn('Browser returned the same session; it was not renewed', { workspace_id: renewed.workspace_id, expires_at: expiresAt });
  } else {
    logger.info('Browser session renewed', { workspace_id: renewed.workspace_id, expires_at: expiresAt });
  }
  return renewed;
}

async function assertNotSignedOut(deps: SessionRefreshDeps): Promise<void> {
  const recorded = await readSignedOut(deps.signedOutPath);
  if (recorded !== null) throw new SignedOutError(recorded);
}

/** Run `fn` holding the refresh lock; without it if another holder never lets go. */
async function withRefreshLock<T>(deps: SessionRefreshDeps, fn: () => Promise<T>): Promise<T> {
  const release = await acquireLock(deps);
  try {
    return await fn();
  } finally {
    await release();
  }
}

async function acquireLock(deps: SessionRefreshDeps): Promise<() => Promise<void>> {
  const give = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const handle = await open(deps.lockPath, 'wx', 0o600);
      await handle.close();
      return () => rm(deps.lockPath, { force: true });
    } catch (err: any) {
      if (err?.code !== 'EEXIST') {
        logger.warn('Session refresh lock unavailable: {error}', { error: errorMessageForLog(err) });
        return async () => {};
      }
    }
    if (await isStale(deps.lockPath)) {
      logger.warn('Breaking a stale session refresh lock');
      await rm(deps.lockPath, { force: true });
      continue;
    }
    if (Date.now() >= give) {
      logger.warn('Gave up waiting for another session refresh');
      return async () => {};
    }
    await deps.sleep(LOCK_POLL_MS);
  }
}

async function isStale(lockPath: string): Promise<boolean> {
  try {
    return Date.now() - (await stat(lockPath)).mtimeMs > STALE_LOCK_MS;
  } catch {
    return false; // Gone already: the next open() will take it.
  }
}
