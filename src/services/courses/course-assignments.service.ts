import ApiError from '../../shared/utils/ApiError.ts';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  notInArray,
  sql,
} from 'drizzle-orm';
import { db, type Tx } from '../../db/client.ts';
import {
  employees,
  trainingChapters,
  trainingCourseAssignments,
  trainingCourseRevisionHistory,
  trainingCourses,
  procedures,
  quiz,
  type AuditChanges,
  type EmployeeStatus,
  type Quiz,
  type TrainingCourseStatus,
  type UnassignCourseInput,
} from '../../db/index.ts';
import { logger } from '../../config/logger.ts';
import { getCourseById, type CourseWithChapters } from './courses.service.ts';
import {
  recordAudit,
  isSameValue,
  type AuditActor,
} from '../audit/audit.service.ts';
import * as notificationsService from '../v1/notifications.service.ts';

function blockKinds(blocks: unknown[]): Set<string> {
  return new Set(
    blocks.flatMap((block) =>
      block &&
      typeof block === 'object' &&
      'kind' in block &&
      typeof block.kind === 'string'
        ? [block.kind]
        : [],
    ),
  );
}

function employeeQuiz(quizValue: Quiz | null | undefined) {
  if (!quizValue) return null;
  const questions = Array.isArray(quizValue.questions)
    ? quizValue.questions.map((question) => {
        if (!question || typeof question !== 'object') return question;
        const { correctChoiceId: _answerKey, ...safeQuestion } =
          question as Record<string, unknown>;
        return safeQuestion;
      })
    : [];

  return {
    id: quizValue.id,
    nameEn: quizValue.nameEn,
    nameEs: quizValue.nameEs,
    questions,
    questionCount: questions.length,
  };
}

function hasValidAuthoredQuestion(questions: unknown): boolean {
  if (!Array.isArray(questions) || questions.length === 0) return false;
  return questions.some((q) => {
    if (!q || typeof q !== 'object') return false;
    const rec = q as Record<string, unknown>;
    const prompt = (rec.prompt ?? rec.question ?? rec.title) as
      string | { en?: string; es?: string } | undefined;
    const promptText =
      typeof prompt === 'string'
        ? prompt.trim()
        : String(prompt?.en ?? prompt?.es ?? '').trim();
    const choices = rec.choices;
    const hasChoices =
      Array.isArray(choices) &&
      choices.some((c) => {
        if (!c || typeof c !== 'object') return false;
        const cRec = c as Record<string, unknown>;
        const lbl = (cRec.label ?? cRec.text) as
          string | { en?: string; es?: string } | undefined;
        return typeof lbl === 'string'
          ? lbl.trim().length > 0
          : Boolean(
              (typeof lbl?.en === 'string' && lbl.en.trim()) ||
              (typeof lbl?.es === 'string' && lbl.es.trim()),
            );
      });
    return Boolean(promptText || hasChoices);
  });
}

function chapterDisplayData(chapter: CourseWithChapters['chapters'][number]) {
  const blocks = Array.isArray(chapter.blocks) ? chapter.blocks : [];
  const kinds = blockKinds(blocks);
  const safeQuiz = employeeQuiz(chapter.quiz as Quiz | null | undefined);
  const linkedProcedureBlock = blocks.some(
    (block) =>
      block &&
      typeof block === 'object' &&
      'kind' in block &&
      block.kind === 'linked_procedures',
  );

  return {
    id: chapter.id,
    courseId: chapter.courseId,
    number: chapter.number,
    titleEn: chapter.titleEn,
    titleEs: chapter.titleEs,
    subtitleEn: chapter.subtitleEn,
    subtitleEs: chapter.subtitleEs,
    blocks,
    previousBlocks: Array.isArray(chapter.previousBlocks)
      ? chapter.previousBlocks
      : null,
    contentRevision: chapter.contentRevision ?? 1,
    procedureId: chapter.procedureId,
    quizId: chapter.quizId,
    minCorrectAnswers: chapter.minCorrectAnswers,
    updatedAt: chapter.updatedAt.toISOString(),
    quiz: safeQuiz,
    hasQuiz: (safeQuiz?.questionCount ?? 0) > 0,
    quizQuestionsCount: safeQuiz?.questionCount ?? 0,
    hasVideo: kinds.has('video'),
    hasChecklist: kinds.has('checklist') || kinds.has('method'),
    hasRecipe: kinds.has('ingredients') || kinds.has('recipe'),
    hasProcedure: Boolean(chapter.procedureId) || linkedProcedureBlock,
  };
}

