import { z } from 'zod';
import { EMPLOYEE_ROLES } from '../../db/schema/employees.schema.ts';

export const roleEnum = z.enum(EMPLOYEE_ROLES);
export const statusEnum = z.enum(['pending', 'active', 'deactivated', 'all']);
export const genderEnum = z.enum([
  'male',
  'female',
  'other',
  'prefer_not_to_say',
]);

/**
 * Validates international / North American phone numbers:
 * - 10 to 15 digits
 * - Allows optional leading + and separators: spaces, hyphens, parentheses, dots
 * - Rejects non-phone symbols and repeating dummy digits (e.g. 0000000000)
 */
export const isValidPhoneNumber = (val: string): boolean => {
  if (!val || typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!/^\+?[0-9\s\-().]{10,25}$/.test(trimmed)) return false;
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) return false;
  if (/^(\d)\1+$/.test(digits)) return false;
  return true;
};

/**
 * Validates calendar date string in YYYY-MM-DD format (checks real calendar days, e.g. Feb 31 invalid)
 */
export const isValidDate = (dateStr: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const parts = dateStr.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!year || !month || !day) return false;
  const d = new Date(year, month - 1, day);
  return (
    d.getFullYear() === year &&
    d.getMonth() === month - 1 &&
    d.getDate() === day
  );
};

/**
 * Validates date of birth: must be valid date, in the past, age between 16 and 100
 */
export const isValidDateOfBirth = (
  dateStr: string,
): { valid: boolean; message?: string } => {
  if (!isValidDate(dateStr)) {
    return {
      valid: false,
      message: 'Date of birth must be a valid date in YYYY-MM-DD format',
    };
  }
  const parts = dateStr.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!year || !month || !day) {
    return { valid: false, message: 'Invalid date values' };
  }
  const dob = new Date(year, month - 1, day);
  const today = new Date();

  let age = today.getFullYear() - dob.getFullYear();
  const m = today.getMonth() - dob.getMonth();
  if (m < 0 || (m === 0 && today.getDate() < dob.getDate())) {
    age--;
  }

  if (dob > today) {
    return { valid: false, message: 'Date of birth cannot be in the future' };
  }
  if (age < 16) {
    return {
      valid: false,
      message: 'Employee must be at least 16 years of age',
    };
  }
  if (age > 100) {
    return { valid: false, message: 'Please enter a valid date of birth' };
  }
  return { valid: true };
};

/**
 * Validates SIN number: 9 digits, optionally grouped with spaces or hyphens
 * (XXX XXX XXX, XXX-XXX-XXX, or XXXXXXXXX)
 */
export const isValidSIN = (val: string): boolean => {
  if (!val || typeof val !== 'string') return false;
  const trimmed = val.trim();
  return /^(\d{3}[ -]?\d{3}[ -]?\d{3}|\d{9})$/.test(trimmed);
};

/**
 * Validates hourly rate: positive number, max 9999.99, up to 2 decimals
 */
export const isValidHourlyRate = (val: string | number): boolean => {
  if (typeof val === 'number') return val > 0 && val <= 9999.99;
  if (!val || typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!/^\d{1,4}(\.\d{1,2})?$/.test(trimmed)) return false;
  const num = Number(trimmed);
  return num > 0 && num <= 9999.99;
};

// ============================================================================
// BASE SCHEMA - All possible fields (employee fields optional for admin create)
// ============================================================================

