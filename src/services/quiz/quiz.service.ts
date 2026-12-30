import ApiError from '../../shared/utils/ApiError.ts';
import crypto from 'node:crypto';
import { desc, eq, count, ilike, or, and, ne } from 'drizzle-orm';
import {
  formatPaginatedResult,
  type PaginatedResult,
} from '../../shared/utils/pagination.ts';
import { db } from '../../db/client.ts';
import { quiz, procedures, type AuditChanges } from '../../db/index.ts';
import {
  type CreateQuizInput,
  createQuizInputSchema,
  type UpdateQuizInput,
  updateQuizInputSchema,
  type CheckAnswerInput,
  type CheckBatchAnswersInput,
  type Quiz,
  type QuizWithProcedure,
  type QuizProcedureSummary,
} from '../../db/schema/quiz.schema.ts';
import {
  recordAudit,
  diffChanges,
  isSameValue,
  summarizeQuestions,
  type AuditActor,
} from '../audit/audit.service.ts';

async function getProcedureForQuiz(
  quizId: string,
): Promise<QuizProcedureSummary | null> {
  const [proc] = await db
    .select({
      id: procedures.id,
      slug: procedures.slug,
      titleEn: procedures.titleEn,
      titleEs: procedures.titleEs,
      status: procedures.status,
    })
    .from(procedures)
    .where(eq(procedures.quizId, quizId))
    .limit(1);

  return proc ?? null;
}

export async function createQuiz(
  input: CreateQuizInput,
  actor: AuditActor,
): Promise<QuizWithProcedure> {
  // Validate questions schema properly
  const parsed = createQuizInputSchema.parse(input);

  const id = crypto.randomUUID();

  await db.insert(quiz).values({
    id,
    nameEn: parsed.nameEn,
    nameEs: parsed.nameEs,
    quizType: parsed.quizType || 'procedure',
    questions: parsed.questions,
    createdBy: actor.userId || null,
  });

  if (parsed.procedureId) {
    await db
      .update(procedures)
      .set({ quizId: id })
      .where(eq(procedures.id, parsed.procedureId));
  }

  const [created] = await db
    .select()
    .from(quiz)
    .where(eq(quiz.id, id))
    .limit(1);

  if (!created) {
    throw Object.assign(new ApiError('Inserted quiz not found', 500), {
      errorCode: 'INTERNAL_ERROR',
    });
  }

  await recordAudit({
    actor,
    itemType: 'quiz',
    itemId: id,
    itemName: created.nameEn,
    action: 'create',
    changes: {
      name: { from: null, to: created.nameEn },
      quizType: { from: null, to: created.quizType },
    },
  });

  const proc = await getProcedureForQuiz(id);

  return {
    ...created,
    procedureId: proc?.id ?? null,
    procedure: proc,
  };
}

export async function getQuiz(id: string): Promise<QuizWithProcedure> {
  const [row] = await db.select().from(quiz).where(eq(quiz.id, id)).limit(1);

  if (!row) {
    throw Object.assign(new ApiError('Quiz not found', 404), {
      errorCode: 'QUIZ_NOT_FOUND',
    });
  }

  const proc = await getProcedureForQuiz(id);

  return {
    ...row,
    procedureId: proc?.id ?? null,
    procedure: proc,
  };
}

export async function listQuizzes(
  page: number = 1,
  limit: number = 10,
  search?: string,
): Promise<PaginatedResult<QuizWithProcedure>> {
  const offset = (page - 1) * limit;
  const whereClause = search
    ? or(ilike(quiz.nameEn, `%${search}%`), ilike(quiz.nameEs, `%${search}%`))!
    : undefined;
  const [rows, [countRes]] = await Promise.all([
    db
      .select({
        quiz,
        procedure: {
          id: procedures.id,
          slug: procedures.slug,
          titleEn: procedures.titleEn,
          titleEs: procedures.titleEs,
          status: procedures.status,
        },
      })
      .from(quiz)
      .leftJoin(procedures, eq(procedures.quizId, quiz.id))
      .where(whereClause)
      .orderBy(desc(quiz.createdAt))
      .limit(limit)
      .offset(offset),
    db.select({ total: count() }).from(quiz).where(whereClause),
  ]);

  const items: QuizWithProcedure[] = rows.map((r) => ({
    ...(r.quiz as Quiz),
    procedureId: r.procedure?.id ?? null,
    procedure: r.procedure?.id ? r.procedure : null,
  }));

  return formatPaginatedResult(items, countRes?.total ?? 0, page, limit);
}

/**
 * Lightweight id → name/question lookup for audit-log references. Quiz
 * questions can be large, so the audit page must not page through the full
 * list endpoint just to resolve a handful of names and question labels.
 */
export async function listQuizRefs(): Promise<
  Array<{
    id: string;
    nameEn: string;
    nameEs: string;
    questions: string[];
  }>
