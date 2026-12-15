import { eq, inArray } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import {
  employees,
  locations,
  stations,
  jobs,
  employeeSuperiors,
  supervisorManagers,
} from '../../db/index.ts';
import ApiError from '../../shared/utils/ApiError.ts';
import type { LanguagePref, EmployeeRole } from '../../db/index.ts';

import crypto from 'node:crypto';

import { normalizeName } from './employee-invites.service.ts';
import {
  notifyEmployeesAddedToSupervisors,
  notifySupervisorsAddedToManagers,
  validateHierarchyTargets,
} from './employee-relationships.service.ts';

export interface CreateEmployeeInput {
  name: string;
  email: string;
  locationId: string;
  accessLevel: EmployeeRole; // 'employee' | 'supervisor' | 'manager'
  startDate: string;
  hourlyRate?: string | number | null | undefined;
  employeeCode?: string | null | undefined;
  languagePref: LanguagePref;
  jobIds?: string[] | undefined;
  stationIds?: string[] | undefined;
  supervisorIds?: string[] | undefined;
  managerIds?: string[] | undefined;
  subordinateIds?: string[] | undefined;
}

export async function createEmployeeTransaction(
  input: CreateEmployeeInput,
  adminId: string,
) {
  const result = await db.transaction(async (tx) => {
    const [loc] = await tx
      .select({ id: locations.id })
      .from(locations)
      .where(eq(locations.id, input.locationId))
      .limit(1);
    if (!loc)
      throw new ApiError('Location not found.', 400, true, '', {
        code: 'LOCATION_NOT_FOUND',
      });

    if (input.stationIds && input.stationIds.length > 0) {
      const st = await tx
        .select({ id: stations.id })
        .from(stations)
        .where(inArray(stations.id, input.stationIds));
      if (st.length !== input.stationIds.length)
        throw new ApiError(
          'One or more selected stations do not exist.',
          400,
          true,
          '',
          {
            code: 'STATION_NOT_FOUND',
          },
        );
    }

    if (input.jobIds && input.jobIds.length > 0) {
      const jb = await tx
        .select({ id: jobs.id })
        .from(jobs)
        .where(inArray(jobs.id, input.jobIds));
      if (jb.length !== input.jobIds.length)
        throw new ApiError(
          'One or more selected job roles do not exist.',
          400,
          true,
          '',
          {
            code: 'JOB_NOT_FOUND',
          },
        );
    }

    if (input.employeeCode) {
      const [codeHit] = await tx
        .select({ id: employees.id })
        .from(employees)
        .where(eq(employees.employeeCode, input.employeeCode))
        .limit(1);
      if (codeHit)
        throw new ApiError(
          'That employee code is already in use.',
          409,
          true,
          '',
          {
            code: 'EMPLOYEE_CODE_TAKEN',
          },
        );
    }

    const [emailHit] = await tx
      .select({ id: employees.id })
      .from(employees)
      .where(eq(employees.email, input.email))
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

    const employeeName = normalizeName(input.name);
    const employeeId = crypto.randomUUID();

    await tx.insert(employees).values({
      id: employeeId,
      name: employeeName,
      employeeCode: input.employeeCode ?? null,
      email: input.email,
      locationId: input.locationId,
      role: input.accessLevel,
      jobIds: input.jobIds ?? [],
      stationIds: input.stationIds ?? [],
      languagePref: input.languagePref,
      status: 'pending',
      requirePasswordChange: true,
      profileCompleted: false,
      // Employee fields - left null initially, filled during profile completion
      dateOfBirth: null,
      fathersName: null,
      gender: null,
      address: null,
      phoneNumber: null,
      emergencyContactName: null,
      emergencyContactRelation: null,
      emergencyContactPhone: null,
      startDate: input.startDate,
      sinNumber: null,
      hourlyRate: input.hourlyRate != null ? String(input.hourlyRate) : null,
    });

    // Handle reporting hierarchy junction table insertions
    if (input.supervisorIds && input.supervisorIds.length > 0) {
      await validateHierarchyTargets({
        targetIds: input.supervisorIds,
        allowedRoles: ['supervisor'],
        locationId: input.locationId,
        excludeEmployeeId: employeeId,
        fieldLabel: 'supervisors',
        client: tx,
      });
      await tx.insert(employeeSuperiors).values(
        input.supervisorIds.map((superiorId) => ({
          employeeId,
          superiorId,
        })),
      );
    }

    if (input.managerIds && input.managerIds.length > 0) {
      await validateHierarchyTargets({
        targetIds: input.managerIds,
        allowedRoles: ['manager'],
        locationId: input.locationId,
        excludeEmployeeId: employeeId,
        fieldLabel: 'managers',
        client: tx,
      });
      if (input.accessLevel === 'employee') {
        await tx.insert(employeeSuperiors).values(
          input.managerIds.map((superiorId) => ({
            employeeId,
            superiorId,
          })),
        );
      } else {
        await tx.insert(supervisorManagers).values(
          input.managerIds.map((managerId) => ({
            supervisorId: employeeId,
            managerId,
          })),
        );
      }
    }

    // Optional direct subordinates assignment at creation time
    if (input.subordinateIds && input.subordinateIds.length > 0) {
      if (input.accessLevel === 'supervisor') {
        await validateHierarchyTargets({
          targetIds: input.subordinateIds,
          allowedRoles: ['employee'],
          locationId: input.locationId,
          excludeEmployeeId: employeeId,
          fieldLabel: 'subordinates',
          client: tx,
        });
        // Subordinates are kitchen employees
        await tx.insert(employeeSuperiors).values(
          input.subordinateIds.map((empId) => ({
            employeeId: empId,
            superiorId: employeeId,
          })),
        );
      } else if (input.accessLevel === 'manager') {
        await validateHierarchyTargets({
          targetIds: input.subordinateIds,
          allowedRoles: ['supervisor'],
          locationId: input.locationId,
          excludeEmployeeId: employeeId,
          fieldLabel: 'subordinates',
          client: tx,
        });
        // Subordinates are supervisors
        await tx.insert(supervisorManagers).values(
          input.subordinateIds.map((supId) => ({
            supervisorId: supId,
            managerId: employeeId,
          })),
        );
      }
    }

    // NOTE: Do NOT auto-assign courses here. Wait until profile is completed.
    // syncEmployeeCourses will be called after profile completion.

    const [row] = await tx
      .select()
      .from(employees)
      .where(eq(employees.id, employeeId))
      .limit(1);
    if (!row)
      throw new ApiError('Inserted employee not found', 500, true, '', {
        code: 'INTERNAL_ERROR',
      });

    return { employee: row };
  });

  // Notify the new member's lead(s) and other super admins once the employee
  // row is committed. Only relationships that were actually supplied fire.
  const newEmployeeId = result.employee.id;
  const managerIds = input.managerIds ?? [];
  const supervisorIds = input.supervisorIds ?? [];
  const superiorIds =
    supervisorIds.length > 0
      ? supervisorIds
      : input.accessLevel === 'employee'
        ? managerIds
        : [];
  const subordinateIds = input.subordinateIds ?? [];

  if (input.accessLevel === 'supervisor' && managerIds.length > 0) {
    notifySupervisorsAddedToManagers(managerIds, [newEmployeeId], adminId);
  }
  if (superiorIds.length > 0) {
    notifyEmployeesAddedToSupervisors(superiorIds, [newEmployeeId], adminId);
  }
  if (input.accessLevel === 'manager' && subordinateIds.length > 0) {
    notifySupervisorsAddedToManagers([newEmployeeId], subordinateIds, adminId);
  }
  if (input.accessLevel === 'supervisor' && subordinateIds.length > 0) {
    notifyEmployeesAddedToSupervisors([newEmployeeId], subordinateIds, adminId);
  }

  return result;
}

// ============================================================================
// Employee profile completion transaction (Employee fills their fields)
// ============================================================================
