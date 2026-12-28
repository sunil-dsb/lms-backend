import { afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { getTableName, type SQL, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { db } from '../../src/db/client.ts';
import {
  deleteCategory,
  getProceduresCountForCategoryIds,
} from '../../src/services/categories/categories.service.ts';
import { deleteSubcategory } from '../../src/services/categories/subcategories.service.ts';

const ID = '11111111-1111-4111-8111-111111111111';

/** Stubs the db: `rows` maps a table name to the rows a select returns. */
function stubDb(rows: Record<string, unknown[]>) {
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
        const result = Promise.resolve(rows[table] ?? []);
        return Object.assign(result, {
          limit: () => result,
          groupBy: () => result,
        });
      },
    };
    return chain;
  };
  const deleteWhere = mock.fn(() => Promise.resolve());
  mock.method(db, 'select', select as never);
  mock.method(db, 'delete', (() => ({ where: deleteWhere })) as never);
  return { wheres, deleteWhere };
}

describe('deleteSubcategory', () => {
  afterEach(() => mock.restoreAll());

  const cases: [string, { total: number; archived: number }, string][] = [
    ['active procedures', { total: 2, archived: 0 }, '2 procedure(s)'],
    [
      'only archived procedures',
      { total: 1, archived: 1 },
      '1 procedure(s) (1 archived)',
    ],
  ];

  for (const [label, usage, text] of cases) {
    it(`refuses to delete while used by ${label}`, async () => {
      const { deleteWhere } = stubDb({
        subcategories: [{ id: ID }],
        procedures: [usage],
      });
      await assert.rejects(deleteSubcategory(ID), {
        errorCode: 'SUBCATEGORY_IN_USE',
        statusCode: 409,
        message: `Cannot delete: ${text} still use this subcategory. Move them to another subcategory first.`,
      });
      assert.equal(deleteWhere.mock.callCount(), 0);
    });
  }

  it('deletes an unused subcategory', async () => {
    const { deleteWhere } = stubDb({
      subcategories: [{ id: ID }],
      procedures: [{ total: 0, archived: 0 }],
    });
    await deleteSubcategory(ID);
    assert.equal(deleteWhere.mock.callCount(), 1);
  });
});

describe('deleteCategory', () => {
  afterEach(() => mock.restoreAll());

  it('refuses to delete while procedures use its subcategories', async () => {
    const { deleteWhere } = stubDb({
      categories: [{ id: ID }],
      procedures: [{ total: 3, archived: 1 }],
    });
    await assert.rejects(deleteCategory(ID), {
      errorCode: 'CATEGORY_IN_USE',
      statusCode: 409,
      message:
        'Cannot delete: 3 procedure(s) (1 archived) still use this category. Move them to another category first.',
    });
    assert.equal(deleteWhere.mock.callCount(), 0);
  });

  it('deletes a category no procedure uses', async () => {
    const { deleteWhere } = stubDb({
      categories: [{ id: ID }],
      procedures: [{ total: 0, archived: 0 }],
    });
    await deleteCategory(ID);
    assert.equal(deleteWhere.mock.callCount(), 1);
  });
});

describe('getProceduresCountForCategoryIds', () => {
  afterEach(() => mock.restoreAll());

  it('leaves archived procedures out of the count', async () => {
    const { wheres } = stubDb({
      subcategories: [{ categoryId: ID, count: 3 }],
    });
    const counts = await getProceduresCountForCategoryIds([ID]);
    assert.equal(counts.get(ID), 3);
    assert.match(wheres['subcategories'] ?? '', /"procedures"."status" <> /);
  });
});