> {
  const rows = await db
    .select({
      id: quiz.id,
      nameEn: quiz.nameEn,
      nameEs: quiz.nameEs,
      questions: quiz.questions,
    })
    .from(quiz)
    .orderBy(desc(quiz.createdAt));

  return rows.map((row) => ({
    id: row.id,
    nameEn: row.nameEn,
    nameEs: row.nameEs,
    questions: summarizeQuestions(row.questions),
  }));
}

export async function updateQuiz(
  id: string,
  input: UpdateQuizInput,
  actor: AuditActor,
): Promise<QuizWithProcedure> {
  const parsed = updateQuizInputSchema.parse(input);

  const [existing] = await db
    .select()
    .from(quiz)
    .where(eq(quiz.id, id))
    .limit(1);

  if (!existing) {
    throw Object.assign(new ApiError('Quiz not found', 404), {
      errorCode: 'QUIZ_NOT_FOUND',
    });
  }

  const updateData: Partial<typeof quiz.$inferInsert> = {};
  if (parsed.nameEn !== undefined) updateData.nameEn = parsed.nameEn;
  if (parsed.nameEs !== undefined) updateData.nameEs = parsed.nameEs;
  if (parsed.quizType !== undefined) updateData.quizType = parsed.quizType;
  if (parsed.questions !== undefined) updateData.questions = parsed.questions;

  let updated = existing;
  if (Object.keys(updateData).length > 0) {
    const [row] = await db
      .update(quiz)
      .set(updateData)
      .where(eq(quiz.id, id))
      .returning();
    if (row) updated = row;
  }

  if (parsed.procedureId !== undefined) {
    if (parsed.procedureId) {
      // Unlink any other procedure previously pointing to this quiz
      await db
        .update(procedures)
        .set({ quizId: null })
        .where(
          and(eq(procedures.quizId, id), ne(procedures.id, parsed.procedureId)),
        );
      // Link the new procedure
      await db
        .update(procedures)
        .set({ quizId: id })
        .where(eq(procedures.id, parsed.procedureId));
    } else {
      // Unlink
      await db
        .update(procedures)
        .set({ quizId: null })
        .where(eq(procedures.quizId, id));
    }
  }

  // Same rule as course updates: a save that moved nothing leaves no row.
  // Questions are diffed as summarized label lists — the raw JSON is the
  // whole quiz document, and a count would miss choice/answer edits.
  const changes: AuditChanges = {
    ...(diffChanges(existing, updated, ['nameEn', 'nameEs', 'quizType']) ?? {}),
  };
  const beforeQuestions = summarizeQuestions(existing.questions);
  const afterQuestions = summarizeQuestions(updated.questions);
  if (!isSameValue(beforeQuestions, afterQuestions)) {
    changes.questions = { from: beforeQuestions, to: afterQuestions };
  }
  if (Object.keys(changes).length > 0) {
    void recordAudit({
      actor,
      itemType: 'quiz',
      itemId: id,
      itemName: updated.nameEn,
      action: 'update',
      changes,
    });
  }

  const proc = await getProcedureForQuiz(id);

  return {
    ...updated,
    procedureId: proc?.id ?? null,
    procedure: proc,
  };
}

export async function deleteQuiz(id: string, actor: AuditActor): Promise<void> {
  const [existing] = await db
    .select()
    .from(quiz)
    .where(eq(quiz.id, id))
    .limit(1);

  if (!existing) {
    throw Object.assign(new ApiError('Quiz not found', 404), {
      errorCode: 'QUIZ_NOT_FOUND',
    });
  }

  // Unlink quiz from any procedures referencing it
  await db
    .update(procedures)
    .set({ quizId: null })
    .where(eq(procedures.quizId, id));

  const [deleted] = await db
    .delete(quiz)
    .where(eq(quiz.id, id))
    .returning({ id: quiz.id });

  if (!deleted) {
    throw Object.assign(new ApiError('Quiz not found', 404), {
      errorCode: 'QUIZ_NOT_FOUND',
    });
  }

  await recordAudit({
    actor,
    itemType: 'quiz',
    itemId: id,
    itemName: existing.nameEn,
    action: 'delete',
    changes: { name: { from: existing.nameEn, to: null } },
  });
}

