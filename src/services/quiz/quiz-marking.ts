import type { CheckAnswerInput } from '../../db/schema/quiz.schema.ts';

type StoredQuestion = Record<string, unknown>;

export type QuizResult = {
  score: number;
  total: number;
  required: number;
  passed: boolean;
};

/** Quiz questions are stored as JSON, so their shape is checked on every read. */
export function storedQuestions(questions: unknown): StoredQuestion[] {
  return Array.isArray(questions)
    ? questions.filter(
        (question): question is StoredQuestion =>
          Boolean(question) && typeof question === 'object',
      )
    : [];
}

/** The steps of an ordering question are stored in their correct order. */
export function correctStepOrder(question: StoredQuestion): string[] {
  return storedQuestions(question.sequenceItems).map((item) => String(item.id));
}

export function isAnswerCorrect(
  question: StoredQuestion,
  answer: CheckAnswerInput | undefined,
): boolean {
  if (!answer) return false;
  if (question.type === 'sequence') {
    const correct = correctStepOrder(question);
    const given = answer.sequenceOrder ?? [];
    return (
      correct.length > 0 &&
      given.length === correct.length &&
      given.every((id, index) => id === correct[index])
    );
  }
  return Boolean(
    answer.choiceId &&
    question.correctChoiceId &&
    answer.choiceId === String(question.correctChoiceId),
  );
}

/**
 * Marks a whole quiz. It walks the quiz's own questions, so an answer sent
 * twice counts once and a missing answer is wrong. Without a usable minimum the
 * pass mark is 70%, the same number the quiz page shows.
 */
export function markQuiz(
  questions: StoredQuestion[],
  answers: CheckAnswerInput[],
  minCorrectAnswers: number | null,
): QuizResult {
  const byQuestion = new Map(
    answers.map((answer) => [answer.questionId, answer]),
  );
  const total = questions.length;
  const score = questions.filter((question) =>
    isAnswerCorrect(question, byQuestion.get(String(question.id))),
  ).length;
  const required =
    minCorrectAnswers && minCorrectAnswers > 0 && minCorrectAnswers <= total
      ? minCorrectAnswers
      : Math.max(1, Math.ceil(total * 0.7));
  return { score, total, required, passed: score >= required };
}

/** Shuffles the steps, never leaving them in the correct order. */
function shuffledSteps(items: unknown[]): unknown[] {
  if (items.length < 2) return items;
  const shuffled = [...items];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  if (shuffled.every((item, index) => item === items[index])) {
    shuffled.push(shuffled.shift());
  }
  return shuffled;
}

/**
 * The questions as people who take the quiz may see them: no correct choice,
 * and ordering steps shuffled. `keepStepOrder` is for someone who has already
 * passed and is reviewing the quiz.
 */
export function questionsWithoutAnswers(
  questions: unknown,
  { keepStepOrder = false }: { keepStepOrder?: boolean } = {},
): StoredQuestion[] {
  return storedQuestions(questions).map((question) => {
    const { correctChoiceId: _answer, ...rest } = question;
    if (Array.isArray(rest.sequenceItems) && !keepStepOrder) {
      rest.sequenceItems = shuffledSteps(rest.sequenceItems);
    }
    return rest;
  });
}

/** Only the people who write quizzes may see the answers. */
export function canSeeQuizAnswers(req: {
  isSuperAdmin?: boolean | undefined;
  employee?: { role?: string | null } | undefined;
}): boolean {
  return Boolean(req.isSuperAdmin) || req.employee?.role === 'manager';
}

/** Removes the answers from chapters that carry their quiz. */
export function chaptersWithoutAnswers<
  T extends { quiz?: { questions?: unknown } | null },
>(chapters: T[]): T[] {
  return chapters.map((chapter) =>
    chapter.quiz
      ? {
          ...chapter,
          quiz: {
            ...chapter.quiz,
            questions: questionsWithoutAnswers(chapter.quiz.questions),
          },
        }
      : chapter,
  );
}
