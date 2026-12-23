import type { Request, Response } from 'express';
import { fromNodeHeaders } from 'better-auth/node';
import { eq, and, inArray } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import {
  employees,
  user,
  account,
  session,
  stations,
  jobs,
  verification,
} from '../../db/index.ts';
import { auth } from '../../config/auth.ts';
import {
  loginUser,
  forgotPasswordService,
  resetPasswordWithOtpService,
  getSessionService,
} from '../../services/auth/auth.service.ts';
import { completeProfileTransaction } from '../../services/employee/employee.service.ts';
import config from '../../config/index.ts';
import { hashPassword } from 'better-auth/crypto';
import ApiError from '../../shared/utils/ApiError.ts';
import ApiResponse from '../../shared/utils/ApiResponse.ts';
import catchAsync from '../../shared/utils/catchAsync.ts';
import { publicEmployee } from './employees.controller.ts';
import {
  syncEmployeeStationCourses,
  applyFutureHireCourseRules,
} from '../../services/courses/course-assignments.service.ts';

// ============================================================================
// GET /api/auth/me
// ============================================================================

export const me = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const session = await getSessionService(req);
    if (session?.employee?.id) {
      try {
        await syncEmployeeStationCourses(session.employee.id);
      } catch (_err) {
        // Non-blocking sync on /me
      }
    }
    res
      .status(200)
      .json(ApiResponse.success('Session retrieved Successfully', session));
  },
);

// ============================================================================
// POST /api/auth/login
// ============================================================================

export const login = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const { email, password } = req.body;

    const result = await loginUser({ email, password });

    if (result.setCookies && result.setCookies.length > 0) {
      res.setHeader('Set-Cookie', result.setCookies);
    }

    // Return the token in the body — client stores it and sends it on every
    // subsequent request as:  Authorization: Bearer <token>
    res.status(200).json(
      ApiResponse.success('Login successful', {
        token: result.token,
        user: result.user,
      }),
    );
  },
);

// ============================================================================
// POST /api/auth/set-password
// Called by the employee AFTER clicking the magic link and being redirected
// to /set-password. At this point the employee is already logged in via the
// magic link session. This endpoint:
//  1. Sets their permanent password via Better Auth.
//  2. Marks the employee as active + clears the requirePasswordChange flag.
// ============================================================================

