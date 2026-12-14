import { eq, inArray } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import {
  employees,
  locations,
  stations,
  jobs,
  employeeSupervisors,
  supervisorManagers,
} from '../../db/index.ts';
import ApiError from '../../shared/utils/ApiError.ts';
import type { LanguagePref, EmployeeRole } from '../../db/index.ts';

import crypto from 'node:crypto';

import { normalizeName } from './employee-invites.service.ts';
import {
  notifyEmployeesAddedToSupervisors,
  notifySupervisorsAddedToManagers,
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
      const sups = await tx
        .select({ id: employees.id, role: employees.role })
        .from(employees)
        .where(inArray(employees.id, input.supervisorIds));
      if (sups.length !== input.supervisorIds.length) {
        throw new ApiError(
          'One or more selected supervisors do not exist.',
          400,
          true,
          '',
          { code: 'SUPERVISOR_NOT_FOUND' },
        );
      }
      await tx.insert(employeeSupervisors).values(
        input.supervisorIds.map((supervisorId) => ({
          employeeId,
          supervisorId,
        })),
      );
    }

    if (input.managerIds && input.managerIds.length > 0) {
      const mgrs = await tx
        .select({ id: employees.id, role: employees.role })
        .from(employees)
        .where(inArray(employees.id, input.managerIds));
      if (mgrs.length !== input.managerIds.length) {
        throw new ApiError(
          'One or more selected managers do not exist.',
          400,
          true,
          '',
          { code: 'MANAGER_NOT_FOUND' },
        );
      }
      await tx.insert(supervisorManagers).values(
        input.managerIds.map((managerId) => ({
          supervisorId: employeeId,
          managerId,
        })),
      );
    }

    // Optional direct subordinates assignment at creation time
    if (input.subordinateIds && input.subordinateIds.length > 0) {
      if (input.accessLevel === 'supervisor') {
        // Subordinates are kitchen employees
        await tx.insert(employeeSupervisors).values(
          input.subordinateIds.map((empId) => ({
            employeeId: empId,
            supervisorId: employeeId,
          })),
        );
      } else if (input.accessLevel === 'manager') {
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
  const subordinateIds = input.subordinateIds ?? [];

  if (input.accessLevel === 'supervisor' && managerIds.length > 0) {
    notifySupervisorsAddedToManagers(managerIds, [newEmployeeId], adminId);
  }
  if (supervisorIds.length > 0) {
    notifyEmployeesAddedToSupervisors(supervisorIds, [newEmployeeId], adminId);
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
