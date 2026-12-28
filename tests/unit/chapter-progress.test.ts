import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chapterAfterRemoval } from '../../src/services/courses/chapter-progress.ts';

const list = (...ids: string[]) => ids.map((id, i) => ({ id, number: i + 1 }));

describe('chapterAfterRemoval', () => {
  const before = list('a', 'b', 'c', 'd');
  const removed = before[2]!;
  const cases: [string, string[], string | null][] = [
    ['goes to the next chapter', ['a', 'b', 'd'], 'd'],
    ['goes to the replacement', ['a', 'b', 'new', 'd'], 'new'],
    ['ignores new chapters before finished ones', ['new', 'a', 'b', 'd'], 'd'],
    ['does not skip an unfinished chapter moved up', ['b', 'd', 'a'], 'd'],
    ['uses the last chapter when nothing is left', ['a', 'b'], 'b'],
    ['has no chapter when the course is empty', [], null],
  ];
  for (const [label, after, expected] of cases) {
    it(label, () => {
      assert.equal(
        chapterAfterRemoval(removed, before, list(...after)),
        expected,
      );
    });
  }
});