export const setPassword = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const { password } = req.body as { password: string };

    // The employee must already have a session from clicking the magic link.
    const cookieSession = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
    });

    const userId: string | null = cookieSession?.user.id ?? null;

    if (!userId) {
      throw new ApiError(
        'Not authenticated. Click the invite link first.',
        401,
        true,
        '',
        {
          code: 'UNAUTHENTICATED',
        },
      );
    }

    // Find the linked employee.
    const [employee] = await db
      .select()
      .from(employees)
      .where(eq(employees.userId, userId))
      .limit(1);

    // If no employee row exists yet, the magic link just created the user but
    // hasn't linked to an employee. Link them now using their email.z
    if (!employee) {
      const [userRow] = await db
        .select({ email: user.email })
        .from(user)
        .where(eq(user.id, userId))
        .limit(1);

      if (!userRow)
        throw new ApiError('User not found', 404, true, '', {
          code: 'USER_NOT_FOUND',
        });

      const [emp] = await db
        .select()
        .from(employees)
        .where(eq(employees.email, userRow.email))
        .limit(1);

      if (!emp)
        throw new ApiError(
          'No employee record found for this account.',
          404,
          true,
          '',
          {
            code: 'EMPLOYEE_NOT_FOUND',
          },
        );

      if (emp.status === 'deactivated')
        throw new ApiError(
          'This account has been deactivated.',
          403,
          true,
          '',
          {
            code: 'EMPLOYEE_DEACTIVATED',
          },
        );

      // Hash password and upsert into Better Auth's account table.
      const passwordHash = await hashPassword(password);
      const [existingAccount] = await db
        .select({ id: account.id })
        .from(account)
        .where(
          and(eq(account.userId, userId), eq(account.providerId, 'credential')),
        )
        .limit(1);

      if (existingAccount) {
        await db
          .update(account)
          .set({ password: passwordHash, updatedAt: new Date() })
          .where(eq(account.id, existingAccount.id));
      } else {
        await db.insert(account).values({
          id: crypto.randomUUID(),
          accountId: userId,
          providerId: 'credential',
          userId,
          password: passwordHash,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      }

      await db.transaction(async (tx) => {
        await tx
          .update(employees)
          .set({ userId, status: 'active', requirePasswordChange: false })
          .where(eq(employees.id, emp.id));
        await tx
          .update(user)
          .set({ emailVerified: true, name: emp.name })
          .where(eq(user.id, userId!));
      });

      // Auto-assign any station courses that exist for this employee
      try {
        await syncEmployeeStationCourses(emp.id);
      } catch (err) {
        console.error('Failed to sync station courses on set-password:', err);
      }

      // Apply future-hire course assignment rules (e.g., supervisor-only courses)
      try {
        await applyFutureHireCourseRules(emp.id);
      } catch (err) {
        console.error(
          'Failed to apply future hire course rules on set-password:',
          err,
        );
      }

      const [updated] = await db
        .select()
        .from(employees)
        .where(eq(employees.id, emp.id))
        .limit(1);

      let stationDetails: { id: string; name: string }[] = [];
      if (updated && updated.stationIds && updated.stationIds.length > 0) {
        stationDetails = await db
          .select({ id: stations.id, name: stations.name })
          .from(stations)
          .where(inArray(stations.id, updated.stationIds));
      }

      let jobDetails: { id: string; name: string }[] = [];
      if (updated && updated.jobIds && updated.jobIds.length > 0) {
        jobDetails = await db
          .select({ id: jobs.id, name: jobs.name })
          .from(jobs)
          .where(inArray(jobs.id, updated.jobIds));
      }

      // Clear/revoke the magic link session so user logs in manually with their new password
      await db.delete(session).where(eq(session.userId, userId!));

      const cleanEmployee = publicEmployee(updated!);

      // Check if profile is completed - redirect to complete-profile if not
      const redirectPath = updated!.profileCompleted
        ? `/${updated!.languagePref}/login?status=password_set&email=${encodeURIComponent(updated!.email)}`
        : `/${updated!.languagePref}/complete-profile`;

      return void res.status(200).json(
        ApiResponse.success('Password set and account activated', {
          employee: {
            ...cleanEmployee,
            stations: stationDetails,
            jobs: jobDetails,
          },
          redirectTo: redirectPath,
        }),
      );
    }

    // Employee already linked — just update password + clear flag.
    if (!employee.requirePasswordChange) {
      throw new ApiError('Password has already been set.', 409, true, '', {
        code: 'PASSWORD_ALREADY_SET',
      });
    }

    const passwordHash = await hashPassword(password);
    await db
      .update(account)
      .set({ password: passwordHash, updatedAt: new Date() })
      .where(
        and(eq(account.userId, userId), eq(account.providerId, 'credential')),
      );

    await db
      .update(employees)
      .set({ status: 'active', requirePasswordChange: false })
      .where(eq(employees.id, employee.id));

    await db
      .update(user)
      .set({ name: employee.name })
      .where(eq(user.id, userId));

    // Auto-assign any station courses that exist for this employee
    try {
      await syncEmployeeStationCourses(employee.id);
    } catch (err) {
      console.error('Failed to sync station courses on set-password:', err);
    }

    const [updated] = await db
      .select()
      .from(employees)
      .where(eq(employees.id, employee.id))
      .limit(1);

    let stationDetails: { id: string; name: string }[] = [];
    if (updated && updated.stationIds && updated.stationIds.length > 0) {
      stationDetails = await db
        .select({ id: stations.id, name: stations.name })
        .from(stations)
        .where(inArray(stations.id, updated.stationIds));
    }

    let jobDetails: { id: string; name: string }[] = [];
    if (updated && updated.jobIds && updated.jobIds.length > 0) {
      jobDetails = await db
        .select({ id: jobs.id, name: jobs.name })
        .from(jobs)
        .where(inArray(jobs.id, updated.jobIds));
    }

    // Clear/revoke the magic link session so user logs in manually with their new password
    await db.delete(session).where(eq(session.userId, userId));

    const cleanEmployee = publicEmployee(updated!);

    // Check if profile is completed - redirect to complete-profile if not
    const redirectPath = updated!.profileCompleted
      ? `/${updated!.languagePref}/login?status=password_set&email=${encodeURIComponent(updated!.email)}`
      : `/${updated!.languagePref}/complete-profile`;

    res.status(200).json(
      ApiResponse.success('Password set and account activated', {
        employee: {
          ...cleanEmployee,
          stations: stationDetails,
          jobs: jobDetails,
        },
        redirectTo: redirectPath,
      }),
    );
  },
);

