import ApiError from '../../shared/utils/ApiError.ts';
import { and, asc, desc, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm';
import { db, type Tx } from '../../db/client.ts';
import {
  employees,
  trainingChapters,
  trainingCourseAssignmentRules,
  trainingCourseAssignments,
  trainingCourseRevisionHistory,
  trainingCourses,
} from '../../db/index.ts';
import { logger } from '../../config/logger.ts';
import { getCourseById } from './courses.service.ts';

import { chapterDisplayData } from './course-assignments.employee-read.service.ts';
import {
  getEmployeeRequiredTrainingStatus,
  listEmployeeTraining,
} from './course-assignments.employee-read.service.ts';
import * as notificationsService from '../notifications/notifications.service.ts';

export async function syncEmployeeCourses(
  employeeId: string,
  externalTx?: Tx,
): Promise<number> {
  const runner = externalTx ?? db;
  const [emp] = await runner
    .select({
      id: employees.id,
      userId: employees.userId,
      locationId: employees.locationId,
      jobIds: employees.jobIds,
      stationIds: employees.stationIds,
      status: employees.status,
    })
    .from(employees)
    .where(eq(employees.id, employeeId))
    .limit(1);

  if (!emp || emp.status === 'deactivated') {
    return 0;
  }

  type CourseRow = {
    id: string;
    titleEn: string;
    contentRevision: number;
    stationIds: string[] | null;
    locationIds: string[] | null;
    jobIds: string[] | null;
  };

  const allCourses: CourseRow[] = await runner
    .select({
      id: trainingCourses.id,
      titleEn: trainingCourses.titleEn,
      contentRevision: trainingCourses.contentRevision,
      stationIds: trainingCourses.stationIds,
      locationIds: trainingCourses.locationIds,
      jobIds: trainingCourses.jobIds,
    })
    .from(trainingCourses)
    .where(eq(trainingCourses.status, 'published'));

  const matchingCourses = allCourses.filter((course: CourseRow) => {
    const courseLocs = course.locationIds || [];
    const courseJobs = course.jobIds || [];
    const courseStations = course.stationIds || [];

    // If course has NO rules at all, it's not an auto-assigned course
    if (
      courseLocs.length === 0 &&
      courseJobs.length === 0 &&
      courseStations.length === 0
    ) {
      return false;
    }

    // 1. Location match:
    // If course specifies locationIds, employee's locationId must match.
    // If course does NOT specify locationIds, it applies to all locations.
    const matchesLocation =
      courseLocs.length === 0 ||
      (Boolean(emp.locationId) && courseLocs.includes(emp.locationId));
    if (!matchesLocation) {
      return false;
    }

    // 2. Role / Station match:
    // Case A: Course only targets location (all employees at that location)
    if (courseJobs.length === 0 && courseStations.length === 0) {
      return true;
    }

    // Case B: Matches any specified job role
    const empJobIds: string[] = emp.jobIds || [];
    const matchesJob =
      courseJobs.length > 0 &&
      empJobIds.some((j: string) => courseJobs.includes(j));

    // Case C: Matches any specified station
    const empStationIds: string[] = emp.stationIds || [];
    const matchesStation =
      courseStations.length > 0 &&
      empStationIds.some((s: string) => courseStations.includes(s));

    return matchesJob || matchesStation;
  });

  if (matchingCourses.length === 0) {
    return 0;
  }

  const existingAssignments = await runner
    .select({ courseId: trainingCourseAssignments.courseId })
    .from(trainingCourseAssignments)
    .where(eq(trainingCourseAssignments.employeeId, employeeId));

  const assignedCourseIds = new Set(
    existingAssignments.map((a: { courseId: string }) => a.courseId),
  );
  const coursesToAssign = matchingCourses.filter(
    (c: CourseRow) => !assignedCourseIds.has(c.id),
  );

  if (coursesToAssign.length === 0) {
    return 0;
  }

  const newlyAssigned: Array<{ id: string; title: string; dueDate: string }> =
    [];

  for (const course of coursesToAssign) {
    const [durationSource] = await runner
      .select({
        dueDate: trainingCourseAssignments.dueDate,
        assignedAt: trainingCourseAssignments.assignedAt,
      })
      .from(trainingCourseAssignments)
      .where(eq(trainingCourseAssignments.courseId, course.id))
      .orderBy(desc(trainingCourseAssignments.assignedAt))
      .limit(1);
    // Use the days and "required" chosen in the assign window. Courses from
    // before those were saved fall back to the latest assignment.
    const [setting] = await runner
      .select({
        isRequired: trainingCourseAssignmentRules.isRequired,
        daysToComplete: trainingCourseAssignmentRules.daysToComplete,
      })
      .from(trainingCourseAssignmentRules)
      .where(
        and(
          eq(trainingCourseAssignmentRules.courseId, course.id),
          isNull(trainingCourseAssignmentRules.supervisorId),
          eq(
            trainingCourseAssignmentRules.scope,
            course.stationIds?.length || course.jobIds?.length
              ? 'role_station'
              : 'everyone',
          ),
        ),
      )
      .orderBy(desc(trainingCourseAssignmentRules.createdAt))
      .limit(1);
    const latestDueDays = durationSource
      ? Math.max(
          1,
          Math.round(
            (new Date(`${durationSource.dueDate}T00:00:00Z`).getTime() -
              Date.UTC(
                durationSource.assignedAt.getUTCFullYear(),
                durationSource.assignedAt.getUTCMonth(),
                durationSource.assignedAt.getUTCDate(),
              )) /
              86400000,
          ),
        )
      : 7;
    const dueDays = setting?.daysToComplete ?? latestDueDays;
    const dueDate = new Date();
    dueDate.setUTCDate(dueDate.getUTCDate() + dueDays);
    const dueDateStr = dueDate.toISOString().slice(0, 10);

    const [firstChapter] = await runner
      .select({ id: trainingChapters.id })
      .from(trainingChapters)
      .where(eq(trainingChapters.courseId, course.id))
      .orderBy(asc(trainingChapters.number))
      .limit(1);

    const [insertedAssignment] = await runner
      .insert(trainingCourseAssignments)
      .values({
        courseId: course.id,
        employeeId,
        dueDate: dueDateStr,
        isRequired: setting?.isRequired ?? true,
        currentChapterId: firstChapter?.id ?? null,
        reviewedRevision: course.contentRevision ?? 1,
      })
      .onConflictDoNothing({
        target: [
          trainingCourseAssignments.courseId,
          trainingCourseAssignments.employeeId,
        ],
      })
      .returning({ courseId: trainingCourseAssignments.courseId });

    // Only count (and later notify) rows we actually inserted — a concurrent
    // request may have assigned the same course first, in which case the
    // conflict returns no row and the other request owns the notification.
    if (insertedAssignment) {
      newlyAssigned.push({
        id: course.id,
        title: course.titleEn,
        dueDate: dueDateStr,
      });
    }
  }

  // Tell the employee about the newly auto-assigned courses (in-app + email,
  // respecting their notification preferences). Fire-and-forget: sync runs
  // inside request handlers and transactions, so a slow email must never block
  // the response or hold the transaction open. This is the last step before
  // commit in every caller, so a rollback here is only a lost notification.
  const userId = emp.userId;
  const [firstCourse] = newlyAssigned;
  if (userId && firstCourse) {
    const courseIds = newlyAssigned.map((c) => c.id);
    const payload =
      newlyAssigned.length === 1
        ? {
            title: `New course assigned: ${firstCourse.title}`,
            message: `You have been assigned "${firstCourse.title}" (due ${firstCourse.dueDate}).`,
            actionUrl: `/courses/${firstCourse.id}`,
            metadata: {
              courseIds,
              courseTitle: firstCourse.title,
              courseCount: 1,
              dueDate: firstCourse.dueDate,
              autoAssigned: true,
            },
          }
        : {
            title: `${newlyAssigned.length} new courses assigned`,
            message: `You have been assigned ${newlyAssigned.length} new courses. Open your training to review them.`,
            actionUrl: '/courses',
            metadata: {
              courseIds,
              courseCount: newlyAssigned.length,
              autoAssigned: true,
            },
          };

    void notificationsService
      .notify(userId, 'course_assigned', payload, {
        idempotencyKey: `auto_assign:${employeeId}:${[...courseIds]
          .sort()
          .join('.')}`,
      })
      .catch((err: unknown) => {
        logger.error(
          { err, employeeId },
          'Failed to send auto-assignment notifications',
        );
      });
  }

  return newlyAssigned.length;
}

/** Backward-compatible alias for existing callers. */
export const syncEmployeeStationCourses = syncEmployeeCourses;

/** Employee list: every assigned course remains accessible regardless of due date. */
export async function listAvailableEmployeeTraining(employeeId: string) {
  // Whenever an employee opens dashboard or training, ensure any published courses
  // for their assigned stations are synced and assigned.
  try {
    await syncEmployeeStationCourses(employeeId);
  } catch (err) {
    logger.error(
      { err },
      `Failed to auto-sync station courses for employee ${employeeId}`,
    );
  }

  const assignments = await listEmployeeTraining(employeeId);
  const requiredTraining = await getEmployeeRequiredTrainingStatus(employeeId);
  return {
    assignments,
    requiredTraining,
  };
}

/** Ensures the employee is assigned to a published course. */
export async function assertEmployeeCanAccessTrainingCourse(
  courseId: string,
  employeeId: string,
): Promise<void> {
  const [courseAssignment] = await db
    .select({
      courseStatus: trainingCourses.status,
    })
    .from(trainingCourseAssignments)
    .innerJoin(
      trainingCourses,
      eq(trainingCourseAssignments.courseId, trainingCourses.id),
    )
    .where(
      and(
        eq(trainingCourseAssignments.courseId, courseId),
        eq(trainingCourseAssignments.employeeId, employeeId),
        eq(trainingCourses.status, 'published'),
      ),
    )
    .limit(1);

  if (!courseAssignment) {
    throw new ApiError('Course assignment not found', 404, true, '', {
      code: 'COURSE_ASSIGNMENT_NOT_FOUND',
    });
  }
}

/** Course ids the employee has completed and that are still published. */
export async function listCompletedCourseIds(
  employeeId: string,
): Promise<string[]> {
  const rows = await db
    .select({ courseId: trainingCourseAssignments.courseId })
    .from(trainingCourseAssignments)
    .innerJoin(
      trainingCourses,
      eq(trainingCourseAssignments.courseId, trainingCourses.id),
    )
    .where(
      and(
        eq(trainingCourseAssignments.employeeId, employeeId),
        isNotNull(trainingCourseAssignments.courseCompletedAt),
        eq(trainingCourses.status, 'published'),
      ),
    );

  return Array.from(new Set(rows.map((row) => row.courseId)));
}

/** True when this employee has a completed assignment for the course. */
export async function hasCompletedCourse(
  courseId: string,
  employeeId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: trainingCourseAssignments.id })
    .from(trainingCourseAssignments)
    .innerJoin(
      trainingCourses,
      eq(trainingCourseAssignments.courseId, trainingCourses.id),
    )
    .where(
      and(
        eq(trainingCourseAssignments.courseId, courseId),
        eq(trainingCourseAssignments.employeeId, employeeId),
        isNotNull(trainingCourseAssignments.courseCompletedAt),
        eq(trainingCourses.status, 'published'),
      ),
    )
    .limit(1);

  return Boolean(row);
}

