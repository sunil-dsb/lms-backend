/**
 * Version-limit verification.
 *
 * Every mutation scenario runs inside ONE transaction that is rolled back at
 * the end, so the shared development database is never modified. It also
 * reports (read-only) whether any existing procedure/course family already
 * exceeds the cap.
 *
 * Run: pnpm test:version-limit
 */
import { randomUUID } from 'node:crypto';
import { and, count, eq, or, sql, type SQL } from 'drizzle-orm';

import { closeDb, db, type Tx } from '../src/db/client.ts';
import {
  employees,
  locations,
  procedures,
  procedureRevisionHistory,
  quiz,
  trainingChapters,
  trainingCourseAssignmentRules,
  trainingCourseAssignments,
  trainingCourses,
} from '../src/db/index.ts';
import {
  MAX_LINEAGE_VERSIONS,
  pruneCourseVersions,
  pruneProcedureVersions,
  type PrunedVersion,
} from '../src/services/versioning/version-limit.service.ts';

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const results: { name: string; ok: boolean; detail?: string }[] = [];

function check(name: string, ok: boolean, detail?: string) {
  results.push({ name, ok, detail });
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`,
  );
}

const sortedVersions = (rows: PrunedVersion[]): number[] =>
  rows.map((r) => r.version).sort((a, b) => a - b);

async function scalarCount(query: SQL): Promise<number> {
  const rows = (await db.execute(query)) as unknown as { n: number }[];
  return Number(rows?.[0]?.n ?? 0);
}

// ---------------------------------------------------------------------------
// Factories (unique rows, created only inside the rolled-back transaction)
// ---------------------------------------------------------------------------

function procedureRow(
  overrides: Partial<typeof procedures.$inferInsert> = {},
): typeof procedures.$inferInsert {
  return {
    id: randomUUID(),
    slug: `zz-vlimit-proc-${randomUUID()}`,
    titleEn: 'ZZ version limit procedure',
    titleEs: 'Procedimiento de prueba de límite',
    purposeEn: 'test',
    purposeEs: 'prueba',
    status: 'archived',
    version: 1,
    rootProcedureId: null,
    blocksEn: { blocks: [] },
    blocksEs: { blocks: [] },
    ...overrides,
  };
}

function courseRow(
  overrides: Partial<typeof trainingCourses.$inferInsert> = {},
): typeof trainingCourses.$inferInsert {
  return {
    id: randomUUID(),
    titleEn: 'ZZ version limit course',
    titleEs: 'Curso de prueba de límite',
    purposeEn: 'test',
    purposeEs: 'prueba',
    status: 'published',
    version: 1,
    rootCourseId: null,
    ...overrides,
  };
}

/** Mirrors production data: the live row keeps the root id forever. */
async function seedProcedureFamily(
  tx: Tx,
  liveVersion: number,
  archivedVersions: number[],
): Promise<string> {
  const rootId = randomUUID();
  await tx.insert(procedures).values(
    procedureRow({
      id: rootId,
      version: liveVersion,
      rootProcedureId: rootId,
      status: 'published',
    }),
  );
  for (const v of archivedVersions) {
    await tx.insert(procedures).values(
      procedureRow({
        version: v,
        rootProcedureId: rootId,
        status: 'archived',
        createdAt: new Date(2020, 0, 1, 0, 0, v),
      }),
    );
  }
  return rootId;
}

async function seedCourseFamily(
  tx: Tx,
  liveVersion: number,
  archivedVersions: number[],
): Promise<string> {
  const rootId = randomUUID();
  await tx
    .insert(trainingCourses)
    .values(
      courseRow({ id: rootId, version: liveVersion, rootCourseId: rootId }),
    );
  for (const v of archivedVersions) {
    await tx.insert(trainingCourses).values(
      courseRow({
        version: v,
        rootCourseId: rootId,
        status: 'archived',
        createdAt: new Date(2020, 0, 1, 0, 0, v),
      }),
    );
  }
  return rootId;
}

const procedureLineage = (rootId: string) =>
  or(eq(procedures.id, rootId), eq(procedures.rootProcedureId, rootId));

const courseLineage = (rootId: string) =>
  or(eq(trainingCourses.id, rootId), eq(trainingCourses.rootCourseId, rootId));

async function procedureCount(tx: Tx, rootId: string): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(procedures)
    .where(procedureLineage(rootId));
  return Number(row?.n ?? 0);
}

async function courseCount(tx: Tx, rootId: string): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(trainingCourses)
    .where(courseLineage(rootId));
  return Number(row?.n ?? 0);
}

async function procedureVersionRows(tx: Tx, rootId: string) {
  return tx
    .select({
      id: procedures.id,
      version: procedures.version,
      status: procedures.status,
    })
    .from(procedures)
    .where(procedureLineage(rootId));
}

async function courseVersionRows(tx: Tx, rootId: string) {
  return tx
    .select({
      id: trainingCourses.id,
      version: trainingCourses.version,
      status: trainingCourses.status,
    })
    .from(trainingCourses)
    .where(courseLineage(rootId));
}

// ---------------------------------------------------------------------------
// Read-only: does any existing family already exceed the cap?
// ---------------------------------------------------------------------------

async function reportExistingOverflow() {
  const procOver = await scalarCount(sql`
    SELECT count(*)::int AS n FROM (
      SELECT coalesce(root_procedure_id, id) AS root_id
      FROM procedures
      GROUP BY coalesce(root_procedure_id, id)
      HAVING count(*) > ${MAX_LINEAGE_VERSIONS}
    ) t
  `);
  const courseOver = await scalarCount(sql`
    SELECT count(*)::int AS n FROM (
      SELECT coalesce(root_course_id, id) AS root_id
      FROM training_courses
      GROUP BY coalesce(root_course_id, id)
      HAVING count(*) > ${MAX_LINEAGE_VERSIONS}
    ) t
  `);

  console.log(
    `\nExisting families over ${MAX_LINEAGE_VERSIONS}: procedures=${procOver}, courses=${courseOver}`,
  );
  check(
    'Existing data: no procedure family already exceeds the cap',
    procOver === 0,
    `${procOver} family/families over the limit`,
  );
  check(
    'Existing data: no course family already exceeds the cap',
    courseOver === 0,
    `${courseOver} family/families over the limit`,
  );
}

// ---------------------------------------------------------------------------
// Procedure prune cases
// ---------------------------------------------------------------------------

async function runProcedureCases(tx: Tx) {
  // P1 — below the limit.
  {
    const root = await seedProcedureFamily(tx, 3, [1, 2]);
    const pruned = await pruneProcedureVersions(tx, root, root);
    check(
      'P1 procedures below limit: nothing deleted',
      pruned.length === 0 && (await procedureCount(tx, root)) === 3,
    );
  }

  // P2 — exactly at the limit.
  {
    const root = await seedProcedureFamily(tx, 10, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const pruned = await pruneProcedureVersions(tx, root, root);
    check(
      'P2 procedures exactly 10: nothing deleted',
      pruned.length === 0 && (await procedureCount(tx, root)) === 10,
    );
  }

  // P3 — 11 rows: oldest archived version (v1) is deleted.
  {
    const root = await seedProcedureFamily(
      tx,
      11,
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    );
    const pruned = await pruneProcedureVersions(tx, root, root);
    const versions = (await procedureVersionRows(tx, root))
      .map((r) => r.version)
      .sort((a, b) => a - b);
    check(
      'P3 procedures 11 rows: v1 deleted, 10 kept',
      sortedVersions(pruned).join(',') === '1' &&
        (await procedureCount(tx, root)) === 10 &&
        !versions.includes(1) &&
        versions.includes(11),
      `pruned=[${sortedVersions(pruned)}] kept=[${versions}]`,
    );
  }

  // P4 — 13 rows: deletes v1..v3 so the family returns to 10.
  {
    const root = await seedProcedureFamily(
      tx,
      13,
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    );
    const pruned = await pruneProcedureVersions(tx, root, root);
    check(
      'P4 procedures 13 rows: v1..v3 deleted, 10 kept',
      sortedVersions(pruned).join(',') === '1,2,3' &&
        (await procedureCount(tx, root)) === 10,
      `pruned=[${sortedVersions(pruned)}]`,
    );
  }

  // P5 — the live row has the lowest version: it must never be deleted.
  {
    const root = await seedProcedureFamily(
      tx,
      1,
      [2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    );
    const pruned = await pruneProcedureVersions(tx, root, root);
    const [live] = await tx
      .select({ id: procedures.id })
      .from(procedures)
      .where(eq(procedures.id, root));
    check(
      'P5 procedures: live row never deleted even with the lowest version',
      sortedVersions(pruned).join(',') === '2' && Boolean(live),
      `pruned=[${sortedVersions(pruned)}]`,
    );
  }

  // P6 — a restored snapshot (published again, low version) is not eligible.
  {
    const root = randomUUID();
    await tx.insert(procedures).values(
      procedureRow({
        id: root,
        version: 11,
        rootProcedureId: root,
        status: 'published',
      }),
    );
    for (const v of [1, 2, 4, 5, 6, 7, 8, 9, 10]) {
      await tx.insert(procedures).values(
        procedureRow({
          version: v,
          rootProcedureId: root,
          status: 'archived',
          createdAt: new Date(2020, 0, 1, 0, 0, v),
        }),
      );
    }
    await tx.insert(procedures).values(
      procedureRow({
        version: 3,
        rootProcedureId: root,
        status: 'published',
      }),
    );

    const pruned = await pruneProcedureVersions(tx, root, root);
    const [restored] = await tx
      .select({ id: procedures.id, status: procedures.status })
      .from(procedures)
      .where(
        and(eq(procedures.rootProcedureId, root), eq(procedures.version, 3)),
      );
    check(
      'P6 procedures: restored (published) snapshot is skipped',
      sortedVersions(pruned).join(',') === '1' &&
        restored?.status === 'published' &&
        (await procedureCount(tx, root)) === 10,
      `pruned=[${sortedVersions(pruned)}]`,
    );
  }

  // P7 — defensive: if every non-live row is non-archived, nothing is deleted.
  {
    const root = randomUUID();
    await tx.insert(procedures).values(
      procedureRow({
        id: root,
        version: 1,
        rootProcedureId: root,
        status: 'published',
      }),
    );
    for (const v of [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]) {
      await tx.insert(procedures).values(
        procedureRow({
          version: v,
          rootProcedureId: root,
          status: 'published',
        }),
      );
    }
    const pruned = await pruneProcedureVersions(tx, root, root);
    check(
      'P7 procedures: no archived rows to prune (falls back to no-op)',
      pruned.length === 0 && (await procedureCount(tx, root)) === 11,
      `count=${await procedureCount(tx, root)}`,
    );
  }

  // P8 — FIFO uses version order, not timestamps.
  {
    const root = randomUUID();
    await tx.insert(procedures).values(
      procedureRow({
        id: root,
        version: 11,
        rootProcedureId: root,
        status: 'published',
      }),
    );
    for (let v = 1; v <= 10; v += 1) {
      await tx.insert(procedures).values(
        procedureRow({
          version: v,
          rootProcedureId: root,
          status: 'archived',
          // Reverse dates: v1 has the newest timestamp, v10 the oldest.
          createdAt: new Date(2020, 0, 1, 0, 0, 11 - v),
          updatedAt: new Date(2020, 0, 1, 0, 0, 11 - v),
        }),
      );
    }
    const pruned = await pruneProcedureVersions(tx, root, root);
    check(
      'P8 procedures: oldest = lowest version number, not oldest date',
      sortedVersions(pruned).join(',') === '1',
      `pruned=[${sortedVersions(pruned)}]`,
    );
  }

  // P9 — pruning one family never touches another.
  {
    const a = await seedProcedureFamily(
      tx,
      11,
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    );
    const b = await seedProcedureFamily(tx, 3, [1, 2]);
    await pruneProcedureVersions(tx, a, a);
    check(
      'P9 procedures: other families are untouched',
      (await procedureCount(tx, b)) === 3,
      `other family count=${await procedureCount(tx, b)}`,
    );
  }

  // P10 — snapshot history cascades; live history survives.
  {
    const root = await seedProcedureFamily(
      tx,
      11,
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    );
    const snapshotId = (await procedureVersionRows(tx, root)).find(
      (r) => r.version === 1,
    )?.id;
    await tx.insert(procedureRevisionHistory).values({
      procedureId: root,
      revision: 1,
      previousBlocksEn: { blocks: [] },
      previousBlocksEs: { blocks: [] },
    });
    if (snapshotId) {
      await tx.insert(procedureRevisionHistory).values({
        procedureId: snapshotId,
        revision: 99,
        previousBlocksEn: { blocks: [] },
        previousBlocksEs: { blocks: [] },
      });
    }
    await pruneProcedureVersions(tx, root, root);
    const liveHistory = await tx
      .select({ id: procedureRevisionHistory.id })
      .from(procedureRevisionHistory)
      .where(eq(procedureRevisionHistory.procedureId, root));
    const snapshotHistory = await tx
      .select({ id: procedureRevisionHistory.id })
      .from(procedureRevisionHistory)
      .where(eq(procedureRevisionHistory.procedureId, snapshotId ?? 'none'));
    check(
      'P10 procedures: pruned snapshot history cascades, live history kept',
      liveHistory.length === 1 && snapshotHistory.length === 0,
      `live=${liveHistory.length} snapshot=${snapshotHistory.length}`,
    );
  }

  // P11 — a chapter linked to the live procedure keeps its link.
  {
    const root = await seedProcedureFamily(
      tx,
      11,
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    );
    const courseId = randomUUID();
    await tx.insert(trainingCourses).values(courseRow({ id: courseId }));
    await tx.insert(trainingChapters).values({
      courseId,
      number: 1,
      titleEn: 'Chapter linked to live procedure',
      titleEs: 'Capítulo vinculado',
      blocks: [],
      procedureId: root,
    });
    await pruneProcedureVersions(tx, root, root);
    const [chapter] = await tx
      .select({ procedureId: trainingChapters.procedureId })
      .from(trainingChapters)
      .where(eq(trainingChapters.courseId, courseId));
    check(
      'P11 procedures: live course chapter link survives the prune',
      chapter?.procedureId === root,
      `chapter.procedureId=${chapter?.procedureId ?? 'null'}`,
    );
  }

  // P12 — a quiz shared by the live row and the snapshot is not deleted.
  {
    const quizId = randomUUID();
    await tx.insert(quiz).values({
      id: quizId,
      nameEn: 'ZZ version limit quiz',
      nameEs: 'Prueba de límite',
    });
    const root = randomUUID();
    await tx.insert(procedures).values(
      procedureRow({
        id: root,
        version: 11,
        rootProcedureId: root,
        status: 'published',
        quizId,
      }),
    );
    for (const v of [2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      await tx
        .insert(procedures)
        .values(procedureRow({ version: v, rootProcedureId: root, quizId }));
    }
    await tx
      .insert(procedures)
      .values(procedureRow({ version: 1, rootProcedureId: root }));
    await pruneProcedureVersions(tx, root, root);
    const [quizRow] = await tx
      .select({ id: quiz.id })
      .from(quiz)
      .where(eq(quiz.id, quizId));
    const [live] = await tx
      .select({ quizId: procedures.quizId })
      .from(procedures)
      .where(eq(procedures.id, root));
    check(
      'P12 procedures: shared quiz and live quiz link survive',
      Boolean(quizRow) && live?.quizId === quizId,
    );
  }

  // P13 — pruning twice is a no-op the second time.
  {
    const root = await seedProcedureFamily(
      tx,
      11,
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    );
    await pruneProcedureVersions(tx, root, root);
    const second = await pruneProcedureVersions(tx, root, root);
    check('P13 procedures: second prune is a no-op', second.length === 0);
  }
}

// ---------------------------------------------------------------------------
// Course prune cases
// ---------------------------------------------------------------------------

async function runCourseCases(tx: Tx) {
  // C1 — below the limit.
  {
    const root = await seedCourseFamily(tx, 3, [1, 2]);
    const pruned = await pruneCourseVersions(tx, root, root);
    check(
      'C1 courses below limit: nothing deleted',
      pruned.length === 0 && (await courseCount(tx, root)) === 3,
    );
  }

  // C2 — exactly at the limit.
  {
    const root = await seedCourseFamily(tx, 10, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const pruned = await pruneCourseVersions(tx, root, root);
    check(
      'C2 courses exactly 10: nothing deleted',
      pruned.length === 0 && (await courseCount(tx, root)) === 10,
    );
  }

  // C3 — 11 rows: v1 deleted.
  {
    const root = await seedCourseFamily(
      tx,
      11,
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    );
    const pruned = await pruneCourseVersions(tx, root, root);
    check(
      'C3 courses 11 rows: v1 deleted, 10 kept',
      sortedVersions(pruned).join(',') === '1' &&
        (await courseCount(tx, root)) === 10,
      `pruned=[${sortedVersions(pruned)}]`,
    );
  }

  // C4 — 13 rows: v1..v3 deleted.
  {
    const root = await seedCourseFamily(
      tx,
      13,
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    );
    const pruned = await pruneCourseVersions(tx, root, root);
    check(
      'C4 courses 13 rows: v1..v3 deleted, 10 kept',
      sortedVersions(pruned).join(',') === '1,2,3' &&
        (await courseCount(tx, root)) === 10,
      `pruned=[${sortedVersions(pruned)}]`,
    );
  }

  // C5 — live row with the lowest version is never deleted.
  {
    const root = await seedCourseFamily(
      tx,
      1,
      [2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    );
    const pruned = await pruneCourseVersions(tx, root, root);
    const [live] = await tx
      .select({ id: trainingCourses.id })
      .from(trainingCourses)
      .where(eq(trainingCourses.id, root));
    check(
      'C5 courses: live row never deleted even with the lowest version',
      sortedVersions(pruned).join(',') === '2' && Boolean(live),
      `pruned=[${sortedVersions(pruned)}]`,
    );
  }

  // C6 — restored (published) snapshot is skipped.
  {
    const root = randomUUID();
    await tx
      .insert(trainingCourses)
      .values(courseRow({ id: root, version: 11, rootCourseId: root }));
    for (const v of [1, 2, 4, 5, 6, 7, 8, 9, 10]) {
      await tx.insert(trainingCourses).values(
        courseRow({
          version: v,
          rootCourseId: root,
          status: 'archived',
          createdAt: new Date(2020, 0, 1, 0, 0, v),
        }),
      );
    }
    await tx
      .insert(trainingCourses)
      .values(
        courseRow({ version: 3, rootCourseId: root, status: 'published' }),
      );
    const pruned = await pruneCourseVersions(tx, root, root);
    const [restored] = await tx
      .select({ id: trainingCourses.id, status: trainingCourses.status })
      .from(trainingCourses)
      .where(
        and(
          eq(trainingCourses.rootCourseId, root),
          eq(trainingCourses.version, 3),
        ),
      );
    check(
      'C6 courses: restored (published) snapshot is skipped',
      sortedVersions(pruned).join(',') === '1' &&
        restored?.status === 'published' &&
        (await courseCount(tx, root)) === 10,
      `pruned=[${sortedVersions(pruned)}]`,
    );
  }

  // C7 — snapshot chapters cascade; live chapters survive.
  {
    const root = await seedCourseFamily(
      tx,
      11,
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    );
    const snapshotId = (await courseVersionRows(tx, root)).find(
      (r) => r.version === 1,
    )?.id;
    await tx.insert(trainingChapters).values({
      courseId: root,
      number: 1,
      titleEn: 'Live chapter',
      titleEs: 'Capítulo vivo',
      blocks: [],
    });
    if (snapshotId) {
      await tx.insert(trainingChapters).values({
        courseId: snapshotId,
        number: 1,
        titleEn: 'Snapshot chapter',
        titleEs: 'Capítulo archivado',
        blocks: [],
      });
    }
    await pruneCourseVersions(tx, root, root);
    const liveChapters = await tx
      .select({ id: trainingChapters.id })
      .from(trainingChapters)
      .where(eq(trainingChapters.courseId, root));
    const snapshotChapters = await tx
      .select({ id: trainingChapters.id })
      .from(trainingChapters)
      .where(eq(trainingChapters.courseId, snapshotId ?? 'none'));
    check(
      'C7 courses: snapshot chapters cascade, live chapters kept',
      liveChapters.length === 1 && snapshotChapters.length === 0,
      `live=${liveChapters.length} snapshot=${snapshotChapters.length}`,
    );
  }

  // C8 — assignments/rules on the live course survive; snapshot rows cascade.
  {
    const root = await seedCourseFamily(
      tx,
      11,
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    );
    const locationId = randomUUID();
    await tx.insert(locations).values({
      id: locationId,
      name: 'ZZ version limit location',
    });
    const employeeId = randomUUID();
    await tx.insert(employees).values({
      id: employeeId,
      name: 'ZZ version limit employee',
      email: `zz-vlimit-${randomUUID()}@example.invalid`,
      locationId,
    });
    const snapshotId = (await courseVersionRows(tx, root)).find(
      (r) => r.version === 1,
    )?.id;

    await tx.insert(trainingCourseAssignments).values({
      courseId: root,
      employeeId,
      dueDate: '2030-01-01',
    });
    await tx.insert(trainingCourseAssignmentRules).values({
      courseId: root,
      scope: 'everyone',
    });
    if (snapshotId) {
      await tx.insert(trainingCourseAssignments).values({
        courseId: snapshotId,
        employeeId,
        dueDate: '2030-01-01',
      });
    }

    await pruneCourseVersions(tx, root, root);

    const liveAssignments = await tx
      .select({ id: trainingCourseAssignments.id })
      .from(trainingCourseAssignments)
      .where(eq(trainingCourseAssignments.courseId, root));
    const snapshotAssignments = await tx
      .select({ id: trainingCourseAssignments.id })
      .from(trainingCourseAssignments)
      .where(eq(trainingCourseAssignments.courseId, snapshotId ?? 'none'));
    const liveRules = await tx
      .select({ id: trainingCourseAssignmentRules.id })
      .from(trainingCourseAssignmentRules)
      .where(eq(trainingCourseAssignmentRules.courseId, root));
    check(
      'C8 courses: live assignments/rules kept, snapshot assignment cascades',
      liveAssignments.length === 1 &&
        liveRules.length === 1 &&
        snapshotAssignments.length === 0,
      `live=${liveAssignments.length} rules=${liveRules.length} snapshot=${snapshotAssignments.length}`,
    );
  }

  // C9 — isolation between course families.
  {
    const a = await seedCourseFamily(tx, 11, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const b = await seedCourseFamily(tx, 3, [1, 2]);
    await pruneCourseVersions(tx, a, a);
    check(
      'C9 courses: other families are untouched',
      (await courseCount(tx, b)) === 3,
      `other family count=${await courseCount(tx, b)}`,
    );
  }

  // C10 — idempotency.
  {
    const root = await seedCourseFamily(
      tx,
      11,
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    );
    await pruneCourseVersions(tx, root, root);
    const second = await pruneCourseVersions(tx, root, root);
    check('C10 courses: second prune is a no-op', second.length === 0);
  }
}

// ---------------------------------------------------------------------------
// Simulated "Create New Version" save (same statements as the services)
// ---------------------------------------------------------------------------

async function runSimulatedSaves(tx: Tx) {
  // S1 — procedure at the cap: snapshot + bump + prune ends at 10 rows.
  {
    const root = await seedProcedureFamily(tx, 10, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const [live] = await tx
      .select()
      .from(procedures)
      .where(eq(procedures.id, root));
    await tx.insert(procedures).values(
      procedureRow({
        version: live?.version ?? 10,
        rootProcedureId: root,
        status: 'archived',
      }),
    );
    await tx
      .update(procedures)
      .set({ version: (live?.version ?? 10) + 1 })
      .where(eq(procedures.id, root));
    const pruned = await pruneProcedureVersions(tx, root, root);
    const versions = (await procedureVersionRows(tx, root)).map(
      (r) => r.version,
    );
    const [bumped] = await tx
      .select({ version: procedures.version })
      .from(procedures)
      .where(eq(procedures.id, root));
    check(
      'S1 simulated procedure save at cap: v1 pruned, live bumped to v11',
      pruned.length === 1 &&
        (await procedureCount(tx, root)) === 10 &&
        !versions.includes(1) &&
        bumped?.version === 11,
      `live=v${bumped?.version} kept=[${versions.sort((a, b) => a - b)}]`,
    );
  }

  // S2 — course at the cap: snapshot + cloned chapter + bump + prune.
  {
    const root = await seedCourseFamily(tx, 10, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    await tx.insert(trainingChapters).values({
      courseId: root,
      number: 1,
      titleEn: 'Live chapter',
      titleEs: 'Capítulo vivo',
      blocks: [],
    });
    const [live] = await tx
      .select()
      .from(trainingCourses)
      .where(eq(trainingCourses.id, root));
    const snapshotId = randomUUID();
    await tx.insert(trainingCourses).values(
      courseRow({
        id: snapshotId,
        version: live?.version ?? 10,
        rootCourseId: root,
        status: 'archived',
      }),
    );
    await tx.insert(trainingChapters).values({
      courseId: snapshotId,
      number: 1,
      titleEn: 'Cloned chapter',
      titleEs: 'Capítulo clonado',
      blocks: [],
    });
    await tx
      .update(trainingCourses)
      .set({ version: (live?.version ?? 10) + 1 })
      .where(eq(trainingCourses.id, root));
    const pruned = await pruneCourseVersions(tx, root, root);
    const [bumped] = await tx
      .select({ version: trainingCourses.version })
      .from(trainingCourses)
      .where(eq(trainingCourses.id, root));
    const liveChapters = await tx
      .select({ id: trainingChapters.id })
      .from(trainingChapters)
      .where(eq(trainingChapters.courseId, root));
    check(
      'S2 simulated course save at cap: oldest snapshot+chapter pruned, live v11',
      pruned.length === 1 &&
        (await courseCount(tx, root)) === 10 &&
        bumped?.version === 11 &&
        liveChapters.length === 1,
      `live=v${bumped?.version} pruned=[${sortedVersions(pruned)}]`,
    );
  }

  // S3 — overwrite path: no version created, no prune, count unchanged.
  {
    const root = await seedProcedureFamily(tx, 10, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    await tx
      .update(procedures)
      .set({ titleEn: 'ZZ overwritten title' })
      .where(eq(procedures.id, root));
    check(
      'S3 overwrite in place: no prune, count unchanged',
      (await procedureCount(tx, root)) === 10,
    );
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  console.log(
    `\n=== Version limit verification (MAX=${MAX_LINEAGE_VERSIONS}) ===\n`,
  );

  await reportExistingOverflow();

  try {
    await db.transaction(async (tx) => {
      await runProcedureCases(tx);
      await runCourseCases(tx);
      await runSimulatedSaves(tx);
      // Roll everything back: the shared database must stay untouched.
      throw new Error('__ROLLBACK__');
    });
  } catch (err) {
    if (!(err instanceof Error) || err.message !== '__ROLLBACK__') {
      console.error('\nUnexpected error during tests:', err);
      process.exitCode = 1;
    }
  }

  const leakedProcedures = await scalarCount(sql`
    SELECT count(*)::int AS n FROM procedures
    WHERE slug LIKE 'zz-vlimit-%'
  `);
  const leakedCourses = await scalarCount(sql`
    SELECT count(*)::int AS n FROM training_courses
    WHERE title_en LIKE 'ZZ version limit%'
  `);
  check('Rollback: no test procedures persisted', leakedProcedures === 0);
  check('Rollback: no test courses persisted', leakedCourses === 0);

  const failed = results.filter((r) => !r.ok);
  console.log(
    `\n=== ${results.length - failed.length}/${results.length} passed ===`,
  );
  if (failed.length > 0) {
    console.log(`FAILED: ${failed.map((f) => f.name).join(' | ')}`);
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb();
  });
