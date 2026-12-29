import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq, inArray } from 'drizzle-orm';
import { hashPassword } from 'better-auth/crypto';
import app from '../../src/app.ts';
import config from '../../src/config/index.ts';
import { closeDb, db } from '../../src/db/client.ts';
import {
  account,
  employees,
  procedures,
  quiz,
  trainingChapters,
  trainingCourseAssignments,
  trainingCourses,
} from '../../src/db/index.ts';
import { createProcedure } from '../../src/services/procedures/procedures.create.service.ts';
import { createTestFixture, testBlocks, type TestFixture } from './helpers.ts';

const text = (value: string) => ({ en: value, es: value });
const choice = (n: number) => ({
  id: `q${n}`,
  type: 'multiple_choice',
  prompt: text(`Question ${n}`),
  question: text(`Question ${n}`),
  choices: ['a', 'b', 'c'].map((id) => ({ id, label: text(id) })),
  correctChoiceId: 'b',
});
const steps = ['s1', 's2', 's3', 's4'];
const ordering = {
  id: 'order',
  type: 'sequence',
  prompt: text('Put in order'),
  question: text('Put in order'),
  sequenceItems: steps.map((id) => ({ id, label: text(id) })),
};
// Three choice questions and one ordering question: 70% of 4 is 3.
const questions = [choice(1), choice(2), choice(3), ordering];
const right = (n: number) => ({ questionId: `q${n}`, choiceId: 'b' });
const wrong = (n: number) => ({ questionId: `q${n}`, choiceId: 'a' });
const rightOrder = { questionId: 'order', sequenceOrder: steps };

