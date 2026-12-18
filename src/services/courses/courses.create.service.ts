import ApiError from '../../shared/utils/ApiError.ts';
import { and, desc, asc, eq, inArray, sql } from 'drizzle-orm';

import { db } from '../../db/client.ts';
import {
  employees,
  trainingCourseAssignments,
  trainingCourses,
  trainingChapters,
  quiz,
  type TrainingChapter,
  type CreateCourseInput,
} from '../../db/index.ts';
import { logger } from '../../config/logger.ts';
import * as notificationsService from '../v1/notifications.service.ts';
import { recordAudit, type AuditActor } from '../audit/audit.service.ts';
import type { CourseWithChapters } from './courses.shared.ts';
import { assertChaptersHaveQuizQuestions } from './courses.shared.ts';

export async function syncCourseStationAssignments(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: any,
  courseId: string,
  stationIds: string[],
): Promise<void> {
  if (!stationIds || stationIds.length === 0) return;

  const [firstChapter] = await tx
    .select({ id: trainingChapters.id })
    .from(trainingChapters)
    .where(eq(trainingChapters.courseId, courseId))
    .orderBy(asc(trainingChapters.number))
    .limit(1);

  if (!firstChapter) return;

  const stationEmployees = await tx
    .select({ id: employees.id })
    .from(employees)
    .where(
      and(
        inArray(employees.status, ['active', 'pending']),
        sql`${employees.stationIds} && ARRAY[${sql.join(
          stationIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )}]`,
      ),
    );

  if (stationEmployees.length === 0) return;

  const [durationSource] = await tx
    .select({
      dueDate: trainingCourseAssignments.dueDate,
      assignedAt: trainingCourseAssignments.assignedAt,
    })
    .from(trainingCourseAssignments)
    .where(eq(trainingCourseAssignments.courseId, courseId))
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
  const defaultDue = new Date();
  defaultDue.setUTCDate(defaultDue.getUTCDate() + dueDays);
  const dueDateStr = defaultDue.toISOString().slice(0, 10);

  const empIds: string[] = stationEmployees.map((e: { id: string }) => e.id);

  for (const empId of empIds) {
    await tx
      .insert(trainingCourseAssignments)
      .values({
        courseId,
        employeeId: empId,
        dueDate: dueDateStr,
        isRequired: true,
        currentChapterId: firstChapter.id,
      })
      .onConflictDoNothing({
        target: [
          trainingCourseAssignments.courseId,
          trainingCourseAssignments.employeeId,
        ],
      });
  }

  const [course] = await tx
    .select({ assignUsers: trainingCourses.assignUsers })
    .from(trainingCourses)
    .where(eq(trainingCourses.id, courseId))
    .limit(1);

  const currentUsers = course?.assignUsers || [];
  const updatedUsers = Array.from(new Set([...currentUsers, ...empIds]));
  await tx
    .update(trainingCourses)
    .set({
      assignUsers: updatedUsers,
      updatedAt: new Date(),
    })
    .where(eq(trainingCourses.id, courseId));
}

/**
 * Creates a course and optionally its initial chapters in a single transaction.
 */
