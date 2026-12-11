import ApiError from '../../shared/utils/ApiError.ts';
import { and, count, desc, eq, inArray } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import {
  employees,
  trainingChapters,
  trainingCourseAssignments,
  trainingCourses,
  type AuditChanges,
} from '../../db/index.ts';

import {
  recordAudit,
  isSameValue,
  type AuditActor,
} from '../audit/audit.service.ts';

import type { CourseAssignmentRow } from './course-assignments.maintenance.service.ts';

export async function listCourseAssignments(
  courseId: string,
  allowedEmployeeIds?: string[] | undefined,
) {
  const [course] = await db
    .select({ id: trainingCourses.id })
    .from(trainingCourses)
    .where(eq(trainingCourses.id, courseId))
    .limit(1);

  if (!course) {
    throw new ApiError('Training course not found', 404, true, '', {
      code: 'COURSE_NOT_FOUND',
    });
  }

  if (allowedEmployeeIds && allowedEmployeeIds.length === 0) {
    return [];
  }

  const scopeCondition = allowedEmployeeIds
    ? inArray(trainingCourseAssignments.employeeId, allowedEmployeeIds)
    : undefined;
  const assignmentWhere = scopeCondition
    ? and(eq(trainingCourseAssignments.courseId, courseId), scopeCondition)
    : eq(trainingCourseAssignments.courseId, courseId);

  const todayStart = new Date().setHours(0, 0, 0, 0);
  let rows: CourseAssignmentRow[];
  try {
    rows = await db
      .select({
        id: trainingCourseAssignments.id,
        courseId: trainingCourseAssignments.courseId,
        employeeId: trainingCourseAssignments.employeeId,
        isRequired: trainingCourseAssignments.isRequired,
        dueDate: trainingCourseAssignments.dueDate,
        currentChapterId: trainingCourseAssignments.currentChapterId,
        courseCompletedAt: trainingCourseAssignments.courseCompletedAt,
        overrideUntil: trainingCourseAssignments.overrideUntil,
        overriddenBy: trainingCourseAssignments.overriddenBy,
        overriddenAt: trainingCourseAssignments.overriddenAt,
        overrideReason: trainingCourseAssignments.overrideReason,
        assignedAt: trainingCourseAssignments.assignedAt,
        currentChapterNumber: trainingChapters.number,
        currentChapterTitleEn: trainingChapters.titleEn,
        currentChapterTitleEs: trainingChapters.titleEs,
        employeeName: employees.name,
        employeeEmail: employees.email,
        employeeStatus: employees.status,
      })
      .from(trainingCourseAssignments)
      .innerJoin(
        employees,
        eq(trainingCourseAssignments.employeeId, employees.id),
      )
      .leftJoin(
        trainingChapters,
        eq(trainingCourseAssignments.currentChapterId, trainingChapters.id),
      )
      .where(assignmentWhere)
      .orderBy(desc(trainingCourseAssignments.assignedAt));
  } catch (_err) {
    rows = await db
      .select({
        id: trainingCourseAssignments.id,
        courseId: trainingCourseAssignments.courseId,
        employeeId: trainingCourseAssignments.employeeId,
        isRequired: trainingCourseAssignments.isRequired,
        dueDate: trainingCourseAssignments.dueDate,
        currentChapterId: trainingCourseAssignments.currentChapterId,
        courseCompletedAt: trainingCourseAssignments.courseCompletedAt,
        assignedAt: trainingCourseAssignments.assignedAt,
        currentChapterNumber: trainingChapters.number,
        currentChapterTitleEn: trainingChapters.titleEn,
        currentChapterTitleEs: trainingChapters.titleEs,
        employeeName: employees.name,
        employeeEmail: employees.email,
        employeeStatus: employees.status,
      })
      .from(trainingCourseAssignments)
      .innerJoin(
        employees,
        eq(trainingCourseAssignments.employeeId, employees.id),
      )
      .leftJoin(
        trainingChapters,
        eq(trainingCourseAssignments.currentChapterId, trainingChapters.id),
      )
      .where(assignmentWhere)
      .orderBy(desc(trainingCourseAssignments.assignedAt));
  }

  const [chapterCountRow] = await db
    .select({ chapterCount: count() })
    .from(trainingChapters)
    .where(eq(trainingChapters.courseId, courseId));
  const chapterCount = Number(chapterCountRow?.chapterCount ?? 0);

  return rows.map((r) => {
    const isCompleted = r.courseCompletedAt !== null;
    const dueDateObj = new Date(r.dueDate);
    dueDateObj.setHours(0, 0, 0, 0);
    const diffDays = Math.ceil(
      (dueDateObj.getTime() - todayStart) / (1000 * 60 * 60 * 24),
    );
    const isOverdue = !isCompleted && dueDateObj.getTime() < todayStart;
    const isDueSoon =
      !isCompleted && !isOverdue && diffDays >= 0 && diffDays <= 3;
    const completedChapterCount = isCompleted
      ? chapterCount
      : Math.max((r.currentChapterNumber ?? 1) - 1, 0);

    let status:
      'complete' | 'overdue' | 'due_soon' | 'in_progress' | 'not_started';

    if (isCompleted) {
      status = 'complete';
    } else if (isOverdue) {
      status = 'overdue';
    } else if (isDueSoon) {
      status = 'due_soon';
    } else if (completedChapterCount > 0) {
      status = 'in_progress';
    } else {
      status = 'not_started';
    }

    const isOverridden = Boolean(
      r.overrideUntil && new Date(r.overrideUntil) > new Date() && !isCompleted,
    );

    return {
      id: r.id,
      courseId: r.courseId,
      employeeId: r.employeeId,
      isRequired: r.isRequired,
      dueDate: r.dueDate,
      dueAt: r.dueDate,
      assignedAt: r.assignedAt.toISOString(),
      currentChapterId: r.currentChapterId,
      currentChapterNumber: r.currentChapterNumber,
      currentChapterTitleEn: r.currentChapterTitleEn,
      currentChapterTitleEs: r.currentChapterTitleEs,
      courseCompletedAt: r.courseCompletedAt
        ? r.courseCompletedAt.toISOString()
        : null,
      overrideUntil: r.overrideUntil ? r.overrideUntil.toISOString() : null,
      overriddenBy: r.overriddenBy ?? null,
      overriddenAt: r.overriddenAt ? r.overriddenAt.toISOString() : null,
      overrideReason: r.overrideReason ?? null,
      isOverridden,
      chapterCount,
      completedChapterCount,
      progressPercent: chapterCount
        ? Math.round((completedChapterCount / chapterCount) * 100)
        : 0,
      status,
      employee: {
        id: r.employeeId,
        name: r.employeeName,
        email: r.employeeEmail,
        status: r.employeeStatus,
      },
    };
  });
}

