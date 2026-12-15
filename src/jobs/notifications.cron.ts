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
import * as notificationsService from '../services/v1/notifications.service.ts';
import { logger } from '../config/logger.ts';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function startOfUtcDay(date: Date): number {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

/**
 * Checks all incomplete course assignments with a dueDate and dispatches:
 * - Due soon: 7, 3, 1 days before dueDate -> employee
 * - Overdue +1d -> employee + supervisor
 * - Overdue +3d -> employee + manager
 * - Overdue +7d -> employee + super_admin
 */
export async function runDueAndOverdueNotifications(): Promise<void> {
  const todayUtc = startOfUtcDay(new Date());

  const rows = await db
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
    .where(
      and(
        isNull(trainingCourseAssignments.courseCompletedAt),
        isNotNull(trainingCourseAssignments.dueDate),
      ),
    );

  // Pre-fetch super_admins once for +7d escalations
  let adminUserIds: string[] | null = null;
  async function getAdminUserIds(): Promise<string[]> {
    if (adminUserIds) return adminUserIds;
    const admins = await db
      .select({ id: user.id })
      .from(user)
      .where(eq(user.role, 'super_admin'));
    adminUserIds = admins.map((a) => a.id);
    return adminUserIds;
  }

  for (const row of rows) {
    if (!row.dueDate || !row.employeeUserId) continue;

    const dueUtc = startOfUtcDay(new Date(row.dueDate));
    const daysUntilDue = Math.round((dueUtc - todayUtc) / MS_PER_DAY);
    const courseUrl = `/courses/${row.courseId}`;
    const empName = row.employeeName ?? 'An employee';

    // Due soon: 7d, 3d, 1d before dueDate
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
        },
      );
      continue;
    }

    const daysOverdue = -daysUntilDue;
    if (daysOverdue !== 1 && daysOverdue !== 3 && daysOverdue !== 7) {
      continue;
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
      },
    );

    // Escalation ladder:
    // +1d -> Supervisor
    if (daysOverdue === 1) {
      const supRows = await db
        .select({ userId: employees.userId })
        .from(employeeSuperiors)
        .innerJoin(employees, eq(employeeSuperiors.superiorId, employees.id))
        .where(eq(employeeSuperiors.employeeId, row.employeeId));

      const supUserIds = supRows
        .map((s) => s.userId)
        .filter((id): id is string => Boolean(id));

      if (supUserIds.length > 0) {
        await notificationsService.notifyMany(
          supUserIds,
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
          { idempotencyKey: `overdue_1d_sup:${row.assignmentId}` },
        );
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
          { idempotencyKey: `overdue_3d_mgr:${row.assignmentId}` },
        );
      }
    }

    // +7d -> Admin (super_admin)
    if (daysOverdue === 7) {
      const admins = await getAdminUserIds();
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
          { idempotencyKey: `overdue_7d_admin:${row.assignmentId}` },
        );
      }
    }
  }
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
      assignUsers: procedures.assignUsers,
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
      assignUsers: promo.assignUsers,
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

  // Every 10 minutes: announce scheduled promos whose start time has arrived.
  cron.schedule('*/10 * * * *', () => {
    runPromoStartAnnouncements().catch((err) => {
      logger.error({ err }, 'Promo start announcement job failed');
    });
  });
}
