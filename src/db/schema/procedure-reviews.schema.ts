import {
  index,
  integer,
  pgTable,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { employees } from './employees.schema.ts';
import { procedures } from './procedures.schema.ts';

/** Latest procedure content revision explicitly reviewed by an employee. */
export const procedureReviews = pgTable(
  'procedure_reviews',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    employeeId: uuid('employee_id')
      .notNull()
      .references(() => employees.id, { onDelete: 'cascade' }),
    procedureId: uuid('procedure_id')
      .notNull()
      .references(() => procedures.id, { onDelete: 'cascade' }),
    reviewedRevision: integer('reviewed_revision').notNull(),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    employeeProcedureUnique: uniqueIndex(
      'procedure_reviews_employee_procedure_uniq',
    ).on(t.employeeId, t.procedureId),
    byProcedure: index('procedure_reviews_procedure_idx').on(t.procedureId),
  }),
);

export type ProcedureReview = typeof procedureReviews.$inferSelect;
