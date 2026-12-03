import { and, desc, eq, inArray, sql } from 'drizzle-orm';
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
import config from '../../config/env.ts';

export interface NotificationPayload {
  title: string;
  message: string;
  actionUrl?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
}

export interface NotifyOptions {
  idempotencyKey?: string | undefined;
  skipEmail?: boolean | undefined;
  emailSubject?: string | undefined;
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

function buildEmailHtml(payload: NotificationPayload): string {
  const ctaUrl = payload.actionUrl
    ? payload.actionUrl.startsWith('http')
      ? payload.actionUrl
      : `${config.frontendBaseUrl}${payload.actionUrl}`
    : config.frontendBaseUrl;

  return `
    <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #111827;">
      <h2 style="margin: 0 0 12px; font-size: 18px; color: #111827;">${payload.title}</h2>
      <p style="margin: 0 0 20px; font-size: 14px; line-height: 1.5; color: #374151;">${payload.message}</p>
      <a href="${ctaUrl}" style="display: inline-block; padding: 10px 18px; background-color: #2563eb; color: #ffffff; text-decoration: none; border-radius: 6px; font-size: 14px; font-weight: 600;">
        Open in Baysics LMS
      </a>
      <p style="margin: 24px 0 0; font-size: 12px; color: #6b7280;">
        You received this notification from Baysics LMS (support@baysics.app).
      </p>
    </div>
  `.trim();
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
      .select({ email: user.email })
      .from(user)
      .where(eq(user.id, userId))
      .limit(1);

    if (recipient?.email) {
      const result = await sendEmail({
        to: recipient.email,
        subject: options.emailSubject ?? payload.title,
        html: buildEmailHtml(payload),
        text: `${payload.title}\n\n${payload.message}`,
      });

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
