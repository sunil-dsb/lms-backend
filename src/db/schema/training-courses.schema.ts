import {
  pgTable,
  text,
  timestamp,
  index,
  uuid,
  integer,
} from 'drizzle-orm/pg-core';
import { user } from './auth.schema.ts';
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Status — courses are always created as 'published'.
// No draft state exists in the UI; 'archived' is the only other status.
// ---------------------------------------------------------------------------
export const trainingCourseStatuses = ['published', 'archived'] as const;
export type TrainingCourseStatus = (typeof trainingCourseStatuses)[number];

export const trainingCourses = pgTable(
  'training_courses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    titleEn: text('title_en').notNull(),
    titleEs: text('title_es').notNull(),
    purposeEn: text('purpose_en').notNull(),
    purposeEs: text('purpose_es').notNull(),
    // Optional cover/icon image (public URL from the uploads endpoint).
    coverImage: text('cover_image'),
    status: text('status')
      .$type<TrainingCourseStatus>()
      .notNull()
      .default('published'),
    version: integer('version').notNull().default(1),
    contentRevision: integer('content_revision').notNull().default(1),
    rootCourseId: uuid('root_course_id'),
    changeSummaryEn: text('change_summary_en'),
    changeSummaryEs: text('change_summary_es'),
    assignUsers: uuid('assign_users').array(),
    stationIds: uuid('station_ids').array(),
    locationIds: uuid('location_ids').array(),
    jobIds: uuid('job_ids').array(),
    createdBy: text('created_by').references(() => user.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    byStatus: index('training_courses_status_idx').on(t.status),
    // Admin lists are ordered newest-updated first.
    byUpdatedAt: index('training_courses_updated_at_idx').on(t.updatedAt),
  }),
);

export type TrainingCourse = typeof trainingCourses.$inferSelect;
export type NewTrainingCourse = typeof trainingCourses.$inferInsert;

// ===========================================================================
// Zod validation schemas
// ===========================================================================

/** Used when saving a chapter inline during course create / update. */
export const chapterInputSchema = z.object({
  /** Client-generated id; if absent the server issues a new uuid. */
  id: z.string().uuid().optional(),
  number: z.number().int().min(1),
  titleEn: z.string().trim().min(1, 'English chapter title is required'),
  titleEs: z.string().trim().min(1, 'Spanish chapter title is required'),
  subtitleEn: z.string().trim().default(''),
  subtitleEs: z.string().trim().default(''),
  blocks: z.array(z.unknown()).default([]),
  procedureId: z.string().uuid().nullable().optional(),
  quizId: z.string().uuid().nullable().optional(),
  minCorrectAnswers: z.number().int().min(0).nullable().optional(),
});
export type ChapterInput = z.infer<typeof chapterInputSchema>;

export const createCourseInputSchema = z.object({
  titleEn: z.string().trim().min(1, 'English title is required'),
  titleEs: z.string().trim().min(1, 'Spanish title is required'),
  purposeEn: z.string().trim().min(1, 'English purpose is required'),
  purposeEs: z.string().trim().min(1, 'Spanish purpose is required'),
  coverImage: z.string().url().nullable().optional(),
  assignUsers: z.array(z.string().uuid()).optional(),
  stationIds: z.array(z.string().uuid()).optional(),
  locationIds: z.array(z.string().uuid()).optional(),
  jobIds: z.array(z.string().uuid()).optional(),
  /** Chapters can be supplied immediately on creation. */
  chapters: z.array(chapterInputSchema).default([]),
});
export type CreateCourseInput = z.infer<typeof createCourseInputSchema>;

export const updateCourseInputSchema = z.object({
  titleEn: z.string().trim().min(1).optional(),
  titleEs: z.string().trim().min(1).optional(),
  purposeEn: z.string().trim().min(1).optional(),
  purposeEs: z.string().trim().min(1).optional(),
  coverImage: z.string().url().nullable().optional(),
  assignUsers: z.array(z.string().uuid()).optional(),
  stationIds: z.array(z.string().uuid()).optional(),
  locationIds: z.array(z.string().uuid()).optional(),
  jobIds: z.array(z.string().uuid()).optional(),
  createNewVersion: z.boolean().default(false).optional(),
  changeSummaryEn: z.string().nullable().optional(),
  changeSummaryEs: z.string().nullable().optional(),
  reassignCompleted: z.boolean().default(false).optional(),
  /**
   * Full chapter array. When provided the service replaces the entire chapter
   * set (delete omitted chapters, upsert provided ones) inside a transaction.
   */
  chapters: z.array(chapterInputSchema).optional(),
});
export type UpdateCourseInput = z.infer<typeof updateCourseInputSchema>;

export const assignCourseInputSchema = z.object({
  employeeIds: z.array(z.string().uuid()).default([]),
  stationIds: z.array(z.string().uuid()).optional(),
  locationIds: z.array(z.string().uuid()).optional(),
  jobIds: z.array(z.string().uuid()).optional(),
  isRequired: z.boolean().default(false),
  alsoAssignFutureHires: z.boolean().optional().default(false),
  futureScope: z
    .enum(['everyone', 'supervisors_only', 'role_station'])
    .optional(),
  supervisorId: z.string().uuid().optional(),
  dueDays: z.number().int().min(1).optional(),
  dueDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date format (YYYY-MM-DD)')
    .optional()
    .default(() => {
      const d = new Date();
      d.setDate(d.getDate() + 7);
      return d.toISOString().slice(0, 10);
    }),
  mode: z.enum(['add', 'replace']).default('add'),
});
export type AssignCourseInput = z.infer<typeof assignCourseInputSchema>;

export const unassignCourseInputSchema = z.object({
  employeeIds: z
    .array(z.string().uuid())
    .min(1, 'At least one employee ID is required'),
});
export type UnassignCourseInput = z.infer<typeof unassignCourseInputSchema>;

/**
 * Retimes existing assignments: same date rules as assign (format only, so a
 * past due date stays expressible — useful for making something overdue).
 */
export const updateDueDateInputSchema = z.object({
  employeeIds: z
    .array(z.string().uuid())
    .min(1, 'At least one employee ID is required'),
  dueDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date format (YYYY-MM-DD)'),
});
export type UpdateDueDateInput = z.infer<typeof updateDueDateInputSchema>;
