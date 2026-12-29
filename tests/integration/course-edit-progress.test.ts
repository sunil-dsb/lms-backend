import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import { closeDb, db } from '../../src/db/client.ts';
import {
  quiz,
  trainingChapters,
  trainingCourseAssignments,
  trainingCourses,
  type UpdateCourseInput,
} from '../../src/db/index.ts';
import { deleteChapter } from '../../src/services/courses/chapters.service.ts';
import { completeCurrentChapter } from '../../src/services/courses/course-progress.service.ts';
import { updateCourse } from '../../src/services/courses/courses.update.service.ts';
import { createTestFixture, type TestFixture } from './helpers.ts';

describe('editing a course keeps learner progress', () => {
  let fixture: TestFixture;
  let courseId = '';
  let quizId = '';
  let ids: string[] = [];
  let actor: { userId: string; name: string };

  before(async () => {
    fixture = await createTestFixture();
    actor = { userId: fixture.adminActor.id, name: 'Test admin' };
    const [row] = await db
      .insert(quiz)
      .values({
        nameEn: 'Q',
        nameEs: 'Q',
        quizType: 'course',
        questions: [{ id: 'q1', correctChoiceId: 'a' }],
      })
      .returning({ id: quiz.id });
    quizId = row!.id;
  });

  after(async () => {
    await fixture?.cleanup();
    if (quizId) await db.delete(quiz).where(eq(quiz.id, quizId));
    await closeDb();
  });

  // Four chapters; employee A is on chapter 3, employee B has finished.
  beforeEach(async () => {
    const [course] = await db
      .insert(trainingCourses)
      .values({
        titleEn: 'Progress test',
        titleEs: 'Progress test',
        purposeEn: 'p',
        purposeEs: 'p',
      })
      .returning({ id: trainingCourses.id });
    courseId = course!.id;
    fixture.trackCourse(courseId);
    ids = [1, 2, 3, 4].map(() => crypto.randomUUID());
    await db
      .insert(trainingChapters)
      .values(ids.map((id, i) => ({ ...chapter(id, i + 1), courseId })));
    await db.insert(trainingCourseAssignments).values([
      {
        courseId,
        employeeId: fixture.empA.id,
        dueDate: '2030-01-01',
        currentChapterId: ids[2]!,
      },
      {
        courseId,
        employeeId: fixture.empB.id,
        dueDate: '2030-01-01',
        courseCompletedAt: new Date(),
      },
    ]);
  });

  const chapter = (id: string | undefined, number: number, title?: string) => ({
    ...(id ? { id } : {}),
    number,
    titleEn: title ?? `Chapter ${number}`,
    titleEs: title ?? `Chapter ${number}`,
    subtitleEn: '',
    subtitleEs: '',
    blocks: [],
    quizId,
  });

  const save = (chapters: ReturnType<typeof chapter>[], extra = {}) =>
    updateCourse(
      courseId,
      {
        chapters,
        changeSummaryEn: 'Edited',
        ...extra,
      } as UpdateCourseInput,
      actor,
    );

  const assignment = async (employeeId: string) => {
    const [row] = await db
      .select()
      .from(trainingCourseAssignments)
      .where(
        and(
          eq(trainingCourseAssignments.courseId, courseId),
          eq(trainingCourseAssignments.employeeId, employeeId),
        ),
      );
    return row!;
  };
  const currentChapter = async () =>
    (await assignment(fixture.empA.id)).currentChapterId;
  const savedChapters = () =>
    db
      .select()
      .from(trainingChapters)
      .where(eq(trainingChapters.courseId, courseId))
      .orderBy(asc(trainingChapters.number));

  it('stays on the same chapter when a title is edited', async () => {
    const [original] = await savedChapters();
    await save(
      ids.map((id, i) => chapter(id, i + 1, i === 0 ? 'New title' : undefined)),
    );
    assert.equal(await currentChapter(), ids[2]);
    const [first] = await savedChapters();
    assert.equal(first?.titleEn, 'New title');
    assert.deepEqual(first?.createdAt, original?.createdAt);
    const done = await assignment(fixture.empB.id);
    assert.ok(done.courseCompletedAt);
    assert.equal(done.currentChapterId, null);
  });

  it('stays on the same chapter when publishing a new version', async () => {
    await save(
      ids.map((id, i) => chapter(id, i + 1, `v2 chapter ${i + 1}`)),
      { createNewVersion: true },
    );
    assert.equal(await currentChapter(), ids[2]);
  });

  it('stays on the same chapter when chapters are reordered', async () => {
    const order = [ids[3]!, ids[2]!, ids[1]!, ids[0]!];
    await save(order.map((id, i) => chapter(id, i + 1)));
    assert.equal(await currentChapter(), ids[2]);
    assert.deepEqual(
      (await savedChapters()).map((c) => [c.id, c.number]),
      order.map((id, i) => [id, i + 1]),
    );
  });

  it('stays on the same chapter when one is added before it', async () => {
    const added = crypto.randomUUID();
    await save(
      [ids[0]!, added, ids[1]!, ids[2]!, ids[3]!].map((id, i) =>
        chapter(id, i + 1),
      ),
    );
    assert.equal(await currentChapter(), ids[2]);
    assert.equal((await savedChapters()).length, 5);
  });

  it('matches chapters by number when the request has no ids', async () => {
    await save(ids.map((_, i) => chapter(undefined, i + 1, `Edited ${i + 1}`)));
    assert.equal(await currentChapter(), ids[2]);
  });

  it('moves to the next chapter when the current one is removed', async () => {
    await save([ids[0]!, ids[1]!, ids[3]!].map((id, i) => chapter(id, i + 1)));
    assert.equal(await currentChapter(), ids[3]);
  });

  it('moves to the replacement when the current one is replaced', async () => {
    const replacement = crypto.randomUUID();
    await save(
      [ids[0]!, ids[1]!, replacement, ids[3]!].map((id, i) =>
        chapter(id, i + 1),
      ),
    );
    assert.equal(await currentChapter(), replacement);
  });

  it('uses the last chapter when nothing is left after it', async () => {
    await save([ids[0]!, ids[1]!].map((id, i) => chapter(id, i + 1)));
    assert.equal(await currentChapter(), ids[1]);
    assert.equal((await assignment(fixture.empA.id)).courseCompletedAt, null);
  });

  it('keeps progress when a single chapter is deleted', async () => {
    await deleteChapter(ids[0]!, actor, courseId);
    assert.equal(await currentChapter(), ids[2]);
    await deleteChapter(ids[2]!, actor, courseId);
    assert.equal(await currentChapter(), ids[3]);
  });

  it('rejects a chapter sent twice and changes nothing', async () => {
    await assert.rejects(
      save([ids[0]!, ids[0]!, ids[2]!].map((id, i) => chapter(id, i + 1))),
    );
    assert.equal((await savedChapters()).length, 4);
    assert.equal(await currentChapter(), ids[2]);
  });

  it('lets the learner finish the course after an edit', async () => {
    await save(ids.map((id, i) => chapter(id, i + 1, `Edited ${i + 1}`)));
    const answers = [{ questionId: 'q1', choiceId: 'a' }];
    await completeCurrentChapter(courseId, ids[2]!, fixture.empA.id, answers);
    const result = await completeCurrentChapter(
      courseId,
      ids[3]!,
      fixture.empA.id,
      answers,
    );
    assert.ok(result.courseCompletedAt);
  });
});