/** Fetches chapter content and progress for one assigned employee course. */
export async function getEmployeeTrainingCourse(
  courseId: string,
  employeeId: string,
) {
  await assertEmployeeCanAccessTrainingCourse(courseId, employeeId);

  const [assignment] = await db
    .select()
    .from(trainingCourseAssignments)
    .where(
      and(
        eq(trainingCourseAssignments.courseId, courseId),
        eq(trainingCourseAssignments.employeeId, employeeId),
      ),
    )
    .limit(1);

  if (!assignment) {
    throw new ApiError('Course assignment not found', 404, true, '', {
      code: 'COURSE_ASSIGNMENT_NOT_FOUND',
    });
  }

  if (assignment.needsRetake && assignment.courseCompletedAt) {
    await db
      .update(trainingCourseAssignments)
      .set({ needsRetake: false })
      .where(eq(trainingCourseAssignments.id, assignment.id));
    assignment.needsRetake = false;
  }

  const course = await getCourseById(courseId);
  if (course.status !== 'published') {
    throw new ApiError('Course not found', 404, true, '', {
      code: 'COURSE_NOT_FOUND',
    });
  }

  const activeIndex = course.chapters.findIndex(
    (chapter) => chapter.id === assignment.currentChapterId,
  );
  let chapters = course.chapters.map((chapter, index) =>
    chapterDisplayData(
      chapter,
      Boolean(assignment.courseCompletedAt) || index < activeIndex,
    ),
  );
  const reviewedRevision = assignment.reviewedRevision ?? 1;
  const hasUnreviewedChanges =
    Boolean(assignment.courseCompletedAt) &&
    (course.contentRevision ?? 1) > reviewedRevision;
  if (hasUnreviewedChanges) {
    const [firstPendingChapterSnapshot] = await db
      .select({
        previousChapters: trainingCourseRevisionHistory.previousChapters,
      })
      .from(trainingCourseRevisionHistory)
      .where(
        and(
          eq(trainingCourseRevisionHistory.courseId, courseId),
          gt(trainingCourseRevisionHistory.revision, reviewedRevision),
        ),
      )
      .orderBy(trainingCourseRevisionHistory.revision)
      .limit(1);
    if (firstPendingChapterSnapshot) {
      const previousById = new Map(
        firstPendingChapterSnapshot.previousChapters
          .filter(
            (chapter): chapter is Record<string, unknown> =>
              Boolean(chapter) && typeof chapter === 'object',
          )
          .map((chapter) => [String(chapter.id), chapter]),
      );
      chapters = chapters.map((chapter) => {
        const previous = previousById.get(chapter.id);
        return {
          ...chapter,
          previousBlocks: previous
            ? ((previous.blocks as unknown[] | null) ?? null)
            : [],
        };
      });
    } else {
      chapters = chapters.map((chapter) => ({
        ...chapter,
        previousBlocks: null,
      }));
    }
  } else {
    chapters = chapters.map((chapter) => ({
      ...chapter,
      previousBlocks: null,
    }));
  }
  const effectiveCurrentChapterId =
    assignment.currentChapterId ??
    (assignment.courseCompletedAt ? null : (chapters[0]?.id ?? null));
  const currentIndex = chapters.findIndex(
    (chapter) => chapter.id === effectiveCurrentChapterId,
  );
  const completedChapterCount = assignment.courseCompletedAt
    ? chapters.length
    : Math.max(currentIndex, 0);

  const todayStr = new Date().toISOString().slice(0, 10);
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  const dueDateObj = new Date(assignment.dueDate);
  dueDateObj.setHours(0, 0, 0, 0);
  const diffDays = Math.ceil(
    (dueDateObj.getTime() - now.getTime()) / (1000 * 60 * 60 * 24),
  );

  let detailStatus:
    'complete' | 'overdue' | 'due_soon' | 'in_progress' | 'not_started';

  if (assignment.courseCompletedAt) {
    detailStatus = 'complete';
  } else if (assignment.dueDate < todayStr) {
    detailStatus = 'overdue';
  } else if (diffDays >= 0 && diffDays <= 3) {
    detailStatus = 'due_soon';
  } else if (completedChapterCount > 0) {
    detailStatus = 'in_progress';
  } else {
    detailStatus = 'not_started';
  }

  return {
    assignment: {
      id: assignment.id,
      dueDate: assignment.dueDate,
      assignedAt: assignment.assignedAt,
      currentChapterId: effectiveCurrentChapterId,
      courseCompletedAt: assignment.courseCompletedAt,
      completedChapterCount,
      totalChapters: chapters.length,
      progressPercent: chapters.length
        ? Math.round((completedChapterCount / chapters.length) * 100)
        : 0,
      status: detailStatus,
      needsRetake: assignment.needsRetake ?? false,
      completedVersion: assignment.completedVersion ?? null,
      reviewedRevision: assignment.reviewedRevision ?? 1,
      hasUnreviewedChanges,
      reassignedAt: assignment.reassignedAt?.toISOString() ?? null,
    },
    course: {
      id: course.id,
      titleEn: course.titleEn,
      titleEs: course.titleEs,
      purposeEn: course.purposeEn,
      purposeEs: course.purposeEs,
      coverImage: course.coverImage ?? null,
      version: course.version ?? 1,
      contentRevision: course.contentRevision ?? 1,
      changeSummaryEn: course.changeSummaryEn ?? null,
      changeSummaryEs: course.changeSummaryEs ?? null,
      chapters,
    },
  };
}