export const baseEmployeeSchema = z.object({
  // Admin fields (required for invite)
  name: z
    .string()
    .trim()
    .min(1, 'Name is required')
    .max(120, 'Name must not exceed 120 characters')
    .regex(
      /^[\p{L}\s.'-]+$/u,
      'Name can only contain letters, spaces, hyphens, apostrophes, and periods',
    ),
  email: z.string().email('Please enter a valid email address').toLowerCase(),
  locationId: z
    .string()
    .min(1, 'Location ID is required')
    .uuid('Location ID must be a valid UUID'),
  accessLevel: roleEnum,
  startDate: z
    .string()
    .trim()
    .min(1, 'Start date is required')
    .refine(
      isValidDate,
      'Start date must be a valid date in YYYY-MM-DD format',
    ),
  hourlyRate: z
    .union([
      z
        .string()
        .trim()
        .refine(
          isValidHourlyRate,
          'Hourly rate must be a valid amount between $0.01 and $9999.99 (e.g. 21.50)',
        ),
      z
        .number()
        .positive('Hourly rate must be greater than 0')
        .max(9999.99, 'Hourly rate cannot exceed $9,999.99'),
    ])
    .optional()
    .nullable(),
  employeeCode: z
    .string()
    .trim()
    .refine((val) => val.length === 0 || val.length === 6, {
      message: 'Employee code must be exactly 6 characters',
    })
    .transform((val) => (val === '' ? null : val))
    .nullable()
    .optional(),
  languagePref: z.enum(['en', 'es']).default('en'),
  jobIds: z
    .array(z.string().uuid('Job ID must be a valid UUID'))
    .optional()
    .default([]),
  stationIds: z
    .array(z.string().uuid('Station ID must be a valid UUID'))
    .optional()
    .default([]),

  // Hierarchy fields (set by admin based on accessLevel)
  supervisorIds: z
    .array(z.string().uuid('Invalid supervisor ID format'))
    .optional()
    .default([]),
  managerIds: z
    .array(z.string().uuid('Invalid manager ID format'))
    .optional()
    .default([]),
  subordinateIds: z
    .array(z.string().uuid('Invalid subordinate ID format'))
    .optional()
    .default([]),

  // Employee fields (optional in base - filled during profile completion)
  dateOfBirth: z
    .string()
    .trim()
    .refine(
      (val) => !val || isValidDateOfBirth(val).valid,
      'Date of birth must be a valid date in YYYY-MM-DD format (minimum age 16)',
    )
    .optional()
    .nullable(),
  fathersName: z
    .string()
    .trim()
    .max(100, "Father's name cannot exceed 100 characters")
    .optional()
    .nullable(),
  gender: genderEnum.optional().nullable(),
  address: z
    .string()
    .trim()
    .max(500, 'Address cannot exceed 500 characters')
    .optional()
    .nullable(),
  phoneNumber: z
    .string()
    .trim()
    .refine(
      (val) => !val || isValidPhoneNumber(val),
      'Please enter a valid phone number (10 to 15 digits, e.g. 416-555-0199 or +1 416 555 0199)',
    )
    .optional()
    .nullable(),

  // Emergency Contact Details
  emergencyContactName: z
    .string()
    .trim()
    .max(100, 'Emergency contact name cannot exceed 100 characters')
    .optional()
    .nullable(),
  emergencyContactRelation: z
    .string()
    .trim()
    .max(50, 'Emergency contact relation cannot exceed 50 characters')
    .optional()
    .nullable(),
  emergencyContactPhone: z
    .string()
    .trim()
    .refine(
      (val) => !val || isValidPhoneNumber(val),
      'Please enter a valid emergency phone number (10 to 15 digits, e.g. 416-555-0199)',
    )
    .optional()
    .nullable(),

  // Employment & Compensation (employee fills SIN)
  sinNumber: z
    .string()
    .trim()
    .refine(
      (val) => !val || isValidSIN(val),
      'SIN must be a 9-digit number (e.g. 123 456 789, 123-456-789, or 123456789)',
    )
    .optional()
    .nullable(),
});

// ============================================================================
// ADMIN INVITE SCHEMA - Admin creates employee (admin fields required)
// ============================================================================

export const adminInviteSchema = baseEmployeeSchema
  .pick({
    name: true,
    email: true,
    locationId: true,
    accessLevel: true,
    startDate: true,
    hourlyRate: true,
    employeeCode: true,
    languagePref: true,
    jobIds: true,
    stationIds: true,
    supervisorIds: true,
    managerIds: true,
    subordinateIds: true,
  })
  .superRefine((data, ctx) => {
    // Conditional validation based on accessLevel
    if (data.accessLevel === 'employee') {
      if (!data.jobIds || data.jobIds.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['jobIds'],
          message: 'At least one job role is required for employees',
        });
      }
      if (!data.stationIds || data.stationIds.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['stationIds'],
          message: 'At least one kitchen station is required for employees',
        });
      }
      const hasSupervisors = (data.supervisorIds?.length ?? 0) > 0;
      const hasManagers = (data.managerIds?.length ?? 0) > 0;
      if (!hasSupervisors && !hasManagers) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['supervisorIds'],
          message:
            'At least one reporting supervisor or manager is required for employees',
        });
      }
      if (hasSupervisors && hasManagers) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['managerIds'],
          message:
            'An employee cannot have both direct supervisors and direct managers',
        });
      }
    }
    if (data.accessLevel === 'supervisor') {
      if (!data.managerIds || data.managerIds.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['managerIds'],
          message: 'At least one reporting manager is required for supervisors',
        });
      }
    }
    // For manager: subordinateIds is optional
  });

// ============================================================================
// COMPLETE PROFILE SCHEMA - Employee completes their profile (employee fields required)
// ============================================================================