// ============================================================================
// POST /api/v1/auth/complete-profile
// Called by the employee after setting password to complete their profile.
// ============================================================================

export const completeProfile = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const { password, ...profileData } = req.body as {
      password?: string;
      dateOfBirth: string;
      fathersName?: string;
      gender: string;
      address: string;
      phoneNumber: string;
      emergencyContactName: string;
      emergencyContactRelation: string;
      emergencyContactPhone: string;
      sinNumber: string;
    };

    // The employee must already have a session from clicking the magic link and setting password.
    const cookieSession = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
    });

    const userId: string | null = cookieSession?.user.id ?? null;

    if (!userId) {
      throw new ApiError(
        'Not authenticated. Please log in first.',
        401,
        true,
        '',
        {
          code: 'UNAUTHENTICATED',
        },
      );
    }

    // Find the linked employee.
    const [employee] = await db
      .select()
      .from(employees)
      .where(eq(employees.userId, userId))
      .limit(1);

    if (!employee) {
      throw new ApiError('Employee not found', 404, true, '', {
        code: 'EMPLOYEE_NOT_FOUND',
      });
    }

    if (employee.profileCompleted) {
      throw new ApiError('Profile already completed', 409, true, '', {
        code: 'PROFILE_ALREADY_COMPLETED',
      });
    }

    if (employee.status !== 'active') {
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

    // If password is provided (shouldn't happen normally, but just in case), hash and update
    if (password) {
      const passwordHash = await hashPassword(password);
      await db
        .update(account)
        .set({ password: passwordHash, updatedAt: new Date() })
        .where(
          and(eq(account.userId, userId), eq(account.providerId, 'credential')),
        );
    }

    const { employee: updated } = await completeProfileTransaction(
      employee.id,
      profileData,
    );

    let stationDetails: { id: string; name: string }[] = [];
    if (updated.stationIds && updated.stationIds.length > 0) {
      stationDetails = await db
        .select({ id: stations.id, name: stations.name })
        .from(stations)
        .where(inArray(stations.id, updated.stationIds));
    }

    let jobDetails: { id: string; name: string }[] = [];
    if (updated.jobIds && updated.jobIds.length > 0) {
      jobDetails = await db
        .select({ id: jobs.id, name: jobs.name })
        .from(jobs)
        .where(inArray(jobs.id, updated.jobIds));
    }

    const cleanEmployee = publicEmployee(updated);

    res.status(200).json(
      ApiResponse.success('Profile completed successfully', {
        employee: {
          ...cleanEmployee,
          stations: stationDetails,
          jobs: jobDetails,
        },
        redirectTo: `/${updated.languagePref}/employee/home`,
      }),
    );
  },
);

// ============================================================================
// GET /api/auth/invites/lookup/:token
// Public metadata lookup used by the set-password page. Must stay registered
// before /invites/:lang/:token or "lookup" would be treated as a locale.
export const lookupInvite = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const { token } = req.params;
    if (!token || typeof token !== 'string') {
      throw new ApiError('Invite not found', 404, true, '', {
        code: 'INVITE_NOT_FOUND',
      });
    }

    const [ver] = await db
      .select({ value: verification.value, expiresAt: verification.expiresAt })
      .from(verification)
      .where(eq(verification.identifier, token))
      .limit(1);

    if (!ver) {
      throw new ApiError('Invite not found', 404, true, '', {
        code: 'INVITE_NOT_FOUND',
      });
    }

    let email: string | undefined;
    try {
      const parsed = JSON.parse(ver.value);
      email = parsed.email;
    } catch {
      const match = ver.value.match(/"email"\s*:\s*"([^"]+)"/);
      if (match) email = match[1];
    }

    if (!email) {
      throw new ApiError('Invite not found', 404, true, '', {
        code: 'INVITE_NOT_FOUND',
      });
    }

    const [emp] = await db
      .select({
        name: employees.name,
        email: employees.email,
        status: employees.status,
      })
      .from(employees)
      .where(eq(employees.email, email))
      .limit(1);

    if (!emp) {
      throw new ApiError('Invite not found', 404, true, '', {
        code: 'INVITE_NOT_FOUND',
      });
    }

    if (emp.status === 'deactivated') {
      throw new ApiError('Invite has been cancelled', 403, true, '', {
        code: 'INVITE_CANCELLED',
      });
    }

    if (ver.expiresAt.getTime() <= Date.now()) {
      throw new ApiError('Invite has expired', 410, true, '', {
        code: 'INVITE_EXPIRED',
      });
    }

    res.status(200).json(
      ApiResponse.success('Invite found', {
        employeeName: emp.name,
        expiresAt: ver.expiresAt.toISOString(),
        employeeStatus: emp.status,
        email: emp.email,
      }),
    );
  },
);