/** Save the course content revision explicitly reviewed by this assignee. */
export async function markEmployeeCourseReviewed(
  courseId: string,
  employeeId: string,
  requestedRevision: number,
): Promise<{ reviewedRevision: number }> {
  await assertEmployeeCanAccessTrainingCourse(courseId, employeeId);
  const [course] = await db
    .select({ contentRevision: trainingCourses.contentRevision })
    .from(trainingCourses)
    .where(eq(trainingCourses.id, courseId))
    .limit(1);
  if (!course) {
    throw new ApiError('Training course not found', 404, true, '', {
      code: 'COURSE_NOT_FOUND',
    });
  }
  const currentRevision = course.contentRevision ?? 1;
  if (
    !Number.isInteger(requestedRevision) ||
    requestedRevision < 1 ||
    requestedRevision > currentRevision
  ) {
    throw new ApiError('Invalid course revision', 400, true, '', {
      code: 'INVALID_INPUT',
    });
  }
  await db
    .update(trainingCourseAssignments)
    .set({
      reviewedRevision: sql`greatest(${trainingCourseAssignments.reviewedRevision}, ${requestedRevision})`,
    })
    .where(
      and(
        eq(trainingCourseAssignments.courseId, courseId),
        eq(trainingCourseAssignments.employeeId, employeeId),
      ),
    );
  return { reviewedRevision: requestedRevision };
}

/**
 * Assigns or updates assigned employees on a training course.
 */
