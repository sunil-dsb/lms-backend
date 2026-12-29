import ApiError from '../../shared/utils/ApiError.ts';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import {
  employees,
  trainingCourseAssignments,
  trainingCourses,
  type EmployeeStatus,
  type UnassignCourseInput,
} from '../../db/index.ts';
import { logger } from '../../config/logger.ts';

import { recordAudit, type AuditActor } from '../audit/audit.service.ts';
import * as notificationsService from '../notifications/notifications.service.ts';
import { evaluateSupervisorPortalAccess } from './supervisor-portal.service.ts';

export async function unassignCourse(
  courseId: string,
  input: UnassignCourseInput & { allowedEmployeeIds?: string[] | undefined },
  actor: AuditActor,
): Promise<{
  courseId: string;
  unassignedCount: number;
  remainingCount: number;
}> {
  const employeeIds = Array.from(new Set(input.employeeIds));
  if (input.allowedEmployeeIds) {
    const allowed = new Set(input.allowedEmployeeIds);
    const outOfScope = employeeIds.filter((id) => !allowed.has(id));
    if (outOfScope.length > 0) {
      throw new ApiError(
        'You can only unassign employees on your team.',
        403,
        true,
        '',
        { code: 'OUT_OF_SCOPE_EMPLOYEES' },
      );
    }
  }

  const result = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({
        id: trainingCourses.id,
        titleEn: trainingCourses.titleEn,
        stationIds: trainingCourses.stationIds,
      })
      .from(trainingCourses)
      .where(eq(trainingCourses.id, courseId))
      .limit(1);

    if (!existing) {
      throw new ApiError('Training course not found', 404, true, '', {
        code: 'COURSE_NOT_FOUND',
      });
    }

    const beforeRows = await tx
      .select({ employeeId: trainingCourseAssignments.employeeId })
      .from(trainingCourseAssignments)
      .where(eq(trainingCourseAssignments.courseId, courseId));
    const beforeCount = beforeRows.length;

    if (employeeIds.length === 0) {
      return {
        courseId,
        unassignedCount: 0,
        remainingCount: beforeCount,
      };
    }

    // 1. Delete matching assignments from trainingCourseAssignments
    await tx
      .delete(trainingCourseAssignments)
      .where(
        and(
          eq(trainingCourseAssignments.courseId, courseId),
          inArray(trainingCourseAssignments.employeeId, employeeIds),
        ),
      );

    // 2. Re-read remaining assignees from the source-of-truth table
    const remainingRows = await tx
      .select({ employeeId: trainingCourseAssignments.employeeId })
      .from(trainingCourseAssignments)
      .where(eq(trainingCourseAssignments.courseId, courseId));
    const nextUsers = remainingRows.map((row) => row.employeeId);

    await tx
      .update(trainingCourses)
      .set({
        ...(nextUsers.length === 0 && {
          stationIds: [],
          locationIds: [],
          jobIds: [],
        }),
        updatedAt: new Date(),
      })
      .where(eq(trainingCourses.id, courseId));

    logger.info(
      `Course "${existing.titleEn}" (${courseId}) unassigned from ${employeeIds.length} employees`,
    );

    await recordAudit({
      actor,
      executor: tx,
      itemType: 'assignment',
      itemId: courseId,
      itemName: existing.titleEn,
      action: 'unassign',
      changes: {
        employees: { from: employeeIds, to: null },
        remainingCount: {
          from: beforeCount,
          to: nextUsers.length,
        },
      },
    });

    return {
      courseId,
      unassignedCount: employeeIds.length,
      remainingCount: nextUsers.length,
      _courseTitle: existing.titleEn,
    };
  });

  if (employeeIds.length > 0) {
    await Promise.all(
      employeeIds.map(async (empId) => {
        try {
          await evaluateSupervisorPortalAccess(empId);
        } catch (err) {
          logger.error(
            { err, employeeId: empId },
            'Failed to evaluate supervisor portal access after unassign',
          );
        }
      }),
    );
    db.select({ userId: employees.userId })
      .from(employees)
      .where(inArray(employees.id, employeeIds))
      .then((rows) => {
        const userIds = rows
          .map((r) => r.userId)
          .filter((id): id is string => Boolean(id));
        if (userIds.length === 0) return;
        return notificationsService.notifyMany(
          userIds,
          'course_archived',
          {
            title: `Course unassigned: ${result._courseTitle}`,
            message: `You are no longer assigned to "${result._courseTitle}".`,
            actionUrl: `/courses`,
            metadata: {
              courseId,
              courseTitle: result._courseTitle,
              reason: 'unassigned',
            },
          },
          { skipEmail: true },
        );
      })
      .catch((err) => {
        logger.error(
          { err, courseId },
          'Failed to send course_archived notifications',
        );
      });
  }

  return {
    courseId: result.courseId,
    unassignedCount: result.unassignedCount,
    remainingCount: result.remainingCount,
  };
}

/**
 * Changes the due date on existing assignments without touching progress,
 * membership or the course's assignees — the safe counterpart to re-running
 * assign (mode 'add' skips existing rows, mode 'replace' also changes "required").
 * One audit row per employee whose date actually moved, named
 * `Employee · Course` like the override entries.
 */
