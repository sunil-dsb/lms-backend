import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../../src/db/client.ts';
import { procedureReviews } from '../../src/db/index.ts';
import { createProcedure } from '../../src/services/procedures/procedures.create.service.ts';
import { updateProcedure } from '../../src/services/procedures/procedures.update.service.ts';
import { getProcedureBySlug } from '../../src/services/procedures/procedures.read.service.ts';
import { createTestFixture, testBlocks } from './helpers.ts';

describe('Review Badges (DB integration)', () => {
  it('shows Review changes only to employees who previously reviewed the procedure', async () => {
    const fx = await createTestFixture();
    try {
      const proc = await createProcedure(
        {
          titleEn: `Badge Test ${fx.tag}`,
          titleEs: `Prueba Insignia ${fx.tag}`,
          purposeEn: 'Review badge behavior',
          purposeEs: 'Comportamiento insignia revisión',
          subcategoryId: fx.subcategoryId,
          status: 'published',
          showInListing: true,
          stationIds: [],
          assignUsers: [],
          bodyEn: testBlocks('Version 1'),
          bodyEs: testBlocks('Versión 1'),
        },
        fx.adminActor,
      );
      fx.trackProcedure(proc.id);

      // First-time reader -> no badge
      const firstView = await getProcedureBySlug(proc.slug, {
        role: 'employee',
        employeeId: fx.empA.id,
        isSuperAdmin: false,
      });
      assert.equal(firstView?.hasUnreviewedChanges, false);

      // Emp A marks revision 1 as reviewed; Emp B never reviews it
      await db.insert(procedureReviews).values({
        procedureId: proc.id,
        employeeId: fx.empA.id,
        reviewedRevision: proc.contentRevision ?? 1,
      });

      // Publish an update (bumps contentRevision)
      await updateProcedure(
        proc.id,
        {
          bodyEn: testBlocks('Version 2 updated'),
          bodyEs: testBlocks('Versión 2 actualizada'),
          changeSummaryEn: 'Updated instructions',
          changeSummaryEs: 'Instrucciones actualizadas',
        },
        fx.adminActor,
      );

      // Emp A (already reviewed v1) MUST see Review changes
      const empAAfter = await getProcedureBySlug(proc.slug, {
        role: 'employee',
        employeeId: fx.empA.id,
        isSuperAdmin: false,
      });
      assert.equal(empAAfter?.hasUnreviewedChanges, true);

      // Emp B (never reviewed) MUST NOT see Review changes
      const empBAfter = await getProcedureBySlug(proc.slug, {
        role: 'employee',
        employeeId: fx.empB.id,
        isSuperAdmin: false,
      });
      assert.equal(empBAfter?.hasUnreviewedChanges, false);
    } finally {
      await fx.cleanup();
    }
  });
});
