import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserAuthConfig, WorkspaceConfig } from '../types/index';
import {
  SignedOutError,
  clearSignedOut,
  ensureFreshSession,
  refreshSession,
  sessionNeedsRefresh,
  type SessionRefreshDeps,
} from './session-refresh';

const NOW = Date.parse('2026-12-01T19:00:00.000Z');
const minutes = (n: number) => n * 60_000;

function browserProfile(dbd: string, expiresAt: number | undefined): BrowserAuthConfig {
  return {
    workspace_id: 'T043TNWJX',
    workspace_name: 'Instana',
    workspace_url: 'https://instana.slack.com',
    auth_type: 'browser',
    xoxd_token: 'xoxd-session',
    xoxc_token: 'xoxc-token',
    dbd_cookie: dbd,
    ...(expiresAt === undefined ? {} : { dbd_expires_at: new Date(expiresAt).toISOString() }),
  };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'slackcli-session-refresh-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/**
 * A stand-in for the stored profile and the headless browser. `login()` plays
 * the browser renewing Slack's device-bound session: it takes a moment and
 * then stores a new `dbd` cookie with a fresh 25-minute expiry.
 */
function fakeStore(initial: WorkspaceConfig, { loginMs = 0, failLogin = false, signedOut = false } = {}) {
  const store = { config: initial, logins: 0, loginUrls: [] as string[] };
  const deps: SessionRefreshDeps = {
    now: () => NOW,
    lockPath: join(dir, 'session-refresh.lock'),
    signedOutPath: join(dir, 'session-signed-out'),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))),
    reload: async () => store.config,
    login: async (workspaceUrl) => {
      store.logins += 1;
      store.loginUrls.push(workspaceUrl);
      await new Promise((resolve) => setTimeout(resolve, loginMs));
      if (failLogin) throw new Error('browser_exited');
      if (signedOut) throw new SignedOutError(workspaceUrl);
      store.config = browserProfile(`dbd-renewed-${store.logins}`, NOW + minutes(25));
    },
  };
  return { store, deps };
}

describe('pre-emptive browser session refresh', () => {
  it('renews the session once the dbd cookie has lapsed, before the first call', async () => {
    // Slack issues `dbd` for 25 minutes and renews it through Device Bound
    // Session Credentials, which only the browser can sign. slackcli lets its
    // own headless browser do that, and the browser only renews a cookie that
    // has lapsed: measured against Slack, a run two minutes early came back
    // with the same cookie, while a run after expiry always got a new one.
    const lapsed = browserProfile('dbd-original', NOW - minutes(1));
    const { store, deps } = fakeStore(lapsed);

    const config = await ensureFreshSession(lapsed, deps);

    // The command goes on with the renewed cookie, so Slack never answers 403.
    expect(store.logins).toBe(1);
    // Only the workspace in use is verified after the renewal.
    expect(store.loginUrls).toEqual(['https://instana.slack.com']);
    expect(config).toMatchObject({ dbd_cookie: 'dbd-renewed-1' });
  });

  it('does not start the browser while the cookie is still valid, even moments before it lapses', async () => {
    // Launching early only costs a few seconds of browser for the same cookie.
    // A call that races the expiry is covered by the renewal after a 403.
    const almost = browserProfile('dbd-original', NOW + 30_000);
    const { store, deps } = fakeStore(almost);

    expect(await ensureFreshSession(almost, deps)).toBe(almost);
    expect(store.logins).toBe(0);
  });

  it.each([
    ['a standard token', { workspace_id: 'T1', workspace_name: 'w', auth_type: 'standard', token: 'xoxp-1', token_type: 'user' } as WorkspaceConfig],
    ['a browser session with no recorded expiry (parse-curl)', browserProfile('dbd', undefined)],
    ['an unreadable expiry', { ...browserProfile('dbd', undefined), dbd_expires_at: 'soon' } as WorkspaceConfig],
  ])('never refreshes %s', async (_label, config) => {
    const { store, deps } = fakeStore(config);

    expect(await ensureFreshSession(config, deps)).toBe(config);
    expect(store.logins).toBe(0);
  });

  it('treats an already-expired session as due', () => {
    expect(sessionNeedsRefresh(browserProfile('dbd', NOW - minutes(30)), NOW)).toBe(true);
  });

  it('lets a second command waiting on the lock reuse the first one\'s renewal', async () => {
    // fetch.py and an ad-hoc command can start together. Only one of them may
    // launch the browser; the other waits for the lock, rereads the profile,
    // finds it renewed, and goes on with that.
    const expiring = browserProfile('dbd-original', NOW - minutes(1));
    const { store, deps } = fakeStore(expiring, { loginMs: 50 });

    const [first, second] = await Promise.all([
      ensureFreshSession(expiring, deps),
      ensureFreshSession(expiring, deps),
    ]);

    expect(store.logins).toBe(1);
    expect(first).toMatchObject({ dbd_cookie: 'dbd-renewed-1' });
    expect(second).toMatchObject({ dbd_cookie: 'dbd-renewed-1' });
  });

  it('keeps the old session, without throwing, when the browser cannot renew it', async () => {
    // A signed-out browser profile is not this command's problem to solve:
    // the call then fails with Slack's own 403 and its login-auto hint.
    const expiring = browserProfile('dbd-original', NOW - minutes(1));
    const { store, deps } = fakeStore(expiring, { failLogin: true });

    expect(await ensureFreshSession(expiring, deps)).toEqual(expiring);
    expect(store.logins).toBe(1);
  });

  it('breaks a lock left behind by a run that crashed mid-refresh', async () => {
    const lockPath = join(dir, 'session-refresh.lock');
    await writeFile(lockPath, '');
    const anHourAgo = new Date(Date.now() - minutes(60));
    await utimes(lockPath, anHourAgo, anHourAgo);
    const expiring = browserProfile('dbd-original', NOW - minutes(1));
    const { store, deps } = fakeStore(expiring);

    expect(await ensureFreshSession(expiring, deps)).toMatchObject({ dbd_cookie: 'dbd-renewed-1' });
    expect(store.logins).toBe(1);
  });
});

