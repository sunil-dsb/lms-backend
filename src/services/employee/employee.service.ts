import { eq, inArray, and, ne, gt, desc, ilike } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import {
  employees,
  user,
  verification,
  locations,
  stations,
  jobs,
  employeeSupervisors,
  supervisorManagers,
} from '../../db/index.ts';
import ApiError from '../../shared/utils/ApiError.ts';
import type {
  LanguagePref,
  EmployeeRole,
  EmployeeStatus,
} from '../../db/index.ts';
import { auth, magicLinkUrls } from '../../config/auth.ts';
import config from '../../config/index.ts';
import { logger } from '../../config/logger.ts';
import crypto from 'node:crypto';
import { syncEmployeeCourses } from '../courses/course-assignments.service.ts';
import * as notificationsService from '../v1/notifications.service.ts';

export function normalizeName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').normalize('NFC');
}

// Removed uniqueEmployeeName as per user request

// ============================================================================
import { sendEmail } from '../../shared/utils/EmailClient.ts';
import { addedToTeamTemplate } from '../../templates/emails/auth/added-to-team.template.ts';
// ============================================================================

/**
 * Sends a Better Auth magic link to the employee email.
 * Returns the invite URL so the caller can also share it manually.
 *
 * Better Auth generates and hashes the token internally, storing it
 * in the verification table. No custom crypto needed here.
 */
export async function sendInviteMagicLink(input: {
  email: string;
  languagePref: LanguagePref;
  name?: string;
}): Promise<string> {
  const frontendUrl = config.frontendBaseUrl.replace(/\/+$/, '');
  await auth.api.signInMagicLink({
    body: {
      email: input.email,
      name: input.name,
      newUserCallbackURL: `${frontendUrl}/${input.languagePref}/set-password`,
      callbackURL: `${frontendUrl}/${input.languagePref}/set-password`,
    },
    headers: new Headers({ 'Content-Type': 'application/json' }),
  });

  const uglyUrl = magicLinkUrls.get(input.email) || '';
  magicLinkUrls.delete(input.email);

  if (!uglyUrl) return '';

  const parsed = new URL(uglyUrl);
  const token = parsed.searchParams.get('token');

  const inviteUrl = `${frontendUrl}/${input.languagePref}/invite/token?token=${token}`;

  const tpl = addedToTeamTemplate({
    restaurantName: 'Baysics',
    managerName: 'Your manager',
    appUrl: inviteUrl,
  });

  try {
    const emailRes = await sendEmail({
      to: input.email,
      subject: tpl.subject,
      html: tpl.html,
      text: `You're on the team! Open Baysics: ${inviteUrl}`,
    });
    if (!emailRes.ok) {
      console.error(
        `[INVITE EMAIL] Failed to send to ${input.email}: ${emailRes.error ?? 'Unknown error'}`,
      );
    } else {
      console.log(
        `[INVITE EMAIL] Sent successfully to ${input.email} (messageId: ${emailRes.messageId ?? 'n/a'})`,
      );
    }
  } catch (error) {
    console.error(`[INVITE EMAIL] Failed to send to ${input.email}:`, error);
    throw error;
  }

  return inviteUrl;
}

/**
 * Looks up the latest active (non-expired) invite magic link URL for a pending employee.
 */
export async function getActiveInviteUrl(
  email: string,
  languagePref: LanguagePref,
): Promise<string | undefined> {
  const [ver] = await db
    .select({ identifier: verification.identifier })
    .from(verification)
    .where(
      and(
        ilike(verification.value, `%"email":"${email}"%`),
        gt(verification.expiresAt, new Date()),
      ),
    )
    .orderBy(desc(verification.createdAt))
    .limit(1);

  if (!ver) return undefined;
  const baseUrl = config.frontendBaseUrl.replace(/\/+$/, '');
  return `${baseUrl}/${languagePref}/invite/token?token=${ver.identifier}`;
}

