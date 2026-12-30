import { eq, inArray, and, ne } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import {
  employees,
  employeeSuperiors,
  supervisorManagers,
} from '../../db/index.ts';

import type { EmployeeRole, EmployeeStatus } from '../../db/index.ts';

import { logger } from '../../config/logger.ts';

import * as notificationsService from '../notifications/notifications.service.ts';
import ApiError from '../../shared/utils/ApiError.ts';

type DbLike = Pick<typeof db, 'select'>;

/**
 * Validates that every target ID exists, is not the employee themselves,
 * has one of the allowed roles, and belongs to the same location.
 */
export async function validateHierarchyTargets(params: {
  targetIds: string[];
  allowedRoles: EmployeeRole[];
  locationId: string;
  excludeEmployeeId?: string;
  fieldLabel: string;
  client?: DbLike;
}): Promise<void> {
  const uniqueIds = Array.from(new Set(params.targetIds));
  if (uniqueIds.length === 0) return;

  if (
    params.excludeEmployeeId &&
    uniqueIds.includes(params.excludeEmployeeId)
  ) {
    throw new ApiError(
      'An employee cannot be assigned to themselves',
      400,
      true,
      '',
      { code: 'INVALID_INPUT' },
    );
  }

  const client = params.client ?? db;
  const rows = await client
    .select({
      id: employees.id,
      role: employees.role,
      locationId: employees.locationId,
    })
    .from(employees)
    .where(inArray(employees.id, uniqueIds));

  if (rows.length !== uniqueIds.length) {
    throw new ApiError(
      `One or more selected ${params.fieldLabel} do not exist`,
      400,
      true,
      '',
      { code: 'INVALID_INPUT' },
    );
  }

  for (const row of rows) {
    if (!params.allowedRoles.includes(row.role as EmployeeRole)) {
      throw new ApiError(
        `Invalid role for ${params.fieldLabel}: expected ${params.allowedRoles.join(' or ')}`,
        400,
        true,
        '',
        { code: 'INVALID_INPUT' },
      );
    }
    if (row.locationId !== params.locationId) {
      throw new ApiError(
        `Selected ${params.fieldLabel} must belong to the same location`,
        400,
        true,
        '',
        { code: 'INVALID_INPUT' },
      );
    }
  }
}

export async function getEmployeeSupervisors(employeeId: string) {
  const rows = await db
    .select({
      id: employees.id,
      name: employees.name,
      email: employees.email,
      role: employees.role,
    })
    .from(employeeSuperiors)
    .innerJoin(employees, eq(employees.id, employeeSuperiors.superiorId))
    .where(eq(employeeSuperiors.employeeId, employeeId));
  return rows;
}

export async function getSupervisorManagers(supervisorId: string) {
  const rows = await db
    .select({
      id: employees.id,
      name: employees.name,
      email: employees.email,
      role: employees.role,
    })
    .from(supervisorManagers)
    .innerJoin(employees, eq(employees.id, supervisorManagers.managerId))
    .where(eq(supervisorManagers.supervisorId, supervisorId));
  return rows;
}

export async function getSupervisorSubordinates(supervisorId: string) {
  const rows = await db
    .select({
      id: employees.id,
      name: employees.name,
      email: employees.email,
      employeeCode: employees.employeeCode,
      locationId: employees.locationId,
      role: employees.role,
      status: employees.status,
    })
    .from(employeeSuperiors)
    .innerJoin(employees, eq(employees.id, employeeSuperiors.employeeId))
    .where(
      and(
        eq(employeeSuperiors.superiorId, supervisorId),
        ne(employeeSuperiors.employeeId, supervisorId),
      ),
    );
  return rows.filter((r) => r.id !== supervisorId);
}

