import { eq, inArray, and, ne } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import {
  employees,
  user,
  locations,
  stations,
  jobs,
  employeeSuperiors,
  supervisorManagers,
} from '../../db/index.ts';
import ApiError from '../../shared/utils/ApiError.ts';
import type {
  LanguagePref,
  EmployeeRole,
  EmployeeStatus,
} from '../../db/index.ts';

import { logger } from '../../config/logger.ts';

import { syncEmployeeCourses } from '../courses/course-assignments.employee-progress.service.ts';
import { evaluateSupervisorPortalAccess } from '../courses/supervisor-portal.service.ts';
import * as notificationsService from '../notifications/notifications.service.ts';
import { normalizeName } from './employee-invites.service.ts';
import {
  notifyEmployeesAddedToSupervisors,
  notifySupervisorsAddedToManagers,
  validateHierarchyTargets,
} from './employee-relationships.service.ts';

export interface AdminUpdateEmployeeInput {
  name?: string;
  email?: string;
  locationId?: string;
  accessLevel?: EmployeeRole;
  startDate?: string | null | undefined;
  hourlyRate?: string | number | null | undefined;
  employeeCode?: string | null | undefined;
  languagePref?: LanguagePref;
  jobIds?: string[] | undefined;
  stationIds?: string[] | undefined;
  status?: EmployeeStatus | undefined;
  supervisorIds?: string[] | undefined;
  managerIds?: string[] | undefined;
  subordinateIds?: string[] | undefined;
}

