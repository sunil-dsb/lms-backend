import {
  and,
  eq,
  inArray,
  like,
  ne,
  notExists,
  sql,
  type SQL,
} from 'drizzle-orm';
import { db } from '../../db/client.ts';
import {
  account,
  employees,
  session,
  user,
  verification,
  SUPER_ADMIN_USER_ROLE,
} from '../../db/index.ts';

type DbExecutor =
  typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

// Better Auth's magic-link plugin stores each token under this prefix. The
// links we email carry the bare token.
const INVITE_PREFIX = 'magic-link:';

export function inviteIdentifier(token: string): string {
  return `${INVITE_PREFIX}${token}`;
}

export function inviteTokenFromIdentifier(identifier: string): string {
  return identifier.startsWith(INVITE_PREFIX)
    ? identifier.slice(INVITE_PREFIX.length)
    : identifier;
}

/**
 * Matches the invites stored for exactly this email. strpos is used instead of
 * ILIKE because `_` and `%` are wildcards there and `_` is common in emails.
 */
export function invitesForEmail(email: string): SQL | undefined {
  const needle = `"email":${JSON.stringify(email.toLowerCase())}`;
  return and(
    like(verification.identifier, `${INVITE_PREFIX}%`),
    sql`strpos(lower(${verification.value}), ${needle}) > 0`,
  );
}

/** Cancels every outstanding invite for an email, except `keepToken`. */
export async function cancelInvites(
  email: string,
  options: { keepToken?: string; executor?: DbExecutor } = {},
): Promise<void> {
  const { keepToken, executor = db } = options;
  await executor
    .delete(verification)
    .where(
      and(
        invitesForEmail(email),
        keepToken
          ? ne(verification.identifier, inviteIdentifier(keepToken))
          : undefined,
      ),
    );
}

/**
 * Cancels a login left behind for an email that no employee is linked to, for
 * example one created by opening an earlier invite. Its password and sessions
 * go, and the mailbox must be proven again through the new invite. The user row
 * stays because other records may point at it.
 */
export async function cancelLeftoverLogin(email: string): Promise<void> {
  await db.transaction(async (tx) => {
    const leftover = await tx
      .update(user)
      .set({ emailVerified: false })
      .where(
        and(
          eq(sql`lower(${user.email})`, email.trim().toLowerCase()),
          ne(user.role, SUPER_ADMIN_USER_ROLE),
          notExists(
            tx
              .select({ id: employees.id })
              .from(employees)
              .where(eq(employees.userId, user.id)),
          ),
        ),
      )
      .returning({ id: user.id });
    if (leftover.length === 0) return;

    const ids = leftover.map((row) => row.id);
    await tx.delete(account).where(inArray(account.userId, ids));
    await tx.delete(session).where(inArray(session.userId, ids));
  });
}