describe('refreshSession after Slack refused the session', () => {
  it('renews even when the stored expiry says there is time left', async () => {
    // The recorded expiry is only a forecast; a 403 is the real answer.
    const refused = browserProfile('dbd-original', NOW + minutes(20));
    const { store, deps } = fakeStore(refused);

    expect(await refreshSession(refused, deps)).toMatchObject({ dbd_cookie: 'dbd-renewed-1' });
    expect(store.logins).toBe(1);
  });

  it('skips the browser when another command already stored a different session', async () => {
    const refused = browserProfile('dbd-original', NOW + minutes(20));
    const { store, deps } = fakeStore(browserProfile('dbd-from-elsewhere', NOW + minutes(25)));

    expect(await refreshSession(refused, deps)).toMatchObject({ dbd_cookie: 'dbd-from-elsewhere' });
    expect(store.logins).toBe(0);
  });
});

// Slack can sign out slackcli's own browser profile (it did on Dec 2, during
// an org-wide security response). A headless renewal then waits out its
// timeout and gets nothing, and before this fix every command paid that wait
// twice and launched the browser again, sending Slack a stream of refused
// calls. Only a human sign-in helps, so the first failure is remembered and
// every later command stops at once with the command to run.
describe('a browser profile Slack has signed out', () => {
  it('stops after one renewal attempt and says how to sign in', async () => {
    const lapsed = browserProfile('dbd-original', NOW - minutes(5));
    const { store, deps } = fakeStore(lapsed, { signedOut: true });

    // The first command tries once, then fails before sending a doomed call.
    const first = await ensureFreshSession(lapsed, deps).catch((err) => err);
    expect(first).toBeInstanceOf(SignedOutError);
    expect(first.hint).toContain('slackcli auth login-auto --workspace-url https://instana.slack.com');
    expect(store.logins).toBe(1);

    // Every later command, and the 403 fallback, fail at once: no browser
    // launch and no request to Slack until someone signs in again.
    await expect(ensureFreshSession(lapsed, deps)).rejects.toBeInstanceOf(SignedOutError);
    await expect(refreshSession(lapsed, deps)).rejects.toBeInstanceOf(SignedOutError);
    expect(store.logins).toBe(1);
  });

  it('renews again once a sign-in clears the record', async () => {
    const lapsed = browserProfile('dbd-original', NOW - minutes(5));
    const signedOut = fakeStore(lapsed, { signedOut: true });
    await ensureFreshSession(lapsed, signedOut.deps).catch(() => {});

    // A successful login-auto clears it; the next lapse renews as usual.
    await clearSignedOut(signedOut.deps.signedOutPath);
    const { store, deps } = fakeStore(lapsed);
    expect(await ensureFreshSession(lapsed, deps)).toMatchObject({ dbd_cookie: 'dbd-renewed-1' });
    expect(store.logins).toBe(1);
  });

  it('still uses a session that has not lapsed', async () => {
    // The record only stops renewals; a valid cookie keeps working.
    const lapsed = browserProfile('dbd-original', NOW - minutes(5));
    const { deps } = fakeStore(lapsed, { signedOut: true });
    await ensureFreshSession(lapsed, deps).catch(() => {});

    const fresh = browserProfile('dbd-fresh', NOW + minutes(10));
    expect(await ensureFreshSession(fresh, deps)).toBe(fresh);
  });

  it('does not treat a one-off renewal failure as signed out', async () => {
    const lapsed = browserProfile('dbd-original', NOW - minutes(5));
    const { store, deps } = fakeStore(lapsed, { failLogin: true });

    await ensureFreshSession(lapsed, deps);
    await ensureFreshSession(lapsed, deps);

    // A crashed browser may work next time, so each command may try again.
    expect(store.logins).toBe(2);
  });
});