export async function createCourse(
  input: CreateCourseInput,
  actor: AuditActor,
): Promise<CourseWithChapters> {
  if (input.chapters.length > 0) {
    await assertChaptersHaveQuizQuestions(input.chapters);
  }
  const course = await db.transaction(async (tx) => {
    const [insertedCourse] = await tx
      .insert(trainingCourses)
      .values({
        titleEn: input.titleEn,
        titleEs: input.titleEs,
        purposeEn: input.purposeEn,
        purposeEs: input.purposeEs,
        coverImage: input.coverImage ?? null,
        assignUsers: input.assignUsers || [],
        stationIds: input.stationIds || [],
        status: 'published',
        createdBy: actor.userId || null,
      })
      .returning();

    if (!insertedCourse) {
      throw new ApiError('Failed to create training course', 500);
    }

    let insertedChapters: TrainingChapter[] = [];
    if (input.chapters && input.chapters.length > 0) {
      const chapterValues = input.chapters.map((ch, idx) => ({
        ...(ch.id ? { id: ch.id } : {}),
        courseId: insertedCourse.id,
        number: ch.number || idx + 1,
        titleEn: ch.titleEn,
        titleEs: ch.titleEs,
        subtitleEn: ch.subtitleEn || '',
        subtitleEs: ch.subtitleEs || '',
        blocks: ch.blocks || [],
        procedureId: ch.procedureId || null,
        quizId: ch.quizId || null,
        minCorrectAnswers: ch.minCorrectAnswers ?? null,
      }));

      insertedChapters = await tx
        .insert(trainingChapters)
        .values(chapterValues)
        .returning();
    }

    let finalChapters: CourseWithChapters['chapters'] = insertedChapters;
    if (insertedChapters.length > 0) {
      const chapterRows = await tx
        .select({
          chapter: trainingChapters,
          chapterQuiz: quiz,
        })
        .from(trainingChapters)
        .leftJoin(quiz, eq(trainingChapters.quizId, quiz.id))
        .where(eq(trainingChapters.courseId, insertedCourse.id))
        .orderBy(asc(trainingChapters.number));

      finalChapters = chapterRows.map((r) => ({
        ...r.chapter,
        quiz: r.chapterQuiz
          ? {
              id: r.chapterQuiz.id,
              attached: true,
              questions: r.chapterQuiz.questions,
              minCorrectAnswers: r.chapter.minCorrectAnswers ?? null,
            }
          : null,
      }));
    }

    if (
      insertedChapters.length > 0 &&
      input.stationIds &&
      input.stationIds.length > 0
    ) {
      await syncCourseStationAssignments(
        tx,
        insertedCourse.id,
        input.stationIds,
      );
    }

    logger.info(
      `Course "${insertedCourse.titleEn}" (${insertedCourse.id}) created by ${actor.userId || 'system'} with ${insertedChapters.length} chapters`,
    );

    await recordAudit({
      actor,
      executor: tx,
      itemType: 'course',
      itemId: insertedCourse.id,
      itemName: insertedCourse.titleEn,
      action: 'create',
      changes: {
        title: { from: null, to: insertedCourse.titleEn },
        status: { from: null, to: insertedCourse.status },
      },
    });

    return {
      ...insertedCourse,
      chapters: finalChapters,
    };
  });

  // Tell admins, managers, and supervisors that a new course exists.
  // Fire-and-forget so a slow email cannot block the create response.
  Promise.all([
    notificationsService.getSuperAdminUserIds(),
    db
      .select({ userId: employees.userId })
      .from(employees)
      .where(
        and(
          inArray(employees.role, ['manager', 'supervisor']),
          eq(employees.status, 'active'),
        ),
      ),
  ])
    .then(([adminUserIds, leaderRows]) => {
      const userIds = Array.from(
        new Set([
          ...adminUserIds,
          ...leaderRows
            .map((row) => row.userId)
            .filter((id): id is string => Boolean(id)),
        ]),
      );
      if (userIds.length === 0) return;
      return notificationsService.notifyMany(
        userIds,
        'course_created',
        {
          title: `New course created: ${course.titleEn}`,
          message: `"${course.titleEn}" has been created.`,
          actionUrl: `/admin/training/${course.id}`,
          metadata: {
            courseId: course.id,
            courseTitle: course.titleEn,
            createdBy: actor.userId ?? null,
            createdByName: actor.name ?? null,
          },
        },
        { idempotencyKey: `course_created:${course.id}` },
      );
    })
    .catch((err) => {
      logger.error(
        { err, courseId: course.id },
        'Failed to send course created notifications',
      );
    });

  return course;
}

/**
 * Retrieves a single course by its UUID with all attached chapters ordered by chapter number.
 */
