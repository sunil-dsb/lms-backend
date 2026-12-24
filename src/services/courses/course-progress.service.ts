import ApiError from '../../shared/utils/ApiError.ts';
import * as notificationsService from '../v1/notifications.service.ts';
import {
  buildXlsx,
  colName,
  XS,
  type XCell,
  type XStyle,
} from '../../lib/xlsx.ts';
import { logger } from '../../config/logger.ts';
import { and, asc, eq, gt, inArray } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import {
  employees,
  procedureReviews,
  procedures,
  stations,
  trainingChapters,
  trainingCourseAssignments,
  trainingCourses,
} from '../../db/index.ts';
import { evaluateSupervisorPortalAccess } from './supervisor-portal.service.ts';

export async function getCourseProgress(courseId: string, employeeId: string) {
  const [assignment] = await db
    .select({
      courseId: trainingCourseAssignments.courseId,
      employeeId: trainingCourseAssignments.employeeId,
      dueDate: trainingCourseAssignments.dueDate,
      assignedAt: trainingCourseAssignments.assignedAt,
      currentChapterId: trainingCourseAssignments.currentChapterId,
      currentChapterNumber: trainingChapters.number,
      currentChapterTitleEn: trainingChapters.titleEn,
      currentChapterTitleEs: trainingChapters.titleEs,
      courseCompletedAt: trainingCourseAssignments.courseCompletedAt,
    })
    .from(trainingCourseAssignments)
    .innerJoin(
      trainingCourses,
      eq(trainingCourseAssignments.courseId, trainingCourses.id),
    )
    .leftJoin(
      trainingChapters,
      eq(trainingCourseAssignments.currentChapterId, trainingChapters.id),
    )
    .where(
      and(
        eq(trainingCourseAssignments.courseId, courseId),
        eq(trainingCourseAssignments.employeeId, employeeId),
        eq(trainingCourses.status, 'published'),
      ),
    )
    .limit(1);

  if (!assignment) {
    throw new ApiError('Course assignment not found', 404, true, '', {
      code: 'COURSE_ASSIGNMENT_NOT_FOUND',
    });
  }

  return assignment;
}

