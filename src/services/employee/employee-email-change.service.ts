import { and, eq, ne, notExists } from 'drizzle-orm';
import type { db } from '../../db/client.ts';
import {
  account,
  employees,
  session,
  user,
  SUPER_ADMIN_USER_ROLE,
} from '../../db/index.ts';
import { cancelInvites } from '../auth/invite-tokens.service.ts';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Moves an employee's login to a new email. Whoever used the old address may
 * be the wrong person (a mistyped invite), so nothing they hold may carry over:
 * no session, password or open invite. The new address must be proven again.
 *
 * Returns true when a linked employee now has to set a new password.
 * The caller must hold a row lock on the employee.
 */
export async function resetLoginForEmailChange(
  tx: Transaction,
  existing: { id: string; email: string; userId: string | null },
  newEmail: string,
): Promise<boolean> {
  const sameMailbox =
    existing.email.trim().toLowerCase() === newEmail.trim().toLowerCase();

  if (existing.userId) {
    await tx
      .update(user)
      .set({
        email: newEmail,
        ...(!sameMailbox && { emailVerified: false }),
      })
      .where(eq(user.id, existing.userId));
  }
  if (sameMailbox) return false;

  await cancelInvites(existing.email, { executor: tx });

  if (existing.userId) {
    await tx
      .delete(account)
      .where(
        and(
          eq(account.userId, existing.userId),
          eq(account.providerId, 'credential'),
        ),
      );
    await tx.delete(session).where(eq(session.userId, existing.userId));
    return true;
  }

  // Not linked yet: drop the login created by opening the old invite. Deleting
  // a user cascades to its employee, so linked users are excluded.
  await tx
    .delete(user)
    .where(
      and(
        eq(user.email, existing.email),
        ne(user.role, SUPER_ADMIN_USER_ROLE),
        notExists(
          tx
            .select({ id: employees.id })
            .from(employees)
            .where(eq(employees.userId, user.id)),
        ),
      ),
    );
  return false;
}
