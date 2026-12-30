import { and, desc, eq, inArray, isNotNull, or, sql } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import {
  notifications,
  notificationPreferences,
  notificationDeliveryLogs,
  type NotificationType,
  type DigestFrequency,
} from '../../db/schema/notifications.schema.ts';
import { user } from '../../db/schema/auth.schema.ts';
import {
  employees,
  EMPLOYEE_ROLES,
  type EmployeeRole,
  type Role,
} from '../../db/schema/employees.schema.ts';
import { sendEmail } from '../../shared/utils/EmailClient.ts';
import { EMAIL_TEMPLATES } from '../../templates/emails/registry.ts';
import { logger } from '../../config/logger.ts';
import {
  buildOverdueDigestEmail,
  type OverdueDigestItem,
} from './overdue-digest.ts';

export interface NotificationPayload {
  title: string;
  message: string;
  actionUrl?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
}

export interface NotifyOptions {
  idempotencyKey?: string | undefined;
  skipEmail?: boolean | undefined;
}

function getCategoryPreferenceKey(
  type: NotificationType,
):
  | 'courseNotifications'
  | 'procedureNotifications'
  | 'teamNotifications'
  | 'promoNotifications' {
  if (type.startsWith('course_')) return 'courseNotifications';
  if (type.startsWith('procedure_')) return 'procedureNotifications';
  if (type === 'promo_announcement') return 'promoNotifications';
  return 'teamNotifications';
}

export async function getPreferences(userId: string) {
  const [existing] = await db
    .select()
    .from(notificationPreferences)
    .where(eq(notificationPreferences.userId, userId))
    .limit(1);

  if (existing) return existing;

  const [created] = await db
    .insert(notificationPreferences)
    .values({ userId })
    .onConflictDoNothing()
    .returning();

  return (
    created ?? {
      userId,
      channelInApp: true,
      channelEmail: true,
      digestFrequency: 'immediate' as DigestFrequency,
      courseNotifications: true,
      procedureNotifications: true,
      teamNotifications: true,
      promoNotifications: true,
      updatedAt: new Date(),
    }
  );
}

export async function updatePreferences(
  userId: string,
  data: Partial<{
    channelInApp: boolean;
    channelEmail: boolean;
    digestFrequency: DigestFrequency;
    courseNotifications: boolean;
    procedureNotifications: boolean;
    teamNotifications: boolean;
    promoNotifications: boolean;
  }>,
) {
  await getPreferences(userId);
  const [updated] = await db
    .update(notificationPreferences)
    .set({ ...data, updatedAt: new Date() })
    .where(eq(notificationPreferences.userId, userId))
    .returning();
  return updated;
}

export async function notify(
  userId: string,
  type: NotificationType,
  payload: NotificationPayload,
  options: NotifyOptions = {},
) {
  const prefs = await getPreferences(userId);
  const categoryKey = getCategoryPreferenceKey(type);
  if (!prefs[categoryKey]) {
    return { skipped: true, reason: 'category_disabled' };
  }

  let notificationId: string | undefined;
  if (prefs.channelInApp) {
    const [inserted] = await db
      .insert(notifications)
      .values({
        userId,
        type,
        title: payload.title,
        message: payload.message,
        actionUrl: payload.actionUrl ?? null,
        metadata: payload.metadata ?? null,
      })
      .returning({ id: notifications.id });
    notificationId = inserted?.id;
  }

  if (prefs.channelEmail && !options.skipEmail) {
    try {
      const idempotencyKey = options.idempotencyKey;
      if (idempotencyKey) {
        const [existingLog] = await db
          .select({ id: notificationDeliveryLogs.id })
          .from(notificationDeliveryLogs)
          .where(eq(notificationDeliveryLogs.idempotencyKey, idempotencyKey))
          .limit(1);
        if (existingLog) {
          return { notificationId, emailSkipped: true, reason: 'idempotent' };
        }
      }

      const [recipient] = await db
        .select({ email: user.email, name: user.name })
        .from(user)
        .where(eq(user.id, userId))
        .limit(1);

      if (recipient?.email) {
        const rendered = EMAIL_TEMPLATES[type]({
          title: payload.title,
          message: payload.message,
          actionUrl: payload.actionUrl,
          metadata: payload.metadata,
          recipient,
        });

        const result = await sendEmail({
          to: recipient.email,
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
        });

        if (!result.ok) {
          logger.error(
            { userId, type, email: recipient.email, error: result.error },
            'Notification email failed',
          );
        }

        if (idempotencyKey) {
          await db
            .insert(notificationDeliveryLogs)
            .values({
              idempotencyKey,
              userId,
              channel: 'email',
              status: result.ok ? 'sent' : 'failed',
              error: result.error ?? null,
              sentAt: result.ok ? new Date() : null,
            })
            .onConflictDoNothing();
        }
      }
    } catch (err) {
      logger.error(
        { err, userId, type },
        'Notification email render/send threw',
      );
    }
  }

  return { notificationId };
}