/** Records quiz completion for the current chapter and advances one chapter. */
export async function completeCurrentChapter(
  courseId: string,
  chapterId: string,
  employeeId: string,
) {
  const result = await db.transaction(async (tx) => {
    const [assignment] = await tx
      .select({
        id: trainingCourseAssignments.id,
        currentChapterId: trainingCourseAssignments.currentChapterId,
        courseCompletedAt: trainingCourseAssignments.courseCompletedAt,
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

    if (!assignment) {
      throw new ApiError('Course assignment not found', 404, true, '', {
        code: 'COURSE_ASSIGNMENT_NOT_FOUND',
      });
    }
    if (assignment.courseCompletedAt) {
      throw new ApiError('Course is already complete', 409, true, '', {
        code: 'COURSE_ALREADY_COMPLETE',
      });
    }

    let activeChapterId = assignment.currentChapterId;
    if (!activeChapterId) {
      const [firstCh] = await tx
        .select({ id: trainingChapters.id })
        .from(trainingChapters)
        .where(eq(trainingChapters.courseId, courseId))
        .orderBy(asc(trainingChapters.number))
        .limit(1);
      activeChapterId = firstCh?.id ?? null;
      if (activeChapterId) {
        await tx
          .update(trainingCourseAssignments)
          .set({ currentChapterId: activeChapterId })
          .where(
            and(
              eq(trainingCourseAssignments.courseId, courseId),
              eq(trainingCourseAssignments.employeeId, employeeId),
            ),
          );
      }
    }

    if (activeChapterId && activeChapterId !== chapterId) {
      throw new ApiError('This is not the current chapter', 409, true, '', {
        code: 'CHAPTER_NOT_IN_PROGRESS',
      });
    }

    const [currentChapter] = await tx
      .select({
        number: trainingChapters.number,
        quizId: trainingChapters.quizId,
      })
      .from(trainingChapters)
      .where(
        and(
          eq(trainingChapters.id, chapterId),
          eq(trainingChapters.courseId, courseId),
        ),
      )
      .limit(1);
    if (!currentChapter) {
      throw new ApiError('Course chapter not found', 404, true, '', {
        code: 'CHAPTER_NOT_FOUND',
      });
    }
    // Chapter completion advances progress whether quiz was required or not

    const [nextChapter] = await tx
      .select({ id: trainingChapters.id })
      .from(trainingChapters)
      .where(
        and(
          eq(trainingChapters.courseId, courseId),
          gt(trainingChapters.number, currentChapter.number),
        ),
      )
      .orderBy(asc(trainingChapters.number))
      .limit(1);

    const completedAt = new Date();
    let courseVersion: number | null = null;
    if (!nextChapter) {
      const [crs] = await tx
        .select({ version: trainingCourses.version })
        .from(trainingCourses)
        .where(eq(trainingCourses.id, courseId))
        .limit(1);
      courseVersion = crs?.version ?? 1;
    }

    await tx
      .update(trainingCourseAssignments)
      .set({
        currentChapterId: nextChapter?.id ?? null,
        courseCompletedAt: nextChapter ? null : completedAt,
        ...(nextChapter
          ? {}
          : { needsRetake: false, completedVersion: courseVersion }),
      })
      .where(
        and(
          eq(trainingCourseAssignments.courseId, courseId),
          eq(trainingCourseAssignments.employeeId, employeeId),
        ),
      );

    return {
      courseId,
      completedChapterId: chapterId,
      currentChapterId: nextChapter?.id ?? null,
      courseCompletedAt: nextChapter ? null : completedAt,
    };
  });

  if (result.courseCompletedAt) {
    try {
      // Mark all procedures linked in this course as reviewed at their current
      // contentRevision so future edits trigger the "Review changes" badge.
      const chapters = await db
        .select({
          procedureId: trainingChapters.procedureId,
          blocks: trainingChapters.blocks,
        })
        .from(trainingChapters)
        .where(eq(trainingChapters.courseId, courseId));

      const linkedProcIds = new Set<string>();
      for (const ch of chapters) {
        if (ch.procedureId) linkedProcIds.add(ch.procedureId);
        if (Array.isArray(ch.blocks)) {
          for (const blk of ch.blocks) {
            if (
              blk &&
              typeof blk === 'object' &&
              (blk as { kind?: unknown }).kind === 'linked_procedures' &&
              Array.isArray((blk as { procedureIds?: unknown }).procedureIds)
            ) {
              for (const pid of (blk as { procedureIds: unknown[] })
                .procedureIds) {
                if (typeof pid === 'string' && pid.trim()) {
                  linkedProcIds.add(pid);
                }
              }
            }
          }
        }
      }

      if (linkedProcIds.size > 0) {
        const procRows = await db
          .select({
            id: procedures.id,
            contentRevision: procedures.contentRevision,
          })
          .from(procedures)
          .where(inArray(procedures.id, Array.from(linkedProcIds)));

        const reviewedAt = result.courseCompletedAt;
        for (const proc of procRows) {
          await db
            .insert(procedureReviews)
            .values({
              employeeId,
              procedureId: proc.id,
              reviewedRevision: proc.contentRevision ?? 1,
              reviewedAt,
            })
            .onConflictDoUpdate({
              target: [
                procedureReviews.employeeId,
                procedureReviews.procedureId,
              ],
              set: {
                reviewedRevision: proc.contentRevision ?? 1,
                reviewedAt,
              },
            });
        }
      }

      const [empRows, courseRows] = await Promise.all([
        db
          .select({ userId: employees.userId })
          .from(employees)
          .where(eq(employees.id, employeeId))
          .limit(1),
        db
          .select({ titleEn: trainingCourses.titleEn })
          .from(trainingCourses)
          .where(eq(trainingCourses.id, courseId))
          .limit(1),
      ]);
      const userId = empRows[0]?.userId;
      const courseTitle = courseRows[0]?.titleEn ?? 'your course';
      if (userId) {
        await notificationsService.notify(
          userId,
          'course_completed',
          {
            title: `Course completed: ${courseTitle}`,
            message: `Congratulations! You have completed "${courseTitle}".`,
            actionUrl: `/courses/${courseId}`,
            metadata: { courseId, courseTitle },
          },
          { skipEmail: true },
        );
      }
    } catch (err) {
      logger.error(
        { err, courseId, employeeId },
        'Failed to send course_completed notification',
      );
    }

    // This must run independently of notification delivery: a failed
    // notification must never leave a supervisor locked after completing all
    // of their published training.
    try {
      await evaluateSupervisorPortalAccess(employeeId);
    } catch (err) {
      logger.error(
        { err, courseId, employeeId },
        'Failed to evaluate supervisor portal access',
      );
    }
  }

  return result;
}

/**
 * Aggregated training progress for Admin Progress tab (`/admin/training/progress`).
 */
export interface TrainingProgressOptions {
  status?: 'complete' | 'in_progress' | 'overdue' | 'not_started' | 'due_soon';
  groupBy?: 'employee' | 'course';
  page?: number;
  limit?: number;
  search?: string;
  includeAssignments?: boolean;
  employeeIds?: string[];
}

export async function getTrainingProgress(
  options: TrainingProgressOptions = {},
) {
  const todayStart = new Date().setHours(0, 0, 0, 0);

  const conditions = [eq(trainingCourses.status, 'published')];
  if (options.employeeIds !== undefined) {
    if (options.employeeIds.length === 0) {
      return {
        summary: { completed: 0, inProgress: 0, overdue: 0 },
        employees: [],
        courses: [],
        pagination: {
          page: options.page ?? 1,
          limit: options.limit ?? 10,
          total: 0,
          totalPages: 1,
        },
      };
    }
    conditions.push(
      inArray(trainingCourseAssignments.employeeId, options.employeeIds),
    );
  }

  const rows = await db
    .select({
      courseId: trainingCourseAssignments.courseId,
      courseTitleEn: trainingCourses.titleEn,
      courseTitleEs: trainingCourses.titleEs,
      employeeId: trainingCourseAssignments.employeeId,
      employeeName: employees.name,
      employeeEmail: employees.email,
      stationIds: employees.stationIds,
      isRequired: trainingCourseAssignments.isRequired,
      dueDate: trainingCourseAssignments.dueDate,
      currentChapterNumber: trainingChapters.number,
      courseCompletedAt: trainingCourseAssignments.courseCompletedAt,
      assignedAt: trainingCourseAssignments.assignedAt,
      overrideUntil: trainingCourseAssignments.overrideUntil,
      overrideReason: trainingCourseAssignments.overrideReason,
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
    .leftJoin(
      trainingChapters,
      eq(trainingCourseAssignments.currentChapterId, trainingChapters.id),
    )
    // Match the employee drill-down, which shows published courses only.
    .where(and(...conditions));

  const allStations = await db
    .select({ id: stations.id, name: stations.name })
    .from(stations);
  const stationNameMap = new Map(allStations.map((s) => [s.id, s.name]));

  let completed = 0;
  let inProgress = 0;
  let overdue = 0;
  let notStarted = 0;
  let dueSoon = 0;

  const employeeMap = new Map<
    string,
    {
      employeeId: string;
      name: string;
      email: string | null;
      station: string;
      coursesDone: number;
      coursesTotal: number;
      requiredDone: number;
      requiredTotal: number;
      breakdown: {
        complete: number;
        overdue: number;
        dueSoon: number;
        inProgress: number;
        notStarted: number;
        startedOpen: number;
        unstartedOpen: number;
      };
      assignments: Array<{
        course: { id: string; titleEn: string; titleEs: string };
        dueDate: string;
        currentChapter: number | null;
        isComplete: boolean;
        isOverdue: boolean;
        isDueSoon: boolean;
        isStarted: boolean;
        isRequired: boolean;
        isOverridden: boolean;
        overrideUntil: string | null;
        overrideReason: string | null;
        courseCompletedAt: string | null;
        assignedAt: string | null;
      }>;
    }
  >();

  const courseMap = new Map<
    string,
    {
      course: { id: string; titleEn: string; titleEs: string };
      peopleDone: number;
      peopleTotal: number;
      currentChapter: number | null;
      nextDueDate: string | null;
      hasOverdue: boolean;
      hasDueSoon: boolean;
      hasStarted: boolean;
      breakdown: {
        complete: number;
        overdue: number;
        dueSoon: number;
        inProgress: number;
        notStarted: number;
        startedOpen: number;
        unstartedOpen: number;
      };
    }
  >();

  for (const r of rows) {
    const isComplete = r.courseCompletedAt !== null;
    const dueDateObj = new Date(r.dueDate);
    dueDateObj.setHours(0, 0, 0, 0);
    const diffDays = Math.ceil(
      (dueDateObj.getTime() - todayStart) / (1000 * 60 * 60 * 24),
    );
    const isOverdue = !isComplete && dueDateObj.getTime() < todayStart;
    const isDueSoon =
      !isComplete && !isOverdue && diffDays >= 0 && diffDays <= 3;
    const isStarted = !isComplete && (r.currentChapterNumber ?? 1) > 1;

    const isOverridden = Boolean(
      r.overrideUntil && new Date(r.overrideUntil) > new Date() && !isComplete,
    );

    if (isComplete) {
      completed++;
    } else if (isOverdue) {
      overdue++;
    } else if (isDueSoon) {
      dueSoon++;
    } else if (isStarted) {
      inProgress++;
    } else {
      notStarted++;
    }

    let empEntry = employeeMap.get(r.employeeId);
    if (!empEntry) {
      const primaryStationId = r.stationIds?.[0];
      const stationName =
        (primaryStationId && stationNameMap.get(primaryStationId)) || 'General';
      empEntry = {
        employeeId: r.employeeId,
        name: r.employeeName,
        email: r.employeeEmail,
        station: stationName,
        coursesDone: 0,
        coursesTotal: 0,
        requiredDone: 0,
        requiredTotal: 0,
        breakdown: {
          complete: 0,
          overdue: 0,
          dueSoon: 0,
          inProgress: 0,
          notStarted: 0,
          startedOpen: 0,
          unstartedOpen: 0,
        },
        assignments: [],
      };
      employeeMap.set(r.employeeId, empEntry);
    }
    empEntry.coursesTotal++;
    if (isComplete) {
      empEntry.coursesDone++;
      empEntry.breakdown.complete++;
    } else {
      if (isStarted) empEntry.breakdown.startedOpen++;
      else empEntry.breakdown.unstartedOpen++;
      if (isOverdue) {
        empEntry.breakdown.overdue++;
      } else if (isDueSoon) {
        empEntry.breakdown.dueSoon++;
      } else if (isStarted) {
        empEntry.breakdown.inProgress++;
      } else {
        empEntry.breakdown.notStarted++;
      }
    }
    if (r.isRequired) {
      empEntry.requiredTotal++;
      if (isComplete) empEntry.requiredDone++;
    }

    empEntry.assignments.push({
      course: {
        id: r.courseId,
        titleEn: r.courseTitleEn,
        titleEs: r.courseTitleEs,
      },
      dueDate: r.dueDate,
      currentChapter: r.currentChapterNumber,
      isComplete,
      isOverdue,
      isDueSoon,
      isStarted,
      isRequired: r.isRequired,
      isOverridden,
      overrideUntil: r.overrideUntil ? r.overrideUntil.toISOString() : null,
      overrideReason: r.overrideReason ?? null,
      courseCompletedAt: r.courseCompletedAt
        ? r.courseCompletedAt.toISOString()
        : null,
      assignedAt: r.assignedAt ? r.assignedAt.toISOString() : null,
    });

    let courseEntry = courseMap.get(r.courseId);
    if (!courseEntry) {
      courseEntry = {
        course: {
          id: r.courseId,
          titleEn: r.courseTitleEn,
          titleEs: r.courseTitleEs,
        },
        peopleDone: 0,
        peopleTotal: 0,
        currentChapter: null,
        nextDueDate: null,
        hasOverdue: false,
        hasDueSoon: false,
        hasStarted: false,
        breakdown: {
          complete: 0,
          overdue: 0,
          dueSoon: 0,
          inProgress: 0,
          notStarted: 0,
          startedOpen: 0,
          unstartedOpen: 0,
        },
      };
      courseMap.set(r.courseId, courseEntry);
    }
    courseEntry.peopleTotal++;
    if (isComplete) {
      courseEntry.peopleDone++;
      courseEntry.breakdown.complete++;
    } else {
      const dueISO = new Date(r.dueDate).toISOString();
      if (!courseEntry.nextDueDate || dueISO < courseEntry.nextDueDate) {
        courseEntry.nextDueDate = dueISO;
      }
      if (r.currentChapterNumber) {
        courseEntry.currentChapter =
          courseEntry.currentChapter === null
            ? r.currentChapterNumber
            : Math.min(courseEntry.currentChapter, r.currentChapterNumber);
      }
      if (isStarted) courseEntry.breakdown.startedOpen++;
      else courseEntry.breakdown.unstartedOpen++;
      if (isOverdue) {
        courseEntry.hasOverdue = true;
        courseEntry.breakdown.overdue++;
      } else if (isDueSoon) {
        courseEntry.hasDueSoon = true;
        courseEntry.breakdown.dueSoon++;
      } else if (isStarted) {
        courseEntry.hasStarted = true;
        courseEntry.breakdown.inProgress++;
      } else {
        courseEntry.breakdown.notStarted++;
      }
    }
  }

  const employeesList = Array.from(employeeMap.values()).map((emp) => {
    const unfinished = emp.assignments
      .filter((a) => !a.isComplete)
      .sort(
        (a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime(),
      );

    const current = unfinished[0] || null;
    const hasOverdue = emp.assignments.some((a) => a.isOverdue);
    const hasDueSoon = emp.assignments.some((a) => a.isDueSoon);
    // Finishing a course counts as starting: "1 of 2 done" is in progress.
    const hasStarted =
      emp.coursesDone > 0 || emp.assignments.some((a) => a.isStarted);
    const allDone =
      emp.coursesTotal > 0 && emp.coursesDone === emp.coursesTotal;
    const isOverridden = emp.assignments.some(
      (a) => a.isRequired && a.isOverdue && a.isOverridden,
    );

    const status:
      'complete' | 'in_progress' | 'overdue' | 'not_started' | 'due_soon' =
      allDone
        ? 'complete'
        : hasOverdue
          ? 'overdue'
          : hasDueSoon
            ? 'due_soon'
            : hasStarted
              ? 'in_progress'
              : 'not_started';

    return {
      employeeId: emp.employeeId,
      name: emp.name,
      email: emp.email,
      station: emp.station,
      coursesDone: emp.coursesDone,
      coursesTotal: emp.coursesTotal,
      requiredCoursesDone: emp.requiredDone,
      requiredCoursesTotal: emp.requiredTotal,
      isOverridden,
      hasOverdue,
      currentCourse: current ? current.course : null,
      currentChapter: current ? current.currentChapter : null,
      nextDueDate: current ? new Date(current.dueDate).toISOString() : null,
      status,
      breakdown: emp.breakdown,
      // Per-assignment detail for drill-downs and the admin home card — the
      // Progress table ignores it, but the dashboard groups by person/week
      // (overdue, due this week) which needs every assignment's due date.
      ...(options.includeAssignments
        ? {
            assignments: emp.assignments.map((assignment) => ({
              courseId: assignment.course.id,
              courseTitleEn: assignment.course.titleEn,
              courseTitleEs: assignment.course.titleEs,
              dueDate: assignment.dueDate,
              isComplete: assignment.isComplete,
              isOverdue: assignment.isOverdue,
              isDueSoon: assignment.isDueSoon,
              isStarted: assignment.isStarted,
              isRequired: assignment.isRequired,
              isOverridden: assignment.isOverridden,
              courseCompletedAt: assignment.courseCompletedAt,
              assignedAt: assignment.assignedAt,
              currentChapter: assignment.currentChapter,
            })),
          }
        : {}),
    };
  });

  const coursesList = Array.from(courseMap.values()).map((c) => {
    const allDone = c.peopleTotal > 0 && c.peopleDone === c.peopleTotal;
    const status:
      'complete' | 'in_progress' | 'overdue' | 'not_started' | 'due_soon' =
      allDone
        ? 'complete'
        : c.hasOverdue
          ? 'overdue'
          : c.hasDueSoon
            ? 'due_soon'
            : c.hasStarted || c.peopleDone > 0
              ? 'in_progress'
              : 'not_started';

    return {
      course: c.course,
      peopleDone: c.peopleDone,
      peopleTotal: c.peopleTotal,
      currentChapter: c.currentChapter,
      nextDueDate: c.nextDueDate,
      status,
      breakdown: c.breakdown,
    };
  });

  // Put the people and courses that need attention first. Doing this before
  // filtering and pagination keeps every page consistent with the promise of
  // the page: "who is behind" is visible without hunting through the list.
  const riskOrder: Record<string, number> = {
    overdue: 0,
    due_soon: 1,
    in_progress: 2,
    not_started: 3,
    complete: 4,
  };
  const dueTime = (value: string | null | undefined): number => {
    if (!value) return Number.POSITIVE_INFINITY;
    const time = new Date(value).getTime();
    return Number.isNaN(time) ? Number.POSITIVE_INFINITY : time;
  };
  const compareDueDates = (
    a: string | null | undefined,
    b: string | null | undefined,
  ): number => {
    const aTime = dueTime(a);
    const bTime = dueTime(b);
    if (aTime === bTime) return 0;
    return aTime - bTime;
  };

  employeesList.sort((a, b) => {
    const rank = (riskOrder[a.status] ?? 9) - (riskOrder[b.status] ?? 9);
    if (rank !== 0) return rank;
    const byDue = compareDueDates(a.nextDueDate, b.nextDueDate);
    if (byDue !== 0) return byDue;
    const aPct = a.coursesTotal > 0 ? a.coursesDone / a.coursesTotal : 1;
    const bPct = b.coursesTotal > 0 ? b.coursesDone / b.coursesTotal : 1;
    if (aPct !== bPct) return aPct - bPct;
    return a.name.localeCompare(b.name);
  });

  coursesList.sort((a, b) => {
    const rank = (riskOrder[a.status] ?? 9) - (riskOrder[b.status] ?? 9);
    if (rank !== 0) return rank;
    const byDue = compareDueDates(a.nextDueDate, b.nextDueDate);
    if (byDue !== 0) return byDue;
    const aPct = a.peopleTotal > 0 ? a.peopleDone / a.peopleTotal : 1;
    const bPct = b.peopleTotal > 0 ? b.peopleDone / b.peopleTotal : 1;
    if (aPct !== bPct) return aPct - bPct;
    return a.course.titleEn.localeCompare(b.course.titleEn);
  });

  // Filters describe "has at least one …" rather than pretending the whole
  // employee or course has a single status. A course can legitimately have
  // some people completed and someone else overdue; it should match both the
  // overdue filter and still show its completed count.
  const matchesProgressFilter = (
    breakdown: {
      complete: number;
      overdue: number;
      dueSoon: number;
      startedOpen: number;
      unstartedOpen: number;
    },
    status: NonNullable<TrainingProgressOptions['status']>,
    total: number,
  ): boolean => {
    switch (status) {
      case 'complete':
        return total > 0 && breakdown.complete === total;
      case 'overdue':
        return breakdown.overdue > 0;
      case 'due_soon':
        return breakdown.dueSoon > 0;
      case 'in_progress':
        return breakdown.startedOpen > 0;
      case 'not_started':
        return breakdown.unstartedOpen > 0;
    }
  };

  const statusFilter = options.status;
  let filteredEmployees = statusFilter
    ? employeesList.filter((employee) =>
        matchesProgressFilter(
          employee.breakdown,
          statusFilter,
          employee.coursesTotal,
        ),
      )
    : employeesList;
  let filteredCourses = statusFilter
    ? coursesList.filter((course) =>
        matchesProgressFilter(
          course.breakdown,
          statusFilter,
          course.peopleTotal,
        ),
      )
    : coursesList;

  // Group tab counts reflect the selected status, independent of the search
  // term and current page. Pagination totals below still include search.
  const counts = {
    employees: filteredEmployees.length,
    courses: filteredCourses.length,
  };

  const search = options.search?.trim().toLocaleLowerCase();
  if (search) {
    filteredEmployees = filteredEmployees.filter((employee) =>
      employee.name.toLocaleLowerCase().includes(search),
    );
    filteredCourses = filteredCourses.filter((course) =>
      `${course.course.titleEn} ${course.course.titleEs}`
        .toLocaleLowerCase()
        .includes(search),
    );
  }

  let pagination:
    | { page: number; limit: number; total: number; totalPages: number }
    | undefined;
  if (options.groupBy) {
    const page = options.page ?? 1;
    const limit = options.limit ?? 10;
    const rows =
      options.groupBy === 'employee' ? filteredEmployees : filteredCourses;
    const totalPages = Math.ceil(rows.length / limit);
    const currentPage = totalPages === 0 ? 1 : Math.min(page, totalPages);
    pagination = {
      page: currentPage,
      limit,
      total: rows.length,
      totalPages,
    };
    const start = (currentPage - 1) * limit;
    if (options.groupBy === 'employee') {
      filteredEmployees = filteredEmployees.slice(start, start + limit);
      filteredCourses = [];
    } else {
      filteredCourses = filteredCourses.slice(start, start + limit);
      filteredEmployees = [];
    }
  }

  return {
    summary: {
      completed,
      inProgress,
      overdue,
      notStarted,
      dueSoon,
    },
    counts,
    employees: filteredEmployees,
    courses: filteredCourses,
    ...(pagination ? { pagination } : {}),
  };
}

/**
 * Generates an RFC-4180 compliant CSV string representing the training & compliance progress.
 */
/**
 * The Progress export as an Excel workbook: a "Summary" tab with the
 * conclusions, and a "Detail" tab with one row per employee/course, most
 * urgent first, each carrying a "What to do" action.
 */
export async function exportTrainingProgressXlsx(
  options: TrainingProgressOptions = {},
): Promise<Buffer> {
  const exportOpts: TrainingProgressOptions = {
    includeAssignments: true,
  };
  if (options.status) exportOpts.status = options.status;
  // groupBy is deliberately NOT forwarded: it turns on pagination, which
  // capped every export at the first page (10 rows).
  if (options.search) exportOpts.search = options.search;
  if (options.employeeIds) exportOpts.employeeIds = options.employeeIds;

  // Retrieve unpaginated progress dataset with assignments included
  const progress = await getTrainingProgress(exportOpts);
  // The course view needs every assignment of the filtered courses, not
  // only those of employees that matched the course search/status filter.
  const everyone =
    options.groupBy === 'course' || options.status || options.search
      ? await getTrainingProgress({
          includeAssignments: true,
          ...(options.employeeIds ? { employeeIds: options.employeeIds } : {}),
        })
      : progress;

  const summarySheet: XCell[][] = [];
  const cur = summarySheet;
  const row = (cells: XCell[]) => {
    cur.push(cells);
  };
  const DAY = 1000 * 60 * 60 * 24;
  const todayStart = new Date().setHours(0, 0, 0, 0);
  const dayDiff = (iso: string): number => {
    const d = new Date(iso);
    d.setHours(0, 0, 0, 0);
    return Math.round((d.getTime() - todayStart) / DAY);
  };
  const pct = (done: number, total: number): number =>
    total > 0 ? Math.round((done / total) * 100) : 0;
  const ymd = (iso: string | null | undefined): string =>
    iso ? iso.slice(0, 10) : '';
  type A = NonNullable<
    (typeof progress.employees)[number]['assignments']
  >[number];

  const reportTitle =
    'Training report — ' +
    (options.groupBy === 'course' ? 'by course' : 'by employee');
  row([{ v: reportTitle, s: XS.titleCenter }]);
  row([
    {
      v: `Generated ${new Date().toISOString().slice(0, 10)}${options.groupBy === 'course' ? ' · lowest completion first' : ''}`,
      s: XS.mutedCenter,
    },
  ]);
  cur.push([]);
  if (options.groupBy === 'course') {
    type Person = { name: string; a: A };
    const byCourse = new Map<string, Person[]>();
    for (const e of everyone.employees)
      for (const a of e.assignments ?? []) {
        const list = byCourse.get(a.courseId) ?? [];
        list.push({ name: e.name, a });
        byCourse.set(a.courseId, list);
      }

    row([
      'Course',
      'People assigned',
      'Completed',
      'Progress %',
      'Pending (due date)',
      'Completed (date)',
      'Next due date',
    ]);
    // Lowest completion first (the PDF's "lowest completion" order); ties:
    // more people still to finish first, then by name.
    const courses = [...progress.courses].sort(
      (x, y) =>
        pct(x.peopleDone, x.peopleTotal) - pct(y.peopleDone, y.peopleTotal) ||
        y.peopleTotal - y.peopleDone - (x.peopleTotal - x.peopleDone) ||
        x.course.titleEn.localeCompare(y.course.titleEn),
    );
    for (const c of courses) {
      const ps = byCourse.get(c.course.id) ?? [];
      const pend = ps
        .filter((p) => !p.a.isComplete)
        .sort((x, y) => dayDiff(x.a.dueDate) - dayDiff(y.a.dueDate));
      const dn = ps.filter((p) => p.a.isComplete);
      const next = pend[0];
      row([
        c.course.titleEn,
        c.peopleTotal,
        c.peopleDone,
        `${pct(c.peopleDone, c.peopleTotal)}%`,
        pend
          .map(
            (x) =>
              `${x.name} (${ymd(x.a.dueDate)}${x.a.isOverdue ? `, overdue ${-dayDiff(x.a.dueDate)}d` : ''})`,
          )
          .join('\n') || '—',
        dn.map((x) => `${x.name} (${ymd(x.a.courseCompletedAt)})`).join('\n') ||
          '—',
        next ? `${ymd(next.a.dueDate)} — ${next.name}` : '—',
      ]);
    }
  } else {
    row([
      'Employee',
      'Courses assigned',
      'Courses completed',
      'Progress %',
      'Pending courses (due date)',
      'Completed courses (date)',
      'Next due date',
    ]);
    const ordered = [...progress.employees].sort((x, y) =>
      x.name.localeCompare(y.name),
    );
    for (const e of ordered) {
      const as = e.assignments ?? [];
      const pend = as
        .filter((a) => !a.isComplete)
        .sort((x, y) => dayDiff(x.dueDate) - dayDiff(y.dueDate));
      const dn = as.filter((a) => a.isComplete);
      const next = pend[0];
      row([
        e.name,
        e.coursesTotal,
        e.coursesDone,
        `${pct(e.coursesDone, e.coursesTotal)}%`,
        pend
          .map(
            (a) =>
              `${a.courseTitleEn} (${ymd(a.dueDate)}${a.isOverdue ? `, overdue ${-dayDiff(a.dueDate)}d` : ''})`,
          )
          .join('\n') || '—',
        dn
          .map((a) => `${a.courseTitleEn} (${ymd(a.courseCompletedAt)})`)
          .join('\n') || '—',
        next ? `${ymd(next.dueDate)} — ${next.courseTitleEn}` : '—',
      ]);
    }
  }

  // ---- Styling ---------------------------------------------------------
  // Detail table: find its header row; everything after it is data.
  const sheet = summarySheet;
  const headerIdx = sheet.findIndex(
    (r) => r[0] === 'Employee' || r[0] === 'Course',
  );
  const headers = (sheet[headerIdx] ?? []).map(String);
  sheet[headerIdx] = headers.map((h) => ({ v: h, s: XS.header }));
  const toneOf = (text: string): XStyle => {
    if (/^(Done|Fully trained|Complete|On track)/.test(text)) return XS.ok;
    if (/^(Overdue|Escalate|Chase)/.test(text)) return XS.bad;
    if (/^(Due soon|Remind|Nudge)/.test(text)) return XS.warn;
    return XS.wrap;
  };
  for (const r of sheet.slice(headerIdx + 1)) {
    r.forEach((cell, i) => {
      const h = headers[i] ?? '';
      const v = cell as string | number;
      if (h === 'Status' || h === 'What to do')
        r[i] = { v, s: toneOf(String(v)) };
      else if (h === 'Progress %' && typeof v === 'string' && v.endsWith('%'))
        r[i] = {
          v: Number(v.slice(0, -1)) / 100,
          s: v === '100%' ? XS.percentDone : XS.percent,
        };
      // Counts (Courses / People assigned) centred like the % column.
      else if (typeof v === 'number') r[i] = { v, s: XS.count };
      else r[i] = { v, s: XS.wrap };
    });
  }

  const widths =
    options.groupBy === 'course'
      ? [36, 16, 12, 12, 46, 40, 36]
      : [26, 16, 18, 12, 50, 44, 42];
  return buildXlsx([
    {
      name: 'Training report',
      widths,
      rows: sheet,
      freezeRows: headerIdx + 1,
      // Title + date centred over the full table width.
      merges: [1, 2].map((n) => `A${n}:${colName(widths.length - 1)}${n}`),
    },
  ]);
}
