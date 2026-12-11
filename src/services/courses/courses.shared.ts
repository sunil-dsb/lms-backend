import ApiError from '../../shared/utils/ApiError.ts';
import { inArray } from 'drizzle-orm';

import { db } from '../../db/client.ts';
import {
  quiz,
  type AuditChanges,
  type ChapterInput,
  type Quiz,
  type TrainingCourse,
  type TrainingChapter,
} from '../../db/index.ts';

import {
  summarizeBlocks,
  summarizeQuestions,
  chapterContentSnapshot,
  isSameValue,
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

export type BeforeChapter = {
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

export async function assertChaptersHaveQuizQuestions(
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

export function hasChapterContentChanged(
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
export async function loadChapterQuizQuestions(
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
export function diffChapterSet(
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