/**
 * Row shape of the two selects in listEmployeeTraining. The catch-branch
 * fallback queries an older schema without the override columns, so those
 * four fields are optional here — the mapper below always writes them out
 * explicitly (missing key → null), which is why the return shape is stable.
 */
type EmployeeTrainingRow = {
  assignmentId: string;
  courseId: string;
  titleEn: string;
  titleEs: string;
  purposeEn: string;
  purposeEs: string;
  courseStatus: TrainingCourseStatus;
  version?: number | null;
  contentRevision?: number | null;
  reviewedRevision?: number | null;
  changeSummaryEn?: string | null;
  changeSummaryEs?: string | null;
  needsRetake?: boolean;
  completedVersion?: number | null;
  isRequired: boolean;
  dueDate: string;
  assignedAt: Date;
  currentChapterId: string | null;
  courseCompletedAt: Date | null;
  reassignedAt: Date | null;
  overrideUntil?: Date | null;
  overriddenBy?: string | null;
  overriddenAt?: Date | null;
  overrideReason?: string | null;
  currentChapterNumber: number | null;
  currentChapterTitleEn: string | null;
  currentChapterTitleEs: string | null;
};

/** Lists only the authenticated employee's assigned training courses. */
export async function listEmployeeTraining(employeeId: string) {
  // Clean up assignments marked for a forced rewatch by an older update flow.
  // A content notice must not turn a completed course back into pending work.
  await db
    .update(trainingCourseAssignments)
    .set({ needsRetake: false })
    .where(
      and(
        eq(trainingCourseAssignments.employeeId, employeeId),
        eq(trainingCourseAssignments.needsRetake, true),
        isNotNull(trainingCourseAssignments.courseCompletedAt),
      ),
    );

  let assignments: EmployeeTrainingRow[];
  try {
    assignments = await db
      .select({
        assignmentId: trainingCourseAssignments.id,
        courseId: trainingCourses.id,
        titleEn: trainingCourses.titleEn,
        titleEs: trainingCourses.titleEs,
        purposeEn: trainingCourses.purposeEn,
        purposeEs: trainingCourses.purposeEs,
        courseStatus: trainingCourses.status,
        version: trainingCourses.version,
        contentRevision: trainingCourses.contentRevision,
        changeSummaryEn: trainingCourses.changeSummaryEn,
        changeSummaryEs: trainingCourses.changeSummaryEs,
        needsRetake: trainingCourseAssignments.needsRetake,
        completedVersion: trainingCourseAssignments.completedVersion,
        reviewedRevision: trainingCourseAssignments.reviewedRevision,
        isRequired: trainingCourseAssignments.isRequired,
        dueDate: trainingCourseAssignments.dueDate,
        assignedAt: trainingCourseAssignments.assignedAt,
        currentChapterId: trainingCourseAssignments.currentChapterId,
        courseCompletedAt: trainingCourseAssignments.courseCompletedAt,
        reassignedAt: trainingCourseAssignments.reassignedAt,
        overrideUntil: trainingCourseAssignments.overrideUntil,
        overriddenBy: trainingCourseAssignments.overriddenBy,
        overriddenAt: trainingCourseAssignments.overriddenAt,
        overrideReason: trainingCourseAssignments.overrideReason,
        currentChapterNumber: trainingChapters.number,
        currentChapterTitleEn: trainingChapters.titleEn,
        currentChapterTitleEs: trainingChapters.titleEs,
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
          eq(trainingCourseAssignments.employeeId, employeeId),
          eq(trainingCourses.status, 'published'),
        ),
      )
      .orderBy(desc(trainingCourseAssignments.assignedAt));
  } catch (_err) {
    assignments = await db
      .select({
        assignmentId: trainingCourseAssignments.id,
        courseId: trainingCourses.id,
        titleEn: trainingCourses.titleEn,
        titleEs: trainingCourses.titleEs,
        purposeEn: trainingCourses.purposeEn,
        purposeEs: trainingCourses.purposeEs,
        courseStatus: trainingCourses.status,
        version: trainingCourses.version,
        contentRevision: trainingCourses.contentRevision,
        changeSummaryEn: trainingCourses.changeSummaryEn,
        changeSummaryEs: trainingCourses.changeSummaryEs,
        needsRetake: trainingCourseAssignments.needsRetake,
        completedVersion: trainingCourseAssignments.completedVersion,
        reviewedRevision: trainingCourseAssignments.reviewedRevision,
        isRequired: trainingCourseAssignments.isRequired,
        dueDate: trainingCourseAssignments.dueDate,
        assignedAt: trainingCourseAssignments.assignedAt,
        currentChapterId: trainingCourseAssignments.currentChapterId,
        courseCompletedAt: trainingCourseAssignments.courseCompletedAt,
        reassignedAt: trainingCourseAssignments.reassignedAt,
        currentChapterNumber: trainingChapters.number,
        currentChapterTitleEn: trainingChapters.titleEn,
        currentChapterTitleEs: trainingChapters.titleEs,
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
          eq(trainingCourseAssignments.employeeId, employeeId),
          eq(trainingCourses.status, 'published'),
        ),
      )
      .orderBy(desc(trainingCourseAssignments.assignedAt));
  }

  if (assignments.length === 0) return [];

  const chapterCounts = await db
    .select({ courseId: trainingChapters.courseId, chapterCount: count() })
    .from(trainingChapters)
    .where(
      inArray(
        trainingChapters.courseId,
        assignments.map((a) => a.courseId),
      ),
    )
    .groupBy(trainingChapters.courseId);
  const countsByCourse = new Map(
    chapterCounts.map((row) => [row.courseId, Number(row.chapterCount)]),
  );

  const todayStr = new Date().toISOString().slice(0, 10);
  const now = new Date();
  now.setHours(0, 0, 0, 0);

  return assignments.map((assignment) => {
    const chapterCount = countsByCourse.get(assignment.courseId) ?? 0;
    const completed = Boolean(assignment.courseCompletedAt);
    const completedChapterCount = completed
      ? chapterCount
      : Math.max((assignment.currentChapterNumber ?? 1) - 1, 0);

    const dueDateObj = new Date(assignment.dueDate);
    dueDateObj.setHours(0, 0, 0, 0);
    const diffDays = Math.ceil(
      (dueDateObj.getTime() - now.getTime()) / (1000 * 60 * 60 * 24),
    );

    let status:
      'complete' | 'overdue' | 'due_soon' | 'in_progress' | 'not_started';

    if (completed) {
      status = 'complete';
    } else if (assignment.dueDate < todayStr) {
      status = 'overdue';
    } else if (diffDays >= 0 && diffDays <= 3) {
      status = 'due_soon';
    } else if (completedChapterCount > 0) {
      status = 'in_progress';
    } else {
      status = 'not_started';
    }

    const isOverridden = Boolean(
      assignment.overrideUntil &&
      new Date(assignment.overrideUntil) > new Date() &&
      !completed,
    );

    return {
      ...assignment,
      chapterCount,
      completedChapterCount,
      progressPercent: chapterCount
        ? Math.round((completedChapterCount / chapterCount) * 100)
        : 0,
      status,
      reassignedAt: assignment.reassignedAt?.toISOString() ?? null,
      overrideUntil: assignment.overrideUntil
        ? assignment.overrideUntil.toISOString()
        : null,
      overriddenBy: assignment.overriddenBy ?? null,
      overriddenAt: assignment.overriddenAt
        ? assignment.overriddenAt.toISOString()
        : null,
      overrideReason: assignment.overrideReason ?? null,
      isOverridden,
      hasUnreviewedChanges:
        completed &&
        (assignment.contentRevision ?? 1) > (assignment.reviewedRevision ?? 1),
    };
  });
}

