import { and, eq } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import { logger } from '../../config/logger.ts';
import {
  employees,
  trainingCourseAssignments,
  trainingCourses,
} from '../../db/index.ts';
import * as notificationsService from '../notifications/notifications.service.ts';

/**
 * Single source of truth for unlocking a supervisor's portal.
 *
 * Rules:
 * - Only `supervisor` accounts are evaluated.
 * - Only *assigned, published* courses count as valid training. Archived
 *   courses cannot be completed, so they are ignored completely.
 * - A supervisor needs at least one valid assigned course, and every valid
 *   assigned course must be completed. Zero valid assignments stays locked.
 * - Once unlocked, the portal never relocks here.
 * - Temporary overrides are not considered — there is currently no override
 *   flow enabled for this gate.
 */
export async function evaluateSupervisorPortalAccess(
  employeeId: string,
): Promise<boolean> {
  const [supRow] = await db
    .select({
      userId: employees.userId,
      role: employees.role,
      supervisorPortalUnlocked: employees.supervisorPortalUnlocked,
    })
    .from(employees)
    .where(eq(employees.id, employeeId))
    .limit(1);

  if (
    !supRow ||
    supRow.role !== 'supervisor' ||
    supRow.supervisorPortalUnlocked
  ) {
    return false;
  }

  // One source of truth: only assigned, published courses are valid training.
  // Archived courses are ignored. A supervisor must have at least one valid
  // course and every valid course must be completed.
  const validAssignments = await db
    .select({
      courseCompletedAt: trainingCourseAssignments.courseCompletedAt,
    })
    .from(trainingCourseAssignments)
    .innerJoin(
      trainingCourses,
      eq(trainingCourseAssignments.courseId, trainingCourses.id),
    )
    .where(
      and(
        eq(trainingCourseAssignments.employeeId, employeeId),
        eq(trainingCourses.status, 'published'),
      ),
    );

  if (validAssignments.length === 0) return false;
  if (
    validAssignments.some((assignment) => assignment.courseCompletedAt === null)
  ) {
    return false;
  }

  // Conditional UPDATE makes concurrent completion/unassign/archive calls
  // idempotent: only the winner flips the flag and sends the notification.
  const updated = await db
    .update(employees)
    .set({ supervisorPortalUnlocked: true })
    .where(
      and(
        eq(employees.id, employeeId),
        eq(employees.role, 'supervisor'),
        eq(employees.supervisorPortalUnlocked, false),
      ),
    )
    .returning({ id: employees.id });

  if (updated.length === 0) return false;

  if (supRow.userId) {
    try {
      await notificationsService.notify(supRow.userId, 'supervisor_unlocked', {
        title: 'Congratulations! Training complete',
        message:
          'You completed all your assigned training. Now you can manage your team.',
        actionUrl: '/admin/employees',
      });
    } catch (err) {
      logger.error(
        { err, employeeId },
        'Failed to send supervisor unlock notification',
      );
    }
  }

  return true;
}
