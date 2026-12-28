import crypto from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { hashPassword } from 'better-auth/crypto';
import { db } from '../../db/client.ts';
import { account, employees, session, user } from '../../db/index.ts';
import ApiError from '../../shared/utils/ApiError.ts';

const INVITE_NOT_USABLE_MESSAGE =
  'This invite can no longer be used. Ask your manager for a new one.';

function fail(status: number, code: string, message: string): never {
  throw new ApiError(message, status, true, '', { code });
}

/**
 * Sets the password of the signed-in user and activates their employee record.
 *
 * On first activation the employee is found by email, so the email must have
 * been proven through the invite link: an unverified user row says nothing
 * about who owns the mailbox. All writes happen in one transaction, and the
 * link is conditional so a concurrent email change or activation wins cleanly.
 */
export async function setEmployeePassword(
  userId: string,
  password: string,
): Promise<{ employeeId: string; firstActivation: boolean }> {
  const passwordHash = await hashPassword(password);

  return db.transaction(async (tx) => {
    const [userRow] = await tx
      .select({ email: user.email, emailVerified: user.emailVerified })
      .from(user)
      .where(eq(user.id, userId))
      .limit(1);
    if (!userRow) fail(404, 'USER_NOT_FOUND', 'User not found');
    if (!userRow.emailVerified) {
      fail(
        403,
        'EMAIL_NOT_VERIFIED',
        'Open the link in your invite email before setting a password.',
      );
    }

    const [linked] = await tx
      .select()
      .from(employees)
      .where(eq(employees.userId, userId))
      .limit(1);
    const [employee] = linked
      ? [linked]
      : await tx
          .select()
          .from(employees)
          .where(eq(employees.email, userRow.email))
          .limit(1);

    if (!employee) {
      fail(
        404,
        'EMPLOYEE_NOT_FOUND',
        'No employee record found for this account.',
      );
    }
    if (employee.status === 'deactivated') {
      fail(403, 'EMPLOYEE_DEACTIVATED', 'This account has been deactivated.');
    }
    if (linked && !linked.requirePasswordChange) {
      fail(409, 'PASSWORD_ALREADY_SET', 'Password has already been set.');
    }

    const isCredential = and(
      eq(account.userId, userId),
      eq(account.providerId, 'credential'),
    );
    if (!linked) {
      // A new invite login has no password yet. One that does was set up by
      // someone earlier and may not belong to the invited person.
      const [existing] = await tx
        .select({ id: account.id })
        .from(account)
        .where(isCredential)
        .limit(1);
      if (existing) fail(409, 'INVITE_NOT_USABLE', INVITE_NOT_USABLE_MESSAGE);
    }

    const activated = await tx
      .update(employees)
      .set({ userId, status: 'active', requirePasswordChange: false })
      .where(
        and(
          eq(employees.id, employee.id),
          eq(employees.status, employee.status),
          linked
            ? eq(employees.userId, userId)
            : and(
                isNull(employees.userId),
                eq(employees.status, 'pending'),
                eq(employees.email, userRow.email),
              ),
        ),
      )
      .returning({ id: employees.id });
    if (activated.length === 0) {
      fail(409, 'INVITE_NOT_USABLE', INVITE_NOT_USABLE_MESSAGE);
    }

    const now = new Date();
    const updated = await tx
      .update(account)
      .set({ password: passwordHash, updatedAt: now })
      .where(isCredential)
      .returning({ id: account.id });
    if (updated.length === 0) {
      await tx.insert(account).values({
        id: crypto.randomUUID(),
        accountId: userId,
        providerId: 'credential',
        userId,
        password: passwordHash,
        createdAt: now,
        updatedAt: now,
      });
    }

    await tx
      .update(user)
      .set({ name: employee.name })
      .where(eq(user.id, userId));

    // End the invite session so the person signs in with the new password.
    await tx.delete(session).where(eq(session.userId, userId));

    return { employeeId: employee.id, firstActivation: !linked };
  });
}