export async function checkQuizAnswer(
  quizOrProcedureId: string,
  input: CheckAnswerInput,
): Promise<{
  questionId: string;
  isCorrect: boolean;
  type: 'sequence' | 'multiple_choice';
  totalSteps?: number;
}> {
  // First look for quiz by ID
  let targetQuiz: Quiz | undefined;

  const [foundById] = await db
    .select()
    .from(quiz)
    .where(eq(quiz.id, quizOrProcedureId))
    .limit(1);

  if (foundById) {
    targetQuiz = foundById;
  } else {
    // If not found by quiz ID, check if it's a procedure ID that has a quizId
    const [proc] = await db
      .select({ quizId: procedures.quizId })
      .from(procedures)
      .where(eq(procedures.id, quizOrProcedureId))
      .limit(1);

    if (proc?.quizId) {
      const [linkedQuiz] = await db
        .select()
        .from(quiz)
        .where(eq(quiz.id, proc.quizId))
        .limit(1);
      targetQuiz = linkedQuiz;
    }
  }

  if (!targetQuiz) {
    throw Object.assign(new ApiError('Quiz not found', 404), {
      errorCode: 'QUIZ_NOT_FOUND',
    });
  }

  const rawQuestions = Array.isArray(targetQuiz.questions)
    ? (targetQuiz.questions as Array<Record<string, unknown>>)
    : [];

  const foundQuestion = rawQuestions.find(
    (q) => String(q.id) === String(input.questionId),
  );

  if (!foundQuestion) {
    throw Object.assign(new ApiError('Question not found in quiz', 404), {
      errorCode: 'QUESTION_NOT_FOUND',
    });
  }

  const qType = foundQuestion.type || 'multiple_choice';

  if (qType === 'sequence') {
    const sequenceItems = Array.isArray(foundQuestion.sequenceItems)
      ? foundQuestion.sequenceItems
      : [];
    const correctOrder = sequenceItems.map((item: Record<string, unknown>) =>
      String(item.id),
    );
    const submittedOrder = Array.isArray(input.sequenceOrder)
      ? input.sequenceOrder.map(String)
      : [];

    const isCorrect =
      submittedOrder.length === correctOrder.length &&
      submittedOrder.length > 0 &&
      submittedOrder.every((id, idx) => id === correctOrder[idx]);

    return {
      questionId: input.questionId,
      isCorrect,
      type: 'sequence',
      totalSteps: correctOrder.length,
    };
  }

  // Multiple choice
  const isCorrect = Boolean(
    input.choiceId &&
    foundQuestion.correctChoiceId &&
    String(input.choiceId) === String(foundQuestion.correctChoiceId),
  );

  return {
    questionId: input.questionId,
    isCorrect,
    type: 'multiple_choice',
  };
}

export async function checkQuizBatchAnswers(
  quizOrProcedureId: string,
  input: CheckBatchAnswersInput,
): Promise<{
  score: number;
  total: number;
  results: Array<{
    questionId: string;
    isCorrect: boolean;
    type: 'sequence' | 'multiple_choice';
  }>;
}> {
  let targetQuiz: Quiz | undefined;

  const [foundById] = await db
    .select()
    .from(quiz)
    .where(eq(quiz.id, quizOrProcedureId))
    .limit(1);

  if (foundById) {
    targetQuiz = foundById;
  } else {
    const [proc] = await db
      .select({ quizId: procedures.quizId })
      .from(procedures)
      .where(eq(procedures.id, quizOrProcedureId))
      .limit(1);

    if (proc?.quizId) {
      const [linkedQuiz] = await db
        .select()
        .from(quiz)
        .where(eq(quiz.id, proc.quizId))
        .limit(1);
      targetQuiz = linkedQuiz;
    }
  }

  if (!targetQuiz) {
    throw Object.assign(new ApiError('Quiz not found', 404), {
      errorCode: 'QUIZ_NOT_FOUND',
    });
  }

  const rawQuestions = Array.isArray(targetQuiz.questions)
    ? (targetQuiz.questions as Array<Record<string, unknown>>)
    : [];

  const results: Array<{
    questionId: string;
    isCorrect: boolean;
    type: 'sequence' | 'multiple_choice';
  }> = [];

  for (const item of input.answers) {
    const foundQuestion = rawQuestions.find(
      (q) => String(q.id) === String(item.questionId),
    );

    if (!foundQuestion) {
      results.push({
        questionId: item.questionId,
        isCorrect: false,
        type: 'multiple_choice',
      });
      continue;
    }

    const qType = foundQuestion.type || 'multiple_choice';

    if (qType === 'sequence') {
      const sequenceItems = Array.isArray(foundQuestion.sequenceItems)
        ? foundQuestion.sequenceItems
        : [];
      const correctOrder = sequenceItems.map((s: Record<string, unknown>) =>
        String(s.id),
      );
      const submittedOrder = Array.isArray(item.sequenceOrder)
        ? item.sequenceOrder.map(String)
        : [];

      const isCorrect =
        submittedOrder.length === correctOrder.length &&
        submittedOrder.length > 0 &&
        submittedOrder.every((id, idx) => id === correctOrder[idx]);

      results.push({
        questionId: item.questionId,
        isCorrect,
        type: 'sequence',
      });
    } else {
      const isCorrect = Boolean(
        item.choiceId &&
        foundQuestion.correctChoiceId &&
        String(item.choiceId) === String(foundQuestion.correctChoiceId),
      );

      results.push({
        questionId: item.questionId,
        isCorrect,
        type: 'multiple_choice',
      });
    }
  }

  const score = results.filter((r) => r.isCorrect).length;

  return {
    score,
    total: results.length,
    results,
  };
}
