import ApiError from '../../shared/utils/ApiError.ts';
import { and, asc, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import {
  employees,
  trainingChapters,
  trainingCourseAssignmentRules,
  trainingCourseAssignments,
  trainingCourses,
  quiz,
} from '../../db/index.ts';
import { logger } from '../../config/logger.ts';

import { recordAudit, type AuditActor } from '../audit/audit.service.ts';
import * as notificationsService from '../notifications/notifications.service.ts';
import { hasValidAuthoredQuestion } from './course-assignments.employee-read.service.ts';
import { applyRuleToExistingEmployees } from './course-assignments.rules.service.ts';

export async function assignCourse(
  courseId: string,
  input: {
    employeeIds: string[];
    stationIds?: string[] | undefined;
    locationIds?: string[] | undefined;
    jobIds?: string[] | undefined;
    dueDate: string;
    dueDays?: number | undefined;
    isRequired?: boolean | undefined;
    mode?: 'add' | 'replace' | undefined;
    alsoAssignFutureHires?: boolean | undefined;
    futureScope?: 'everyone' | 'supervisors_only' | 'role_station' | undefined;
    supervisorId?: string | undefined;
    /** Supervisor scope: only these employees may be targeted. */
    allowedEmployeeIds?: string[] | undefined;
  },
  actor: AuditActor,
): Promise<{ courseId: string; assignedCount: number; assignUsers: string[] }> {
  const result = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({
        id: trainingCourses.id,
        titleEn: trainingCourses.titleEn,
        contentRevision: trainingCourses.contentRevision,
        assignUsers: trainingCourses.assignUsers,
        stationIds: trainingCourses.stationIds,
        locationIds: trainingCourses.locationIds,
        jobIds: trainingCourses.jobIds,
      })
      .from(trainingCourses)
      .where(eq(trainingCourses.id, courseId))
      .limit(1);

    if (!existing) {
      throw new ApiError('Training course not found', 404, true, '', {
        code: 'COURSE_NOT_FOUND',
      });
    }

    const chapters = await tx
      .select({
        id: trainingChapters.id,
        number: trainingChapters.number,
        titleEn: trainingChapters.titleEn,
        quizId: trainingChapters.quizId,
        questions: quiz.questions,
      })
      .from(trainingChapters)
      .leftJoin(quiz, eq(trainingChapters.quizId, quiz.id))
      .where(eq(trainingChapters.courseId, courseId))
      .orderBy(asc(trainingChapters.number));

    if (chapters.length === 0) {
      throw new ApiError(
        'Cannot assign course: The course must have at least one chapter.',
        400,
        true,
        '',
        { code: 'COURSE_HAS_NO_CHAPTERS' },
      );
    }

    const chaptersWithoutQuestions = chapters.filter(
      (ch) => !ch.quizId || !hasValidAuthoredQuestion(ch.questions),
    );

    if (chaptersWithoutQuestions.length > 0) {
      const chapterNumbers = chaptersWithoutQuestions
        .map((ch) => ch.number)
        .join(', ');
      throw new ApiError(
        `Cannot assign course: Chapter(s) ${chapterNumbers} do not have any quiz questions. Every chapter must have at least one question to track employee progress.`,
        400,
        true,
        '',
        {
          code: 'CHAPTERS_MISSING_QUIZ_QUESTIONS',
          details: {
            chapterNumbers: chaptersWithoutQuestions.map((ch) => ch.number),
          },
        },
      );
    }

    const firstChapter = chapters[0];
    const today = new Date();
    const dueDate = new Date(today);
    const dueDays =
      input.dueDays ??
      Math.max(
        1,
        Math.ceil(
          (new Date(`${input.dueDate}T00:00:00Z`).getTime() -
            Date.UTC(
              today.getUTCFullYear(),
              today.getUTCMonth(),
              today.getUTCDate(),
            )) /
            86400000,
        ),
      );
    dueDate.setUTCDate(dueDate.getUTCDate() + dueDays);
    const assignmentDueDate = dueDate.toISOString().slice(0, 10);

    // Combine explicitly provided employeeIds with employees matching stationIds, jobIds, and/or locationIds
    const allowedEmployeeIds = input.allowedEmployeeIds
      ? new Set(input.allowedEmployeeIds)
      : null;
    const requestedEmployeeIds = Array.from(new Set(input.employeeIds || []));

    if (allowedEmployeeIds) {
      const outOfScope = requestedEmployeeIds.filter(
        (employeeId) => !allowedEmployeeIds.has(employeeId),
      );
      if (outOfScope.length > 0) {
        throw new ApiError(
          'You can only assign courses to employees on your team.',
          403,
          true,
          '',
          { code: 'OUT_OF_SCOPE_EMPLOYEES' },
        );
      }
    }

    let targetEmployeeIds = allowedEmployeeIds
      ? requestedEmployeeIds.filter((employeeId) =>
          allowedEmployeeIds.has(employeeId),
        )
      : requestedEmployeeIds;

    const hasRule =
      (input.locationIds && input.locationIds.length > 0) ||
      (input.jobIds && input.jobIds.length > 0) ||
      (input.stationIds && input.stationIds.length > 0);

    if (hasRule) {
      const allActiveEmployees = await tx
        .select({
          id: employees.id,
          locationId: employees.locationId,
          jobIds: employees.jobIds,
          stationIds: employees.stationIds,
        })
        .from(employees)
        .where(inArray(employees.status, ['active', 'pending']));

      const matched = allActiveEmployees.filter((emp) => {
        if (allowedEmployeeIds && !allowedEmployeeIds.has(emp.id)) return false;

        const matchesLoc =
          !input.locationIds?.length ||
          (Boolean(emp.locationId) &&
            input.locationIds.includes(emp.locationId));
        if (!matchesLoc) return false;

        const hasJobRule = input.jobIds && input.jobIds.length > 0;
        const hasStationRule = input.stationIds && input.stationIds.length > 0;

        if (!hasJobRule && !hasStationRule) return true;

        const matchesJob =
          hasJobRule && emp.jobIds?.some((j) => input.jobIds!.includes(j));
        const matchesStation =
          hasStationRule &&
          emp.stationIds?.some((s) => input.stationIds!.includes(s));

        return Boolean(matchesJob || matchesStation);
      });

      targetEmployeeIds = Array.from(
        new Set([...targetEmployeeIds, ...matched.map((e) => e.id)]),
      );
    }

    if (targetEmployeeIds.length > 0) {
      const validEmployees = await tx
        .select({ id: employees.id })
        .from(employees)
        .where(
          and(
            inArray(employees.id, targetEmployeeIds),
            inArray(employees.status, ['active', 'pending']),
          ),
        );
      if (validEmployees.length !== targetEmployeeIds.length) {
        throw new ApiError(
          'One or more employees are missing, pending or deactivated',
          400,
          true,
          '',
          {
            code: 'INVALID_EMPLOYEE_IDS',
          },
        );
      }
    }

    let newlyAssignedIds: string[] = [];
    if (input.mode === 'replace') {
      // A supervisor's replace only touches their own team. Managers/admins
      // keep the original whole-course replace behaviour.
      if (!allowedEmployeeIds || allowedEmployeeIds.size > 0) {
        const scopeCondition = allowedEmployeeIds
          ? inArray(
              trainingCourseAssignments.employeeId,
              Array.from(allowedEmployeeIds),
            )
          : sql`true`;
        await tx
          .delete(trainingCourseAssignments)
          .where(
            and(
              eq(trainingCourseAssignments.courseId, courseId),
              scopeCondition,
              targetEmployeeIds.length > 0
                ? notInArray(
                    trainingCourseAssignments.employeeId,
                    targetEmployeeIds,
                  )
                : sql`true`,
            ),
          );
      }
      const existingAssignmentRows =
        targetEmployeeIds.length > 0
          ? await tx
              .select({ employeeId: trainingCourseAssignments.employeeId })
              .from(trainingCourseAssignments)
              .where(
                and(
                  eq(trainingCourseAssignments.courseId, courseId),
                  inArray(
                    trainingCourseAssignments.employeeId,
                    targetEmployeeIds,
                  ),
                ),
              )
          : [];
      const alreadyAssignedSet = new Set(
        existingAssignmentRows.map((r) => r.employeeId),
      );
      newlyAssignedIds = targetEmployeeIds.filter(
        (id) => !alreadyAssignedSet.has(id),
      );

      if (targetEmployeeIds.length > 0) {
        await tx
          .insert(trainingCourseAssignments)
          .values(
            targetEmployeeIds.map((employeeId) => ({
              courseId,
              employeeId,
              dueDate: assignmentDueDate,
              isRequired: input.isRequired ?? false,
              currentChapterId: firstChapter?.id ?? null,
              reviewedRevision: existing.contentRevision ?? 1,
            })),
          )
          .onConflictDoUpdate({
            target: [
              trainingCourseAssignments.courseId,
              trainingCourseAssignments.employeeId,
            ],
            set: {
              dueDate: assignmentDueDate,
              assignedAt: today,
              isRequired: input.isRequired ?? false,
              currentChapterId: firstChapter?.id ?? null,
              courseCompletedAt: null,
            },
          });
      }
    } else if (targetEmployeeIds.length > 0) {
      const inserted = await tx
        .insert(trainingCourseAssignments)
        .values(
          targetEmployeeIds.map((employeeId) => ({
            courseId,
            employeeId,
            dueDate: assignmentDueDate,
            isRequired: input.isRequired ?? false,
            currentChapterId: firstChapter?.id ?? null,
            reviewedRevision: existing.contentRevision ?? 1,
          })),
        )
        .onConflictDoNothing({
          target: [
            trainingCourseAssignments.courseId,
            trainingCourseAssignments.employeeId,
          ],
        })
        .returning({ employeeId: trainingCourseAssignments.employeeId });

      // Only rows actually inserted are newly assigned — existing ones were
      // skipped by the conflict guard and must not be re-notified.
      newlyAssignedIds = inserted.map((r) => r.employeeId);
    }

    const current = existing.assignUsers || [];
    let nextUsers: string[];
    if (allowedEmployeeIds) {
      // A supervisor's "replace" is scoped to their own team. Keep every
      // assignee who is not on their team, and only remove team members that
      // are no longer in the new target set.
      const targetSet = new Set(targetEmployeeIds);
      nextUsers =
        input.mode === 'replace'
          ? Array.from(
              new Set([
                ...current.filter(
                  (employeeId) =>
                    !allowedEmployeeIds.has(employeeId) ||
                    targetSet.has(employeeId),
                ),
                ...targetEmployeeIds,
              ]),
            )
          : Array.from(new Set([...current, ...targetEmployeeIds]));
    } else {
      nextUsers =
        input.mode === 'replace'
          ? targetEmployeeIds
          : Array.from(new Set([...current, ...targetEmployeeIds]));
    }

    const courseUpdates: Record<string, unknown> = {
      assignUsers: nextUsers,
      updatedAt: new Date(),
    };
    // Station/location/job rules are course-wide defaults. Supervisors may use
    // them to find their team, but must not rewrite the manager's global rules.
    if (input.stationIds !== undefined && !allowedEmployeeIds) {
      const currentStations = existing.stationIds || [];
      courseUpdates.stationIds =
        input.mode === 'replace'
          ? input.stationIds
          : Array.from(new Set([...currentStations, ...input.stationIds]));
    }
    if (input.locationIds !== undefined && !allowedEmployeeIds) {
      const currentLocations = existing.locationIds || [];
      courseUpdates.locationIds =
        input.mode === 'replace'
          ? input.locationIds
          : Array.from(new Set([...currentLocations, ...input.locationIds]));
    }
    if (input.jobIds !== undefined && !allowedEmployeeIds) {
      const currentJobs = existing.jobIds || [];
      courseUpdates.jobIds =
        input.mode === 'replace'
          ? input.jobIds
          : Array.from(new Set([...currentJobs, ...input.jobIds]));
    }

    await tx
      .update(trainingCourses)
      .set(courseUpdates)
      .where(eq(trainingCourses.id, courseId));

    logger.info(
      `Course "${existing.titleEn}" (${courseId}) assigned to ${targetEmployeeIds.length} employees`,
    );

    await recordAudit({
      actor,
      executor: tx,
      itemType: 'assignment',
      itemId: courseId,
      itemName: existing.titleEn,
      action: 'assign',
      changes: {
        employees: {
          from: null,
          to: targetEmployeeIds,
        },
        dueDate: { from: null, to: assignmentDueDate },
        dueDays: { from: null, to: dueDays },
        isRequired: { from: null, to: input.isRequired ?? false },
        mode: { from: null, to: input.mode ?? 'add' },
      },
    });

    if (input.alsoAssignFutureHires) {
      const locationId =
        input.locationIds && input.locationIds.length === 1
          ? input.locationIds[0]
          : null;
      const [newRule] = await tx
        .insert(trainingCourseAssignmentRules)
        .values({
          courseId,
          scope: input.futureScope ?? 'everyone',
          locationId,
          supervisorId: input.supervisorId ?? null,
          jobIds: input.jobIds ?? [],
          stationIds: input.stationIds ?? [],
          isRequired: input.isRequired ?? false,
          daysToComplete: input.dueDays ?? 7,
          createdBy: actor?.userId ?? null,
        })
        .returning({ id: trainingCourseAssignmentRules.id });

      // Apply the new rule to existing matching employees immediately
      if (newRule) {
        // Run outside transaction to avoid deadlocks with assignCourse
        setImmediate(() => {
          applyRuleToExistingEmployees(newRule.id).catch((err) => {
            logger.error(
              { err, ruleId: newRule.id },
              'Failed to apply future-hire rule to existing employees',
            );
          });
        });
      }
    }

    return {
      courseId,
      assignedCount: targetEmployeeIds.length,
      assignUsers: nextUsers,
      _notifyEmployeeIds: newlyAssignedIds,
      _courseTitle: existing.titleEn,
      _dueDate: assignmentDueDate,
    };
  });

  if (result._notifyEmployeeIds.length > 0) {
    db.select({ userId: employees.userId })
      .from(employees)
      .where(inArray(employees.id, result._notifyEmployeeIds))
      .then((rows) => {
        const userIds = rows
          .map((r) => r.userId)
          .filter((id): id is string => Boolean(id));
        if (userIds.length === 0) return;
        return notificationsService.notifyMany(userIds, 'course_assigned', {
          title: `New course assigned: ${result._courseTitle}`,
          message: `You have been assigned "${result._courseTitle}" (due ${result._dueDate}).`,
          actionUrl: `/courses/${courseId}`,
          metadata: {
            courseId,
            courseTitle: result._courseTitle,
            courseCount: 1,
            dueDate: result._dueDate,
          },
        });
      })
      .catch((err) => {
        logger.error(
          { err, courseId },
          'Failed to send course_assigned notifications',
        );
      });
  }

  return {
    courseId: result.courseId,
    assignedCount: result.assignedCount,
    assignUsers: result.assignUsers,
  };
}

/**
 * Unassigns one or more employees from a training course.
 */
