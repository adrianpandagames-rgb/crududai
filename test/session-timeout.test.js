import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildSessionCookieOptions, isSessionExpired, SESSION_TIMEOUT_MS } from '../src/sessionUtils.js';

test('buildSessionCookieOptions creates a session cookie when credentials are not remembered', () => {
  const options = buildSessionCookieOptions(false);

  assert.equal(options.maxAge, undefined);
  assert.equal(options.path, '/');
  assert.equal(options.sameSite, 'lax');
  assert.equal(options.httpOnly, true);
  assert.equal(options.secure, true);
});

test('isSessionExpired marks sessions idle for more than one hour as expired', () => {
  const now = Date.now();

  assert.equal(SESSION_TIMEOUT_MS, 60 * 60 * 1000);
  assert.equal(isSessionExpired({ lastActivity: now - (61 * 60 * 1000) }, now), true);
  assert.equal(isSessionExpired({ lastActivity: now - (59 * 60 * 1000) }, now), false);
});

test('the open page logs out after the same idle time as the server', () => {
  const plantilla = readFileSync(new URL('../views/includes/scripts.ejs', import.meta.url), 'utf8');
  const [, minutos] = plantilla.match(/IDLE_TIMEOUT_MS = (\d+) \* 60 \* 1000/) || [];
  assert.equal(Number(minutos) * 60 * 1000, SESSION_TIMEOUT_MS);
});