export async function getManagerSubordinates(managerId: string) {
  // 1. Direct supervisors assigned to this manager (never include managerId)
  const sups = await db
    .select({
      id: employees.id,
      name: employees.name,
      email: employees.email,
      employeeCode: employees.employeeCode,
      locationId: employees.locationId,
      role: employees.role,
      status: employees.status,
    })
    .from(supervisorManagers)
    .innerJoin(employees, eq(employees.id, supervisorManagers.supervisorId))
    .where(
      and(
        eq(supervisorManagers.managerId, managerId),
        ne(supervisorManagers.supervisorId, managerId),
      ),
    );

  const supervisorIds = sups.map((s) => s.id).filter((id) => id !== managerId);

  let emps: Array<{
    id: string;
    name: string;
    email: string;
    employeeCode: string | null;
    locationId: string;
    role: EmployeeRole;
    status: EmployeeStatus;
  }> = [];

  const targetSupervisorIds = Array.from(
    new Set([...supervisorIds, managerId]),
  );

  if (targetSupervisorIds.length > 0) {
    emps = await db
      .select({
        id: employees.id,
        name: employees.name,
        email: employees.email,
        employeeCode: employees.employeeCode,
        locationId: employees.locationId,
        role: employees.role,
        status: employees.status,
      })
      .from(employeeSuperiors)
      .innerJoin(employees, eq(employees.id, employeeSuperiors.employeeId))
      .where(
        and(
          inArray(employeeSuperiors.superiorId, targetSupervisorIds),
          ne(employeeSuperiors.employeeId, managerId),
        ),
      );
  }

  const map = new Map<string, (typeof sups)[0]>();
  for (const s of sups) {
    if (s.id !== managerId) map.set(s.id, s);
  }
  for (const e of emps) {
    if (e.id !== managerId) map.set(e.id, e);
  }

  return Array.from(map.values()).filter((item) => item.id !== managerId);
}

/**
 * Notify manager(s) and super admins when supervisors are newly attached to a
 * manager's team ("Manage subordinates", or the employee create/edit forms).
 *
 * Fire-and-forget on purpose: hierarchy edits go through a transaction and a
 * slow email must never block or roll them back. Only newly added links are
 * passed in, so re-saving the same list does not spam anyone.
 */
export function notifySupervisorsAddedToManagers(
  managerIds: string[],
  supervisorIds: string[],
  actorUserId?: string,
): void {
  const managerIdList = Array.from(new Set(managerIds.filter(Boolean)));
  const supervisorIdList = Array.from(new Set(supervisorIds.filter(Boolean)));
  if (managerIdList.length === 0 || supervisorIdList.length === 0) return;

  void (async () => {
    const [managerRows, supervisorRows, adminUserIds] = await Promise.all([
      db
        .select({
          id: employees.id,
          name: employees.name,
          userId: employees.userId,
        })
        .from(employees)
        .where(inArray(employees.id, managerIdList)),
      db
        .select({ id: employees.id, name: employees.name })
        .from(employees)
        .where(inArray(employees.id, supervisorIdList)),
      notificationsService.getSuperAdminUserIds(),
    ]);

    if (managerRows.length === 0 || supervisorRows.length === 0) return;

    const supervisorNames = supervisorRows.map((row) => row.name);
    const managerNames = managerRows.map((row) => row.name);
    const names = supervisorNames.join(', ');
    const one = supervisorRows.length === 1;
    const singleSupervisorId = supervisorRows[0]?.id;
    const singleManagerId = managerRows[0]?.id;

    // Each manager hears about their own new team member(s).
    for (const manager of managerRows) {
      if (!manager.userId || manager.userId === actorUserId) continue;
      try {
        await notificationsService.notify(manager.userId, 'employee_joined', {
          title: one
            ? `New supervisor in your team: ${names}`
            : `${supervisorRows.length} new supervisors in your team`,
          message: one
            ? `${names} is now reporting to you as a supervisor.`
            : `${names} are now reporting to you.`,
          actionUrl:
            one && singleSupervisorId
              ? `/admin/employees/${singleSupervisorId}`
              : '/admin/employees',
          metadata: {
            managerId: manager.id,
            supervisorIds: supervisorIdList,
            memberNames: supervisorNames,
            leaderNames: [manager.name],
            audience: 'leader',
            relationship: 'supervisor_manager',
          },
        });
      } catch (err) {
        logger.error(
          { err, managerId: manager.id },
          'Failed to notify manager about new supervisor',
        );
      }
    }

    // Super admins get an audit-style copy. Unlike content notifications, the
    // acting admin is included so there is a record of the hierarchy change.
    const adminRecipients = adminUserIds.filter(
      (id) => !managerRows.some((manager) => manager.userId === id),
    );
    if (adminRecipients.length > 0) {
      await notificationsService.notifyMany(
        adminRecipients,
        'employee_joined',
        {
          title: one
            ? `Supervisor assigned: ${names}`
            : `${supervisorRows.length} supervisors assigned`,
          message: one
            ? `${names} is now under manager ${managerNames.join(', ')}.`
            : `${names} are now under ${managerNames.join(', ')}.`,
          actionUrl:
            managerIdList.length === 1 && singleManagerId
              ? `/admin/employees/${singleManagerId}`
              : '/admin/employees',
          metadata: {
            managerIds: managerIdList,
            supervisorIds: supervisorIdList,
            memberNames: supervisorNames,
            leaderNames: managerNames,
            audience: 'admin',
            relationship: 'supervisor_manager',
          },
        },
      );
    }
  })().catch((err) => {
    logger.error(
      { err, managerIds: managerIdList },
      'Failed to send manager team notifications',
    );
  });
}