export interface EmployeeRequiredTrainingStatus {
  requiredCount: number;
  completedCount: number;
  isComplete: boolean;
  isOverridden: boolean;
  overrideUntil: string | null;
  overrideReason: string | null;
}

/** Required courses are the published, required courses assigned to this employee. */
export async function getEmployeeRequiredTrainingStatus(
  employeeId: string,
): Promise<EmployeeRequiredTrainingStatus> {
  let requiredAssignments: Array<{
    courseCompletedAt: Date | null;
    dueDate: string;
    overrideUntil?: Date | null;
    overrideReason?: string | null;
  }>;

  try {
    requiredAssignments = await db
      .select({
        courseCompletedAt: trainingCourseAssignments.courseCompletedAt,
        dueDate: trainingCourseAssignments.dueDate,
        overrideUntil: trainingCourseAssignments.overrideUntil,
        overrideReason: trainingCourseAssignments.overrideReason,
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
          eq(trainingCourseAssignments.isRequired, true),
        ),
      );
  } catch (_err) {
    const fallback = await db
      .select({
        courseCompletedAt: trainingCourseAssignments.courseCompletedAt,
        dueDate: trainingCourseAssignments.dueDate,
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
          eq(trainingCourseAssignments.isRequired, true),
        ),
      );
    requiredAssignments = fallback.map((r) => ({
      courseCompletedAt: r.courseCompletedAt,
      dueDate: r.dueDate,
      overrideUntil: null,
      overrideReason: null,
    }));
  }

  const completedCount = requiredAssignments.filter(
    (assignment) => assignment.courseCompletedAt !== null,
  ).length;

  const isComplete =
    requiredAssignments.length > 0 &&
    completedCount === requiredAssignments.length;

  const now = new Date();
  const hasActiveOverride = (a: { overrideUntil?: Date | null }): boolean =>
    Boolean(a.overrideUntil && new Date(a.overrideUntil) > now);
  const activeOverrides = requiredAssignments.filter(
    (assignment) =>
      assignment.courseCompletedAt === null && hasActiveOverride(assignment),
  );

  const isOverridden = !isComplete && activeOverrides.length > 0;

  const overrideUntil = isOverridden
    ? (activeOverrides
        .map((a) => a.overrideUntil!)
        .sort((a, b) => new Date(a).getTime() - new Date(b).getTime())[0]
        ?.toISOString() ?? null)
    : null;

  const overrideReason = isOverridden
    ? (activeOverrides[0]?.overrideReason ?? null)
    : null;

  return {
    requiredCount: requiredAssignments.length,
    completedCount,
    isComplete,
    isOverridden,
    overrideUntil,
    overrideReason,
  };
}

