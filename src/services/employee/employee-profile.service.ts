import { eq, inArray } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import {
  employees,
  employeeSuperiors,
  supervisorManagers,
} from '../../db/index.ts';
import ApiError from '../../shared/utils/ApiError.ts';

import { logger } from '../../config/logger.ts';
import { applyFutureHireCourseRules } from '../courses/course-assignments.rules.service.ts';

import { syncEmployeeCourses } from '../courses/course-assignments.employee-progress.service.ts';
import * as notificationsService from '../notifications/notifications.service.ts';

export interface CompleteProfileInput {
  dateOfBirth: string;
  fathersName?: string | undefined;
  gender: string;
  address: string;
  phoneNumber: string;
  emergencyContactName: string;
  emergencyContactRelation: string;
  emergencyContactPhone: string;
  sinNumber: string;
}

export async function completeProfileTransaction(
  employeeId: string,
  input: CompleteProfileInput,
) {
  const result = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({
        id: employees.id,
        name: employees.name,
        role: employees.role,
        status: employees.status,
        profileCompleted: employees.profileCompleted,
        userId: employees.userId,
      })
      .from(employees)
      .where(eq(employees.id, employeeId))
      .limit(1);

    if (!existing) {
      throw new ApiError('Employee not found', 404, true, '', {
        code: 'EMPLOYEE_NOT_FOUND',
      });
    }

    if (existing.profileCompleted) {
      throw new ApiError('Profile already completed', 409, true, '', {
        code: 'PROFILE_ALREADY_COMPLETED',
      });
    }

    if (existing.status !== 'active') {
      throw new ApiError(
        'Employee must be active to complete profile',
        403,
        true,
        '',
        {
          code: 'EMPLOYEE_NOT_ACTIVE',
        },
      );
    }

    const [updated] = await tx
      .update(employees)
      .set({
        dateOfBirth: input.dateOfBirth,
        fathersName: input.fathersName ?? null,
        gender: input.gender,
        address: input.address,
        phoneNumber: input.phoneNumber,
        emergencyContactName: input.emergencyContactName,
        emergencyContactRelation: input.emergencyContactRelation,
        emergencyContactPhone: input.emergencyContactPhone,
        sinNumber: input.sinNumber,
        profileCompleted: true,
      })
      .where(eq(employees.id, employeeId))
      .returning();

    if (!updated) {
      throw new ApiError('Failed to complete profile', 500, true, '', {
        code: 'INTERNAL_ERROR',
      });
    }

    // Auto-assign any courses that match the employee's location, jobs, or stations
    // Now that profile is complete, trigger course assignment
    try {
      await syncEmployeeCourses(employeeId, tx);
    } catch (err) {
      logger.error(
        { err },
        'Failed to auto-assign courses after profile completion',
      );
    }

    // Apply future-hire course assignment rules (e.g., supervisor-only courses)
    try {
      await applyFutureHireCourseRules(employeeId);
    } catch (err) {
      logger.error(
        { err },
        'Failed to apply future hire course rules after profile completion',
      );
    }

    return {
      employee: updated,
      employeeName: existing.name,
      employeeRole: existing.role,
    };
  });

  // Notify the employee's lead(s) and super admins after profile completion
  const { employeeName, employeeRole } = result;

  // Get supervisor(s) for this employee
  const supervisorRows = await db
    .select({
      id: employees.id,
      userId: employees.userId,
      name: employees.name,
    })
    .from(employees)
    .innerJoin(
      employeeSuperiors,
      eq(employees.id, employeeSuperiors.superiorId),
    )
    .where(eq(employeeSuperiors.employeeId, employeeId));

  // Get manager(s) for this employee's supervisor(s)
  let managerRows: { id: string; userId: string | null; name: string }[] = [];
  if (supervisorRows.length > 0) {
    const supervisorIds = supervisorRows.map((s) => s.id);
    managerRows = await db
      .select({
        id: employees.id,
        userId: employees.userId,
        name: employees.name,
      })
      .from(employees)
      .innerJoin(
        supervisorManagers,
        eq(employees.id, supervisorManagers.managerId),
      )
      .where(inArray(supervisorManagers.supervisorId, supervisorIds));
  }

  // Collect unique recipient userIds (supervisor + manager)
  const leadUserIds = Array.from(
    new Set([
      ...supervisorRows
        .map((r) => r.userId)
        .filter((id): id is string => Boolean(id)),
      ...managerRows
        .map((r) => r.userId)
        .filter((id): id is string => Boolean(id)),
    ]),
  );

  // Super admins
  const adminUserIds = await notificationsService.getSuperAdminUserIds();

  const allRecipients = Array.from(new Set([...leadUserIds, ...adminUserIds]));

  if (allRecipients.length > 0) {
    await notificationsService
      .notifyMany(allRecipients, 'employee_activated', {
        title: `Employee activated: ${employeeName}`,
        message: `${employeeName} (${employeeRole}) has completed their profile and is now active.`,
        actionUrl: `/admin/employees/${employeeId}`,
        metadata: {
          employeeId,
          employeeName,
          role: employeeRole,
        },
      })
      .catch((err) => {
        logger.error(
          { err, employeeId },
          'Failed to send employee_activated notifications',
        );
      });
  }

  return result;
}

// ============================================================================
// Employee self-update transaction (Employee edits their own profile fields)
// ============================================================================

export interface UpdateMyProfileInput {
  dateOfBirth?: string | null | undefined;
  fathersName?: string | null | undefined;
  gender?: string | null | undefined;
  address?: string | null | undefined;
  phoneNumber?: string | null | undefined;
  emergencyContactName?: string | null | undefined;
  emergencyContactRelation?: string | null | undefined;
  emergencyContactPhone?: string | null | undefined;
  sinNumber?: string | null | undefined;
}

export async function updateMyProfileTransaction(
  employeeId: string,
  input: UpdateMyProfileInput,
) {
  const [updated] = await db
    .update(employees)
    .set({
      ...(input.dateOfBirth !== undefined && {
        dateOfBirth: input.dateOfBirth,
      }),
      ...(input.fathersName !== undefined && {
        fathersName: input.fathersName,
      }),
      ...(input.gender !== undefined && { gender: input.gender }),
      ...(input.address !== undefined && { address: input.address }),
      ...(input.phoneNumber !== undefined && {
        phoneNumber: input.phoneNumber,
      }),
      ...(input.emergencyContactName !== undefined && {
        emergencyContactName: input.emergencyContactName,
      }),
      ...(input.emergencyContactRelation !== undefined && {
        emergencyContactRelation: input.emergencyContactRelation,
      }),
      ...(input.emergencyContactPhone !== undefined && {
        emergencyContactPhone: input.emergencyContactPhone,
      }),
      ...(input.sinNumber !== undefined && { sinNumber: input.sinNumber }),
    })
    .where(eq(employees.id, employeeId))
    .returning();

  if (!updated) {
    throw new ApiError('Employee not found or no changes made', 404, true, '', {
      code: 'EMPLOYEE_NOT_FOUND',
    });
  }

  return { employee: updated };
}

// ============================================================================
// Admin update transaction (Admin edits employee - admin fields only)
// ============================================================================
