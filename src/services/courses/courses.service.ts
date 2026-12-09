import ApiError from '../../shared/utils/ApiError.ts';
import {
  SQL,
  and,
  desc,
  asc,
  eq,
  ilike,
  or,
  count,
  isNull,
  isNotNull,
  inArray,
  sql,
} from 'drizzle-orm';
import {
  formatPaginatedResult,
  type PaginatedResult,
} from '../../shared/utils/pagination.ts';
import { db } from '../../db/client.ts';
import {
  employees,
  trainingCourseAssignments,
  trainingCourses,
  trainingCourseRevisionHistory,
  trainingChapters,
  quiz,
  type AuditChanges,
  type ChapterInput,
  type Quiz,
  type TrainingCourse,
  type TrainingChapter,
  type CreateCourseInput,
  type UpdateCourseInput,
  type TrainingCourseStatus,
} from '../../db/index.ts';
import { logger } from '../../config/logger.ts';
import * as notificationsService from '../v1/notifications.service.ts';
import {
  recordAudit,
  diffChanges,
  summarizeBlocks,
  summarizeQuestions,
  chapterContentSnapshot,
  isSameValue,
  type AuditActor,
} from '../audit/audit.service.ts';

export interface ChapterQuizSummary {
  id: string;
  attached?: boolean;
  questions?: unknown;
  minCorrectAnswers?: number | null;
  quizType?: string;
  nameEn?: string;
  nameEs?: string;
}

export interface CourseWithChapters extends TrainingCourse {
  chapters: (TrainingChapter & { quiz?: ChapterQuizSummary | Quiz | null })[];
}

export interface CourseListItem extends TrainingCourse {
  chapterCount: number;
  assignedCount: number;
  quizCount?: number;
  hasQuiz?: boolean;
}

