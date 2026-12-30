import {
  boolean,
  date,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { user } from './auth.schema.ts';
import { employees } from './employees.schema.ts';
import { locations } from './locations.schema.ts';
import { trainingChapters } from './training-chapters.schema.ts';
import { trainingCourses } from './training-courses.schema.ts';

/** Per-employee assignment and current course position. */
export const trainingCourseAssignments = pgTable(
  'training_course_assignments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    courseId: uuid('course_id')
      .notNull()
      .references(() => trainingCourses.id, { onDelete: 'cascade' }),
    employeeId: uuid('employee_id')
      .notNull()
      .references(() => employees.id, { onDelete: 'cascade' }),
    isRequired: boolean('is_required').notNull().default(false),
    dueDate: date('due_date', { mode: 'string' }).notNull(),
    currentChapterId: uuid('current_chapter_id').references(
      () => trainingChapters.id,
      { onDelete: 'set null' },
    ),
    courseCompletedAt: timestamp('course_completed_at', {
      withTimezone: true,
    }),
    completedVersion: integer('completed_version'),
    reviewedRevision: integer('reviewed_revision').notNull().default(1),
    needsRetake: boolean('needs_retake').notNull().default(false),
    reassignedAt: timestamp('reassigned_at', { withTimezone: true }),
    assignedAt: timestamp('assigned_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    overrideUntil: timestamp('override_until', { withTimezone: true }),
    overriddenBy: uuid('overridden_by').references(() => employees.id, {
      onDelete: 'set null',
    }),
    overriddenAt: timestamp('overridden_at', { withTimezone: true }),
    overrideReason: text('override_reason'),
  },
  (t) => ({
    courseEmployeeUnique: uniqueIndex(
      'training_course_assignments_course_employee_uniq',
    ).on(t.courseId, t.employeeId),
    byEmployee: index('training_course_assignments_employee_idx').on(
      t.employeeId,
    ),
    byCourse: index('training_course_assignments_course_idx').on(t.courseId),
    byOverrideUntil: index('training_course_assignments_override_until_idx').on(
      t.overrideUntil,
    ),
  }),
);

export type TrainingCourseAssignment =
  typeof trainingCourseAssignments.$inferSelect;

export const assignmentRuleScopes = [
  'everyone',
  'supervisors_only',
  'role_station',
] as const;
export type AssignmentRuleScope = (typeof assignmentRuleScopes)[number];

/**
 * Future-hire auto-assignment rules saved when "Also assign to future hires"
 * is checked in the Assign Modal.
 */
export const trainingCourseAssignmentRules = pgTable(
  'training_course_assignment_rules',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    courseId: uuid('course_id')
      .notNull()
      .references(() => trainingCourses.id, { onDelete: 'cascade' }),
    /** 'everyone' | 'supervisors_only' | 'role_station' */
    scope: text('scope')
      .$type<AssignmentRuleScope>()
      .notNull()
      .default('everyone'),
    locationId: uuid('location_id').references(() => locations.id, {
      onDelete: 'set null',
    }),
    supervisorId: uuid('supervisor_id').references(() => employees.id, {
      onDelete: 'set null',
    }),
    jobIds: uuid('job_ids').array().notNull().default([]),
    stationIds: uuid('station_ids').array().notNull().default([]),
    isRequired: boolean('is_required').notNull().default(false),
    daysToComplete: integer('days_to_complete').notNull().default(7),
    createdBy: text('created_by').references(() => user.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('tcar_course_id_idx').on(table.courseId),
    index('tcar_location_id_idx').on(table.locationId),
    index('tcar_supervisor_id_idx').on(table.supervisorId),
  ],
);

export type TrainingCourseAssignmentRule =
  typeof trainingCourseAssignmentRules.$inferSelect;
