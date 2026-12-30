import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { and, eq } from 'drizzle-orm';
import { db } from '../../src/db/client.ts';
import {
  procedureReviews,
  trainingChapters,
  trainingCourseAssignments,
  trainingCourses,
} from '../../src/db/index.ts';
import { createProcedure } from '../../src/services/procedures/procedures.create.service.ts';
import { listProcedures } from '../../src/services/procedures/procedures.list.service.ts';
import { getProcedureBySlug } from '../../src/services/procedures/procedures.read.service.ts';
import { completeCurrentChapter } from '../../src/services/courses/course-progress.service.ts';
import { createTestFixture, testBlocks } from './helpers.ts';

describe('Courses & Linked Procedures (DB integration)', () => {
  it('unlocks a linked other-station procedure and records initial review when the course is completed', async () => {
    const fx = await createTestFixture();
    try {
      const stationAProc = await createProcedure(
        {
          titleEn: `Linked Station A ${fx.tag}`,
          titleEs: `Vinculado Estación A ${fx.tag}`,
          purposeEn: 'Linked procedure unlock check',
          purposeEs: 'Verificar desbloqueo de procedimiento vinculado',
          subcategoryId: fx.subcategoryId,
          status: 'published',
          showInListing: false,
          stationIds: [fx.stationAId],
          assignUsers: [],
          bodyEn: testBlocks('Step 1'),
          bodyEs: testBlocks('Paso 1'),
        },
        fx.adminActor,
      );
      fx.trackProcedure(stationAProc.id);

      // Before course completion, Station-B employee cannot open it
      assert.equal(
        await getProcedureBySlug(stationAProc.slug, {
          role: 'employee',
          employeeId: fx.empB.id,
          isSuperAdmin: false,
        }),
        null,
      );

      // Create published course linking the Station-A procedure
      const [course] = await db
        .insert(trainingCourses)
        .values({
          titleEn: `Course ${fx.tag}`,
          titleEs: `Curso ${fx.tag}`,
          purposeEn: 'Complete to unlock linked procedure',
          purposeEs: 'Completar para desbloquear procedimiento vinculado',
          status: 'published',
        })
        .returning({ id: trainingCourses.id });
      fx.trackCourse(course!.id);

      const [chapter] = await db
        .insert(trainingChapters)
        .values({
          courseId: course!.id,
          number: 1,
          titleEn: 'Chapter 1',
          titleEs: 'Capítulo 1',
          procedureId: stationAProc.id,
          blocks: [],
        })
        .returning({ id: trainingChapters.id });

      await db.insert(trainingCourseAssignments).values({
        courseId: course!.id,
        employeeId: fx.empB.id,
        dueDate: new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10),
        currentChapterId: chapter!.id,
        isRequired: false,
      });

      // Complete the course
      await completeCurrentChapter(course!.id, chapter!.id, fx.empB.id);

      // Now Emp B sees it in listProcedures
      const listRes = await listProcedures(
        {
          assignedEmployeeId: fx.empB.id,
          employeeId: fx.empB.id,
          stationIds: [fx.stationBId],
          procedureIds: [stationAProc.id],
          viewerIsSupervisor: false,
        },
        1,
        10,
      );
      assert.equal(listRes.items.length, 1);

      // And can open it directly without a badge yet
      const detail = await getProcedureBySlug(stationAProc.slug, {
        role: 'employee',
        employeeId: fx.empB.id,
        isSuperAdmin: false,
      });
      assert.ok(detail);
      assert.equal(detail.hasUnreviewedChanges, false);

      // Initial procedure_reviews row was recorded
      const [reviewRow] = await db
        .select({ reviewedRevision: procedureReviews.reviewedRevision })
        .from(procedureReviews)
        .where(
          and(
            eq(procedureReviews.procedureId, stationAProc.id),
            eq(procedureReviews.employeeId, fx.empB.id),
          ),
        )
        .limit(1);
      assert.ok(reviewRow);
    } finally {
      await fx.cleanup();
    }
  });
});