/**
 * Symmetric helper for the other side of the hierarchy: notify supervisor(s)
 * and super admins when employees are newly attached to them.
 */
export function notifyEmployeesAddedToSupervisors(
  supervisorIds: string[],
  employeeIds: string[],
  actorUserId?: string,
): void {
  const supervisorIdList = Array.from(new Set(supervisorIds.filter(Boolean)));
  const employeeIdList = Array.from(new Set(employeeIds.filter(Boolean)));
  if (supervisorIdList.length === 0 || employeeIdList.length === 0) return;

  void (async () => {
    const [supervisorRows, employeeRows, adminUserIds] = await Promise.all([
      db
        .select({
          id: employees.id,
          name: employees.name,
          userId: employees.userId,
          role: employees.role,
        })
        .from(employees)
        .where(inArray(employees.id, supervisorIdList)),
      db
        .select({ id: employees.id, name: employees.name })
        .from(employees)
        .where(inArray(employees.id, employeeIdList)),
      notificationsService.getSuperAdminUserIds(),
    ]);

    if (supervisorRows.length === 0 || employeeRows.length === 0) return;

    const employeeNames = employeeRows.map((row) => row.name);
    const supervisorNames = supervisorRows.map((row) => row.name);
    const names = employeeNames.join(', ');
    const one = employeeRows.length === 1;
    const singleEmployeeId = employeeRows[0]?.id;
    const singleSupervisorId = supervisorRows[0]?.id;

    for (const supervisor of supervisorRows) {
      if (!supervisor.userId || supervisor.userId === actorUserId) continue;
      try {
        await notificationsService.notify(
          supervisor.userId,
          'employee_joined',
          {
            title: one
              ? `New team member: ${names}`
              : `${employeeRows.length} new team members`,
            message: one
              ? `${names} is now reporting to you.`
              : `${names} are now reporting to you.`,
            actionUrl:
              one && singleEmployeeId
                ? `/admin/employees/${singleEmployeeId}`
                : '/admin/employees',
            metadata: {
              supervisorId: supervisor.id,
              employeeIds: employeeIdList,
              memberNames: employeeNames,
              leaderNames: [supervisor.name],
              audience: 'leader',
              relationship: 'employee_supervisor',
            },
          },
        );
      } catch (err) {
        logger.error(
          { err, supervisorId: supervisor.id },
          'Failed to notify supervisor about new employee',
        );
      }
    }

    const allManagers =
      supervisorRows.length > 0 &&
      supervisorRows.every((s) => s.role === 'manager');
    const leaderRoleLabel = allManagers ? 'manager' : 'supervisor';

    const adminRecipients = adminUserIds.filter(
      (id) => !supervisorRows.some((supervisor) => supervisor.userId === id),
    );
    if (adminRecipients.length > 0) {
      await notificationsService.notifyMany(
        adminRecipients,
        'employee_joined',
        {
          title: one
            ? `Employee assigned: ${names}`
            : `${employeeRows.length} employees assigned`,
          message: one
            ? `${names} is now under ${leaderRoleLabel} ${supervisorNames.join(', ')}.`
            : `${names} are now under ${supervisorNames.join(', ')}.`,
          actionUrl:
            supervisorIdList.length === 1 && singleSupervisorId
              ? `/admin/employees/${singleSupervisorId}`
              : '/admin/employees',
          metadata: {
            supervisorIds: supervisorIdList,
            employeeIds: employeeIdList,
            memberNames: employeeNames,
            leaderNames: supervisorNames,
            audience: 'admin',
            relationship: 'employee_supervisor',
          },
        },
      );
    }
  })().catch((err) => {
    logger.error(
      { err, supervisorIds: supervisorIdList },
      'Failed to send supervisor team notifications',
    );
  });
}

