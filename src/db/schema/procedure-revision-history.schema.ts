import {
  integer,
  jsonb,
  pgTable,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { procedures } from './procedures.schema.ts';

/** Immutable body snapshot for each procedure content revision. */
export const procedureRevisionHistory = pgTable(
  'procedure_revision_history',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    procedureId: uuid('procedure_id')
      .notNull()
      .references(() => procedures.id, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    previousBlocksEn: jsonb('previous_blocks_en').$type<unknown>(),
    previousBlocksEs: jsonb('previous_blocks_es').$type<unknown>(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    procedureRevisionUnique: uniqueIndex(
      'procedure_revision_history_procedure_revision_uniq',
    ).on(t.procedureId, t.revision),
  }),
);