export async function updateAssignmentDueDates(
  courseId: string,
  input: {
    employeeIds: string[];
    dueDate: string;
    allowedEmployeeIds?: string[] | undefined;
  },
  actor: AuditActor,
): Promise<{
  courseId: string;
  dueDate: string;
  updatedCount: number;
}> {
  const employeeIds = Array.from(new Set(input.employeeIds));
  if (input.allowedEmployeeIds) {
    const allowed = new Set(input.allowedEmployeeIds);
    const outOfScope = employeeIds.filter((id) => !allowed.has(id));
    if (outOfScope.length > 0) {
      throw new ApiError(
        'You can only update employees on your team.',
        403,
        true,
        '',
        { code: 'OUT_OF_SCOPE_EMPLOYEES' },
      );
    }
  }

  const result = await db.transaction(async (tx) => {
    const [course] = await tx
      .select({
        id: trainingCourses.id,
        titleEn: trainingCourses.titleEn,
      })
      .from(trainingCourses)
      .where(eq(trainingCourses.id, courseId))
      .limit(1);

    if (!course) {
      throw new ApiError('Training course not found', 404, true, '', {
        code: 'COURSE_NOT_FOUND',
      });
    }

    // Snapshot the rows the UPDATE will touch — the audit entries' "from".
    const beforeRows = await tx
      .select({
        employeeId: trainingCourseAssignments.employeeId,
        dueDate: trainingCourseAssignments.dueDate,
        employeeName: employees.name,
      })
      .from(trainingCourseAssignments)
      .innerJoin(
        employees,
        eq(trainingCourseAssignments.employeeId, employees.id),
      )
      .where(
        and(
          eq(trainingCourseAssignments.courseId, courseId),
          inArray(trainingCourseAssignments.employeeId, employeeIds),
        ),
      );

    if (beforeRows.length === 0) {
      throw new ApiError(
        'No assignments found for the selected employees',
        404,
        true,
        '',
        {
          code: 'ASSIGNMENTS_NOT_FOUND',
        },
      );
    }

    await tx
      .update(trainingCourseAssignments)
      .set({ dueDate: input.dueDate })
      .where(
        and(
          eq(trainingCourseAssignments.courseId, courseId),
          inArray(
            trainingCourseAssignments.employeeId,
            beforeRows.map((row) => row.employeeId),
          ),
        ),
      );

    let updatedCount = 0;
    for (const row of beforeRows) {
      if (row.dueDate === input.dueDate) continue; // Already that date — nothing moved.
      updatedCount += 1;
      await recordAudit({
        actor,
        executor: tx,
        itemType: 'assignment',
        itemId: row.employeeId,
        itemName: `${row.employeeName} · ${course.titleEn}`,
        action: 'update',
        changes: { dueDate: { from: row.dueDate, to: input.dueDate } },
      });
    }

    logger.info(
      `Due date for course "${course.titleEn}" (${courseId}) changed to ${input.dueDate} for ${beforeRows.length} assignments`,
    );

    return {
      courseId,
      dueDate: input.dueDate,
      updatedCount,
      _courseTitle: course.titleEn,
    };
  });

  if (result.updatedCount > 0 && employeeIds.length > 0) {
    Promise.all([
      db
        .select({ userId: employees.userId })
        .from(employees)
        .where(inArray(employees.id, employeeIds)),
      db
        .select({ userId: employees.userId })
        .from(employees)
        .where(
          and(
            inArray(employees.role, ['supervisor', 'manager']),
            eq(employees.status, 'active'),
          ),
        ),
      notificationsService.getSuperAdminUserIds(),
    ])
      .then(([empRows, oversightRows, adminUserIds]) => {
        const userIds = Array.from(
          new Set([
            ...empRows
              .map((r) => r.userId)
              .filter((id): id is string => Boolean(id)),
            ...oversightRows
              .map((r) => r.userId)
              .filter((id): id is string => Boolean(id)),
            ...adminUserIds,
          ]),
        );
        if (userIds.length === 0) return;
        return notificationsService.notifyMany(userIds, 'course_updated', {
          title: `Due date updated: ${result._courseTitle}`,
          message: `The due date for "${result._courseTitle}" has been updated to ${result.dueDate}.`,
          actionUrl: `/courses/${courseId}`,
          metadata: {
            courseId,
            courseTitle: result._courseTitle,
            changeType: 'due_date',
            dueDate: result.dueDate,
          },
        });
      })
      .catch((err) => {
        logger.error(
          { err, courseId },
          'Failed to send course_updated notifications',
        );
      });
  }

  return {
    courseId: result.courseId,
    dueDate: result.dueDate,
    updatedCount: result.updatedCount,
  };
}

/**
 * Row shape of the two selects in listCourseAssignments. The catch-branch
 * fallback queries an older schema without the override columns, so those
 * four fields are optional here (the mapper reads them with `?? null`).
 */
export type CourseAssignmentRow = {
  id: string;
  courseId: string;
  employeeId: string;
  isRequired: boolean;
  dueDate: string;
  currentChapterId: string | null;
  courseCompletedAt: Date | null;
  assignedAt: Date;
  currentChapterNumber: number | null;
  currentChapterTitleEn: string | null;
  currentChapterTitleEs: string | null;
  employeeName: string;
  employeeEmail: string;
  employeeStatus: EmployeeStatus;
  overrideUntil?: Date | null;
  overriddenBy?: string | null;
  overriddenAt?: Date | null;
  overrideReason?: string | null;
};

/**
 * Returns all assigned employees for a training course.
 */
