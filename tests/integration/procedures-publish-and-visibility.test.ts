import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createProcedure } from '../../src/services/procedures/procedures.create.service.ts';
import { updateProcedure } from '../../src/services/procedures/procedures.update.service.ts';
import { getProcedureBySlug } from '../../src/services/procedures/procedures.read.service.ts';
import { assertCanPublish } from '../../src/services/procedures/procedures.shared.ts';
import { createTestFixture, testBlocks } from './helpers.ts';

describe('Procedures: 3 Publish Checks & Visibility (DB integration)', () => {
  it('blocks publishing without category or without any of General / Station / Assigned', async () => {
    const fx = await createTestFixture();
    try {
      const base = {
        titleEn: 'Check Title',
        titleEs: 'Título de Prueba',
        purposeEn: 'Check Purpose',
        purposeEs: 'Propósito de Prueba',
        blocksEn: testBlocks('Hello'),
        blocksEs: testBlocks('Hola'),
      };

      await assert.rejects(
        () =>
          assertCanPublish({
            ...base,
            subcategoryId: null,
            isGeneral: true,
            stationIds: [],
            assignUsers: [],
          }),
        (err: unknown) =>
          (err as { errorCode?: string })?.errorCode === 'SUBCATEGORY_REQUIRED',
      );

      await assert.rejects(
        () =>
          assertCanPublish({
            ...base,
            subcategoryId: fx.subcategoryId,
            isGeneral: false,
            stationIds: [],
            assignUsers: [],
          }),
        (err: unknown) =>
          (err as { errorCode?: string })?.errorCode === 'STATIONS_REQUIRED',
      );
    } finally {
      await fx.cleanup();
    }
  });

  it('publishes General, Station-specific, and Assign-only procedures with proper visibility', async () => {
    const fx = await createTestFixture();
    try {
      const generalProc = await createProcedure(
        {
          titleEn: `General ${fx.tag}`,
          titleEs: `General ${fx.tag}`,
          purposeEn: 'General visibility',
          purposeEs: 'Visibilidad general',
          subcategoryId: fx.subcategoryId,
          status: 'published',
          showInListing: true,
          stationIds: [],
          assignUsers: [],
          bodyEn: testBlocks('General v1'),
          bodyEs: testBlocks('General v1'),
        },
        fx.adminActor,
      );
      fx.trackProcedure(generalProc.id);

      const stationProc = await createProcedure(
        {
          titleEn: `Station A ${fx.tag}`,
          titleEs: `Estación A ${fx.tag}`,
          purposeEn: 'Station A visibility',
          purposeEs: 'Visibilidad estación A',
          subcategoryId: fx.subcategoryId,
          status: 'published',
          showInListing: false,
          stationIds: [fx.stationAId],
          assignUsers: [],
          bodyEn: testBlocks('Station A v1'),
          bodyEs: testBlocks('Station A v1'),
        },
        fx.adminActor,
      );
      fx.trackProcedure(stationProc.id);

      const assignProc = await createProcedure(
        {
          titleEn: `Assign Only ${fx.tag}`,
          titleEs: `Solo Asignado ${fx.tag}`,
          purposeEn: 'Assign-only visibility',
          purposeEs: 'Visibilidad solo asignado',
          subcategoryId: fx.subcategoryId,
          status: 'published',
          showInListing: false,
          stationIds: [],
          assignUsers: [fx.empB.id, fx.supervisor.id],
          bodyEn: testBlocks('Assigned v1'),
          bodyEs: testBlocks('Assigned v1'),
        },
        fx.adminActor,
      );
      fx.trackProcedure(assignProc.id);

      // General -> both see
      assert.ok(
        await getProcedureBySlug(generalProc.slug, {
          role: 'employee',
          employeeId: fx.empA.id,
          isSuperAdmin: false,
        }),
      );
      assert.ok(
        await getProcedureBySlug(generalProc.slug, {
          role: 'employee',
          employeeId: fx.empB.id,
          isSuperAdmin: false,
        }),
      );

      // Station A -> only Emp A sees
      assert.ok(
        await getProcedureBySlug(stationProc.slug, {
          role: 'employee',
          employeeId: fx.empA.id,
          isSuperAdmin: false,
        }),
      );
      assert.equal(
        await getProcedureBySlug(stationProc.slug, {
          role: 'employee',
          employeeId: fx.empB.id,
          isSuperAdmin: false,
        }),
        null,
      );

      // Assign-only -> Emp B & Supervisor see, Emp A blocked
      assert.ok(
        await getProcedureBySlug(assignProc.slug, {
          role: 'employee',
          employeeId: fx.empB.id,
          isSuperAdmin: false,
        }),
      );
      assert.ok(
        await getProcedureBySlug(assignProc.slug, {
          role: 'supervisor',
          employeeId: fx.supervisor.id,
          isSuperAdmin: false,
        }),
      );
      assert.equal(
        await getProcedureBySlug(assignProc.slug, {
          role: 'employee',
          employeeId: fx.empA.id,
          isSuperAdmin: false,
        }),
        null,
      );
    } finally {
      await fx.cleanup();
    }
  });

  it('does not bump contentRevision when editing a draft procedure', async () => {
    const fx = await createTestFixture();
    try {
      const draftProc = await createProcedure(
        {
          titleEn: `Draft ${fx.tag}`,
          titleEs: `Borrador ${fx.tag}`,
          purposeEn: 'Draft test',
          purposeEs: 'Prueba borrador',
          subcategoryId: fx.subcategoryId,
          status: 'draft',
          showInListing: true,
          stationIds: [],
          assignUsers: [],
          bodyEn: testBlocks('Draft v1'),
          bodyEs: testBlocks('Draft v1'),
        },
        fx.adminActor,
      );
      fx.trackProcedure(draftProc.id);

      const beforeRev = draftProc.contentRevision ?? 1;
      const edited = await updateProcedure(
        draftProc.id,
        {
          bodyEn: testBlocks('Draft v2'),
          bodyEs: testBlocks('Draft v2'),
        },
        fx.adminActor,
      );
      assert.equal(edited.contentRevision ?? 1, beforeRev);
    } finally {
      await fx.cleanup();
    }
  });
});
