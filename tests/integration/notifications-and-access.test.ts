import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import { db } from '../../src/db/client.ts';
import { notifications } from '../../src/db/index.ts';
import { createProcedure } from '../../src/services/procedures/procedures.create.service.ts';
import { getProcedureBySlug } from '../../src/services/procedures/procedures.read.service.ts';
import { createTestFixture, testBlocks } from './helpers.ts';

describe('Notifications & Access Control (DB integration)', () => {
  it('notifies assigned users with assignment copy and enforces role/assignment access', async () => {
    const fx = await createTestFixture();
    try {
      const proc = await createProcedure(
        {
          titleEn: `Notify Assign ${fx.tag}`,
          titleEs: `Notificar Asignación ${fx.tag}`,
          purposeEn: 'Verify assignment notification & access',
          purposeEs: 'Verificar notificación y acceso de asignación',
          subcategoryId: fx.subcategoryId,
          status: 'published',
          showInListing: false,
          stationIds: [],
          assignUsers: [fx.empB.id, fx.supervisor.id],
          bodyEn: testBlocks('Assigned content'),
          bodyEs: testBlocks('Contenido asignado'),
        },
        fx.adminActor,
      );
      fx.trackProcedure(proc.id);

      // In-app notifications created for assigned users (fire-and-forget -> brief poll)
      let empBNotifs: Array<{ type: string; title: string }> = [];
      for (let attempt = 0; attempt < 15; attempt++) {
        empBNotifs = await db
          .select({ type: notifications.type, title: notifications.title })
          .from(notifications)
          .where(eq(notifications.userId, fx.empB.userId));
        if (empBNotifs.length > 0) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.ok(
        empBNotifs.some((n) => /assigned to you/i.test(n.title)),
        `Expected "assigned to you" notification for Emp B, got: ${JSON.stringify(empBNotifs)}`,
      );

      // Unassigned Emp A did NOT get notified
      const empANotifs = await db
        .select({ type: notifications.type, title: notifications.title })
        .from(notifications)
        .where(eq(notifications.userId, fx.empA.userId));
      assert.equal(empANotifs.length, 0);

      // Access control: Admin bypasses station/assign restrictions
      assert.ok(
        await getProcedureBySlug(proc.slug, {
          role: 'super_admin',
          employeeId: fx.adminActor.employeeId,
          isSuperAdmin: true,
        }),
      );

      // Unassigned Emp A is blocked
      assert.equal(
        await getProcedureBySlug(proc.slug, {
          role: 'employee',
          employeeId: fx.empA.id,
          isSuperAdmin: false,
        }),
        null,
      );

      // Assigned Supervisor is allowed
      assert.ok(
        await getProcedureBySlug(proc.slug, {
          role: 'supervisor',
          employeeId: fx.supervisor.id,
          isSuperAdmin: false,
        }),
      );
    } finally {
      await fx.cleanup();
    }
  });
});