export async function setSupervisorSubordinates(
  supervisorId: string,
  employeeIds: string[],
  actorUserId?: string,
) {
  let addedEmployeeIds: string[] = [];

  await db.transaction(async (tx) => {
    // Capture the current links so we only notify for newly added employees.
    const previous = await tx
      .select({ employeeId: employeeSuperiors.employeeId })
      .from(employeeSuperiors)
      .where(eq(employeeSuperiors.superiorId, supervisorId));
    const previousSet = new Set(previous.map((row) => row.employeeId));
    const uniqueEmployeeIds = Array.from(new Set(employeeIds)).filter(
      (id) => id !== supervisorId,
    );
    const nextEmployeeSet = new Set(uniqueEmployeeIds);
    const removedEmployeeIds = previous
      .map((row) => row.employeeId)
      .filter((id) => id !== supervisorId && !nextEmployeeSet.has(id));

    // Never leave an active employee without any active superior.
    if (removedEmployeeIds.length > 0) {
      const activeRemovedEmployees = await tx
        .select({ id: employees.id })
        .from(employees)
        .where(
          and(
            inArray(employees.id, removedEmployeeIds),
            ne(employees.status, 'deactivated'),
          ),
        );
      if (activeRemovedEmployees.length > 0) {
        const activeRemovedIds = activeRemovedEmployees.map((row) => row.id);
        const otherActiveSuperiors = await tx
          .select({ employeeId: employeeSuperiors.employeeId })
          .from(employeeSuperiors)
          .innerJoin(employees, eq(employees.id, employeeSuperiors.superiorId))
          .where(
            and(
              inArray(employeeSuperiors.employeeId, activeRemovedIds),
              ne(employeeSuperiors.superiorId, supervisorId),
              eq(employees.status, 'active'),
            ),
          );
        const coveredEmployeeIds = new Set(
          otherActiveSuperiors.map((row) => row.employeeId),
        );
        const orphanedCount = activeRemovedIds.filter(
          (id) => !coveredEmployeeIds.has(id),
        ).length;
        if (orphanedCount > 0) {
          throw new ApiError(
            `Cannot remove ${orphanedCount} employee(s) from this supervisor because they would be left with no active superior. Reassign them first.`,
            409,
            true,
            '',
            { code: 'ORPHANED_SUBORDINATES' },
          );
        }
      }
    }

    // 1. Remove existing employee-supervisor links for this supervisor
    await tx
      .delete(employeeSuperiors)
      .where(eq(employeeSuperiors.superiorId, supervisorId));

    // 2. If new employees provided, insert them
    if (uniqueEmployeeIds.length > 0) {
      await tx.insert(employeeSuperiors).values(
        uniqueEmployeeIds.map((employeeId) => ({
          superiorId: supervisorId,
          employeeId,
        })),
      );
    }

    addedEmployeeIds = uniqueEmployeeIds.filter(
      (employeeId) => !previousSet.has(employeeId),
    );
  });

  if (addedEmployeeIds.length > 0) {
    notifyEmployeesAddedToSupervisors(
      [supervisorId],
      addedEmployeeIds,
      actorUserId,
    );
  }

  // Read after commit so the response reflects the new hierarchy.
  return getSupervisorSubordinates(supervisorId);
}

