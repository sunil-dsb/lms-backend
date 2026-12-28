import { eq } from 'drizzle-orm';
import type { Tx } from '../../db/client.ts';
import { trainingCourseAssignments } from '../../db/index.ts';

export interface ChapterPosition {
  id: string;
  number: number;
}

/**
 * Where a learner continues when their current chapter is removed: the first
 * chapter they haven't done. Everything before the removed one counts as done.
 * New chapters only count when they come after the last chapter already done,
 * so nobody is sent back. When nothing is left the learner gets the last
 * chapter: finishing it completes the course, which must never happen by itself.
 */
export function chapterAfterRemoval(
  removed: ChapterPosition,
  before: readonly ChapterPosition[],
  after: readonly ChapterPosition[],
): string | null {
  const oldNumbers = new Map(before.map((ch) => [ch.id, ch.number]));
  const isDone = (ch: ChapterPosition) =>
    (oldNumbers.get(ch.id) ?? Infinity) < removed.number;
  const ordered = [...after].sort((a, b) => a.number - b.number);
  const lastDone = ordered.findLast(isDone)?.number ?? 0;
  const next = ordered.find(
    (ch) => !isDone(ch) && (oldNumbers.has(ch.id) || ch.number > lastDone),
  );
  return (next ?? ordered.at(-1))?.id ?? null;
}

/**
 * Must run before the removed chapters are deleted: the foreign key clears
 * current_chapter_id on delete, which loses the learner's position.
 */
export async function moveLearnersOffRemovedChapters(
  tx: Tx,
  before: readonly ChapterPosition[],
  after: readonly ChapterPosition[],
): Promise<void> {
  const kept = new Set(after.map((ch) => ch.id));
  for (const removed of before.filter((ch) => !kept.has(ch.id))) {
    await tx
      .update(trainingCourseAssignments)
      .set({ currentChapterId: chapterAfterRemoval(removed, before, after) })
      .where(eq(trainingCourseAssignments.currentChapterId, removed.id));
  }
}