export async function updateEmployeeTransaction(
  id: string,
  input: AdminUpdateEmployeeInput,
  adminId: string,
) {
  let previousRole: EmployeeRole | undefined;
  let changedEmployeeUserId: string | null = null;
  let changedEmployeeName = '';
  let addedManagerIdsForEmployee: string[] = [];
  let addedSupervisorIdsForEmployee: string[] = [];
  let addedSubordinateSupervisorIds: string[] = [];
  const changedFields: string[] = [];
  let addedSubordinateEmployeeIds: string[] = [];

  const result = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({
        id: employees.id,
        email: employees.email,
        userId: employees.userId,
        name: employees.name,
        role: employees.role,
        locationId: employees.locationId,
        stationIds: employees.stationIds,
        jobIds: employees.jobIds,
        hourlyRate: employees.hourlyRate,
        startDate: employees.startDate,
        languagePref: employees.languagePref,
      })
      .from(employees)
      .where(eq(employees.id, id))
      .limit(1);

    if (!existing) {
      throw new ApiError('Employee not found', 404, true, '', {
        code: 'EMPLOYEE_NOT_FOUND',
      });
    }
    previousRole = existing.role;
    changedEmployeeUserId = existing.userId;
    changedEmployeeName = existing.name;

    // Validate location if provided
    if (input.locationId) {
      const [loc] = await tx
        .select({ id: locations.id })
        .from(locations)
        .where(eq(locations.id, input.locationId))
        .limit(1);
      if (!loc)
        throw new ApiError('Location not found', 400, true, '', {
          code: 'LOCATION_NOT_FOUND',
        });
    }

    // Validate stations if provided
    if (input.stationIds && input.stationIds.length > 0) {
      const st = await tx
        .select({ id: stations.id })
        .from(stations)
        .where(inArray(stations.id, input.stationIds));
      if (st.length !== input.stationIds.length)
        throw new ApiError(
          'One or more selected stations do not exist',
          400,
          true,
          '',
          {
            code: 'STATION_NOT_FOUND',
          },
        );
    }

    // Validate jobs if provided
    if (input.jobIds && input.jobIds.length > 0) {
      const jb = await tx
        .select({ id: jobs.id })
        .from(jobs)
        .where(inArray(jobs.id, input.jobIds));
      if (jb.length !== input.jobIds.length)
        throw new ApiError(
          'One or more selected job roles do not exist',
          400,
          true,
          '',
          {
            code: 'JOB_NOT_FOUND',
          },
        );
    }

    // Track changed profile fields for employee_updated notification
    const sameIdSet = (a: string[] = [], b: string[] = []): boolean => {
      if (a.length !== b.length) return false;
      const sa = [...a].sort();
      const sb = [...b].sort();
      return sa.every((v, idx) => v === sb[idx]);
    };
    const normDate = (d: unknown): string =>
      d instanceof Date
        ? d.toISOString().slice(0, 10)
        : String(d ?? '').slice(0, 10);

    if (input.name !== undefined && input.name.trim() !== existing.name.trim())
      changedFields.push('name');
    if (
      input.email !== undefined &&
      input.email.trim().toLowerCase() !== existing.email.trim().toLowerCase()
    )
      changedFields.push('email');
    if (
      input.locationId !== undefined &&
      input.locationId !== existing.locationId
    )
      changedFields.push('location');
    if (
      input.stationIds !== undefined &&
      !sameIdSet(input.stationIds, existing.stationIds ?? [])
    )
      changedFields.push('stations');
    if (
      input.jobIds !== undefined &&
      !sameIdSet(input.jobIds, existing.jobIds ?? [])
    )
      changedFields.push('job roles');
    if (
      input.hourlyRate !== undefined &&
      Number(input.hourlyRate ?? 0) !== Number(existing.hourlyRate ?? 0)
    )
      changedFields.push('hourly rate');
    if (
      input.startDate !== undefined &&
      normDate(input.startDate) !== normDate(existing.startDate)
    )
      changedFields.push('start date');
    if (
      input.languagePref !== undefined &&
      input.languagePref !== existing.languagePref
    )
      changedFields.push('language preference');

    // Check email uniqueness if changed
    if (input.email && input.email !== existing.email) {
      const [emailHit] = await tx
        .select({ id: employees.id })
        .from(employees)
        .where(and(eq(employees.email, input.email), ne(employees.id, id)))
        .limit(1);
      if (emailHit)
        throw new ApiError(
          'That email is already in use by another employee.',
          409,
          true,
          '',
          {
            code: 'EMAIL_TAKEN',
          },
        );

      // Also ensure the new email is not already taken by another Better Auth user
      const [userHit] = await tx
        .select({ id: user.id })
        .from(user)
        .where(eq(user.email, input.email))
        .limit(1);
      if (userHit && userHit.id !== existing.userId) {
        throw new ApiError(
          'That email is already in use by another account.',
          409,
          true,
          '',
          { code: 'EMAIL_TAKEN' },
        );
      }

      // Sync the new email to Better Auth's user table
      if (existing.userId) {
        await tx
          .update(user)
          .set({ email: input.email })
          .where(eq(user.id, existing.userId));
      } else {
        // If not linked yet, update any user row that was created with the old email
        await tx
          .update(user)
          .set({ email: input.email })
          .where(eq(user.email, existing.email));
      }
    }

    const employeeName = input.name ? normalizeName(input.name) : existing.name;

    // Sync updated name to user table if linked
    if (existing.userId && input.name && employeeName !== existing.name) {
      await tx
        .update(user)
        .set({ name: employeeName })
        .where(eq(user.id, existing.userId));
    }

    // Remove relationships that only make sense for the employee's old role.
    // The edit form sends the new role's relationships separately below.
    // If role is changing, enforce that subordinates are reassigned first
    if (
      input.accessLevel !== undefined &&
      input.accessLevel !== existing.role
    ) {
      if (existing.role === 'manager') {
        const [hasSupSub, hasEmpSub] = await Promise.all([
          tx
            .select({ id: supervisorManagers.id })
            .from(supervisorManagers)
            .where(eq(supervisorManagers.managerId, id))
            .limit(1),
          tx
            .select({ id: employeeSuperiors.id })
            .from(employeeSuperiors)
            .where(eq(employeeSuperiors.superiorId, id))
            .limit(1),
        ]);
        if (hasSupSub.length > 0 || hasEmpSub.length > 0) {
          throw new ApiError(
            'Please reassign all supervisors and employees under this manager before changing their role.',
            400,
            true,
            '',
            { code: 'SUBORDINATES_EXIST' },
          );
        }
      }
      if (existing.role === 'supervisor') {
        if (input.accessLevel === 'employee') {
          const hasEmpSub = await tx
            .select({ id: employeeSuperiors.id })
            .from(employeeSuperiors)
            .where(eq(employeeSuperiors.superiorId, id))
            .limit(1);
          if (hasEmpSub.length > 0) {
            throw new ApiError(
              'Please reassign all employees under this supervisor before changing their role.',
              400,
              true,
              '',
              { code: 'SUBORDINATES_EXIST' },
            );
          }
        }
        await tx
          .delete(supervisorManagers)
          .where(eq(supervisorManagers.supervisorId, id));
      }
      if (existing.role === 'employee') {
        await tx
          .delete(employeeSuperiors)
          .where(eq(employeeSuperiors.employeeId, id));
      }
    }

    const [updated] = await tx
      .update(employees)
      .set({
        ...(input.name !== undefined && { name: employeeName }),
        ...(input.email !== undefined && { email: input.email }),
        ...(input.locationId !== undefined && { locationId: input.locationId }),
        ...(input.accessLevel !== undefined && { role: input.accessLevel }),
        ...(input.startDate !== undefined && { startDate: input.startDate }),
        ...(input.hourlyRate !== undefined && {
          hourlyRate:
            input.hourlyRate != null ? String(input.hourlyRate) : null,
        }),
        ...(input.employeeCode !== undefined && {
          employeeCode: input.employeeCode,
        }),
        ...(input.languagePref !== undefined && {
          languagePref: input.languagePref,
        }),
        ...(input.jobIds !== undefined && { jobIds: input.jobIds ?? [] }),
        ...(input.stationIds !== undefined && {
          stationIds: input.stationIds ?? [],
        }),
        ...(input.status !== undefined && { status: input.status }),
      })
      .where(eq(employees.id, id))
      .returning();

    const effectiveRole = updated?.role ?? existing.role;

    // Update superior relationships (supervisors or direct managers) for employees
    if (
      effectiveRole === 'employee' &&
      (input.supervisorIds !== undefined || input.managerIds !== undefined)
    ) {
      const superiorIds =
        input.supervisorIds && input.supervisorIds.length > 0
          ? input.supervisorIds
          : (input.managerIds ?? []);

      const previousSuperiors = await tx
        .select({ superiorId: employeeSuperiors.superiorId })
        .from(employeeSuperiors)
        .where(eq(employeeSuperiors.employeeId, id));
      const previousSuperiorSet = new Set(
        previousSuperiors.map((row) => row.superiorId),
      );

      await tx
        .delete(employeeSuperiors)
        .where(eq(employeeSuperiors.employeeId, id));

      if (superiorIds.length === 0) {
        throw new ApiError(
          'At least one reporting supervisor or manager is required for employees',
          400,
          true,
          '',
          { code: 'INVALID_INPUT' },
        );
      }
      await validateHierarchyTargets({
        targetIds: superiorIds,
        allowedRoles:
          input.supervisorIds && input.supervisorIds.length > 0
            ? ['supervisor']
            : ['manager'],
        locationId: input.locationId ?? existing.locationId,
        excludeEmployeeId: id,
        fieldLabel: 'superiors',
        client: tx,
      });
      await tx.insert(employeeSuperiors).values(
        superiorIds.map((superiorId) => ({
          employeeId: id,
          superiorId,
        })),
      );

      addedSupervisorIdsForEmployee = superiorIds.filter(
        (superiorId) => !previousSuperiorSet.has(superiorId),
      );
    }

    // Update manager relationships for supervisors
    if (effectiveRole === 'supervisor' && input.managerIds !== undefined) {
      const previousManagers = await tx
        .select({ managerId: supervisorManagers.managerId })
        .from(supervisorManagers)
        .where(eq(supervisorManagers.supervisorId, id));
      const previousManagerSet = new Set(
        previousManagers.map((row) => row.managerId),
      );

      await tx
        .delete(supervisorManagers)
        .where(eq(supervisorManagers.supervisorId, id));

      if (input.managerIds.length === 0) {
        throw new ApiError(
          'At least one reporting manager is required for supervisors',
          400,
          true,
          '',
          { code: 'INVALID_INPUT' },
        );
      }

      await validateHierarchyTargets({
        targetIds: input.managerIds,
        allowedRoles: ['manager'],
        locationId: input.locationId ?? existing.locationId,
        excludeEmployeeId: id,
        fieldLabel: 'managers',
        client: tx,
      });
      await tx.insert(supervisorManagers).values(
        input.managerIds.map((managerId) => ({
          supervisorId: id,
          managerId,
        })),
      );

      addedManagerIdsForEmployee = input.managerIds.filter(
        (managerId) => !previousManagerSet.has(managerId),
      );
    }

    // Update subordinates if provided (for manager/supervisor role changes)
    if (input.subordinateIds !== undefined) {
      const targetRole = input.accessLevel ?? existing.role;
      const targetLocationId = input.locationId ?? existing.locationId;

      if (targetRole === 'supervisor') {
        // Subordinates are kitchen employees
        await validateHierarchyTargets({
          targetIds: input.subordinateIds,
          allowedRoles: ['employee'],
          locationId: targetLocationId,
          excludeEmployeeId: id,
          fieldLabel: 'subordinates',
          client: tx,
        });

        const previousEmployees = await tx
          .select({ employeeId: employeeSuperiors.employeeId })
          .from(employeeSuperiors)
          .where(eq(employeeSuperiors.superiorId, id));
        const previousEmployeeSet = new Set(
          previousEmployees.map((row) => row.employeeId),
        );

        await tx
          .delete(employeeSuperiors)
          .where(eq(employeeSuperiors.superiorId, id));

        if (input.subordinateIds.length > 0) {
          await tx.insert(employeeSuperiors).values(
            input.subordinateIds.map((empId) => ({
              employeeId: empId,
              superiorId: id,
            })),
          );
        }

        addedSubordinateEmployeeIds = input.subordinateIds.filter(
          (employeeId) => !previousEmployeeSet.has(employeeId),
        );
      } else if (targetRole === 'manager') {
        // Subordinates are supervisors
        await validateHierarchyTargets({
          targetIds: input.subordinateIds,
          allowedRoles: ['supervisor'],
          locationId: targetLocationId,
          excludeEmployeeId: id,
          fieldLabel: 'subordinates',
          client: tx,
        });

        const previousSupervisors = await tx
          .select({ supervisorId: supervisorManagers.supervisorId })
          .from(supervisorManagers)
          .where(eq(supervisorManagers.managerId, id));
        const previousSupervisorSet = new Set(
          previousSupervisors.map((row) => row.supervisorId),
        );

        await tx
          .delete(supervisorManagers)
          .where(eq(supervisorManagers.managerId, id));

        if (input.subordinateIds.length > 0) {
          await tx.insert(supervisorManagers).values(
            input.subordinateIds.map((supId) => ({
              supervisorId: supId,
              managerId: id,
            })),
          );
        }

        addedSubordinateSupervisorIds = input.subordinateIds.filter(
          (supervisorId) => !previousSupervisorSet.has(supervisorId),
        );
      }
    }

    if (!updated)
      throw new ApiError('Error updating employee', 500, true, '', {
        code: 'INTERNAL_ERROR',
      });

    // Auto-assign any newly matching courses for updated location, jobs, or stations
    // Only if profile is already completed
    if (updated.profileCompleted) {
      try {
        await syncEmployeeCourses(id, tx);
      } catch (err) {
        logger.error(
          { err },
          'Failed to auto-assign courses to updated employee',
        );
      }
    }

    return { employee: updated };
  });

  // Notify only the leads who actually gained a member (diffed above) and all
  // super admins (including the actor, as an audit record). Fire-and-forget
  // after the transaction commits.
  if (addedManagerIdsForEmployee.length > 0) {
    notifySupervisorsAddedToManagers(addedManagerIdsForEmployee, [id], adminId);
  }
  if (addedSubordinateSupervisorIds.length > 0) {
    notifySupervisorsAddedToManagers(
      [id],
      addedSubordinateSupervisorIds,
      adminId,
    );
  }
  if (addedSupervisorIdsForEmployee.length > 0) {
    notifyEmployeesAddedToSupervisors(
      addedSupervisorIdsForEmployee,
      [id],
      adminId,
    );
  }
  if (addedSubordinateEmployeeIds.length > 0) {
    notifyEmployeesAddedToSupervisors(
      [id],
      addedSubordinateEmployeeIds,
      adminId,
    );
  }

  const newRole = result.employee.role;
  if (previousRole && previousRole !== newRole && changedEmployeeUserId) {
    const roleLabel = (role: EmployeeRole): string =>
      role === 'manager'
        ? 'Manager'
        : role === 'supervisor'
          ? 'Supervisor'
          : 'Employee';
    const newRoleLabel = roleLabel(newRole);
    const message = `Your role has changed from ${roleLabel(previousRole)} to ${newRoleLabel}. Sign out and sign in again to refresh your workspace access.`;
    void notificationsService
      .notify(changedEmployeeUserId, 'employee_role_changed', {
        title: 'Your role has changed',
        message,
        actionUrl:
          newRole === 'manager' || newRole === 'supervisor'
            ? '/admin'
            : '/employee/home',
        metadata: {
          employeeId: id,
          employeeName: changedEmployeeName,
          previousRole,
          newRole,
        },
      })
      .catch((err) => {
        logger.error(
          { err, employeeId: id, previousRole, newRole },
          'Failed to notify employee about role change',
        );
      });
  }

  if (
    changedFields.length > 0 &&
    changedEmployeeUserId &&
    changedEmployeeUserId !== adminId
  ) {
    const profileUrl =
      newRole === 'manager' || newRole === 'supervisor'
        ? '/admin/profile'
        : '/employee/profile';
    void notificationsService
      .notify(changedEmployeeUserId, 'employee_updated', {
        title: 'Your profile was updated',
        message: `An administrator updated your profile (${changedFields.join(', ')}).`,
        actionUrl: profileUrl,
        metadata: {
          employeeId: id,
          changedFields,
        },
      })
      .catch((err) => {
        logger.error(
          { err, employeeId: id },
          'Failed to send employee_updated notification',
        );
      });
  }

  // Promotions use the same completion evaluator. A promoted employee with no
  // completed training (including zero assignments) stays locked; one who has
  // already completed all published training unlocks immediately.
  if (previousRole !== newRole && newRole === 'supervisor') {
    try {
      await evaluateSupervisorPortalAccess(id);
    } catch (err) {
      logger.error(
        { err, employeeId: id },
        'Failed to evaluate supervisor portal access after role change',
      );
    }
  }

  return result;
}

// ============================================================================
// Hierarchy Query Helpers
// ============================================================================