export const completeProfileSchema = baseEmployeeSchema
  .pick({
    dateOfBirth: true,
    fathersName: true,
    gender: true,
    address: true,
    phoneNumber: true,
  })
  .strict()
  .required({
    dateOfBirth: true,
    gender: true,
    address: true,
    phoneNumber: true,
  })
  .superRefine((data, ctx) => {
    // Additional validation for required fields
    if (!data.dateOfBirth || !isValidDateOfBirth(data.dateOfBirth).valid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['dateOfBirth'],
        message: 'Date of birth is required and must be valid (age 16-100)',
      });
    }
    // All required fields check
    if (!data.gender) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['gender'],
        message: 'Gender is required',
      });
    }
    if (!data.address || !data.address.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['address'],
        message: 'Address is required',
      });
    }
    if (!data.phoneNumber || !isValidPhoneNumber(data.phoneNumber)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['phoneNumber'],
        message: 'Phone number is required and must be valid',
      });
    }
  });

// ============================================================================
// UPDATE MY PROFILE SCHEMA - Employee edits their profile (partial, optional)
// ============================================================================

export const updateMyProfileSchema = baseEmployeeSchema
  .pick({
    dateOfBirth: true,
    fathersName: true,
    gender: true,
    address: true,
    phoneNumber: true,
    emergencyContactName: true,
    emergencyContactRelation: true,
    emergencyContactPhone: true,
    sinNumber: true,
  })
  .partial();

// ============================================================================
// ADMIN UPDATE SCHEMA - Admin edits employee (only admin fields)
// ============================================================================

export const adminUpdateSchema = baseEmployeeSchema
  .pick({
    name: true,
    email: true,
    locationId: true,
    accessLevel: true,
    startDate: true,
    hourlyRate: true,
    employeeCode: true,
    languagePref: true,
    jobIds: true,
    stationIds: true,
    supervisorIds: true,
    managerIds: true,
    subordinateIds: true,
  })
  .partial()
  // The base schema defaults these arrays for create requests. A PATCH must
  // preserve omission so role-specific validation only runs for fields the
  // caller actually supplied.
  .extend({
    jobIds: z.array(z.string().uuid('Job ID must be a valid UUID')).optional(),
    stationIds: z
      .array(z.string().uuid('Station ID must be a valid UUID'))
      .optional(),
    supervisorIds: z
      .array(z.string().uuid('Invalid supervisor ID format'))
      .optional(),
    managerIds: z
      .array(z.string().uuid('Invalid manager ID format'))
      .optional(),
    subordinateIds: z
      .array(z.string().uuid('Invalid subordinate ID format'))
      .optional(),
  })
  .superRefine((data, ctx) => {
    // Only validate conditional requirements if the field is being updated
    if (
      data.accessLevel === 'employee' ||
      data.jobIds !== undefined ||
      data.stationIds !== undefined ||
      data.supervisorIds !== undefined ||
      data.managerIds !== undefined
    ) {
      const jobIds = data.jobIds ?? [];
      const stationIds = data.stationIds ?? [];
      const supervisorIds = data.supervisorIds ?? [];
      const managerIds = data.managerIds ?? [];

      if (data.jobIds !== undefined && jobIds.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['jobIds'],
          message: 'At least one job role is required for employees',
        });
      }
      if (data.stationIds !== undefined && stationIds.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['stationIds'],
          message: 'At least one kitchen station is required for employees',
        });
      }
      if (
        data.accessLevel === 'employee' ||
        data.supervisorIds !== undefined ||
        (data.accessLevel !== 'supervisor' && data.managerIds !== undefined)
      ) {
        const hasSupervisors = supervisorIds.length > 0;
        const hasManagers = managerIds.length > 0;
        if (hasSupervisors && hasManagers) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['managerIds'],
            message:
              'An employee cannot have both direct supervisors and direct managers',
          });
        } else if (!hasSupervisors && !hasManagers) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['supervisorIds'],
            message:
              'At least one reporting supervisor or manager is required for employees',
          });
        }
      }
    }
    if (data.accessLevel === 'supervisor') {
      const managerIds = data.managerIds ?? [];
      if (managerIds.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['managerIds'],
          message: 'At least one reporting manager is required for supervisors',
        });
      }
    }
  });

// ============================================================================
// LEGACY EXPORTS (for backward compatibility during transition)
// ============================================================================

export const createSchema = adminInviteSchema;
export const updateSchema = adminUpdateSchema;
export const patchSchema = baseEmployeeSchema.partial();

export const idParam = z.object({ id: z.string().uuid() });

// Slug ids for stations / roles / locations — lowercase, digits, dashes, 1-64 chars.
// Matches the seeded values (e.g. `loc-main`, `role-general`, `stn-hot-line`).
export const slugIdParam = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
});

export const stationCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
});
export const stationPatchSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
});

export const locationCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
});
export const locationPatchSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
});

export const jobCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  stationIds: z.array(z.string().uuid()).optional().default([]),
});
export const jobPatchSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  stationIds: z.array(z.string().uuid()).optional(),
});
