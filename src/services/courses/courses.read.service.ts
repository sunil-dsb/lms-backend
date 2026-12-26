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
  trainingCourses,
  trainingChapters,
  quiz,
  type TrainingCourseStatus,
} from '../../db/index.ts';

import type { CourseListItem, CourseWithChapters } from './courses.shared.ts';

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

  if (versionCourses.length === 0) return [];

  const versionIds = versionCourses.map((c) => c.id);
  const allChapterRows = await db
    .select({
      chapter: trainingChapters,
      chapterQuiz: quiz,
    })
    .from(trainingChapters)
    .leftJoin(quiz, eq(trainingChapters.quizId, quiz.id))
    .where(inArray(trainingChapters.courseId, versionIds))
    .orderBy(asc(trainingChapters.number));

  const chaptersByCourse = new Map<string, CourseWithChapters['chapters']>();
  for (const r of allChapterRows) {
    const list = chaptersByCourse.get(r.chapter.courseId) ?? [];
    list.push({
      ...r.chapter,
      quiz: r.chapterQuiz
        ? {
            id: r.chapterQuiz.id,
            attached: true,
            questions: r.chapterQuiz.questions,
            minCorrectAnswers: r.chapter.minCorrectAnswers ?? null,
          }
        : null,
    });
    chaptersByCourse.set(r.chapter.courseId, list);
  }

  return versionCourses.map((course) => ({
    ...course,
    chapters: chaptersByCourse.get(course.id) ?? [],
  }));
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

  // Total count, paginated rows, and tab filter chip bucket counts run in parallel.
  const [countResult, rows, countsResult] = await Promise.all([
    db.select({ total: count() }).from(trainingCourses).where(whereClause),
    db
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
      .offset(offset),
    db
      .select({
        all: sql<number>`count(*) filter (where ${trainingCourses.status} <> 'archived')`,
        assigned: sql<number>`count(*) filter (where ${trainingCourses.status} <> 'archived' and ${trainingCourses.assignUsers} is not null and cardinality(${trainingCourses.assignUsers}) > 0)`,
        unassigned: sql<number>`count(*) filter (where ${trainingCourses.status} <> 'archived' and (${trainingCourses.assignUsers} is null or cardinality(${trainingCourses.assignUsers}) = 0))`,
        archived: sql<number>`count(*) filter (where ${trainingCourses.status} = 'archived')`,
      })
      .from(trainingCourses),
  ]);

  const total = countResult[0]?.total ?? 0;
  const countsRow = countsResult[0];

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
