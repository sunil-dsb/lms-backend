import cron from 'node-cron';
import {
  and,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
} from 'drizzle-orm';
import { db } from '../db/client.ts';
import { trainingCourseAssignments } from '../db/schema/training-course-assignments.schema.ts';
import { trainingCourses } from '../db/schema/training-courses.schema.ts';
import { procedures } from '../db/schema/procedures.schema.ts';
import {
  employees,
  employeeSuperiors,
  supervisorManagers,
} from '../db/schema/employees.schema.ts';
import { user } from '../db/schema/auth.schema.ts';
import * as notificationsService from '../services/notifications/notifications.service.ts';
import { autoArchiveExpiredPromos } from '../services/procedures/procedures.lifecycle.service.ts';
import { OverdueDigestCollector } from '../services/notifications/overdue-digest.ts';
import { logger } from '../config/logger.ts';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function startOfUtcDay(date: Date): number {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

export type DueOverdueNotificationRow = {
  assignmentId: string;
  courseId: string;
  courseTitle: string;
  employeeId: string;
  employeeUserId: string | null;
  employeeName: string | null;
  dueDate: string | null;
};

/**
 * Loads incomplete course assignments with a due date. Passing an assignment
 * id scopes the query so the notification logic can be integration-tested
 * without touching every overdue assignment in the database.
 */
export async function getDueAndOverdueAssignmentRows(
  assignmentId?: string,
): Promise<DueOverdueNotificationRow[]> {
  const whereClause = assignmentId
    ? and(
        isNull(trainingCourseAssignments.courseCompletedAt),
        isNotNull(trainingCourseAssignments.dueDate),
        eq(trainingCourseAssignments.id, assignmentId),
      )
    : and(
        isNull(trainingCourseAssignments.courseCompletedAt),
        isNotNull(trainingCourseAssignments.dueDate),
      );

  return db
    .select({
      assignmentId: trainingCourseAssignments.id,
      courseId: trainingCourseAssignments.courseId,
      courseTitle: trainingCourses.titleEn,
      employeeId: trainingCourseAssignments.employeeId,
      employeeUserId: employees.userId,
      employeeName: user.name,
      dueDate: trainingCourseAssignments.dueDate,
    })
    .from(trainingCourseAssignments)
    .innerJoin(
      trainingCourses,
      eq(trainingCourseAssignments.courseId, trainingCourses.id),
    )
    .innerJoin(
      employees,
      eq(trainingCourseAssignments.employeeId, employees.id),
    )
    .leftJoin(user, eq(employees.userId, user.id))
    .where(whereClause);
}

export async function getSuperAdminUserIds(): Promise<string[]> {
  const admins = await db
    .select({ id: user.id })
    .from(user)
    .where(eq(user.role, 'super_admin'));
  return admins.map((admin) => admin.id);
}

/**
 * Checks one incomplete course assignment and dispatches:
 * - Due soon: 3, 1 days before dueDate -> employee
 * - Overdue +1d -> employee + direct supervisor(s) / direct manager(s)
 * - Overdue +3d -> employee + manager(s)
 * - Overdue +7d -> employee + super_admin
 *
 * Exported so integration tests can run the exact production dispatch path
 * for one assignment with email delivery disabled.
 */
export async function processDueAndOverdueAssignment(
  row: DueOverdueNotificationRow,
  todayUtc = startOfUtcDay(new Date()),
  options: {
    skipEmail?: boolean | undefined;
    adminUserIds?: string[] | undefined;
    digestCollector?: OverdueDigestCollector | undefined;
  } = {},
): Promise<void> {
  if (!row.dueDate || !row.employeeUserId) return;

  const dueUtc = startOfUtcDay(new Date(row.dueDate));
  const daysUntilDue = Math.round((dueUtc - todayUtc) / MS_PER_DAY);
  const courseUrl = `/courses/${row.courseId}`;
  const empName = row.employeeName ?? 'An employee';
  const skipEscalationEmail = Boolean(
    options.skipEmail || options.digestCollector,
  );

  // Due soon: 3d, 1d before dueDate
  if (daysUntilDue === 3 || daysUntilDue === 1) {
    await notificationsService.notify(
      row.employeeUserId,
      'course_due_soon',
      {
        title: `Course due in ${daysUntilDue} day${daysUntilDue > 1 ? 's' : ''}`,
        message: `"${row.courseTitle}" is due in ${daysUntilDue} day${daysUntilDue > 1 ? 's' : ''}. Please complete it on time.`,
        actionUrl: courseUrl,
        metadata: {
          assignmentId: row.assignmentId,
          courseId: row.courseId,
          courseTitle: row.courseTitle,
          dueDate: row.dueDate,
          daysUntilDue,
        },
      },
      {
        idempotencyKey: `due_soon_${daysUntilDue}d:${row.assignmentId}:${row.employeeUserId}`,
        skipEmail: options.skipEmail,
      },
    );
    return;
  }

  const daysOverdue = -daysUntilDue;
  if (daysOverdue !== 1 && daysOverdue !== 3 && daysOverdue !== 7) {
    return;
  }

  // Always remind the employee at +1d, +3d, +7d
  await notificationsService.notify(
    row.employeeUserId,
    'course_overdue',
    {
      title: `Course overdue by ${daysOverdue} day${daysOverdue > 1 ? 's' : ''}`,
      message: `"${row.courseTitle}" is ${daysOverdue} day${daysOverdue > 1 ? 's' : ''} past its due date. Please complete it immediately.`,
      actionUrl: courseUrl,
      metadata: {
        assignmentId: row.assignmentId,
        courseId: row.courseId,
        courseTitle: row.courseTitle,
        employeeName: empName,
        escalationRole: 'employee',
        daysOverdue,
      },
    },
    {
      idempotencyKey: `overdue_${daysOverdue}d:${row.assignmentId}:${row.employeeUserId}`,
      skipEmail: options.skipEmail,
    },
  );

  // Escalation ladder:
  // +1d -> direct supervisor(s), or direct manager(s) when there is no supervisor.
  if (daysOverdue === 1) {
    const superiorRows = await db
      .select({
        role: employees.role,
        userId: employees.userId,
      })
      .from(employeeSuperiors)
      .innerJoin(employees, eq(employeeSuperiors.superiorId, employees.id))
      .where(eq(employeeSuperiors.employeeId, row.employeeId));

    const supervisorUserIds = superiorRows
      .filter((superior) => superior.role === 'supervisor')
      .map((superior) => superior.userId)
      .filter((id): id is string => Boolean(id));

    const directManagerUserIds = superiorRows
      .filter((superior) => superior.role === 'manager')
      .map((superior) => superior.userId)
      .filter((id): id is string => Boolean(id));

    if (supervisorUserIds.length > 0) {
      await notificationsService.notifyMany(
        supervisorUserIds,
        'course_overdue',
        {
          title: `Overdue training (1 day): ${empName}`,
          message: `${empName} is 1 day overdue on "${row.courseTitle}".`,
          actionUrl: courseUrl,
          metadata: {
            assignmentId: row.assignmentId,
            courseId: row.courseId,
            courseTitle: row.courseTitle,
            employeeId: row.employeeId,
            employeeName: empName,
            escalationRole: 'supervisor',
            daysOverdue: 1,
          },
        },
        {
          idempotencyKey: `overdue_1d_sup:${row.assignmentId}`,
          skipEmail: skipEscalationEmail,
        },
      );
      options.digestCollector?.addMany(supervisorUserIds, {
        assignmentId: row.assignmentId,
        employeeId: row.employeeId,
        employeeName: empName,
        courseId: row.courseId,
        courseTitle: row.courseTitle,
        dueDate: row.dueDate,
        daysOverdue: 1,
        escalationRole: 'supervisor',
      });
    }

    if (directManagerUserIds.length > 0) {
      await notificationsService.notifyMany(
        directManagerUserIds,
        'course_overdue',
        {
          title: `Overdue training (1 day): ${empName}`,
          message: `${empName} is 1 day overdue on "${row.courseTitle}".`,
          actionUrl: courseUrl,
          metadata: {
            assignmentId: row.assignmentId,
            courseId: row.courseId,
            courseTitle: row.courseTitle,
            employeeId: row.employeeId,
            employeeName: empName,
            escalationRole: 'manager',
            daysOverdue: 1,
          },
        },
        {
          idempotencyKey: `overdue_1d_mgr:${row.assignmentId}`,
          skipEmail: skipEscalationEmail,
        },
      );
      options.digestCollector?.addMany(directManagerUserIds, {
        assignmentId: row.assignmentId,
        employeeId: row.employeeId,
        employeeName: empName,
        courseId: row.courseId,
        courseTitle: row.courseTitle,
        dueDate: row.dueDate,
        daysOverdue: 1,
        escalationRole: 'manager',
      });
    }
  }

  // +3d -> Manager (direct manager in employeeSuperiors, or via supervisor -> supervisorManagers)
  if (daysOverdue === 3) {
    const superiorRows = await db
      .select({
        id: employees.id,
        role: employees.role,
        userId: employees.userId,
      })
      .from(employeeSuperiors)
      .innerJoin(employees, eq(employeeSuperiors.superiorId, employees.id))
      .where(eq(employeeSuperiors.employeeId, row.employeeId));

    const directMgrUserIds = superiorRows
      .filter((s) => s.role === 'manager')
      .map((s) => s.userId)
      .filter((id): id is string => Boolean(id));

    const supIds = superiorRows
      .filter((s) => s.role === 'supervisor')
      .map((s) => s.id);

    // If the overdue user has no supervisors in employeeSuperiors and no direct managers,
    // they may be a supervisor themselves — look up their manager directly.
    const targetSupIds =
      supIds.length > 0
        ? supIds
        : directMgrUserIds.length === 0
          ? [row.employeeId]
          : [];

    const mgrRows =
      targetSupIds.length > 0
        ? await db
            .select({ userId: employees.userId })
            .from(supervisorManagers)
            .innerJoin(
              employees,
              eq(supervisorManagers.managerId, employees.id),
            )
            .where(inArray(supervisorManagers.supervisorId, targetSupIds))
        : [];

    const mgrUserIds = Array.from(
      new Set([
        ...directMgrUserIds,
        ...mgrRows
          .map((m) => m.userId)
          .filter((id): id is string => Boolean(id)),
      ]),
    );

    if (mgrUserIds.length > 0) {
      await notificationsService.notifyMany(
        mgrUserIds,
        'course_overdue',
        {
          title: `Overdue training (3 days): ${empName}`,
          message: `${empName} is 3 days overdue on "${row.courseTitle}".`,
          actionUrl: courseUrl,
          metadata: {
            assignmentId: row.assignmentId,
            courseId: row.courseId,
            courseTitle: row.courseTitle,
            employeeId: row.employeeId,
            employeeName: empName,
            escalationRole: 'manager',
            daysOverdue: 3,
          },
        },
        {
          idempotencyKey: `overdue_3d_mgr:${row.assignmentId}`,
          skipEmail: skipEscalationEmail,
        },
      );
      options.digestCollector?.addMany(mgrUserIds, {
        assignmentId: row.assignmentId,
        employeeId: row.employeeId,
        employeeName: empName,
        courseId: row.courseId,
        courseTitle: row.courseTitle,
        dueDate: row.dueDate,
        daysOverdue: 3,
        escalationRole: 'manager',
      });
    }
  }

  // +7d -> Admin (super_admin)
  if (daysOverdue === 7) {
    const admins = options.adminUserIds ?? (await getSuperAdminUserIds());
    if (admins.length > 0) {
      await notificationsService.notifyMany(
        admins,
        'course_overdue',
        {
          title: `Overdue training escalation (7 days): ${empName}`,
          message: `${empName} is 7 days overdue on "${row.courseTitle}".`,
          actionUrl: courseUrl,
          metadata: {
            assignmentId: row.assignmentId,
            courseId: row.courseId,
            courseTitle: row.courseTitle,
            employeeId: row.employeeId,
            employeeName: empName,
            escalationRole: 'admin',
            daysOverdue: 7,
          },
        },
        {
          idempotencyKey: `overdue_7d_admin:${row.assignmentId}`,
          skipEmail: skipEscalationEmail,
        },
      );
      options.digestCollector?.addMany(admins, {
        assignmentId: row.assignmentId,
        employeeId: row.employeeId,
        employeeName: empName,
        courseId: row.courseId,
        courseTitle: row.courseTitle,
        dueDate: row.dueDate,
        daysOverdue: 7,
        escalationRole: 'admin',
      });
    }
  }
}

export async function runDueAndOverdueNotifications(
  options: { skipEmail?: boolean; todayUtc?: number } = {},
): Promise<{ digestRecipients: number; digestItems: number }> {
  const todayUtc = options.todayUtc ?? startOfUtcDay(new Date());
  const todayYmd = new Date(todayUtc).toISOString().slice(0, 10);
  const [rows, adminUserIds] = await Promise.all([
    getDueAndOverdueAssignmentRows(),
    getSuperAdminUserIds(),
  ]);

  const digestCollector = new OverdueDigestCollector();

  for (const row of rows) {
    await processDueAndOverdueAssignment(row, todayUtc, {
      adminUserIds,
      digestCollector,
      skipEmail: options.skipEmail,
    });
  }

  const digestEntries = digestCollector.entries();
  let digestItems = 0;
  for (const [, items] of digestEntries) {
    digestItems += items.length;
  }

  if (digestEntries.length > 0) {
    const results = await Promise.allSettled(
      digestEntries.map(([recipientUserId, items]) =>
        notificationsService.sendOverdueDigestEmail(recipientUserId, items, {
          idempotencyKey: `overdue_digest:${recipientUserId}:${todayYmd}`,
          skipEmail: options.skipEmail,
        }),
      ),
    );

    const failures = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (failures.length > 0) {
      logger.error(
        {
          failed: failures.length,
          total: digestEntries.length,
          reasons: failures.map((failure) => failure.reason),
        },
        'Some overdue digest emails failed',
      );
    }
  }

  return {
    digestRecipients: digestEntries.length,
    digestItems,
  };
}

/**
 * Announce scheduled promo dishes once their start time arrives.
 *
 * Immediate promos are announced at save time; this job covers promos that
 * were scheduled ahead of time. It looks at promos that started in the last
 * hour and skips any that already produced an in-app announcement (deduped by
 * notification metadata), so restarts and overlapping runs are safe.
 */
export async function runPromoStartAnnouncements(): Promise<void> {
  const now = new Date();
  const windowStart = new Date(now.getTime() - 60 * 60 * 1000);

  const promos = await db
    .select({
      id: procedures.id,
      titleEn: procedures.titleEn,
      slug: procedures.slug,
      promoAudience: procedures.promoAudience,
      stationIds: procedures.stationIds,
    })
    .from(procedures)
    .where(
      and(
        eq(procedures.isPromo, true),
        eq(procedures.status, 'published'),
        isNotNull(procedures.promoStartsAt),
        lte(procedures.promoStartsAt, now),
        gte(procedures.promoStartsAt, windowStart),
        or(
          isNull(procedures.promoExpiresAt),
          gt(procedures.promoExpiresAt, now),
        ),
      ),
    );

  for (const promo of promos) {
    if (await notificationsService.hasPromoAnnouncement(promo.id)) continue;
    await notificationsService.notifyPromoAudience({
      procedureId: promo.id,
      titleEn: promo.titleEn,
      slug: promo.slug,
      promoAudience: promo.promoAudience,
      stationIds: promo.stationIds,
    });
  }
}

export function startNotificationCron(): void {
  // Run daily at 08:00 AM server time
  cron.schedule('0 8 * * *', () => {
    logger.info('Running daily due-soon and overdue notifications cron');
    runDueAndOverdueNotifications().catch((err) => {
      logger.error({ err }, 'Notification cron job failed');
    });
  });

  // Every 10 minutes: auto-archive expired promo dishes, and announce
  // scheduled promos whose start time has arrived.
  cron.schedule('*/10 * * * *', () => {
    autoArchiveExpiredPromos().catch((err) => {
      logger.error({ err }, 'Expired promo auto-archive job failed');
    });
    runPromoStartAnnouncements().catch((err) => {
      logger.error({ err }, 'Promo start announcement job failed');
    });
  });
}
