import { eq, inArray, and } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import { employees, employeeSupervisors } from '../../db/index.ts';

export async function listSupervisors(locationId?: string) {
  const conditions = [
    eq(employees.role, 'supervisor'),
    eq(employees.status, 'active'),
  ];
  if (locationId) {
    conditions.push(eq(employees.locationId, locationId));
  }
  const supervisors = await db
    .select({
      id: employees.id,
      name: employees.name,
      email: employees.email,
      locationId: employees.locationId,
    })
    .from(employees)
    .where(and(...conditions))
    .orderBy(employees.name);

  if (supervisors.length === 0) {
    return supervisors.map((supervisor) => ({
      ...supervisor,
      subordinateIds: [] as string[],
    }));
  }

  const assignments = await db
    .select({
      supervisorId: employeeSupervisors.supervisorId,
      employeeId: employees.id,
    })
    .from(employeeSupervisors)
    .innerJoin(employees, eq(employees.id, employeeSupervisors.employeeId))
    .where(
      and(
        inArray(
          employeeSupervisors.supervisorId,
          supervisors.map((supervisor) => supervisor.id),
        ),
        eq(employees.role, 'employee'),
        eq(employees.status, 'active'),
      ),
    );
  const employeeIdsBySupervisor = new Map<string, string[]>();
  for (const assignment of assignments) {
    const ids = employeeIdsBySupervisor.get(assignment.supervisorId) ?? [];
    ids.push(assignment.employeeId);
    employeeIdsBySupervisor.set(assignment.supervisorId, ids);
  }

  return supervisors.map((supervisor) => ({
    ...supervisor,
    subordinateIds: employeeIdsBySupervisor.get(supervisor.id) ?? [],
  }));
}

export async function listManagers(locationId?: string) {
  const conditions = [
    eq(employees.role, 'manager'),
    eq(employees.status, 'active'),
  ];
  if (locationId) {
    conditions.push(eq(employees.locationId, locationId));
  }
  return db
    .select({
      id: employees.id,
      name: employees.name,
      email: employees.email,
      locationId: employees.locationId,
    })
    .from(employees)
    .where(and(...conditions))
    .orderBy(employees.name);
}