/**
 * Distinct values of one override field across the rows an UPDATE touched.
 * Granting without a courseId hits every required course of the employee and
 * those rows can disagree: one distinct value stays a scalar, several become
 * a list so the entry shows what each row said instead of picking a winner.
 */
function distinctOverrideValues<T extends Date | string | null>(
  values: T[],
): T | T[] | null {
  const uniq = new Map<string, T>();
  for (const v of values) {
    if (v !== undefined) uniq.set(JSON.stringify(v), v);
  }
  const nonNull = [...uniq.values()].filter(
    (v): v is NonNullable<T> => v !== null,
  );
  if (nonNull.length === 1) return nonNull[0] ?? null;
  if (nonNull.length > 1) return nonNull;
  return null;
}

/**
 * Writes the override audit entry for both grant and revoke: item name is
 * `Employee · Course` (or the scope label when no single course is targeted),
 * changes are the override fields read off the rows before the UPDATE ran.
 * Never throws — recordAudit swallows its own failures.
 */
async function recordOverrideAudit(input: {
  actor: AuditActor;
  employeeId: string;
  courseId?: string | undefined;
  /** What follows the employee name when no single course is targeted. */
  scopeLabel: string;
  /** The rows the UPDATE touched, snapshotted before it ran. */
  before: Array<{
    overrideUntil: Date | null;
    overrideReason: string | null;
  }>;
  to: { overrideUntil: Date | null; reason: string | null };
}): Promise<void> {
  const [employee] = await db
    .select({ name: employees.name })
    .from(employees)
    .where(eq(employees.id, input.employeeId))
    .limit(1);

  let scope = input.scopeLabel;
  if (input.courseId) {
    const [course] = await db
      .select({ titleEn: trainingCourses.titleEn })
      .from(trainingCourses)
      .where(eq(trainingCourses.id, input.courseId))
      .limit(1);
    scope = course?.titleEn ?? input.courseId;
  }

  const changes: AuditChanges = {};
  // No rows matched: the attempt still deserves a row, just without
  // before/after values that would claim fields moved when none did.
  if (input.before.length > 0) {
    const fromUntil = distinctOverrideValues(
      input.before.map((r) => r.overrideUntil),
    );
    const fromReason = distinctOverrideValues(
      input.before.map((r) => r.overrideReason),
    );
    if (!isSameValue(fromUntil, input.to.overrideUntil)) {
      changes.overrideUntil = { from: fromUntil, to: input.to.overrideUntil };
    }
    if (!isSameValue(fromReason, input.to.reason)) {
      changes.reason = { from: fromReason, to: input.to.reason };
    }
  }

  const isRevoke = input.to.overrideUntil === null && input.to.reason === null;

  await recordAudit({
    actor: input.actor,
    itemType: 'assignment',
    itemId: input.employeeId,
    itemName: `${employee?.name ?? input.employeeId} · ${scope}`,
    action: isRevoke ? 'revoke_override' : 'override',
    changes: Object.keys(changes).length > 0 ? changes : null,
  });
}

