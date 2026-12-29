import ApiError from '../../shared/utils/ApiError.ts';
import * as notificationsService from '../notifications/notifications.service.ts';
import { logger } from '../../config/logger.ts';
import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import {
  employees,
  procedureReviews,
  procedures,
  quiz,
  trainingChapters,
  trainingCourseAssignments,
  trainingCourses,
} from '../../db/index.ts';
import type { CheckAnswerInput } from '../../db/schema/quiz.schema.ts';
import { markQuiz, storedQuestions } from '../quiz/quiz-marking.ts';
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

/**
 * Finishes the current chapter and moves on to the next one. If the chapter has
 * a quiz, its answers are marked here and progress only moves on a pass.
 */
export async function completeCurrentChapter(
  courseId: string,
  chapterId: string,
  employeeId: string,
  answers?: CheckAnswerInput[],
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
        minCorrectAnswers: trainingChapters.minCorrectAnswers,
        questions: quiz.questions,
      })
      .from(trainingChapters)
      .leftJoin(quiz, eq(trainingChapters.quizId, quiz.id))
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

    const questions = storedQuestions(currentChapter.questions);
    if (questions.length > 0 && !answers) {
      throw new ApiError(
        'Answer the quiz to finish this chapter',
        422,
        true,
        '',
        { code: 'QUIZ_ANSWERS_REQUIRED' },
      );
    }
    const quizResult =
      questions.length > 0
        ? markQuiz(questions, answers ?? [], currentChapter.minCorrectAnswers)
        : null;
    if (quizResult && !quizResult.passed) {
      return {
        courseId,
        completedChapterId: null,
        currentChapterId: chapterId,
        courseCompletedAt: null,
        quiz: quizResult,
      };
    }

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
      quiz: quizResult,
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
        if (procRows.length > 0) {
          await db
            .insert(procedureReviews)
            .values(
              procRows.map((proc) => ({
                employeeId,
                procedureId: proc.id,
                reviewedRevision: proc.contentRevision ?? 1,
                reviewedAt,
              })),
            )
            .onConflictDoUpdate({
              target: [
                procedureReviews.employeeId,
                procedureReviews.procedureId,
              ],
              set: {
                reviewedRevision: sql`excluded.reviewed_revision`,
                reviewedAt: sql`excluded.reviewed_at`,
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

export {
  exportTrainingProgressXlsx,
  getTrainingProgress,
  type TrainingProgressOptions,
} from './course-progress-report.service.ts';