/**
 * Automatically checks if there are any published courses whose assignment rules
 * (location, job role, and/or station) match this employee, and creates assignments.
 */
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
    assignUsers: string[] | null;
    stationIds: string[] | null;
    locationIds: string[] | null;
    jobIds: string[] | null;
  };

  const allCourses: CourseRow[] = await runner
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
    const dueDays = durationSource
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
        isRequired: true,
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

    const currentUsers = course.assignUsers || [];
    if (!currentUsers.includes(employeeId)) {
      await runner
        .update(trainingCourses)
        .set({
          assignUsers: [...currentUsers, employeeId],
          updatedAt: new Date(),
        })
        .where(eq(trainingCourses.id, course.id));
    }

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

  let chapters = course.chapters.map(chapterDisplayData);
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
    let targetEmployeeIds = Array.from(new Set(input.employeeIds || []));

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

    if (input.mode === 'replace') {
      await tx
        .delete(trainingCourseAssignments)
        .where(
          and(
            eq(trainingCourseAssignments.courseId, courseId),
            targetEmployeeIds.length > 0
              ? notInArray(
                  trainingCourseAssignments.employeeId,
                  targetEmployeeIds,
                )
              : sql`true`,
          ),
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
        .onConflictDoNothing({
          target: [
            trainingCourseAssignments.courseId,
            trainingCourseAssignments.employeeId,
          ],
        });
    }

    const current = existing.assignUsers || [];
    const nextUsers =
      input.mode === 'replace'
        ? targetEmployeeIds
        : Array.from(new Set([...current, ...targetEmployeeIds]));

    const courseUpdates: Record<string, unknown> = {
      assignUsers: nextUsers,
      updatedAt: new Date(),
    };
    if (input.stationIds !== undefined) {
      const currentStations = existing.stationIds || [];
      courseUpdates.stationIds =
        input.mode === 'replace'
          ? input.stationIds
          : Array.from(new Set([...currentStations, ...input.stationIds]));
    }
    if (input.locationIds !== undefined) {
      const currentLocations = existing.locationIds || [];
      courseUpdates.locationIds =
        input.mode === 'replace'
          ? input.locationIds
          : Array.from(new Set([...currentLocations, ...input.locationIds]));
    }
    if (input.jobIds !== undefined) {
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

    return {
      courseId,
      assignedCount: targetEmployeeIds.length,
      assignUsers: nextUsers,
      _notifyEmployeeIds: targetEmployeeIds,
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
export async function unassignCourse(
  courseId: string,
  input: UnassignCourseInput,
  actor: AuditActor,
): Promise<{
  courseId: string;
  unassignedCount: number;
  remainingCount: number;
}> {
  const employeeIds = Array.from(new Set(input.employeeIds));

  const result = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({
        id: trainingCourses.id,
        titleEn: trainingCourses.titleEn,
        assignUsers: trainingCourses.assignUsers,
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

    if (employeeIds.length === 0) {
      return {
        courseId,
        unassignedCount: 0,
        remainingCount: (existing.assignUsers || []).length,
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

    // 2. Remove employeeIds from trainingCourses.assignUsers
    const currentUsers = existing.assignUsers || [];
    const unassignSet = new Set(employeeIds);
    const nextUsers = currentUsers.filter((id) => !unassignSet.has(id));

    await tx
      .update(trainingCourses)
      .set({
        assignUsers: nextUsers,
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
          from: (existing.assignUsers || []).length,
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
 * assign (mode 'add' skips existing rows, mode 'replace' is destructive).
 * One audit row per employee whose date actually moved, named
 * `Employee · Course` like the override entries.
 */
export async function updateAssignmentDueDates(
  courseId: string,
  input: { employeeIds: string[]; dueDate: string },
  actor: AuditActor,
): Promise<{
  courseId: string;
  dueDate: string;
  updatedCount: number;
}> {
  const employeeIds = Array.from(new Set(input.employeeIds));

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
type CourseAssignmentRow = {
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
export async function listCourseAssignments(courseId: string) {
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
      .where(eq(trainingCourseAssignments.courseId, courseId))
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
      .where(eq(trainingCourseAssignments.courseId, courseId))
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

export interface AssignmentWarning {
  employeeId: string;
  employeeName: string;
  procedureId: string;
  procedureTitle: string;
  requiredStationIds: string[];
}

/**
 * Checks readiness of course assignment by verifying if candidate employees
 * have matching stations for procedures linked in the course chapters.
 */
export async function checkCourseAssignmentReadiness(
  courseId: string,
  candidateEmployeeIds: string[],
): Promise<{
  hasMismatches: boolean;
  warnings: AssignmentWarning[];
}> {
  if (!candidateEmployeeIds || candidateEmployeeIds.length === 0) {
    return { hasMismatches: false, warnings: [] };
  }

  // 1. Fetch all chapters for this course and collect procedure IDs from both
  //    trainingChapters.procedureId and linked_procedures blocks
  const chapters = await db
    .select({
      procedureId: trainingChapters.procedureId,
      blocks: trainingChapters.blocks,
    })
    .from(trainingChapters)
    .where(eq(trainingChapters.courseId, courseId));

  const procIds = new Set<string>();
  for (const ch of chapters) {
    if (ch.procedureId) procIds.add(ch.procedureId);
    const blocks = Array.isArray(ch.blocks) ? ch.blocks : [];
    for (const b of blocks) {
      if (
        b &&
        typeof b === 'object' &&
        'kind' in b &&
        b.kind === 'linked_procedures' &&
        'procedureIds' in b &&
        Array.isArray(b.procedureIds)
      ) {
        for (const pid of b.procedureIds) {
          if (typeof pid === 'string' && pid.length > 0) procIds.add(pid);
        }
      }
    }
  }

  if (procIds.size === 0) {
    return { hasMismatches: false, warnings: [] };
  }

  const linkedProcedures = await db
    .select({
      procedureId: procedures.id,
      titleEn: procedures.titleEn,
      stationIds: procedures.stationIds,
      showInListing: procedures.showInListing,
    })
    .from(procedures)
    .where(inArray(procedures.id, Array.from(procIds)));

  if (linkedProcedures.length === 0) {
    return { hasMismatches: false, warnings: [] };
  }

  // 2. Fetch candidate employees with their stationIds and role
  const candidateEmployees = await db
    .select({
      id: employees.id,
      name: employees.name,
      role: employees.role,
      stationIds: employees.stationIds,
    })
    .from(employees)
    .where(inArray(employees.id, candidateEmployeeIds));

  const warnings: AssignmentWarning[] = [];

  for (const emp of candidateEmployees) {
    // Managers, supervisors, and admins do not have stations — skip station mismatch checks
    if (emp.role !== 'employee') continue;
    const empStations = new Set(emp.stationIds || []);
    for (const proc of linkedProcedures) {
      const procStations = proc.stationIds || [];
      // If procedure has no stations or is kitchen-wide, everyone has access
      if (procStations.length === 0) continue;

      // Check if employee has at least one of the procedure's required stations
      const hasMatch = procStations.some((stId) => empStations.has(stId));
      if (!hasMatch) {
        warnings.push({
          employeeId: emp.id,
          employeeName: emp.name,
          procedureId: proc.procedureId,
          procedureTitle: proc.titleEn,
          requiredStationIds: procStations,
        });
      }
    }
  }

  return {
    hasMismatches: warnings.length > 0,
    warnings,
  };
}