// ============================================================================
// Employee creation transaction (Admin invite - admin fields only)
// ============================================================================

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
      employeeSupervisors,
      eq(employees.id, employeeSupervisors.supervisorId),
    )
    .where(eq(employeeSupervisors.employeeId, employeeId));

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
    if (
      input.accessLevel !== undefined &&
      input.accessLevel !== existing.role
    ) {
      if (existing.role === 'manager') {
        await tx
          .delete(supervisorManagers)
          .where(eq(supervisorManagers.managerId, id));
      }
      if (existing.role === 'supervisor') {
        await tx
          .delete(employeeSupervisors)
          .where(eq(employeeSupervisors.supervisorId, id));
        await tx
          .delete(supervisorManagers)
          .where(eq(supervisorManagers.supervisorId, id));
      }
      if (existing.role === 'employee') {
        await tx
          .delete(employeeSupervisors)
          .where(eq(employeeSupervisors.employeeId, id));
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

    // Update supervisor relationships if provided
    if (input.supervisorIds !== undefined) {
      const previousSupervisors = await tx
        .select({ supervisorId: employeeSupervisors.supervisorId })
        .from(employeeSupervisors)
        .where(eq(employeeSupervisors.employeeId, id));
      const previousSupervisorSet = new Set(
        previousSupervisors.map((row) => row.supervisorId),
      );

      await tx
        .delete(employeeSupervisors)
        .where(eq(employeeSupervisors.employeeId, id));

      if (input.supervisorIds.length > 0) {
        const sups = await tx
          .select({ id: employees.id })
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
            employeeId: id,
            supervisorId,
          })),
        );
      }

      addedSupervisorIdsForEmployee = input.supervisorIds.filter(
        (supervisorId) => !previousSupervisorSet.has(supervisorId),
      );
    }

    // Update manager relationships if provided
    if (input.managerIds !== undefined) {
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

      if (input.managerIds.length > 0) {
        const mgrs = await tx
          .select({ id: employees.id })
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
            supervisorId: id,
            managerId,
          })),
        );
      }

      addedManagerIdsForEmployee = input.managerIds.filter(
        (managerId) => !previousManagerSet.has(managerId),
      );
    }

    // Update subordinates if provided (for manager/supervisor role changes)
    if (input.subordinateIds !== undefined) {
      const targetRole = input.accessLevel ?? existing.role;

      if (targetRole === 'supervisor') {
        // Subordinates are kitchen employees
        const previousEmployees = await tx
          .select({ employeeId: employeeSupervisors.employeeId })
          .from(employeeSupervisors)
          .where(eq(employeeSupervisors.supervisorId, id));
        const previousEmployeeSet = new Set(
          previousEmployees.map((row) => row.employeeId),
        );

        await tx
          .delete(employeeSupervisors)
          .where(eq(employeeSupervisors.supervisorId, id));

        if (input.subordinateIds.length > 0) {
          await tx.insert(employeeSupervisors).values(
            input.subordinateIds.map((empId) => ({
              employeeId: empId,
              supervisorId: id,
            })),
          );
        }

        addedSubordinateEmployeeIds = input.subordinateIds.filter(
          (employeeId) => !previousEmployeeSet.has(employeeId),
        );
      } else if (targetRole === 'manager') {
        // Subordinates are supervisors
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

  return result;
}

// ============================================================================
// Hierarchy Query Helpers
// ============================================================================

export async function getEmployeeSupervisors(employeeId: string) {
  const rows = await db
    .select({
      id: employees.id,
      name: employees.name,
      email: employees.email,
      role: employees.role,
    })
    .from(employeeSupervisors)
    .innerJoin(employees, eq(employees.id, employeeSupervisors.supervisorId))
    .where(eq(employeeSupervisors.employeeId, employeeId));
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
    .from(employeeSupervisors)
    .innerJoin(employees, eq(employees.id, employeeSupervisors.employeeId))
    .where(
      and(
        eq(employeeSupervisors.supervisorId, supervisorId),
        ne(employeeSupervisors.employeeId, supervisorId),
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
      .from(employeeSupervisors)
      .innerJoin(employees, eq(employees.id, employeeSupervisors.employeeId))
      .where(
        and(
          inArray(employeeSupervisors.supervisorId, targetSupervisorIds),
          ne(employeeSupervisors.employeeId, managerId),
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
function notifySupervisorsAddedToManagers(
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
function notifyEmployeesAddedToSupervisors(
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
            ? `${names} is now under supervisor ${supervisorNames.join(', ')}.`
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
      .select({ employeeId: employeeSupervisors.employeeId })
      .from(employeeSupervisors)
      .where(eq(employeeSupervisors.supervisorId, supervisorId));
    const previousSet = new Set(previous.map((row) => row.employeeId));

    // 1. Remove existing employee-supervisor links for this supervisor
    await tx
      .delete(employeeSupervisors)
      .where(eq(employeeSupervisors.supervisorId, supervisorId));

    // 2. If new employees provided, insert them
    const uniqueEmployeeIds = Array.from(new Set(employeeIds)).filter(
      (id) => id !== supervisorId,
    );
    if (uniqueEmployeeIds.length > 0) {
      await tx.insert(employeeSupervisors).values(
        uniqueEmployeeIds.map((employeeId) => ({
          supervisorId,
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

    // 1. Remove existing supervisor-manager links for this manager
    await tx
      .delete(supervisorManagers)
      .where(eq(supervisorManagers.managerId, managerId));

    // 2. If new supervisors provided, insert them
    const uniqueSupervisorIds = Array.from(new Set(supervisorIds)).filter(
      (id) => id !== managerId,
    );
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
