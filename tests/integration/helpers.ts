import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { inArray } from 'drizzle-orm';
import { db } from '../../src/db/client.ts';
import {
  employees,
  locations,
  notifications,
  procedures,
  stations,
  subcategories,
  trainingCourses,
  user,
} from '../../src/db/index.ts';

export function testBlocks(text: string) {
  return {
    blocks: [{ id: 'b1', kind: 'text', body: { en: text, es: text } }],
  };
}

export interface TestFixture {
  tag: string;
  locationId: string;
  subcategoryId: string;
  adminActor: {
    id: string;
    employeeId: string;
    name: string;
    email: string;
    role: 'super_admin';
    isSuperAdmin: true;
  };
  stationAId: string;
  stationBId: string;
  manager: { id: string; userId: string; role: 'manager' };
  supervisor: { id: string; userId: string; role: 'supervisor' };
  empA: { id: string; userId: string; role: 'employee' };
  empB: { id: string; userId: string; role: 'employee' };
  trackProcedure: (id: string) => void;
  trackCourse: (id: string) => void;
  cleanup: () => Promise<void>;
}

/**
 * Creates isolated stations, auth users, and employees for all operational roles
 * (manager, supervisor, employee on Station A, employee on Station B).
 * Always call `fixture.cleanup()` inside a `finally` block.
 */
export async function createTestFixture(): Promise<TestFixture> {
  const tag = crypto.randomUUID().slice(0, 8);
  const createdProcedureIds: string[] = [];
  const createdCourseIds: string[] = [];
  const createdEmployeeIds: string[] = [];
  const createdUserIds: string[] = [];
  const createdStationIds: string[] = [];

  const [existingLocation] = await db
    .select({ id: locations.id })
    .from(locations)
    .limit(1);
  assert.ok(existingLocation, 'Need at least 1 location in DB');

  const [existingSubcat] = await db
    .select({ id: subcategories.id })
    .from(subcategories)
    .limit(1);
  assert.ok(existingSubcat, 'Need at least 1 subcategory in DB');

  const [existingUser] = await db
    .select({ id: user.id, name: user.name, email: user.email })
    .from(user)
    .limit(1);
  assert.ok(existingUser, 'Need at least 1 auth user in DB');

  const cleanup = async () => {
    if (createdCourseIds.length > 0) {
      await db
        .delete(trainingCourses)
        .where(inArray(trainingCourses.id, createdCourseIds));
    }
    if (createdProcedureIds.length > 0) {
      await db
        .delete(procedures)
        .where(inArray(procedures.id, createdProcedureIds));
    }
    if (createdUserIds.length > 0) {
      await db
        .delete(notifications)
        .where(inArray(notifications.userId, createdUserIds));
    }
    if (createdEmployeeIds.length > 0) {
      await db
        .delete(employees)
        .where(inArray(employees.id, createdEmployeeIds));
    }
    if (createdUserIds.length > 0) {
      await db.delete(user).where(inArray(user.id, createdUserIds));
    }
    if (createdStationIds.length > 0) {
      await db.delete(stations).where(inArray(stations.id, createdStationIds));
    }
  };

  try {
    const [stationA] = await db
      .insert(stations)
      .values({ name: `Test Station A ${tag}`, status: 'active' })
      .returning({ id: stations.id });
    const [stationB] = await db
      .insert(stations)
      .values({ name: `Test Station B ${tag}`, status: 'active' })
      .returning({ id: stations.id });
    createdStationIds.push(stationA!.id, stationB!.id);

    const makeRoleUser = async <
      R extends 'manager' | 'supervisor' | 'employee',
    >(
      label: string,
      role: R,
      stationIds: string[],
    ): Promise<{ id: string; userId: string; role: R }> => {
      const uid = `test-${label}-${tag}`;
      const email = `test-${label}-${tag}@example.invalid`;
      await db.insert(user).values({
        id: uid,
        name: `Test ${label} ${tag}`,
        email,
        emailVerified: true,
      });
      createdUserIds.push(uid);

      const [emp] = await db
        .insert(employees)
        .values({
          userId: uid,
          name: `Test ${label} ${tag}`,
          email,
          locationId: existingLocation.id,
          role,
          status: 'active',
          stationIds,
        })
        .returning({ id: employees.id });
      createdEmployeeIds.push(emp!.id);

      return { id: emp!.id, userId: uid, role };
    };

    const manager = await makeRoleUser('mgr', 'manager', []);
    const supervisor = await makeRoleUser('sup', 'supervisor', []);
    const empA = await makeRoleUser('empa', 'employee', [stationA!.id]);
    const empB = await makeRoleUser('empb', 'employee', [stationB!.id]);

    return {
      tag,
      locationId: existingLocation.id,
      subcategoryId: existingSubcat.id,
      adminActor: {
        id: existingUser.id,
        employeeId: existingUser.id,
        name: existingUser.name ?? 'Lifecycle Test Admin',
        email: existingUser.email,
        role: 'super_admin',
        isSuperAdmin: true,
      },
      stationAId: stationA!.id,
      stationBId: stationB!.id,
      manager,
      supervisor,
      empA,
      empB,
      trackProcedure: (id) => {
        createdProcedureIds.push(id);
      },
      trackCourse: (id) => {
        createdCourseIds.push(id);
      },
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