describe('chapter quizzes are marked by the server', () => {
  let fixture: TestFixture;
  let server: Server;
  let base = '';
  let courseId = '';
  let chapterIds: string[] = [];
  let courseQuizId = '';
  let practiceQuizId = '';
  let procedureId = '';
  const cookies: Record<string, string> = {};
  type Who = 'empA' | 'supervisor' | 'manager';

  const request = (who: string, method: string, path: string, body?: object) =>
    fetch(`${base}/api/v1${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Origin: config.frontendBaseUrl,
        cookie: cookies[who] ?? '',
      },
      ...(body && { body: JSON.stringify(body) }),
    });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const get = async (who: string, path: string): Promise<any> => {
    const res = await request(who, 'GET', path);
    assert.equal(res.status, 200, `${who} ${path}`);
    return ((await res.json()) as { data: unknown }).data;
  };
  const finish = async (index: number, answers?: object[], who = 'empA') => {
    const res = await request(
      who,
      'POST',
      `/courses/${courseId}/chapters/${chapterIds[index]}/complete`,
      answers ? { answers } : {},
    );
    const json = (await res.json()) as {
      data?: {
        completedChapterId: string | null;
        courseCompletedAt: string | null;
        quiz: object | null;
      };
      code?: string;
    };
    return { status: res.status, ...json };
  };
  const progress = async (who: Who = 'empA') => {
    const [row] = await db
      .select()
      .from(trainingCourseAssignments)
      .where(
        and(
          eq(trainingCourseAssignments.courseId, courseId),
          eq(trainingCourseAssignments.employeeId, fixture[who].id),
        ),
      );
    return row!;
  };
  const complete = (who: Who) =>
    db
      .update(trainingCourseAssignments)
      .set({ courseCompletedAt: new Date(), currentChapterId: null })
      .where(
        and(
          eq(trainingCourseAssignments.courseId, courseId),
          eq(trainingCourseAssignments.employeeId, fixture[who].id),
        ),
      );
  const setMinimum = (minCorrectAnswers: number) =>
    db
      .update(trainingChapters)
      .set({ minCorrectAnswers })
      .where(eq(trainingChapters.id, chapterIds[0]!));
  const practise = (who: Who, answer: object, id = practiceQuizId) =>
    request(who, 'POST', `/quizzes/${id}/check-answer`, answer);

  before(async () => {
    fixture = await createTestFixture();
    // A course quiz is a copy of the procedure's quiz with the same question ids.
    const rows = await db
      .insert(quiz)
      .values([
        { nameEn: 'P', nameEs: 'P', quizType: 'procedure', questions },
        { nameEn: 'C', nameEs: 'C', quizType: 'course', questions },
      ])
      .returning({ id: quiz.id });
    practiceQuizId = rows[0]!.id;
    courseQuizId = rows[1]!.id;
    const procedure = await createProcedure(
      {
        titleEn: `Quiz ${fixture.tag}`,
        titleEs: `Quiz ${fixture.tag}`,
        purposeEn: 'p',
        purposeEs: 'p',
        subcategoryId: fixture.subcategoryId,
        status: 'published',
        showInListing: false,
        stationIds: [fixture.stationAId],
        assignUsers: [],
        bodyEn: testBlocks('Step 1'),
        bodyEs: testBlocks('Paso 1'),
      },
      fixture.adminActor,
    );
    procedureId = procedure.id;
    fixture.trackProcedure(procedureId);
    await db
      .update(procedures)
      .set({ quizId: practiceQuizId })
      .where(eq(procedures.id, procedureId));

    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const password = 'Str0ng-password!';
    const hash = await hashPassword(password);
    for (const who of ['manager', 'supervisor', 'empA'] as const) {
      const { id, userId } = fixture[who];
      await db.insert(account).values({
        id: crypto.randomUUID(),
        accountId: userId,
        providerId: 'credential',
        userId,
        password: hash,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      const [row] = await db
        .update(employees)
        .set({
          requirePasswordChange: false,
          profileCompleted: true,
          supervisorPortalUnlocked: true,
        })
        .where(eq(employees.id, id))
        .returning({ email: employees.email });
      const res = await request('', 'POST', '/auth/login', {
        email: row!.email,
        password,
      });
      assert.equal(res.status, 200, who);
      cookies[who] = res.headers
        .getSetCookie()
        .map((c) => c.split(';')[0])
        .join('; ');
    }
  });

  after(async () => {
    server?.closeAllConnections();
    server?.close();
    await fixture?.cleanup();
    await db
      .delete(quiz)
      .where(inArray(quiz.id, [courseQuizId, practiceQuizId]));
    await closeDb();
  });

  // Chapters 1 and 2 have the quiz, chapter 3 has none. Everyone is on chapter 1.
  beforeEach(async () => {
    const [course] = await db
      .insert(trainingCourses)
      .values({
        titleEn: 'Quiz test',
        titleEs: 'Quiz test',
        purposeEn: 'p',
        purposeEs: 'p',
        status: 'published',
      })
      .returning({ id: trainingCourses.id });
    // One pending course at a time, or an earlier one would keep practice off.
    if (courseId) {
      await db.delete(trainingCourses).where(eq(trainingCourses.id, courseId));
    }
    courseId = course!.id;
    fixture.trackCourse(courseId);
    chapterIds = [1, 2, 3].map(() => crypto.randomUUID());
    await db.insert(trainingChapters).values(
      chapterIds.map((id, i) => ({
        id,
        courseId,
        number: i + 1,
        titleEn: `Chapter ${i + 1}`,
        titleEs: `Chapter ${i + 1}`,
        blocks: [],
        quizId: i < 2 ? courseQuizId : null,
      })),
    );
    await db.insert(trainingCourseAssignments).values(
      (['empA', 'supervisor', 'manager'] as const).map((who) => ({
        courseId,
        employeeId: fixture[who].id,
        dueDate: '2030-01-01',
        currentChapterId: chapterIds[0]!,
      })),
    );
  });

  it('does not finish a quiz chapter without answers', async () => {
    const skipped = await finish(0);
    assert.equal(skipped.status, 422);
    assert.equal(skipped.code, 'QUIZ_ANSWERS_REQUIRED');
    const empty = await finish(0, []);
    assert.equal(empty.data?.completedChapterId, null);
    assert.equal((await progress()).currentChapterId, chapterIds[0]);
  });

  it('stays on the chapter after a fail and moves on after a pass', async () => {
    const failed = await finish(0, [right(1), right(2), wrong(3)]);
    assert.equal(failed.status, 200);
    assert.equal(failed.data?.completedChapterId, null);
    assert.deepEqual(failed.data?.quiz, {
      score: 2,
      total: 4,
      required: 3,
      passed: false,
    });
    assert.equal((await progress()).currentChapterId, chapterIds[0]);

    const passed = await finish(0, [right(1), right(2), wrong(3), rightOrder]);
    assert.equal(passed.data?.completedChapterId, chapterIds[0]);
    assert.deepEqual(passed.data?.quiz, {
      score: 3,
      total: 4,
      required: 3,
      passed: true,
    });
    assert.equal((await progress()).currentChapterId, chapterIds[1]);
  });

  it('counts a right answer once however often it is sent', async () => {
    const result = await finish(0, [right(1), right(1), right(1), right(1)]);
    assert.equal((result.data?.quiz as { score: number }).score, 1);
    assert.equal((await progress()).currentChapterId, chapterIds[0]);
  });

  it('marks an ordering question wrong unless every step is in place', async () => {
    const orders = [['s2', 's1', 's3', 's4'], ['s1', 's2', 's3'], []];
    for (const sequenceOrder of orders) {
      const result = await finish(0, [
        right(1),
        right(2),
        { questionId: 'order', sequenceOrder },
      ]);
      assert.equal((result.data?.quiz as { score: number }).score, 2);
    }
  });

  it("uses the chapter's own pass mark when it is possible to reach", async () => {
    const answers = [right(1), right(2), right(3)];
    await setMinimum(4);
    assert.equal((await finish(0, answers)).data?.completedChapterId, null);
    await setMinimum(9);
    assert.ok((await finish(0, answers)).data?.completedChapterId);
  });

  it('finishes a chapter without a quiz, and the course', async () => {
    const all = [right(1), right(2), right(3), rightOrder];
    await finish(0, all);
    await finish(1, all);
    const last = await finish(2);
    assert.equal(last.data?.quiz, null);
    assert.ok(last.data?.courseCompletedAt);
    assert.ok((await progress()).courseCompletedAt);
    assert.equal((await finish(2)).code, 'COURSE_ALREADY_COMPLETE');
  });

  it('marks supervisors and managers the same way', async () => {
    for (const who of ['supervisor', 'manager'] as const) {
      assert.equal((await finish(0, undefined, who)).status, 422);
      await finish(0, [wrong(1)], who);
      assert.equal((await progress(who)).currentChapterId, chapterIds[0]);
      await finish(0, [right(1), right(2), right(3)], who);
      assert.equal((await progress(who)).currentChapterId, chapterIds[1]);
    }
  });

  it('keeps the answers from employees and supervisors', async () => {
    // A supervisor may open a course's details only after finishing it.
    await complete('supervisor');
    const paths = (who: Who) => [
      `/quizzes/${courseQuizId}`,
      `/courses/${courseId}/chapters`,
      `/courses/${courseId}/chapters/${chapterIds[0]}`,
      `/chapters`,
      `/chapters/${chapterIds[0]}`,
      `/courses/${courseId}`,
      ...(who === 'supervisor' ? [`/courses/${courseId}/versions`] : []),
      ...(who === 'empA' ? [`/courses/my-training/${courseId}`] : []),
    ];
    const inOrder = JSON.stringify(ordering.sequenceItems);
    for (const who of ['empA', 'supervisor'] as const) {
      for (const path of paths(who)) {
        const body = JSON.stringify(await get(who, path));
        assert.ok(body.includes('Put in order'), `${who} ${path} has the quiz`);
        assert.ok(!body.includes('correctChoiceId'), `${who} ${path}`);
        assert.ok(!body.includes(inOrder), `${who} ${path} step order`);
      }
      for (const path of ['/quizzes', '/quizzes/refs']) {
        assert.equal((await request(who, 'GET', path)).status, 403);
      }
    }
    for (const path of paths('manager')) {
      const body = JSON.stringify(await get('manager', path));
      assert.ok(body.includes('"correctChoiceId":"b"'), path);
      assert.ok(body.includes(inOrder), path);
    }
    assert.equal((await request('manager', 'GET', '/quizzes')).status, 200);
    assert.equal(
      (await request('manager', 'GET', '/quizzes/refs')).status,
      200,
    );
  });

  it('shows the right step order only in chapters already passed', async () => {
    const orders = async () => {
      const { course } = await get('empA', `/courses/my-training/${courseId}`);
      return course.chapters
        .slice(0, 2)
        .map(
          (chapter: { quiz: { questions: (typeof ordering)[] } }) =>
            chapter.quiz.questions[3]!.sequenceItems.map(
              (item) => item.id,
            ).join() === steps.join(),
        );
    };
    assert.deepEqual(await orders(), [false, false]);
    await finish(0, [right(1), right(2), right(3)]);
    assert.deepEqual(await orders(), [true, false]);
    await complete('empA');
    assert.deepEqual(await orders(), [true, true]);
  });

  it('has no way to check all answers at once', async () => {
    const res = await request(
      'empA',
      'POST',
      `/quizzes/${courseQuizId}/check-answers`,
      { answers: [right(1)] },
    );
    assert.equal(res.status, 404);
  });

  it('turns practice off until the same questions are passed', async () => {
    const locked = async (who: Who) =>
      (await get(who, `/quizzes/${practiceQuizId}`)).quiz.practiceLocked;
    for (const who of ['empA', 'supervisor'] as const) {
      assert.equal(await locked(who), true);
      for (const id of [practiceQuizId, procedureId, courseQuizId]) {
        const res = await practise(who, right(1), id);
        assert.equal(res.status, 403, `${who} ${id}`);
        const json = (await res.json()) as { code: string };
        assert.equal(json.code, 'QUIZ_PRACTICE_LOCKED');
      }
    }
    assert.equal((await practise('manager', right(1))).status, 200);

    const all = [right(1), right(2), right(3), rightOrder];
    await finish(0, all);
    assert.equal(await locked('empA'), true, 'chapter 2 has them too');
    await finish(1, all);
    assert.equal(await locked('empA'), false, 'chapter 3 has no quiz');

    const check = async (answer: object, id?: string) => {
      const res = await practise('empA', answer, id);
      assert.equal(res.status, 200);
      const json = (await res.json()) as { data: { isCorrect: boolean } };
      return json.data.isCorrect;
    };
    assert.equal(await check(right(1)), true);
    assert.equal(await check(wrong(1)), false);
    assert.equal(await check(rightOrder), true);
    assert.equal(await check(right(1), procedureId), true);
  });

  it('leaves practice on for other quizzes and unpublished courses', async () => {
    await db
      .update(trainingCourses)
      .set({ status: 'archived' })
      .where(eq(trainingCourses.id, courseId));
    assert.equal((await practise('empA', right(1))).status, 200);
    await db
      .update(trainingCourses)
      .set({ status: 'published' })
      .where(eq(trainingCourses.id, courseId));

    const [other] = await db
      .insert(quiz)
      .values({
        nameEn: 'O',
        nameEs: 'O',
        questions: [{ ...choice(1), id: 'other' }],
      })
      .returning({ id: quiz.id });
    const res = await practise(
      'empA',
      { questionId: 'other', choiceId: 'b' },
      other!.id,
    );
    await db.delete(quiz).where(eq(quiz.id, other!.id));
    assert.equal(res.status, 200);
  });
});
