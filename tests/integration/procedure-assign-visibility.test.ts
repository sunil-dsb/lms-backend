import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db } from '../../src/db/client.ts';
import { procedures } from '../../src/db/schema/procedures.schema.ts';
import { employees } from '../../src/db/schema/employees.schema.ts';
import { subcategories } from '../../src/db/schema/subcategories.schema.ts';
import { listProcedures } from '../../src/services/procedures/procedures.list.service.ts';
import { getProcedureBySlug } from '../../src/services/procedures/procedures.read.service.ts';

describe('Assigned-only procedure visibility (DB integration)', () => {
  it('shows assigned-only procedure to assigned employee and hides it from unassigned employee', async () => {
    const activeEmployees = await db
      .select({
        id: employees.id,
        role: employees.role,
        stationIds: employees.stationIds,
      })
      .from(employees)
      .where(eq(employees.status, 'active'))
      .limit(10);

    const nonAdmins = activeEmployees.filter(
      (e) => e.role === 'employee' || e.role === 'supervisor',
    );
    assert.ok(
      nonAdmins.length >= 2,
      'Need at least 2 active non-admin employees in DB to test visibility',
    );

    const assignedEmp = nonAdmins[0]!;
    const unassignedEmp = nonAdmins[1]!;

    const [subcat] = await db
      .select({ id: subcategories.id })
      .from(subcategories)
      .limit(1);
    assert.ok(subcat, 'Need at least 1 subcategory in DB');

    const slug = `test-assign-only-${crypto.randomUUID().slice(0, 8)}`;
    const [created] = await db
      .insert(procedures)
      .values({
        slug,
        titleEn: 'Assign-Only Visibility Test',
        titleEs: 'Prueba de Visibilidad Solo Asignada',
        purposeEn: 'Verify assigned-only visibility',
        purposeEs: 'Verificar visibilidad solo asignada',
        subcategoryId: subcat.id,
        status: 'published',
        isPromo: false,
        showInListing: false,
        stationIds: [],
        assignUsers: [assignedEmp.id],
        blocksEn: {
          blocks: [
            { id: 'b1', kind: 'text', body: { en: 'Hello', es: 'Hola' } },
          ],
        },
        blocksEs: {
          blocks: [
            { id: 'b1', kind: 'text', body: { en: 'Hello', es: 'Hola' } },
          ],
        },
      })
      .returning({ id: procedures.id });

    try {
      // 1. Assigned employee CAN see in listProcedures
      const assignedList = await listProcedures(
        {
          assignedEmployeeId: assignedEmp.id,
          stationIds: assignedEmp.stationIds ?? [],
          procedureIds: [created!.id],
          viewerIsSupervisor: assignedEmp.role === 'supervisor',
        },
        1,
        10,
      );
      assert.equal(assignedList.items.length, 1);

      // 2. Assigned employee CAN open via getProcedureBySlug
      const assignedDetail = await getProcedureBySlug(slug, {
        role: assignedEmp.role,
        employeeId: assignedEmp.id,
        isSuperAdmin: false,
      });
      assert.ok(assignedDetail);
      assert.equal(assignedDetail.id, created!.id);

      // 3. Unassigned employee CANNOT see in listProcedures
      const unassignedList = await listProcedures(
        {
          assignedEmployeeId: unassignedEmp.id,
          stationIds: unassignedEmp.stationIds ?? [],
          procedureIds: [created!.id],
          viewerIsSupervisor: unassignedEmp.role === 'supervisor',
        },
        1,
        10,
      );
      assert.equal(unassignedList.items.length, 0);

      // 4. Unassigned employee CANNOT open via getProcedureBySlug
      const unassignedDetail = await getProcedureBySlug(slug, {
        role: unassignedEmp.role,
        employeeId: unassignedEmp.id,
        isSuperAdmin: false,
      });
      assert.equal(unassignedDetail, null);
    } finally {
      await db.delete(procedures).where(eq(procedures.id, created!.id));
    }
  });
});