export async function setManagerSupervisors(
  managerId: string,
  supervisorIds: string[],
  actorUserId?: string,
) {
  let addedSupervisorIds: string[] = [];

  const rows = await db.transaction(async (tx) => {
    // Capture the current links so we only notify for newly added supervisors.
    const previous = await tx
      .select({ supervisorId: supervisorManagers.supervisorId })
      .from(supervisorManagers)
      .where(eq(supervisorManagers.managerId, managerId));
    const previousSet = new Set(previous.map((row) => row.supervisorId));
    const uniqueSupervisorIds = Array.from(new Set(supervisorIds)).filter(
      (id) => id !== managerId,
    );
    const nextSupervisorSet = new Set(uniqueSupervisorIds);
    const removedSupervisorIds = previous
      .map((row) => row.supervisorId)
      .filter((id) => id !== managerId && !nextSupervisorSet.has(id));

    // Never leave an active supervisor without any active manager.
    if (removedSupervisorIds.length > 0) {
      const activeRemovedSupervisors = await tx
        .select({ id: employees.id })
        .from(employees)
        .where(
          and(
            inArray(employees.id, removedSupervisorIds),
            ne(employees.status, 'deactivated'),
          ),
        );
      if (activeRemovedSupervisors.length > 0) {
        const activeRemovedIds = activeRemovedSupervisors.map((row) => row.id);
        const otherActiveManagers = await tx
          .select({ supervisorId: supervisorManagers.supervisorId })
          .from(supervisorManagers)
          .innerJoin(employees, eq(employees.id, supervisorManagers.managerId))
          .where(
            and(
              inArray(supervisorManagers.supervisorId, activeRemovedIds),
              ne(supervisorManagers.managerId, managerId),
              eq(employees.status, 'active'),
            ),
          );
        const coveredSupervisorIds = new Set(
          otherActiveManagers.map((row) => row.supervisorId),
        );
        const orphanedCount = activeRemovedIds.filter(
          (id) => !coveredSupervisorIds.has(id),
        ).length;
        if (orphanedCount > 0) {
          throw new ApiError(
            `Cannot remove ${orphanedCount} supervisor(s) from this manager because they would be left with no active manager. Reassign them first.`,
            409,
            true,
            '',
            { code: 'ORPHANED_SUBORDINATES' },
          );
        }
      }
    }

    // 1. Remove existing supervisor-manager links for this manager
    await tx
      .delete(supervisorManagers)
      .where(eq(supervisorManagers.managerId, managerId));

    // 2. If new supervisors provided, insert them
    if (uniqueSupervisorIds.length > 0) {
      await tx.insert(supervisorManagers).values(
        uniqueSupervisorIds.map((supervisorId) => ({
          managerId,
          supervisorId,
        })),
      );
    }

    addedSupervisorIds = uniqueSupervisorIds.filter(
      (supervisorId) => !previousSet.has(supervisorId),
    );

    // Return the updated list of supervisors reporting to this manager
    const updatedRows = await tx
      .select({
        id: employees.id,
        name: employees.name,
        email: employees.email,
        employeeCode: employees.employeeCode,
        locationId: employees.locationId,
        role: employees.role,
        status: employees.status,
      })
      .from(supervisorManagers)
      .innerJoin(employees, eq(employees.id, supervisorManagers.supervisorId))
      .where(eq(supervisorManagers.managerId, managerId));
    return updatedRows;
  });

  if (addedSupervisorIds.length > 0) {
    notifySupervisorsAddedToManagers(
      [managerId],
      addedSupervisorIds,
      actorUserId,
    );
  }

  return rows;
}
