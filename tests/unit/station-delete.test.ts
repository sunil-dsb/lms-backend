import { afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { getTableName, type SQL, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { db } from '../../src/db/client.ts';
import { deleteStation } from '../../src/services/station/stations.service.ts';

const STATION_ID = '11111111-1111-4111-8111-111111111111';

/** Stubs the db. `counts` maps a table name to how many rows use the station. */
function stubDb(counts: Record<string, number>) {
  const wheres: Record<string, string> = {};
  const select = () => {
    let table = '';
    const chain = {
      from(t: Table) {
        table = getTableName(t);
        return chain;
      },
      innerJoin: () => chain,
      where(condition: SQL) {
        wheres[table] = new PgDialect().sqlToQuery(condition).sql;
        const rows =
          table === 'stations'
            ? [{ id: STATION_ID, name: 'Grill' }]
            : [{ c: counts[table] ?? 0 }];
        return Object.assign(Promise.resolve(rows), {
          limit: () => Promise.resolve(rows),
        });
      },
    };
    return chain;
  };
  const deleteWhere = mock.fn(() => Promise.resolve());
  mock.method(db, 'select', select as never);
  mock.method(db, 'insert', (() => ({
    values: () => Promise.resolve(),
  })) as never);
  mock.method(db, 'delete', (() => ({ where: deleteWhere })) as never);
  return { wheres, deleteWhere };
}

describe('deleteStation', () => {
  afterEach(() => mock.restoreAll());

  const blockers: [string, string][] = [
    ['employees', '2 employee(s)'],
    ['jobs', '2 job role(s)'],
    ['procedures', '2 procedure(s)'],
    ['training_courses', '2 course(s)'],
    ['training_course_assignment_rules', '2 course assignment rule(s)'],
  ];

  for (const [table, label] of blockers) {
    it(`refuses to delete a station used by ${table}`, async () => {
      const { deleteWhere } = stubDb({ [table]: 2 });
      await assert.rejects(deleteStation(STATION_ID, {}), {
        errorCode: 'STATION_IN_USE',
        message: `Cannot delete: ${label} still reference this station.`,
      });
      assert.equal(deleteWhere.mock.callCount(), 0);
    });
  }

  it('deletes an unused station and ignores archived content', async () => {
    const { wheres, deleteWhere } = stubDb({});
    await deleteStation(STATION_ID, {});
    assert.equal(deleteWhere.mock.callCount(), 1);
    assert.match(wheres['procedures'] ?? '', /"procedures"."status" <> /);
    for (const table of [
      'training_courses',
      'training_course_assignment_rules',
    ]) {
      assert.match(wheres[table] ?? '', /"training_courses"."status" <> /);
    }
  });
});
