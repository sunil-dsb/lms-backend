import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq } from 'drizzle-orm';
import { hashPassword } from 'better-auth/crypto';
import app from '../../src/app.ts';
import config from '../../src/config/index.ts';
import { closeDb, db } from '../../src/db/client.ts';
import {
  account,
  employees,
  employeeSuperiors,
  quiz,
  trainingChapters,
  trainingCourseAssignmentRules,
  trainingCourseAssignments,
  trainingCourses,
} from '../../src/db/index.ts';
import {
  applyFutureHireCourseRules,
  assignCourse,
  getFutureAssignments,
  stopFutureAssignment,
  syncEmployeeCourses,
} from '../../src/services/courses/course-assignments.service.ts';
import { createTestFixture, type TestFixture } from './helpers.ts';

describe('assigning a course', () => {
  let fixture: TestFixture;
  let quizId = '';
  let courseId = '';
  let chapterIds: string[] = [];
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
        questions: [
          {
            id: 'q1',
            prompt: { en: 'Ready?', es: 'Ready?' },
            choices: [{ id: 'a', label: { en: 'Yes', es: 'Yes' } }],
          },
        ],
      })
      .returning({ id: quiz.id });
    quizId = row!.id;
  });

  after(async () => {
    await fixture?.cleanup();
    if (quizId) await db.delete(quiz).where(eq(quiz.id, quizId));
    await closeDb();
  });

  // Station A: employee A is on chapter 2. Station B: employee B has finished.
  beforeEach(async () => {
    const [course] = await db
      .insert(trainingCourses)
      .values({
        titleEn: 'Assign test',
        titleEs: 'Assign test',
        purposeEn: 'p',
        purposeEs: 'p',
        status: 'published',
      })
      .returning({ id: trainingCourses.id });
    courseId = course!.id;
    fixture.trackCourse(courseId);
    chapterIds = [crypto.randomUUID(), crypto.randomUUID()];
    await db.insert(trainingChapters).values(
      chapterIds.map((id, i) => ({
        id,
        courseId,
        number: i + 1,
        titleEn: `Chapter ${i + 1}`,
        titleEs: `Chapter ${i + 1}`,
        subtitleEn: '',
        subtitleEs: '',
        blocks: [],
        quizId,
      })),
    );
    await db.insert(trainingCourseAssignments).values([
      {
        courseId,
        employeeId: fixture.empA.id,
        dueDate: '2030-01-01',
        assignedAt: new Date('2025-01-01T00:00:00Z'),
        currentChapterId: chapterIds[1]!,
      },
      {
        courseId,
        employeeId: fixture.empB.id,
        dueDate: '2030-01-01',
        assignedAt: new Date('2025-01-01T00:00:00Z'),
        courseCompletedAt: new Date('2025-01-05T00:00:00Z'),
      },
    ]);
  });

  type Input = Parameters<typeof assignCourse>[1];
  const assign = (input: Partial<Input>) =>
    assignCourse(courseId, { dueDate: '', dueDays: 10, ...input }, actor);
  const assignStation = (stationId: string, extra: Partial<Input> = {}) =>
    assign({
      stationIds: [stationId],
      mode: 'replace',
      futureScope: 'role_station',
      ...extra,
    });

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
    return row;
  };
  const remove = (employeeId: string) =>
    db
      .delete(trainingCourseAssignments)
      .where(
        and(
          eq(trainingCourseAssignments.courseId, courseId),
          eq(trainingCourseAssignments.employeeId, employeeId),
        ),
      );
  const rules = () =>
    db
      .select()
      .from(trainingCourseAssignmentRules)
      .where(eq(trainingCourseAssignmentRules.courseId, courseId));
  const course = async () => {
    const [row] = await db
      .select()
      .from(trainingCourses)
      .where(eq(trainingCourses.id, courseId));
    return row!;
  };
  const inDays = (days: number) =>
    new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

  it('keeps progress when a station is assigned again', async () => {
    const before = await assignment(fixture.empA.id);
    await assignStation(fixture.stationAId, { isRequired: true });
    const row = await assignment(fixture.empA.id);
    assert.equal(row?.currentChapterId, chapterIds[1]);
    assert.deepEqual(row?.assignedAt, before?.assignedAt);
    assert.equal(row?.dueDate, inDays(10));
    assert.equal(row?.isRequired, true);
  });

  it('keeps a finished course finished', async () => {
    await assignStation(fixture.stationBId);
    const row = await assignment(fixture.empB.id);
    assert.ok(row?.courseCompletedAt);
    assert.equal(row.currentChapterId, null);
  });

  it('leaves people at other stations alone', async () => {
    const before = await assignment(fixture.empB.id);
    await assignStation(fixture.stationAId);
    assert.deepEqual(await assignment(fixture.empB.id), before);
  });

  it('starts someone new on the first chapter', async () => {
    await remove(fixture.empA.id);
    const result = await assignStation(fixture.stationAId);
    assert.equal(result.assignedCount, 1);
    const row = await assignment(fixture.empA.id);
    assert.equal(row?.currentChapterId, chapterIds[0]);
  });

  it('does not assign later people when the box is not ticked', async () => {
    await assignStation(fixture.stationAId);
    await remove(fixture.empA.id);
    await syncEmployeeCourses(fixture.empA.id);
    await applyFutureHireCourseRules(fixture.empA.id);
    assert.equal(await assignment(fixture.empA.id), undefined);
    assert.deepEqual(await getFutureAssignments(courseId), []);
  });

  it('assigns later people with the saved days and required', async () => {
    for (const isRequired of [false, true]) {
      await assignStation(fixture.stationAId, {
        alsoAssignFutureHires: true,
        isRequired,
      });
      for (const run of [syncEmployeeCourses, applyFutureHireCourseRules]) {
        await remove(fixture.empA.id);
        await run(fixture.empA.id);
        const row = await assignment(fixture.empA.id);
        assert.equal(row?.isRequired, isRequired, run.name);
        assert.equal(row?.dueDate, inDays(10), run.name);
      }
    }
  });

  it('matches a job role or a station', async () => {
    await assignStation(fixture.stationAId, {
      alsoAssignFutureHires: true,
      jobIds: [crypto.randomUUID()],
    });
    await remove(fixture.empA.id);
    await applyFutureHireCourseRules(fixture.empA.id);
    assert.ok(await assignment(fixture.empA.id));
  });

  it('saves one setting and lets it be edited', async () => {
    const on = { alsoAssignFutureHires: true, isRequired: true };
    await assignStation(fixture.stationAId, on);
    await assignStation(fixture.stationAId, on);
    assert.equal((await rules()).length, 1);

    await assignStation(fixture.stationBId, { ...on, dueDays: 21 });
    assert.deepEqual(await getFutureAssignments(courseId), [
      {
        scope: 'role_station',
        locationIds: [],
        jobIds: [],
        stationIds: [fixture.stationBId],
        isRequired: true,
        daysToComplete: 21,
      },
    ]);
    await remove(fixture.empA.id);
    await syncEmployeeCourses(fixture.empA.id);
    await applyFutureHireCourseRules(fixture.empA.id);
    assert.equal(await assignment(fixture.empA.id), undefined);
  });

  it('can be turned off without taking the course from anyone', async () => {
    await assignStation(fixture.stationAId, { alsoAssignFutureHires: true });
    await stopFutureAssignment(courseId, 'role_station', null, actor);
    assert.deepEqual(await getFutureAssignments(courseId), []);
    assert.deepEqual((await course()).stationIds, []);
    const kept = await assignment(fixture.empA.id);
    assert.equal(kept?.currentChapterId, chapterIds[1]);
    assert.ok(await assignment(fixture.empB.id));

    await remove(fixture.empA.id);
    await syncEmployeeCourses(fixture.empA.id);
    await applyFutureHireCourseRules(fixture.empA.id);
    assert.equal(await assignment(fixture.empA.id), undefined);
  });

  it('shows and turns off stations saved before this setting existed', async () => {
    await db
      .update(trainingCourses)
      .set({ stationIds: [fixture.stationAId] })
      .where(eq(trainingCourses.id, courseId));
    const [setting] = await getFutureAssignments(courseId);
    assert.deepEqual(setting?.stationIds, [fixture.stationAId]);
    await stopFutureAssignment(courseId, 'role_station', null, actor);
    assert.deepEqual(await getFutureAssignments(courseId), []);
  });

  it('keeps the settings of two tabs apart', async () => {
    await assignStation(fixture.stationAId, { alsoAssignFutureHires: true });
    await assign({
      employeeIds: [fixture.empA.id],
      alsoAssignFutureHires: true,
      futureScope: 'everyone',
    });
    const scopes = async () =>
      (await getFutureAssignments(courseId)).map((s) => s.scope).sort();
    assert.deepEqual(await scopes(), ['everyone', 'role_station']);
    assert.deepEqual((await course()).stationIds, [fixture.stationAId]);
    await stopFutureAssignment(courseId, 'everyone', null, actor);
    assert.deepEqual(await scopes(), ['role_station']);
  });

  it('leaves the setting alone when assigning without the box', async () => {
    await assignStation(fixture.stationAId, { alsoAssignFutureHires: true });
    const saved = await getFutureAssignments(courseId);
    await assign({
      employeeIds: [fixture.empA.id],
      alsoAssignFutureHires: false,
    });
    await assignStation(fixture.stationBId);
    assert.deepEqual(await getFutureAssignments(courseId), saved);
  });

  it('asks for a station or job role', async () => {
    await assert.rejects(
      assign({
        employeeIds: [fixture.empA.id],
        alsoAssignFutureHires: true,
        futureScope: 'role_station',
      }),
      { details: { code: 'FUTURE_TARGET_REQUIRED' } },
    );
  });

  it('only assigns supervisors when a location is chosen for them', async () => {
    await remove(fixture.empA.id);
    await assign({
      locationIds: [fixture.locationId],
      alsoAssignFutureHires: true,
      futureScope: 'supervisors_only',
    });
    assert.ok(await assignment(fixture.supervisor.id));
    assert.equal(await assignment(fixture.empA.id), undefined);
    assert.equal(await assignment(fixture.manager.id), undefined);
  });

  describe('over HTTP', () => {
    let server: Server;
    let base = '';
    const password = 'Str0ng-password!';
    const cookies: Record<string, string> = {};

    const request = (
      who: string,
      method: string,
      path: string,
      body?: object,
    ) =>
      fetch(base + path, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Origin: config.frontendBaseUrl,
          cookie: cookies[who] ?? '',
        },
        ...(body && { body: JSON.stringify(body) }),
      });
    const futurePath = () => `/api/v1/courses/${courseId}/future-assignment`;
    const settings = async (who: string) => {
      const res = await request(who, 'GET', futurePath());
      assert.equal(res.status, 200);
      const json = (await res.json()) as {
        data: { settings: { scope: string }[] };
      };
      return json.data.settings.map((s) => s.scope);
    };

    before(async () => {
      server = app.listen(0, '127.0.0.1');
      await new Promise((resolve) => server.once('listening', resolve));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      await db
        .update(employees)
        .set({
          requirePasswordChange: false,
          profileCompleted: true,
          supervisorPortalUnlocked: true,
        })
        .where(eq(employees.id, fixture.supervisor.id));
      await db.insert(employeeSuperiors).values({
        employeeId: fixture.empA.id,
        superiorId: fixture.supervisor.id,
      });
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
          .set({ requirePasswordChange: false, profileCompleted: true })
          .where(eq(employees.id, id))
          .returning({ email: employees.email });
        const res = await request('', 'POST', '/api/v1/auth/login', {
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

    after(() => {
      server?.closeAllConnections();
      server?.close();
    });

    it('lets a manager see, save and turn off the setting', async () => {
      const res = await request(
        'manager',
        'POST',
        `/api/v1/courses/${courseId}/assign`,
        {
          employeeIds: [],
          stationIds: [fixture.stationAId],
          dueDate: inDays(7),
          dueDays: 7,
          mode: 'replace',
          alsoAssignFutureHires: true,
          futureScope: 'role_station',
        },
      );
      assert.equal(res.status, 200);
      assert.deepEqual(await settings('manager'), ['role_station']);

      const bad = await request('manager', 'DELETE', `${futurePath()}/nope`);
      assert.equal(bad.status, 400);
      const off = await request(
        'manager',
        'DELETE',
        `${futurePath()}/role_station`,
      );
      assert.equal(off.status, 200);
      assert.deepEqual(await settings('manager'), []);
      assert.ok(await assignment(fixture.empA.id));
    });

    it("keeps a supervisor's setting to their own team", async () => {
      await assignStation(fixture.stationAId, { alsoAssignFutureHires: true });
      await db.insert(trainingCourseAssignments).values({
        courseId,
        employeeId: fixture.supervisor.id,
        dueDate: '2030-01-01',
        courseCompletedAt: new Date(),
      });
      await db
        .update(trainingCourseAssignments)
        .set({ isRequired: true })
        .where(eq(trainingCourseAssignments.courseId, courseId));

      assert.deepEqual(await settings('supervisor'), []);
      const res = await request(
        'supervisor',
        'POST',
        `/api/v1/courses/${courseId}/assign`,
        {
          employeeIds: [fixture.empA.id],
          dueDate: inDays(7),
          dueDays: 7,
          mode: 'replace',
          alsoAssignFutureHires: true,
          futureScope: 'everyone',
          supervisorId: fixture.manager.id,
        },
      );
      assert.equal(res.status, 200);
      assert.deepEqual(await settings('supervisor'), ['everyone']);
      assert.deepEqual(await settings('manager'), ['role_station']);
      assert.equal((await assignment(fixture.empA.id))?.isRequired, true);

      // Employee B is not on this supervisor's team.
      await remove(fixture.empA.id);
      await remove(fixture.empB.id);
      await applyFutureHireCourseRules(fixture.empA.id);
      await applyFutureHireCourseRules(fixture.empB.id);
      assert.ok(await assignment(fixture.empA.id));
      assert.equal(await assignment(fixture.empB.id), undefined);

      await request('supervisor', 'DELETE', `${futurePath()}/role_station`);
      assert.deepEqual(await settings('manager'), ['role_station']);
      await request('supervisor', 'DELETE', `${futurePath()}/everyone`);
      assert.deepEqual(await settings('supervisor'), []);
    });

    it('refuses employees and signed-out visitors', async () => {
      for (const [who, status] of [
        ['empA', 403],
        ['nobody', 401],
      ] as const) {
        const get = await request(who, 'GET', futurePath());
        const del = await request(who, 'DELETE', `${futurePath()}/everyone`);
        assert.deepEqual([get.status, del.status], [status, status]);
      }
    });
  });
});
