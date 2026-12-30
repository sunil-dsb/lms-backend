import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertCanPublish } from '../../src/services/procedures/procedures.shared.ts';

const validBase = {
  titleEn: 'Assigned Procedure',
  titleEs: 'Procedimiento Asignado',
  purposeEn: 'Testing assignment publish rules',
  purposeEs: 'Probando reglas de publicación',
  subcategoryId: '11111111-1111-4111-8111-111111111111',
  blocksEn: [{ id: 'b1', kind: 'text', body: { en: 'Step 1', es: 'Paso 1' } }],
  blocksEs: [{ id: 'b1', kind: 'text', body: { en: 'Step 1', es: 'Paso 1' } }],
};

describe('assertCanPublish — assignUsers scenarios', () => {
  it('blocks publishing when not general, no stations, and no assigned users', async () => {
    await assert.rejects(
      () =>
        assertCanPublish({
          ...validBase,
          isGeneral: false,
          stationIds: [],
          assignUsers: [],
        }),
      (err: unknown) =>
        typeof err === 'object' &&
        err !== null &&
        (err as { errorCode?: string }).errorCode === 'STATIONS_REQUIRED',
    );
  });

  it('allows publishing when only assignUsers are set (no stations, not general)', async () => {
    await assert.doesNotReject(() =>
      assertCanPublish({
        ...validBase,
        isGeneral: false,
        stationIds: [],
        assignUsers: ['22222222-2222-4222-8222-222222222222'],
      }),
    );
  });

  it('allows publishing when only stationIds are set (not general)', async () => {
    await assert.doesNotReject(() =>
      assertCanPublish({
        ...validBase,
        isGeneral: false,
        stationIds: ['33333333-3333-4333-8333-333333333333'],
        assignUsers: [],
      }),
    );
  });

  it('allows publishing when isGeneral is true with no stations and no assignUsers', async () => {
    await assert.doesNotReject(() =>
      assertCanPublish({
        ...validBase,
        isGeneral: true,
        stationIds: [],
        assignUsers: [],
      }),
    );
  });

  it('allows publishing when both stationIds and assignUsers are set', async () => {
    await assert.doesNotReject(() =>
      assertCanPublish({
        ...validBase,
        isGeneral: false,
        stationIds: ['33333333-3333-4333-8333-333333333333'],
        assignUsers: ['22222222-2222-4222-8222-222222222222'],
      }),
    );
  });
});