export async function notifyMany(
  userIds: string[],
  type: NotificationType,
  payload: NotificationPayload,
  options: NotifyOptions = {},
) {
  const uniqueIds = Array.from(new Set(userIds.filter(Boolean)));
  const results = await Promise.allSettled(
    uniqueIds.map((uid) =>
      notify(uid, type, payload, {
        ...options,
        idempotencyKey: options.idempotencyKey
          ? `${options.idempotencyKey}:${uid}`
          : undefined,
      }),
    ),
  );

  const failures = results.filter(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (failures.length > 0) {
    logger.error(
      {
        type,
        failed: failures.length,
        total: uniqueIds.length,
        reasons: failures.map((failure) => failure.reason),
      },
      'Some notifications failed',
    );
  }

  return results;
}

export async function listNotifications(
  userId: string,
  {
    limit = 20,
    offset = 0,
    unreadOnly = false,
  }: { limit?: number; offset?: number; unreadOnly?: boolean } = {},
) {
  const whereClause = unreadOnly
    ? and(eq(notifications.userId, userId), eq(notifications.isRead, false))
    : eq(notifications.userId, userId);

  const [items, countRows] = await Promise.all([
    db
      .select()
      .from(notifications)
      .where(whereClause)
      .orderBy(desc(notifications.createdAt))
      .limit(limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(notifications)
      .where(
        and(eq(notifications.userId, userId), eq(notifications.isRead, false)),
      ),
  ]);

  return { items, unreadCount: countRows[0]?.count ?? 0 };
}

export async function markAsRead(userId: string, notificationId: string) {
  const [updated] = await db
    .update(notifications)
    .set({ isRead: true, readAt: new Date() })
    .where(
      and(
        eq(notifications.id, notificationId),
        eq(notifications.userId, userId),
      ),
    )
    .returning();
  return updated ?? null;
}

export async function markAllAsRead(userId: string) {
  await db
    .update(notifications)
    .set({ isRead: true, readAt: new Date() })
    .where(
      and(eq(notifications.userId, userId), eq(notifications.isRead, false)),
    );
  return { ok: true };
}

export async function broadcastPromo({
  title,
  message,
  actionUrl,
  targetRoles,
  sendEmail: shouldSendEmail = false,
}: {
  title: string;
  message: string;
  actionUrl?: string;
  targetRoles?: Role[];
  sendEmail?: boolean;
}) {
  let targetUserIds: string[] = [];

  if (targetRoles && targetRoles.length > 0) {
    const empRoles = targetRoles.filter((r): r is EmployeeRole =>
      (EMPLOYEE_ROLES as readonly string[]).includes(r),
    );
    if (empRoles.length > 0) {
      const rows = await db
        .select({ userId: employees.userId })
        .from(employees)
        .where(inArray(employees.role, empRoles));
      targetUserIds.push(
        ...rows
          .map((r: { userId: string | null }) => r.userId)
          .filter((id: string | null): id is string => Boolean(id)),
      );
    }
    if (targetRoles.includes('super_admin')) {
      const adminRows = await db
        .select({ id: user.id })
        .from(user)
        .where(eq(user.role, 'super_admin'));
      targetUserIds.push(...adminRows.map((r: { id: string }) => r.id));
    }
  } else {
    const rows = await db.select({ id: user.id }).from(user);
    targetUserIds = rows.map((r: { id: string }) => r.id);
  }

  await notifyMany(
    targetUserIds,
    'promo_announcement',
    { title, message, actionUrl },
    { skipEmail: !shouldSendEmail },
  );

  return { sentToCount: targetUserIds.length };
}

/**
 * Resolve the audience for a promo-procedure announcement and deliver it.
 *
 * Shared by the procedure save paths (create / edit / promo config) and the
 * promo-start cron so every route targets the same people:
 *  - `promoAudience === 'everyone'`, or no stations selected → all active staff;
 *  - otherwise → active employees at the promo's stations, plus all active
 *    supervisors (who always see every promo).
 * Promo assignment is not stored here: regular assignUsers is independent and
 * only marks the procedure as directly assigned for eligible staff.
 */
export async function notifyPromoAudience({
  procedureId,
  titleEn,
  slug,
  promoAudience,
  stationIds,
}: {
  procedureId: string;
  titleEn: string;
  slug: string;
  promoAudience?: 'station' | 'everyone' | null | undefined;
  stationIds?: string[] | null | undefined;
}) {
  const stationIdsArr = stationIds ?? [];
  const kitchenWide =
    promoAudience === 'everyone' || stationIdsArr.length === 0;

  let rows: { userId: string | null }[];
  if (kitchenWide) {
    rows = await db
      .select({ userId: employees.userId })
      .from(employees)
      .where(eq(employees.status, 'active'));
  } else {
    rows = await db
      .select({ userId: employees.userId })
      .from(employees)
      .where(
        and(
          eq(employees.status, 'active'),
          or(
            eq(employees.role, 'supervisor'),
            sql`${employees.stationIds} && ARRAY[${sql.join(
              stationIdsArr.map((sid) => sql`${sid}::uuid`),
              sql`, `,
            )}]`,
          ),
        ),
      );
  }

  const uniqueIds = Array.from(
    new Set(
      rows.map((r) => r.userId).filter((id): id is string => Boolean(id)),
    ),
  );
  if (uniqueIds.length === 0) return { sentToCount: 0 };

  await notifyMany(uniqueIds, 'promo_announcement', {
    title: `New promo: ${titleEn}`,
    message: `"${titleEn}" is now available. Take a look!`,
    actionUrl: `/procedures/${slug}`,
    metadata: { procedureId, promoTitle: titleEn, promo: true },
  });
  return { sentToCount: uniqueIds.length };
}

/** True when a promo-procedure announcement was already delivered. */
export async function hasPromoAnnouncement(
  procedureId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: notifications.id })
    .from(notifications)
    .where(
      and(
        eq(notifications.type, 'promo_announcement'),
        sql`${notifications.metadata}->>'procedureId' = ${procedureId}`,
      ),
    )
    .limit(1);
  return Boolean(row);
}