// ============================================================================
// GET /api/auth/invites/:lang/:token
// A clean redirect endpoint so we don't have to send employees the massive Better Auth verification URL.
export const verifyInvite = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const { lang, token } = req.params;
    if (
      !token ||
      !lang ||
      typeof token !== 'string' ||
      typeof lang !== 'string'
    ) {
      res.status(400).send('Missing language or token');
      return;
    }

    const betterAuthBaseUrl = config.betterAuthUrl;
    if (!betterAuthBaseUrl) {
      res.status(500).send('BETTER_AUTH_URL is not configured');
      return;
    }
    let targetCallback = `${config.frontendBaseUrl}/${lang}/set-password`;

    // Check employee status linked to this verification token
    try {
      const [ver] = await db
        .select({ value: verification.value })
        .from(verification)
        .where(eq(verification.identifier, token))
        .limit(1);

      if (ver) {
        let email: string | undefined;
        try {
          const parsed = JSON.parse(ver.value);
          email = parsed.email;
        } catch {
          const match = ver.value.match(/"email"\s*:\s*"([^"]+)"/);
          if (match) email = match[1];
        }

        if (email) {
          const [emp] = await db
            .select({
              status: employees.status,
              requirePasswordChange: employees.requirePasswordChange,
            })
            .from(employees)
            .where(eq(employees.email, email))
            .limit(1);

          if (emp) {
            if (emp.status === 'deactivated') {
              res.redirect(
                `${config.frontendBaseUrl}/${lang}/login?error=account_deactivated`,
              );
              return;
            }

            // If employee is pending or requires password change, send to set-password
            if (emp.status === 'pending' || emp.requirePasswordChange) {
              targetCallback = `${config.frontendBaseUrl}/${lang}/set-password`;
            } else if (emp.status === 'active') {
              targetCallback = `${config.frontendBaseUrl}/${lang}/employee/home`;
            }
          }
        }
      }
    } catch {
      // Fallback defaults to /set-password
    }

    const callbackURL = encodeURIComponent(targetCallback);
    const newUserCallbackURL = encodeURIComponent(
      `${config.frontendBaseUrl}/${lang}/set-password`,
    );

    const invitationUrl = `${betterAuthBaseUrl}/api/auth/magic-link/verify?token=${token}&callbackURL=${callbackURL}&newUserCallbackURL=${newUserCallbackURL}`;

    // Redirect the browser to the Better Auth handler which will set the cookies and redirect to the frontend.
    res.redirect(invitationUrl);
  },
);
// ============================================================================

// ============================================================================
// POST /api/v1/auth/password/forget
// Delegates OTP generation, storage, and email delivery to Better Auth's
// emailOtp plugin via forgotPasswordService.
// ============================================================================

export const forgotPassword = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const { email } = req.body as { email: string };

    // Always respond with 200 regardless of whether the email exists
    // (Better Auth already suppresses errors for unknown addresses internally).
    try {
      await forgotPasswordService(email);
    } catch {
      // Swallow silently — prevents account enumeration.
    }

    res.status(200).json(ApiResponse.success('Verification email sent.'));
  },
);

// ============================================================================
// POST /api/v1/auth/password/reset
// Verifies the OTP via Better Auth's emailOtp plugin and updates the password.
// Input: { email, otp, password }
// ============================================================================

export const resetPasswordWithOtp = catchAsync(
  async (req: Request, res: Response): Promise<void> => {
    const { email, otp, password } = req.body as {
      email: string;
      otp: string;
      password: string;
    };

    await resetPasswordWithOtpService(email, otp, password);

    res.status(200).json(ApiResponse.success('Password reset successfully.'));
  },
);
