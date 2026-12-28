import { afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { getTableName, type SQL, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { magicLink } from 'better-auth/plugins';
import { auth } from '../../src/config/auth.ts';
import { db } from '../../src/db/client.ts';
import {
  inviteIdentifier,
  inviteTokenFromIdentifier,
  invitesForEmail,
} from '../../src/services/auth/invite-tokens.service.ts';
import { setEmployeePassword } from '../../src/services/auth/set-password.service.ts';
import { resetLoginForEmailChange } from '../../src/services/employee/employee-email-change.service.ts';
import { getActiveInviteUrl } from '../../src/services/employee/employee-invites.service.ts';

interface Write {
  op: 'update' | 'insert' | 'delete';
  table: string;
  values?: Record<string, unknown>;
  where?: { sql: string; params: unknown[] };
}

const render = (condition: SQL | undefined) => {
  const { sql, params } = new PgDialect().sqlToQuery(condition!);
  return { sql, params };
};

/**
 * Fake transaction. `selects` lists the rows each select on a table returns,
 * in order; `returning` lists the rows an update on a table reports.
 */
function fakeTx(
  selects: Record<string, unknown[][]>,
  returning: Record<string, unknown[]> = {},
) {
  const writes: Write[] = [];
  const tx = {
    select: () => {
      let table = '';
      const chain = {
        from(t: Table) {
          table = getTableName(t);
          return chain;
        },
        where: () => chain,
        orderBy: () => chain,
        limit: () => Promise.resolve(selects[table]?.shift() ?? []),
        getSQL: () => undefined,
      };
      return chain;
    },
    update: (t: Table) => ({
      set: (values: Record<string, unknown>) => ({
        where: (condition: SQL) => {
          const table = getTableName(t);
          writes.push({
            op: 'update',
            table,
            values,
            where: render(condition),
          });
          return Object.assign(Promise.resolve(), {
            returning: () => Promise.resolve(returning[table] ?? []),
          });
        },
      }),
    }),
    insert: (t: Table) => ({
      values: (values: Record<string, unknown>) => {
        writes.push({ op: 'insert', table: getTableName(t), values });
        return Promise.resolve();
      },
    }),
    delete: (t: Table) => ({
      where: (condition: SQL) => {
        writes.push({
          op: 'delete',
          table: getTableName(t),
          where: render(condition),
        });
        return Promise.resolve();
      },
    }),
  };
  const find = (op: Write['op'], table: string) =>
    writes.find((w) => w.op === op && w.table === table);
  return { tx, writes, find };
}

const EMAIL = 'ana@example.com';
const pending = {
  id: 'emp-1',
  name: 'Ana',
  email: EMAIL,
  userId: null,
  status: 'pending',
  requirePasswordChange: true,
};

describe('setEmployeePassword', () => {
  afterEach(() => mock.restoreAll());

  const run = (fake: ReturnType<typeof fakeTx>) => {
    mock.method(db, 'transaction', ((fn: (tx: unknown) => unknown) =>
      fn(fake.tx)) as never);
    return setEmployeePassword('user-1', 'a-new-password');
  };

  it('does not link an unverified user to the invited employee', async () => {
    const fake = fakeTx({
      user: [[{ email: EMAIL, emailVerified: false }]],
      employees: [[], [pending]],
    });
    await assert.rejects(run(fake), {
      statusCode: 403,
      details: { code: 'EMAIL_NOT_VERIFIED' },
    });
    assert.deepEqual(fake.writes, []);
  });

  it('activates a normal invite and creates the password', async () => {
    const fake = fakeTx(
      {
        user: [[{ email: EMAIL, emailVerified: true }]],
        employees: [[], [pending]],
      },
      { employees: [{ id: 'emp-1' }] },
    );
    assert.deepEqual(await run(fake), {
      employeeId: 'emp-1',
      firstActivation: true,
    });
    const link = fake.find('update', 'employees');
    assert.equal(link?.values?.['userId'], 'user-1');
    assert.match(link?.where?.sql ?? '', /"user_id" is null/);
    assert.ok(link?.where?.params.includes('pending'));
    assert.ok(link?.where?.params.includes(EMAIL));
    assert.equal(
      fake.find('insert', 'account')?.values?.['providerId'],
      'credential',
    );
    assert.ok(fake.find('delete', 'session'));
  });

  it('refuses a first activation when the login already has a password', async () => {
    const fake = fakeTx(
      {
        user: [[{ email: EMAIL, emailVerified: true }]],
        employees: [[], [pending]],
        account: [[{ id: 'acc-1' }]],
      },
      { employees: [{ id: 'emp-1' }] },
    );
    await assert.rejects(run(fake), {
      statusCode: 409,
      details: { code: 'INVITE_NOT_USABLE' },
    });
    assert.deepEqual(fake.writes, []);
  });

  it('writes no password when the employee was changed or taken', async () => {
    const fake = fakeTx({
      user: [[{ email: EMAIL, emailVerified: true }]],
      employees: [[], [{ ...pending, userId: 'someone-else' }]],
    });
    await assert.rejects(run(fake), {
      statusCode: 409,
      details: { code: 'INVITE_NOT_USABLE' },
    });
    assert.equal(fake.find('insert', 'account'), undefined);
    assert.equal(fake.find('update', 'account'), undefined);
  });

  it('creates a missing password for an already linked employee', async () => {
    const linked = { ...pending, userId: 'user-1', status: 'active' };
    const fake = fakeTx(
      {
        user: [[{ email: EMAIL, emailVerified: true }]],
        employees: [[linked]],
      },
      { employees: [{ id: 'emp-1' }] },
    );
    assert.equal((await run(fake)).firstActivation, false);
    assert.ok(fake.find('insert', 'account'));
  });

  it('does not reactivate a deactivated employee', async () => {
    const linked = { ...pending, userId: 'user-1', status: 'deactivated' };
    const fake = fakeTx({
      user: [[{ email: EMAIL, emailVerified: true }]],
      employees: [[linked]],
    });
    await assert.rejects(run(fake), {
      details: { code: 'EMPLOYEE_DEACTIVATED' },
    });
    assert.deepEqual(fake.writes, []);
  });
});

describe('resetLoginForEmailChange', () => {
  // The delete's subquery needs a real query builder.
  const run = (
    fake: ReturnType<typeof fakeTx>,
    userId: string | null,
    newEmail: string,
  ) =>
    resetLoginForEmailChange(
      { ...fake.tx, select: db.select.bind(db) } as never,
      { id: 'emp-1', email: EMAIL, userId },
      newEmail,
    );

  it('drops the login a mistyped invite created', async () => {
    const fake = fakeTx({});
    assert.equal(await run(fake, null, 'anna@example.com'), false);
    assert.equal(fake.find('update', 'user'), undefined);
    assert.ok(fake.find('delete', 'verification'));
    const removed = fake.find('delete', 'user')?.where;
    assert.deepEqual(removed?.params, [EMAIL, 'super_admin']);
    assert.match(removed?.sql ?? '', /not exists \(select .*"employees"/);
  });

  it('signs a linked employee out and removes the password', async () => {
    const fake = fakeTx({});
    assert.equal(await run(fake, 'user-1', 'anna@example.com'), true);
    assert.deepEqual(fake.find('update', 'user')?.values, {
      email: 'anna@example.com',
      emailVerified: false,
    });
    assert.ok(fake.find('delete', 'account'));
    assert.ok(fake.find('delete', 'session'));
    assert.equal(fake.find('delete', 'user'), undefined);
  });

  it('keeps the login when only letter case changes', async () => {
    const fake = fakeTx({});
    assert.equal(await run(fake, 'user-1', 'Ana@example.com'), false);
    assert.deepEqual(
      fake.writes.map((w) => `${w.op} ${w.table}`),
      ['update user'],
    );
  });
});

describe('invites', () => {
  afterEach(() => mock.restoreAll());

  it('uses the same identifier and value format as Better Auth', async () => {
    const store: Record<string, Record<string, unknown>[]> = {
      user: [],
      session: [],
      account: [],
      verification: [],
    };
    let token = '';
    const instance = betterAuth({
      baseURL: 'http://localhost:9999',
      secret: 'unit-test-secret-unit-test-secret-123',
      database: memoryAdapter(store as never),
      plugins: [
        magicLink({
          sendMagicLink: async (data) => {
            token = data.token;
          },
        }),
      ],
    });
    await instance.api.signInMagicLink({
      body: { email: EMAIL },
      headers: new Headers(),
    });
    const row = store['verification']?.[0];
    assert.equal(row?.['identifier'], inviteIdentifier(token));
    const needle = render(invitesForEmail(EMAIL)).params.at(-1);
    assert.ok(String(row?.['value']).includes(String(needle)));
  });

  it('builds a copied link with the bare token', async () => {
    const fake = fakeTx({ verification: [[{ identifier: 'magic-link:abc' }]] });
    mock.method(db, 'select', fake.tx.select as never);
    const url = await getActiveInviteUrl(EMAIL, 'en');
    assert.match(url ?? '', /\/en\/invite\/token\?token=abc$/);
    assert.equal(inviteTokenFromIdentifier('abc'), 'abc');
  });

  it('rejects public sign-up outside production too', async () => {
    await assert.rejects(
      auth.api.signUpEmail({
        body: { email: EMAIL, password: 'attacker-password', name: 'x' },
      }),
      /sign up is not enabled/i,
    );
  });
});
