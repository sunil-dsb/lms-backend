import {
  integer,
  jsonb,
  pgTable,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { trainingCourses } from './training-courses.schema.ts';

/** Immutable chapter snapshot for each course content revision. */
export const trainingCourseRevisionHistory = pgTable(
  'training_course_revision_history',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    courseId: uuid('course_id')
      .notNull()
      .references(() => trainingCourses.id, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    previousChapters: jsonb('previous_chapters').$type<unknown[]>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    courseRevisionUnique: uniqueIndex(
      'training_course_revision_history_course_revision_uniq',
    ).on(t.courseId, t.revision),
  }),
);
