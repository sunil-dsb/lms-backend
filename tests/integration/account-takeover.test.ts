import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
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
import { invitesForEmail } from '../../src/services/auth/invite-tokens.service.ts';
import { setEmployeePassword } from '../../src/services/auth/set-password.service.ts';
import { updateEmployeeTransaction } from '../../src/services/employee/employee.service.ts';

// Runs against the database in development.env. Sends no email: invites are
// created through Better Auth directly.
describe('account takeover', () => {
  const tag = crypto.randomUUID().slice(0, 8);
  const wrong = `takeover_wrong_${tag}@example.invalid`;
  const right = `takeover_right_${tag}@example.invalid`;
  const second = `takeover_second_${tag}@example.invalid`;
  let employeeId = '';

  const openInvite = async (email: string): Promise<string> => {
    await auth.api.signInMagicLink({ body: { email }, headers: new Headers() });
    const url = magicLinkUrls.get(email);
    magicLinkUrls.delete(email);
    const token = new URL(url!).searchParams.get('token')!;
    const result = await auth.api.magicLinkVerify({
      query: { token },
      headers: new Headers(),
    });
    return result.user.id;
  };

  before(async () => {
    const [location] = await db
      .select({ id: locations.id })
      .from(locations)
      .limit(1);
    assert.ok(location, 'Need at least 1 location in DB');
    const [row] = await db
      .insert(employees)
      .values({
        name: `Takeover ${tag}`,
        email: wrong,
        locationId: location.id,
      })
      .returning({ id: employees.id });
    employeeId = row!.id;
  });

  after(async () => {
    const emails = [wrong, right, second];
    for (const email of emails) {
      await db.delete(verification).where(invitesForEmail(email));
    }
    if (employeeId)
      await db.delete(employees).where(eq(employees.id, employeeId));
    await db.delete(user).where(inArray(user.email, emails));
    await closeDb();
  });

  it('locks out a mistyped recipient, then resets on a later change', async () => {
    const wrongUserId = await openInvite(wrong);
    await updateEmployeeTransaction(employeeId, { email: right }, 'test-admin');

    await assert.rejects(setEmployeePassword(wrongUserId, 'wrong-person-1'), {
      details: { code: 'USER_NOT_FOUND' },
    });
    const leftover = await db
      .select({ id: session.id })
      .from(session)
      .where(eq(session.userId, wrongUserId));
    assert.equal(leftover.length, 0);

    const rightUserId = await openInvite(right);
    await setEmployeePassword(rightUserId, 'right-person-1');
    const [active] = await db
      .select()
      .from(employees)
      .where(eq(employees.id, employeeId));
    assert.equal(active?.userId, rightUserId);
    assert.equal(active?.status, 'active');

    await updateEmployeeTransaction(
      employeeId,
      { email: second },
      'test-admin',
    );
    const passwords = await db
      .select({ id: account.id })
      .from(account)
      .where(eq(account.userId, rightUserId));
    assert.equal(passwords.length, 0);

    assert.equal(await openInvite(second), rightUserId);
    await setEmployeePassword(rightUserId, 'right-person-2');
  });
});
