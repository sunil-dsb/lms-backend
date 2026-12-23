import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { inArray } from 'drizzle-orm';
import { db } from '../../src/db/client.ts';
import { employees } from '../../src/db/index.ts';
import { createTestFixture } from './helpers.ts';

describe('Employees & Roles (DB integration)', () => {
  it('creates manager, supervisor, and station employees with expected roles and stations', async () => {
    const fx = await createTestFixture();
    try {
      const rows = await db
        .select({
          id: employees.id,
          role: employees.role,
          status: employees.status,
          stationIds: employees.stationIds,
          userId: employees.userId,
        })
        .from(employees)
        .where(
          inArray(employees.id, [
            fx.manager.id,
            fx.supervisor.id,
            fx.empA.id,
            fx.empB.id,
          ]),
        );

      assert.equal(rows.length, 4, 'All 4 test employees should exist');

      const byId = new Map(rows.map((r) => [r.id, r]));

      const mgr = byId.get(fx.manager.id)!;
      assert.equal(mgr.role, 'manager');
      assert.equal(mgr.status, 'active');
      assert.deepEqual(
        mgr.stationIds ?? [],
        [],
        'Manager should have no stations',
      );
      assert.ok(mgr.userId, 'Manager should be linked to an auth user');

      const sup = byId.get(fx.supervisor.id)!;
      assert.equal(sup.role, 'supervisor');
      assert.deepEqual(
        sup.stationIds ?? [],
        [],
        'Supervisor should have no stations',
      );

      const empA = byId.get(fx.empA.id)!;
      assert.equal(empA.role, 'employee');
      assert.deepEqual(empA.stationIds, [fx.stationAId]);

      const empB = byId.get(fx.empB.id)!;
      assert.equal(empB.role, 'employee');
      assert.deepEqual(empB.stationIds, [fx.stationBId]);
    } finally {
      await fx.cleanup();
    }
  });
});
