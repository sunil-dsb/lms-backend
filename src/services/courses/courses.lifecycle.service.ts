import ApiError from '../../shared/utils/ApiError.ts';
import { eq } from 'drizzle-orm';

import { db } from '../../db/client.ts';
import {
  employees,
  trainingCourseAssignments,
  trainingCourses,
  type TrainingCourse,
} from '../../db/index.ts';
import { logger } from '../../config/logger.ts';
import * as notificationsService from '../notifications/notifications.service.ts';
import { recordAudit, type AuditActor } from '../audit/audit.service.ts';
import { evaluateSupervisorPortalAccess } from './supervisor-portal.service.ts';

export async function archiveCourse(
  id: string,
  actor: AuditActor,
): Promise<TrainingCourse> {
  const [existing] = await db
    .select({ status: trainingCourses.status })
    .from(trainingCourses)
    .where(eq(trainingCourses.id, id))
    .limit(1);

  if (!existing) {
    throw new ApiError('Training course not found', 404, true, '', {
      code: 'COURSE_NOT_FOUND',
    });
  }

  const [course] = await db
    .update(trainingCourses)
    .set({
      status: 'archived',
      updatedAt: new Date(),
    })
    .where(eq(trainingCourses.id, id))
    .returning();

  if (!course) {
    throw new ApiError('Training course not found', 404, true, '', {
      code: 'COURSE_NOT_FOUND',
    });
  }

  logger.info(`Course "${course.titleEn}" (${id}) archived`);
  await recordAudit({
    actor,
    itemType: 'course',
    itemId: id,
    itemName: course.titleEn,
    action: 'archive',
    changes: { status: { from: existing.status, to: 'archived' } },
  });

  // Tell current assignees the course is no longer available. Only when the
  // status actually changes — re-archiving an archived course is a no-op.
  // Archiving can also remove the last *pending published* course, so the
  // supervisor gate must be re-evaluated for every assignee through the same
  // canonical completion path used by course completion and unassign.
  if (existing.status !== 'archived') {
    const assigneeRows = await db
      .select({
        employeeId: trainingCourseAssignments.employeeId,
        userId: employees.userId,
      })
      .from(trainingCourseAssignments)
      .innerJoin(
        employees,
        eq(trainingCourseAssignments.employeeId, employees.id),
      )
      .where(eq(trainingCourseAssignments.courseId, id));

    await Promise.all(
      assigneeRows.map(async (row) => {
        try {
          await evaluateSupervisorPortalAccess(row.employeeId);
        } catch (err) {
          logger.error(
            { err, courseId: id, employeeId: row.employeeId },
            'Failed to evaluate supervisor portal access after course archive',
          );
        }
      }),
    );

    const userIds = assigneeRows
      .map((r) => r.userId)
      .filter((uid): uid is string => Boolean(uid));
    if (userIds.length > 0) {
      void notificationsService
        .notifyMany(
          userIds,
          'course_archived',
          {
            title: `Course archived: ${course.titleEn}`,
            message: `"${course.titleEn}" has been archived and is no longer available.`,
            actionUrl: '/courses',
            metadata: {
              courseId: id,
              courseTitle: course.titleEn,
              reason: 'archived',
            },
          },
          { skipEmail: true },
        )
        .catch((err) => {
          logger.error(
            { err, courseId: id },
            'Failed to send course archived notifications',
          );
        });
    }
  }

  return course;
}

/**
 * Restores an archived course to 'published'.
 */
export async function unarchiveCourse(
  id: string,
  actor: AuditActor,
): Promise<TrainingCourse> {
  const [course] = await db
    .update(trainingCourses)
    .set({
      status: 'published',
      updatedAt: new Date(),
    })
    .where(eq(trainingCourses.id, id))
    .returning();

  if (!course) {
    throw new ApiError('Training course not found', 404, true, '', {
      code: 'COURSE_NOT_FOUND',
    });
  }

  logger.info(`Course "${course.titleEn}" (${id}) unarchived/restored`);
  await recordAudit({
    actor,
    itemType: 'course',
    itemId: id,
    itemName: course.titleEn,
    action: 'unarchive',
    changes: { status: { from: 'archived', to: 'published' } },
  });
  return course;
}

/**
 * Hard delete a course and cascade delete all its chapters.
 */
export async function deleteCourse(
  id: string,
  actor: AuditActor,
): Promise<void> {
  // Capture the title first — after the DELETE the label is gone, and the
  // audit entry must still read sensibly.
  const [existing] = await db
    .select({ titleEn: trainingCourses.titleEn })
    .from(trainingCourses)
    .where(eq(trainingCourses.id, id))
    .limit(1);

  // Deleting a pending course removes work the supervisor can no longer do,
  // so re-evaluate the gate after the cascade delete.
  const assigneeRows = await db
    .select({ employeeId: trainingCourseAssignments.employeeId })
    .from(trainingCourseAssignments)
    .where(eq(trainingCourseAssignments.courseId, id));

  const result = await db
    .delete(trainingCourses)
    .where(eq(trainingCourses.id, id))
    .returning({ id: trainingCourses.id });

  if (result.length === 0) {
    throw new ApiError('Training course not found', 404, true, '', {
      code: 'COURSE_NOT_FOUND',
    });
  }

  logger.info(`Course (${id}) and all chapters deleted`);
  await recordAudit({
    actor,
    itemType: 'course',
    itemId: id,
    itemName: existing?.titleEn ?? null,
    action: 'delete',
    changes: { title: { from: existing?.titleEn ?? null, to: null } },
  });

  await Promise.all(
    assigneeRows.map(async (row) => {
      try {
        await evaluateSupervisorPortalAccess(row.employeeId);
      } catch (err) {
        logger.error(
          { err, courseId: id, employeeId: row.employeeId },
          'Failed to evaluate supervisor portal access after course delete',
        );
      }
    }),
  );
}

/** The chapter snapshot updateCourse takes before it deletes the old set. */

/** Compare persisted course content, not the shortened labels used by audit logs. */
