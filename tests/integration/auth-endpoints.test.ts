import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq, inArray } from 'drizzle-orm';
import { hashPassword } from 'better-auth/crypto';
import app from '../../src/app.ts';
import config from '../../src/config/index.ts';
import { auth, magicLinkUrls } from '../../src/config/auth.ts';
import { closeDb, db } from '../../src/db/client.ts';
import {
  account,
  employees,
  locations,
  session,
  user,
  verification,
} from '../../src/db/index.ts';
import {
  cancelLeftoverLogin,
  invitesForEmail,
} from '../../src/services/auth/invite-tokens.service.ts';
import { setEmployeePassword } from '../../src/services/auth/set-password.service.ts';

// Runs against the database in development.env. Sends no email.
describe('auth endpoints', () => {
  const tag = crypto.randomUUID().slice(0, 8);
  const activeEmail = `auth_active_${tag}@example.invalid`;
  const invitedEmail = `auth_invited_${tag}@example.invalid`;
  const adminEmail = `auth_admin_${tag}@example.invalid`;
  const emails = [activeEmail, invitedEmail, adminEmail];
  const password = 'Str0ng-password!';
  const origin = config.frontendBaseUrl;
  let server: Server;
  let base = '';

  const addLogin = async (email: string, role?: 'super_admin') => {
    const id = crypto.randomUUID();
    await db.insert(user).values({
      id,
      name: email,
      email,
      emailVerified: true,
      ...(role && { role }),
    });
    await db.insert(account).values({
      id: crypto.randomUUID(),
      accountId: id,
      providerId: 'credential',
      userId: id,
      password: await hashPassword(password),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return id;
  };

  const addSession = async (userId: string) => {
    await db.insert(session).values({
      id: crypto.randomUUID(),
      userId,
      token: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 3_600_000),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  };

  const inviteToken = async (email: string): Promise<string> => {
    await auth.api.signInMagicLink({ body: { email }, headers: new Headers() });
    const url = magicLinkUrls.get(email)!;
    magicLinkUrls.delete(email);
    return new URL(url).searchParams.get('token')!;
  };

  const post = (path: string, body: unknown, cookie = '') =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, cookie },
      body: JSON.stringify(body),
    });

  const me = (headers: Record<string, string>) =>
    fetch(`${base}/api/v1/auth/me`, { headers });

  const login = async () => {
    const res = await post('/api/v1/auth/login', {
      email: activeEmail,
      password,
    });
    assert.equal(res.status, 200);
    const setCookie = res.headers
      .getSetCookie()
      .find((c) => c.includes('session_token='));
    assert.ok(setCookie);
    return { res, setCookie, cookie: setCookie.split(';')[0]! };
  };

  before(async () => {
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const [location] = await db
      .select({ id: locations.id })
      .from(locations)
      .limit(1);
    assert.ok(location, 'Need at least 1 location in DB');
    const userId = await addLogin(activeEmail);
    await db.insert(employees).values([
      {
        name: `Active ${tag}`,
        email: activeEmail,
        locationId: location.id,
        userId,
        status: 'active',
        requirePasswordChange: false,
      },
      {
        name: `Invited ${tag}`,
        email: invitedEmail,
        locationId: location.id,
      },
    ]);
  });

  after(async () => {
    server?.closeAllConnections();
    server?.close();
    for (const email of emails) {
      await db.delete(verification).where(invitesForEmail(email));
    }
    await db.delete(employees).where(inArray(employees.email, emails));
    await db.delete(user).where(inArray(user.email, emails));
    await closeDb();
  });

  it('keeps the token in an HttpOnly cookie that outlives the session', async () => {
    const { res, setCookie, cookie } = await login();
    const token = decodeURIComponent(cookie.split('=')[1]!).split('.')[0]!;
    assert.ok(!(await res.text()).includes(token));
    assert.equal(res.headers.get('set-auth-token'), null);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /Max-Age=604800/i);
    assert.equal((await me({ cookie })).status, 200);
    assert.equal((await me({ Authorization: `Bearer ${token}` })).status, 401);
  });

  it('renews an active session and ends an idle one', async () => {
    const { cookie } = await login();
    const token = decodeURIComponent(cookie.split('=')[1]!).split('.')[0]!;
    const row = eq(session.token, token);
    const expiry = async () =>
      (await db.select().from(session).where(row))[0]?.expiresAt.getTime();

    const oneHourLeft = Date.now() + 3_600_000;
    await db
      .update(session)
      .set({ expiresAt: new Date(oneHourLeft) })
      .where(row);
    assert.equal((await me({ cookie })).status, 200);
    assert.ok((await expiry())! > oneHourLeft + 6 * 3_600_000);

    await db
      .update(session)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(row);
    assert.equal((await me({ cookie })).status, 401);
  });

  it('signs out for real', async () => {
    const { cookie } = await login();
    assert.equal((await post('/api/auth/sign-out', {}, cookie)).status, 200);
    assert.equal((await me({ cookie })).status, 401);
  });

  it('hides every other Better Auth endpoint', async () => {
    const { cookie } = await login();
    for (const path of ['get-session', 'list-sessions', 'sign-out']) {
      const res = await fetch(`${base}/api/auth/${path}`, {
        headers: { cookie },
      });
      assert.equal(res.status, 404, path);
    }
    for (const path of [
      'sign-in/email',
      'sign-in/magic-link',
      'sign-up/email',
      'change-email',
      'change-password',
      'update-user',
      'email-otp/send-verification-otp',
      'magic-link/verify',
    ]) {
      const res = await post(`/api/auth/${path}`, {}, cookie);
      assert.equal(res.status, 404, path);
    }
  });

  it('cancels a leftover login, then lets the invited person in', async () => {
    const leftoverId = await addLogin(invitedEmail);
    await addSession(leftoverId);
    await assert.rejects(setEmployeePassword(leftoverId, 'taken-over-1'), {
      details: { code: 'INVITE_NOT_USABLE' },
    });

    await cancelLeftoverLogin(invitedEmail.toUpperCase());
    const count = async (table: typeof account | typeof session) =>
      (await db.select().from(table).where(eq(table.userId, leftoverId)))
        .length;
    assert.equal(await count(account), 0);
    assert.equal(await count(session), 0);
    await assert.rejects(setEmployeePassword(leftoverId, 'taken-over-1'), {
      details: { code: 'EMAIL_NOT_VERIFIED' },
    });

    const token = await inviteToken(invitedEmail);
    const callback = encodeURIComponent(`${origin}/en/set-password`);
    const opened = await fetch(
      `${base}/api/auth/magic-link/verify?token=${token}&callbackURL=${callback}`,
      { redirect: 'manual' },
    );
    assert.equal(opened.status, 302);
    assert.equal(opened.headers.get('location'), `${origin}/en/set-password`);
    const cookie = opened.headers.getSetCookie()[0]!.split(';')[0]!;
    const saved = await post('/api/v1/auth/set-password', { password }, cookie);
    assert.equal(saved.status, 200, await saved.text());
  });

  it('leaves linked employees and super admins alone', async () => {
    const adminId = await addLogin(adminEmail, 'super_admin');
    await addSession(adminId);
    await login();
    for (const email of [adminEmail, activeEmail]) {
      await cancelLeftoverLogin(email);
      const [row] = await db.select().from(user).where(eq(user.email, email));
      assert.equal(row?.emailVerified, true);
      const owned = eq(session.userId, row!.id);
      assert.ok((await db.select().from(session).where(owned)).length > 0);
    }
  });
});