/** Resolve active super_admin userIds (optionally excluding the actor). */
export async function getSuperAdminUserIds(
  excludeUserId?: string,
): Promise<string[]> {
  const rows = await db
    .select({ id: user.id })
    .from(user)
    .where(eq(user.role, 'super_admin'));
  return rows
    .map((r) => r.id)
    .filter((id): id is string => Boolean(id) && id !== excludeUserId);
}

/** Resolve active location manager userIds (optionally excluding the actor). */
export async function getLocationManagerUserIds(
  locationId: string,
  excludeUserId?: string,
): Promise<string[]> {
  const rows = await db
    .select({ userId: employees.userId })
    .from(employees)
    .where(
      and(
        eq(employees.role, 'manager'),
        eq(employees.locationId, locationId),
        eq(employees.status, 'active'),
        isNotNull(employees.userId),
      ),
    );
  return rows
    .map((r) => r.userId)
    .filter((id): id is string => Boolean(id) && id !== excludeUserId);
}

/**
 * Sends a single batched overdue-training summary email to a supervisor,
 * manager, or super_admin. Respects user notification preferences and logs
 * delivery with an idempotency key so same-day cron re-runs never duplicate.
 */
export async function sendOverdueDigestEmail(
  userId: string,
  items: OverdueDigestItem[],
  options: {
    idempotencyKey?: string | undefined;
    skipEmail?: boolean | undefined;
  } = {},
): Promise<{
  sent: boolean;
  reason?:
    | 'empty'
    | 'skip_email'
    | 'category_disabled'
    | 'channel_disabled'
    | 'idempotent'
    | 'no_email'
    | 'send_failed';
}> {
  if (items.length === 0) return { sent: false, reason: 'empty' };
  if (options.skipEmail) return { sent: false, reason: 'skip_email' };

  const prefs = await getPreferences(userId);
  if (!prefs.courseNotifications) {
    return { sent: false, reason: 'category_disabled' };
  }
  if (!prefs.channelEmail) {
    return { sent: false, reason: 'channel_disabled' };
  }

  const idempotencyKey = options.idempotencyKey;
  if (idempotencyKey) {
    const [existingLog] = await db
      .select({ id: notificationDeliveryLogs.id })
      .from(notificationDeliveryLogs)
      .where(eq(notificationDeliveryLogs.idempotencyKey, idempotencyKey))
      .limit(1);
    if (existingLog) {
      return { sent: false, reason: 'idempotent' };
    }
  }

  const [recipient] = await db
    .select({ email: user.email, name: user.name })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);

  if (!recipient?.email) {
    return { sent: false, reason: 'no_email' };
  }

  const rendered = buildOverdueDigestEmail(items, recipient);
  if (!rendered) {
    return { sent: false, reason: 'empty' };
  }

  const result = await sendEmail({
    to: recipient.email,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
  });

  if (!result.ok) {
    logger.error(
      {
        userId,
        email: recipient.email,
        count: items.length,
        error: result.error,
      },
      'Overdue digest email failed',
    );
  }

  if (idempotencyKey) {
    await db
      .insert(notificationDeliveryLogs)
      .values({
        idempotencyKey,
        userId,
        channel: 'email',
        status: result.ok ? 'sent' : 'failed',
        error: result.error ?? null,
        sentAt: result.ok ? new Date() : null,
      })
      .onConflictDoNothing();
  }

  return result.ok ? { sent: true } : { sent: false, reason: 'send_failed' };
}
