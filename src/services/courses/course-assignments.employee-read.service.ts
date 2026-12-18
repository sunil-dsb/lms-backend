import { and, count, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import {
  trainingChapters,
  trainingCourseAssignments,
  trainingCourses,
  type Quiz,
  type TrainingCourseStatus,
} from '../../db/index.ts';

import { type CourseWithChapters } from './courses.service.ts';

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

export function hasValidAuthoredQuestion(questions: unknown): boolean {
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

export function chapterDisplayData(
  chapter: CourseWithChapters['chapters'][number],
) {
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
  coverImage?: string | null;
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
        coverImage: trainingCourses.coverImage,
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
        coverImage: trainingCourses.coverImage,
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