/**
 * Synchronizes course assignments for all employees belonging to the given stations.
 * Automatically marks the assignment as required, sets a 7-day due date, and assigns the first chapter.
 */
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
export async function getCourseById(id: string): Promise<CourseWithChapters> {
  const [course] = await db
    .select()
    .from(trainingCourses)
    .where(eq(trainingCourses.id, id))
    .limit(1);

  if (!course) {
    throw new ApiError('Training course not found', 404, true, '', {
      code: 'COURSE_NOT_FOUND',
    });
  }

  const chapterRows = await db
    .select({
      chapter: trainingChapters,
      chapterQuiz: quiz,
    })
    .from(trainingChapters)
    .leftJoin(quiz, eq(trainingChapters.quizId, quiz.id))
    .where(eq(trainingChapters.courseId, id))
    .orderBy(asc(trainingChapters.number));

  const chapters = chapterRows.map((r) => ({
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

  return {
    ...course,
    chapters,
  };
}

/**
 * Returns all versions sharing the same root course lineage.
 * Ordered newest version first.
 */
export async function getCourseVersions(
  courseId: string,
): Promise<CourseWithChapters[]> {
  const [current] = await db
    .select()
    .from(trainingCourses)
    .where(eq(trainingCourses.id, courseId))
    .limit(1);

  if (!current) {
    throw new ApiError('Training course not found', 404, true, '', {
      code: 'COURSE_NOT_FOUND',
    });
  }

  const rootId = current.rootCourseId ?? current.id;

  const versionCourses = await db
    .select()
    .from(trainingCourses)
    .where(
      or(
        eq(trainingCourses.id, rootId),
        eq(trainingCourses.rootCourseId, rootId),
      ),
    )
    .orderBy(desc(trainingCourses.version), desc(trainingCourses.updatedAt));

  return Promise.all(
    versionCourses.map(async (course) => {
      const chapterRows = await db
        .select({
          chapter: trainingChapters,
          chapterQuiz: quiz,
        })
        .from(trainingChapters)
        .leftJoin(quiz, eq(trainingChapters.quizId, quiz.id))
        .where(eq(trainingChapters.courseId, course.id))
        .orderBy(asc(trainingChapters.number));

      const chapters = chapterRows.map((r) => ({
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

      return {
        ...course,
        chapters,
      };
    }),
  );
}

/**
 * Lists courses with optional text search, status filtering, assignment filtering, and pagination.
 */
export async function listCourses(params: {
  search?: string | undefined;
  status?: TrainingCourseStatus | undefined;
  assignment?: 'all' | 'assigned' | 'unassigned' | undefined;
  employeeCourseIds?: string[] | undefined;
  page?: number | undefined;
  limit?: number | undefined;
}): Promise<PaginatedResult<CourseListItem>> {
  const {
    search,
    status,
    assignment,
    employeeCourseIds,
    page = 1,
    limit = 20,
  } = params;
  const offset = (page - 1) * limit;

  const conditions: SQL[] = [];

  if (status) {
    conditions.push(eq(trainingCourses.status, status));
  }

  if (employeeCourseIds !== undefined) {
    conditions.push(
      employeeCourseIds.length > 0
        ? inArray(trainingCourses.id, employeeCourseIds)
        : sql`false`,
    );
  }

  if (assignment === 'assigned') {
    conditions.push(
      and(
        isNotNull(trainingCourses.assignUsers),
        sql`cardinality(${trainingCourses.assignUsers}) > 0`,
      )!,
    );
  } else if (assignment === 'unassigned') {
    conditions.push(
      or(
        isNull(trainingCourses.assignUsers),
        sql`cardinality(${trainingCourses.assignUsers}) = 0`,
      )!,
    );
  }

  if (search && search.trim().length > 0) {
    const term = `%${search.trim()}%`;
    conditions.push(
      or(
        ilike(trainingCourses.titleEn, term),
        ilike(trainingCourses.titleEs, term),
        ilike(trainingCourses.purposeEn, term),
        ilike(trainingCourses.purposeEs, term),
      )!,
    );
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  // Total count
  const countResult = await db
    .select({ total: count() })
    .from(trainingCourses)
    .where(whereClause);
  const total = countResult[0]?.total ?? 0;

  // Rows with chapter count & quiz count
  const rows = await db
    .select({
      course: trainingCourses,
      chapterCount: count(trainingChapters.id),
      quizCount: count(trainingChapters.quizId),
    })
    .from(trainingCourses)
    .leftJoin(
      trainingChapters,
      eq(trainingCourses.id, trainingChapters.courseId),
    )
    .where(whereClause)
    .groupBy(trainingCourses.id)
    .orderBy(desc(trainingCourses.updatedAt))
    .limit(limit)
    .offset(offset);

  const items: CourseListItem[] = rows.map((r) => {
    const users = Array.isArray(r.course.assignUsers)
      ? r.course.assignUsers
      : [];
    return {
      ...r.course,
      chapterCount: Number(r.chapterCount),
      quizCount: Number(r.quizCount),
      hasQuiz: Number(r.quizCount) > 0,
      assignedCount: users.length,
    };
  });

  // Bucket counts for the Courses tab filter chips (all / assigned /
  // unassigned / archived) — one filtered-count query so the chips can stay
  // right while the page itself only fetches the visible bucket's rows.
  const [countsRow] = await db
    .select({
      all: sql<number>`count(*) filter (where ${trainingCourses.status} <> 'archived')`,
      assigned: sql<number>`count(*) filter (where ${trainingCourses.status} <> 'archived' and ${trainingCourses.assignUsers} is not null and cardinality(${trainingCourses.assignUsers}) > 0)`,
      unassigned: sql<number>`count(*) filter (where ${trainingCourses.status} <> 'archived' and (${trainingCourses.assignUsers} is null or cardinality(${trainingCourses.assignUsers}) = 0))`,
      archived: sql<number>`count(*) filter (where ${trainingCourses.status} = 'archived')`,
    })
    .from(trainingCourses);
  const counts = {
    all: Number(countsRow?.all ?? 0),
    assigned: Number(countsRow?.assigned ?? 0),
    unassigned: Number(countsRow?.unassigned ?? 0),
    archived: Number(countsRow?.archived ?? 0),
  };

  return {
    ...formatPaginatedResult(items, Number(total), page, limit),
    counts,
  } as PaginatedResult<CourseListItem> & { counts: typeof counts };
}

/**
 * Updates course metadata and optionally replaces the chapter set in a single transaction.
 */
export async function updateCourse(
  id: string,
  input: UpdateCourseInput,
  actor: AuditActor,
): Promise<CourseWithChapters> {
  if (input.chapters && input.chapters.length > 0) {
    await assertChaptersHaveQuizQuestions(input.chapters);
  }
  const transactionResult = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(trainingCourses)
      .where(eq(trainingCourses.id, id))
      .limit(1);

    if (!existing) {
      throw new ApiError('Training course not found', 404, true, '', {
        code: 'COURSE_NOT_FOUND',
      });
    }

    const updateTimestamp = new Date();
    const updateValues: Partial<typeof trainingCourses.$inferInsert> = {
      updatedAt: updateTimestamp,
    };

    if (input.titleEn !== undefined) updateValues.titleEn = input.titleEn;
    if (input.titleEs !== undefined) updateValues.titleEs = input.titleEs;
    if (input.purposeEn !== undefined) updateValues.purposeEn = input.purposeEn;
    if (input.purposeEs !== undefined) updateValues.purposeEs = input.purposeEs;
    if (input.assignUsers !== undefined)
      updateValues.assignUsers = input.assignUsers;
    if (input.stationIds !== undefined)
      updateValues.stationIds = input.stationIds;
    const rootCourseId = existing.rootCourseId ?? existing.id;
    if (input.createNewVersion === true) {
      updateValues.version = (existing.version ?? 1) + 1;
      updateValues.rootCourseId = rootCourseId;

      // Archive previous version state in a new trainingCourses entry
      const archiveCourseId = crypto.randomUUID();
      await tx.insert(trainingCourses).values({
        id: archiveCourseId,
        titleEn: existing.titleEn,
        titleEs: existing.titleEs,
        purposeEn: existing.purposeEn,
        purposeEs: existing.purposeEs,
        status: 'archived',
        version: existing.version ?? 1,
        rootCourseId: rootCourseId,
        changeSummaryEn: existing.changeSummaryEn,
        changeSummaryEs: existing.changeSummaryEs,
        assignUsers: existing.assignUsers,
        stationIds: existing.stationIds,
        locationIds: existing.locationIds,
        jobIds: existing.jobIds,
        createdBy: existing.createdBy,
        createdAt: existing.createdAt,
        updatedAt: new Date(),
      });

      // Clone existing chapters to the archived course
      const existingChapters = await tx
        .select()
        .from(trainingChapters)
        .where(eq(trainingChapters.courseId, id));

      if (existingChapters.length > 0) {
        await tx.insert(trainingChapters).values(
          existingChapters.map((ch) => ({
            id: crypto.randomUUID(),
            courseId: archiveCourseId,
            number: ch.number,
            titleEn: ch.titleEn,
            titleEs: ch.titleEs,
            subtitleEn: ch.subtitleEn,
            subtitleEs: ch.subtitleEs,
            blocks: ch.blocks,
            previousBlocks: ch.previousBlocks,
            procedureId: ch.procedureId,
            quizId: ch.quizId,
            minCorrectAnswers: ch.minCorrectAnswers,
          })),
        );
      }
    }
    if (input.changeSummaryEn !== undefined) {
      updateValues.changeSummaryEn = input.changeSummaryEn;
    }
    if (input.changeSummaryEs !== undefined) {
      updateValues.changeSummaryEs = input.changeSummaryEs;
    }

    const [updatedCourse] = await tx
      .update(trainingCourses)
      .set(updateValues)
      .where(eq(trainingCourses.id, id))
      .returning();

    if (!updatedCourse) {
      throw new ApiError('Failed to update training course', 500);
    }

    // If chapters are supplied, sync them (delete and reinsert to keep ordering consistent).
    // Snapshot the old set first: the delete destroys the only "before"
    // state the audit diff could compare against (block edits live here).
    let chapterChanges: AuditChanges = {};
    let beforeChapters: BeforeChapter[] = [];
    if (input.chapters !== undefined) {
      beforeChapters = await tx
        .select({
          id: trainingChapters.id,
          number: trainingChapters.number,
          titleEn: trainingChapters.titleEn,
          titleEs: trainingChapters.titleEs,
          subtitleEn: trainingChapters.subtitleEn,
          subtitleEs: trainingChapters.subtitleEs,
          blocks: trainingChapters.blocks,
          previousBlocks: trainingChapters.previousBlocks,
          contentRevision: trainingChapters.contentRevision,
          procedureId: trainingChapters.procedureId,
          quizId: trainingChapters.quizId,
          minCorrectAnswers: trainingChapters.minCorrectAnswers,
          updatedAt: trainingChapters.updatedAt,
        })
        .from(trainingChapters)
        .where(eq(trainingChapters.courseId, id));

      await tx
        .delete(trainingChapters)
        .where(eq(trainingChapters.courseId, id));

      if (input.chapters.length > 0) {
        const chapterValues = input.chapters.map((ch, idx) => {
          const chapterNumber = ch.number || idx + 1;
          const previous =
            (ch.id
              ? beforeChapters.find((item) => item.id === ch.id)
              : undefined) ??
            beforeChapters.find((item) => item.number === chapterNumber);
          const nextContent = {
            number: chapterNumber,
            titleEn: ch.titleEn,
            titleEs: ch.titleEs,
            subtitleEn: ch.subtitleEn || '',
            subtitleEs: ch.subtitleEs || '',
            blocks: ch.blocks || [],
            procedureId: ch.procedureId || null,
            quizId: ch.quizId || null,
            minCorrectAnswers: ch.minCorrectAnswers ?? null,
          };
          const unchanged =
            previous &&
            Object.keys(nextContent).every(
              (key) =>
                JSON.stringify(nextContent[key as keyof typeof nextContent]) ===
                JSON.stringify(previous[key as keyof typeof previous]),
            );
          return {
            ...(ch.id ? { id: ch.id } : {}),
            courseId: id,
            ...nextContent,
            contentRevision: unchanged
              ? (previous?.contentRevision ?? 1)
              : (existing.contentRevision ?? 1) + 1,
            previousBlocks:
              previous &&
              JSON.stringify(nextContent.blocks) !==
                JSON.stringify(previous.blocks)
                ? previous.blocks
                : (previous?.previousBlocks ?? null),
            updatedAt: unchanged ? previous.updatedAt : updateTimestamp,
          };
        });

        await tx.insert(trainingChapters).values(chapterValues);

        const [firstCh] = await tx
          .select({ id: trainingChapters.id })
          .from(trainingChapters)
          .where(eq(trainingChapters.courseId, id))
          .orderBy(asc(trainingChapters.number))
          .limit(1);

        if (firstCh) {
          await tx
            .update(trainingCourseAssignments)
            .set({ currentChapterId: firstCh.id })
            .where(
              and(
                eq(trainingCourseAssignments.courseId, id),
                isNull(trainingCourseAssignments.courseCompletedAt),
                isNull(trainingCourseAssignments.currentChapterId),
              ),
            );
        }
      }

      chapterChanges = diffChapterSet(
        beforeChapters,
        input.chapters,
        await loadChapterQuizQuestions(tx, beforeChapters, input.chapters),
      );
    }

    const currentChapterRows = await tx
      .select({
        chapter: trainingChapters,
        chapterQuiz: quiz,
      })
      .from(trainingChapters)
      .leftJoin(quiz, eq(trainingChapters.quizId, quiz.id))
      .where(eq(trainingChapters.courseId, id))
      .orderBy(asc(trainingChapters.number));

    const currentChapters = currentChapterRows.map((r) => ({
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

    const effectiveStationIds =
      input.stationIds !== undefined ? input.stationIds : existing.stationIds;
    if (effectiveStationIds && effectiveStationIds.length > 0) {
      await syncCourseStationAssignments(tx, id, effectiveStationIds);
    }

    logger.info(
      `Course "${updatedCourse.titleEn}" (${id}) updated by ${actor.userId || 'system'}`,
    );

    const courseChanges =
      diffChanges(
        existing as unknown as Record<string, unknown>,
        updatedCourse as unknown as Record<string, unknown>,
        [
          'titleEn',
          'titleEs',
          'purposeEn',
          'purposeEs',
          'changeSummaryEn',
          'changeSummaryEs',
          'status',
          'assignUsers',
          'stationIds',
        ],
      ) ?? {};
    const changes: AuditChanges = { ...courseChanges, ...chapterChanges };
    const chapterContentChanged =
      input.chapters !== undefined &&
      hasChapterContentChanged(beforeChapters, input.chapters);
    const courseContentChanged =
      chapterContentChanged ||
      ['titleEn', 'titleEs', 'purposeEn', 'purposeEs'].some((field) =>
        Object.hasOwn(courseChanges, field),
      );
    const contentRevision =
      (existing.contentRevision ?? 1) + (courseContentChanged ? 1 : 0);
    const [assignmentCount] = await tx
      .select({ count: count() })
      .from(trainingCourseAssignments)
      .where(eq(trainingCourseAssignments.courseId, id));
    const hasAssignedEmployees = (assignmentCount?.count ?? 0) > 0;
    if (courseContentChanged) {
      await tx
        .update(trainingCourses)
        .set({ contentRevision })
        .where(eq(trainingCourses.id, id));
    }
    if (chapterContentChanged && hasAssignedEmployees) {
      await tx.insert(trainingCourseRevisionHistory).values({
        courseId: id,
        revision: contentRevision,
        previousChapters: beforeChapters.map((chapter) => ({
          id: chapter.id,
          number: chapter.number,
          titleEn: chapter.titleEn,
          titleEs: chapter.titleEs,
          subtitleEn: chapter.subtitleEn,
          subtitleEs: chapter.subtitleEs,
          blocks: chapter.blocks,
          procedureId: chapter.procedureId,
          quizId: chapter.quizId,
          minCorrectAnswers: chapter.minCorrectAnswers,
        })),
      });
    }

    const hasChangeSummary = Boolean(
      input.changeSummaryEn?.trim() || input.changeSummaryEs?.trim(),
    );
    if (
      (input.createNewVersion === true ||
        (courseContentChanged && hasAssignedEmployees)) &&
      !hasChangeSummary
    ) {
      throw new ApiError(
        'Add a short change summary before publishing course updates',
        400,
        true,
        '',
        { code: 'COURSE_CHANGE_SUMMARY_REQUIRED' },
      );
    }

    // Keep completed courses complete and record when their content changed.
    // The employee sees the change note without losing chapter progress.
    if (input.createNewVersion === true || courseContentChanged) {
      await tx
        .update(trainingCourseAssignments)
        .set({
          needsRetake: false,
          reassignedAt: updateTimestamp,
        })
        .where(
          and(
            eq(trainingCourseAssignments.courseId, id),
            isNotNull(trainingCourseAssignments.courseCompletedAt),
          ),
        );
    }

    // No-op saves (nothing moved in the diff) leave no trace: an "update"
    // row with no field-level changes is noise in the log.
    if (Object.keys(changes).length > 0) {
      await recordAudit({
        actor,
        executor: tx,
        itemType: 'course',
        itemId: id,
        itemName: updatedCourse.titleEn,
        action: 'update',
        changes,
      });
    }

    return {
      course: {
        ...updatedCourse,
        contentRevision,
        chapters: currentChapters,
      },
      notifyContentUpdate: courseContentChanged,
    };
  });

  const savedCourse = transactionResult.course;

  // Notify current assignees when course content or chapters actually changed.
  // Due-date changes are handled separately in updateAssignmentDueDates().
  // Courses have no draft state (always 'published' or 'archived'), so any
  // content edit to a live course is visible to learners immediately.
  if (transactionResult.notifyContentUpdate) {
    Promise.all([
      db
        .select({ userId: employees.userId })
        .from(trainingCourseAssignments)
        .innerJoin(
          employees,
          eq(trainingCourseAssignments.employeeId, employees.id),
        )
        .where(eq(trainingCourseAssignments.courseId, id)),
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
      .then(([assigneeRows, oversightRows, adminUserIds]) => {
        const userIds = Array.from(
          new Set([
            ...assigneeRows
              .map((r) => r.userId)
              .filter((uid): uid is string => Boolean(uid)),
            ...oversightRows
              .map((r) => r.userId)
              .filter((uid): uid is string => Boolean(uid)),
            ...adminUserIds,
          ]),
        );
        if (userIds.length === 0) return;
        return notificationsService.notifyMany(
          userIds,
          'course_updated',
          {
            title: `Course updated: ${savedCourse.titleEn}`,
            message: `"${savedCourse.titleEn}" has been updated. Please review the changes.`,
            actionUrl: `/courses/${id}`,
            metadata: {
              courseId: id,
              courseTitle: savedCourse.titleEn,
              changeType: 'content',
              contentRevision: savedCourse.contentRevision,
            },
          },
          {
            idempotencyKey: `course_content_update:${id}:${savedCourse.contentRevision}`,
          },
        );
      })
      .catch((err) => {
        logger.error(
          { err, courseId: id },
          'Failed to send course content update notifications',
        );
      });
  }

  return savedCourse;
}

/** Every saved course chapter must resolve to a quiz containing at least one question. */
async function assertChaptersHaveQuizQuestions(
  chapters: ChapterInput[],
): Promise<void> {
  const quizIds = Array.from(
    new Set(
      chapters
        .map((chapter) => chapter.quizId)
        .filter((id): id is string => Boolean(id)),
    ),
  );
  const quizzes = quizIds.length
    ? await db
        .select({ id: quiz.id, questions: quiz.questions })
        .from(quiz)
        .where(inArray(quiz.id, quizIds))
    : [];
  const quizzesWithQuestions = new Set(
    quizzes
      .filter(
        (item) => Array.isArray(item.questions) && item.questions.length > 0,
      )
      .map((item) => item.id),
  );

  const invalidChapters = chapters
    .map((chapter, index) => ({
      chapter,
      number: chapter.number || index + 1,
      quizId: chapter.quizId,
    }))
    .filter((item) => !item.quizId || !quizzesWithQuestions.has(item.quizId));

  if (invalidChapters.length > 0) {
    throw new ApiError(
      'Every course chapter must have a quiz with at least one question.',
      400,
      true,
      '',
      invalidChapters.map((item) => ({
        field: 'chapters',
        message: `Chapter ${item.number} must have a quiz with at least one question.`,
      })),
    );
  }
}

/**
 * Sets course status to 'archived'.
 */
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
  if (existing.status !== 'archived') {
    db.select({ userId: employees.userId })
      .from(trainingCourseAssignments)
      .innerJoin(
        employees,
        eq(trainingCourseAssignments.employeeId, employees.id),
      )
      .where(eq(trainingCourseAssignments.courseId, id))
      .then((rows) => {
        const userIds = rows
          .map((r) => r.userId)
          .filter((uid): uid is string => Boolean(uid));
        if (userIds.length === 0) return;
        return notificationsService.notifyMany(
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
        );
      })
      .catch((err) => {
        logger.error(
          { err, courseId: id },
          'Failed to send course archived notifications',
        );
      });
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
}

/** The chapter snapshot updateCourse takes before it deletes the old set. */
type BeforeChapter = {
  id: string;
  number: number;
  titleEn: string;
  titleEs: string;
  subtitleEn: string;
  subtitleEs: string;
  blocks: unknown[];
  previousBlocks: unknown[] | null;
  contentRevision: number;
  procedureId: string | null;
  quizId: string | null;
  minCorrectAnswers: number | null;
  updatedAt: Date;
};

/** Compare persisted course content, not the shortened labels used by audit logs. */
function hasChapterContentChanged(
  before: BeforeChapter[],
  after: ChapterInput[],
): boolean {
  const matched = new Set<string>();

  for (const [index, chapter] of after.entries()) {
    const previous =
      (chapter.id
        ? before.find((item) => item.id === chapter.id)
        : undefined) ?? before.find((item) => item.number === chapter.number);
    if (!previous) return true;
    matched.add(previous.id);

    const nextContent = {
      number: chapter.number || index + 1,
      titleEn: chapter.titleEn,
      titleEs: chapter.titleEs,
      subtitleEn: chapter.subtitleEn || '',
      subtitleEs: chapter.subtitleEs || '',
      blocks: chapter.blocks || [],
      procedureId: chapter.procedureId || null,
      quizId: chapter.quizId || null,
      minCorrectAnswers: chapter.minCorrectAnswers ?? null,
    };
    const previousContent = {
      number: previous.number,
      titleEn: previous.titleEn,
      titleEs: previous.titleEs,
      subtitleEn: previous.subtitleEn,
      subtitleEs: previous.subtitleEs,
      blocks: previous.blocks,
      procedureId: previous.procedureId,
      quizId: previous.quizId,
      minCorrectAnswers: previous.minCorrectAnswers,
    };
    if (!isSameValue(previousContent, nextContent)) return true;
  }

  return matched.size !== before.length;
}

/**
 * Question labels for every quiz referenced by the old and new chapter sets.
 * Course saves often replace a chapter quiz with a freshly created row, so
 * the audit compares quiz *content* (not opaque quiz ids) to say which
 * questions were added, edited or removed.
 */
async function loadChapterQuizQuestions(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: any,
  before: BeforeChapter[],
  after: ChapterInput[],
): Promise<Map<string, string[]>> {
  const ids = [
    ...before.map((chapter) => chapter.quizId),
    ...after.map((chapter) => chapter.quizId),
  ].filter((id): id is string => Boolean(id));

  const summaries = new Map<string, string[]>();
  if (ids.length === 0) return summaries;

  const rows = await tx
    .select({ id: quiz.id, questions: quiz.questions })
    .from(quiz)
    .where(inArray(quiz.id, [...new Set(ids)]));

  for (const row of rows) {
    summaries.set(row.id, summarizeQuestions(row.questions));
  }
  return summaries;
}

/**
 * Field-level diff of a chapter-set replacement (updateCourse deletes and
 * reinserts every chapter, so nothing downstream can see what moved — block
 * edits used to audit as "No field-level changes recorded").
 *
 * Old→new pairs by client id first (chapters keep their id across the
 * delete+reinsert), then by chapter number for id-less rows, so a client
 * that regenerates ids still gets a positional diff instead of "everything
 * deleted, everything added". Blocks are stored as one short label per block:
 * the raw JSON is the whole document body, far too big for an audit row.
 * Keys look like `Chapter “Intro” · blocks`; the UI splits on ` · ` and
 * localizes the tail.
 */
function diffChapterSet(
  before: BeforeChapter[],
  after: ChapterInput[],
  quizQuestionsById: Map<string, string[]> = new Map(),
): AuditChanges {
  const changes: AuditChanges = {};

  const pairs: Array<{ b: BeforeChapter; a: ChapterInput }> = [];
  const usedBefore = new Set<string>();
  const usedAfter = new Set<ChapterInput>();

  const beforeById = new Map(before.map((b) => [b.id, b]));
  for (const a of after) {
    const b = a.id ? beforeById.get(a.id) : undefined;
    if (b && !usedBefore.has(b.id)) {
      pairs.push({ b, a });
      usedBefore.add(b.id);
      usedAfter.add(a);
    }
  }
  for (const b of before) {
    if (usedBefore.has(b.id)) continue;
    const a = after.find((c) => !usedAfter.has(c) && c.number === b.number);
    if (a) {
      pairs.push({ b, a });
      usedBefore.add(b.id);
      usedAfter.add(a);
    }
  }

  // One key per chapter; chapter titles can repeat, so fall back to
  // (#2), (#3)… rather than silently dropping a change.
  const chapterKey = (title: string, field: string): string => {
    const base = `Chapter “${title.trim() || 'Untitled'}” · ${field}`;
    let key = base;
    let n = 2;
    while (key in changes) key = `${base} (#${n++})`;
    return key;
  };
  const put = (
    title: string,
    field: string,
    from: unknown,
    to: unknown,
  ): void => {
    if (isSameValue(from, to)) return;
    changes[chapterKey(title, field)] = { from, to };
  };

  // A chapter quiz is often re-created on save. Auditing the raw quiz id
  // showed two UUIDs and told the reviewer nothing; compare the question
  // labels instead so the entry says which questions were added, edited or
  // removed. A re-created quiz with identical questions records nothing.
  const putQuizQuestions = (
    title: string,
    fromQuizId: string | null | undefined,
    toQuizId: string | null | undefined,
  ): void => {
    if (isSameValue(fromQuizId, toQuizId)) return;
    const from = fromQuizId ? (quizQuestionsById.get(fromQuizId) ?? []) : [];
    const to = toQuizId ? (quizQuestionsById.get(toQuizId) ?? []) : [];
    if (isSameValue(from, to)) return;
    changes[chapterKey(title, 'quizQuestions')] = { from, to };
  };

  for (const { b, a } of pairs) {
    const title = a.titleEn || b.titleEn;
    put(title, 'titleEn', b.titleEn, a.titleEn);
    put(title, 'titleEs', b.titleEs, a.titleEs);
    put(title, 'subtitleEn', b.subtitleEn, a.subtitleEn);
    put(title, 'subtitleEs', b.subtitleEs, a.subtitleEs);
    put(title, 'position', b.number, a.number);
    // Compare and store the labels: the label list is stable across client
    // re-serialization (key order) and is exactly what the UI can render.
    put(
      title,
      'blocks',
      summarizeBlocks(b.blocks),
      summarizeBlocks(a.blocks || []),
    );
    // The chapter row also carries the procedure link and the quiz wiring —
    // without these a course save that only attaches/detaches a procedure or
    // quiz audited as an update with no field-level changes.
    put(title, 'procedureId', b.procedureId, a.procedureId);
    putQuizQuestions(title, b.quizId, a.quizId);
    put(title, 'minCorrectAnswers', b.minCorrectAnswers, a.minCorrectAnswers);
  }

  for (const b of before) {
    if (usedBefore.has(b.id)) continue;
    changes[chapterKey(b.titleEn, 'removed')] = {
      from: chapterContentSnapshot(b.titleEn, b.blocks),
      to: null,
    };
  }
  for (const a of after) {
    if (usedAfter.has(a)) continue;
    changes[chapterKey(a.titleEn, 'added')] = {
      from: null,
      to: chapterContentSnapshot(a.titleEn, a.blocks || []),
    };
  }

  return changes;
}