/**
 * Grants a temporary training override to unblock LMS access without marking the course complete.
 */
export async function grantTrainingOverride(params: {
  employeeId: string;
  courseId?: string | undefined;
  managerId: string;
  overrideUntil: string;
  reason?: string | undefined;
  actor: AuditActor;
}) {
  const untilDate = new Date(params.overrideUntil);
  if (isNaN(untilDate.getTime()) || untilDate <= new Date()) {
    throw new ApiError('overrideUntil must be a valid future date/time', 400);
  }

  const conditions = [
    eq(trainingCourseAssignments.employeeId, params.employeeId),
  ];
  if (params.courseId) {
    conditions.push(eq(trainingCourseAssignments.courseId, params.courseId));
  } else {
    conditions.push(eq(trainingCourseAssignments.isRequired, true));
  }

  let managerUuid: string | null = null;
  if (params.managerId) {
    if (
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        params.managerId,
      )
    ) {
      managerUuid = params.managerId;
    } else {
      const [emp] = await db
        .select({ id: employees.id })
        .from(employees)
        .where(eq(employees.userId, params.managerId))
        .limit(1);
      if (emp?.id) {
        managerUuid = emp.id;
      }
    }
  }

  // Snapshot the rows the UPDATE will touch — the audit entry's "from".
  const beforeRows = await db
    .select({
      overrideUntil: trainingCourseAssignments.overrideUntil,
      overrideReason: trainingCourseAssignments.overrideReason,
    })
    .from(trainingCourseAssignments)
    .where(and(...conditions));

  await db
    .update(trainingCourseAssignments)
    .set({
      overrideUntil: untilDate,
      overriddenBy: managerUuid,
      overriddenAt: new Date(),
      overrideReason: params.reason || null,
    })
    .where(and(...conditions));

  await recordOverrideAudit({
    actor: params.actor,
    employeeId: params.employeeId,
    courseId: params.courseId,
    scopeLabel: 'all required training',
    before: beforeRows,
    to: { overrideUntil: untilDate, reason: params.reason || null },
  });

  return {
    success: true,
    overrideUntil: untilDate.toISOString(),
    overriddenBy: managerUuid,
    reason: params.reason || null,
  };
}

/**
 * Revokes an active temporary training override.
 */
export async function revokeTrainingOverride(params: {
  employeeId: string;
  courseId?: string | undefined;
  actor: AuditActor;
}) {
  const conditions = [
    eq(trainingCourseAssignments.employeeId, params.employeeId),
  ];
  if (params.courseId) {
    conditions.push(eq(trainingCourseAssignments.courseId, params.courseId));
  }

  // Snapshot before the clear — without a courseId this wipes every
  // assignment row of the employee, which can be many.
  const beforeRows = await db
    .select({
      overrideUntil: trainingCourseAssignments.overrideUntil,
      overrideReason: trainingCourseAssignments.overrideReason,
    })
    .from(trainingCourseAssignments)
    .where(and(...conditions));

  await db
    .update(trainingCourseAssignments)
    .set({
      overrideUntil: null,
      overriddenBy: null,
      overriddenAt: null,
      overrideReason: null,
    })
    .where(and(...conditions));

  await recordOverrideAudit({
    actor: params.actor,
    employeeId: params.employeeId,
    courseId: params.courseId,
    scopeLabel: 'all courses',
    before: beforeRows,
    to: { overrideUntil: null, reason: null },
  });

  return { success: true };
}
