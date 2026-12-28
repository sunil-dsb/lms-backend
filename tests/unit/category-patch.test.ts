import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeCategoryPatch } from '../../src/services/categories/categories.service.ts';

describe('sanitizeCategoryPatch', () => {
  it('trims valid fields before writing to the database', () => {
    const clean = sanitizeCategoryPatch({
      nameEn: '  Recipes  ',
      nameEs: '  Recetas  ',
      categoryIcon: '  utensils  ',
    });

    assert.deepEqual(clean, {
      nameEn: 'Recipes',
      nameEs: 'Recetas',
      categoryIcon: 'utensils',
    });
  });

  it('rejects empty patch objects', () => {
    assert.throws(
      () => sanitizeCategoryPatch({}),
      (err: unknown) =>
        typeof err === 'object' &&
        err !== null &&
        (err as { errorCode?: string }).errorCode === 'INVALID_INPUT',
    );
  });

  it('rejects patches where every key is undefined', () => {
    assert.throws(
      () =>
        sanitizeCategoryPatch({
          nameEn: undefined,
          nameEs: undefined,
          categoryIcon: undefined,
        }),
      (err: unknown) =>
        typeof err === 'object' &&
        err !== null &&
        (err as { errorCode?: string }).errorCode === 'INVALID_INPUT',
    );
  });

  it('rejects whitespace-only values', () => {
    assert.throws(
      () => sanitizeCategoryPatch({ nameEn: '   ' }),
      (err: unknown) =>
        typeof err === 'object' &&
        err !== null &&
        (err as { errorCode?: string }).errorCode === 'INVALID_INPUT',
    );
  });

  it('rejects names longer than 200 characters', () => {
    assert.throws(
      () => sanitizeCategoryPatch({ nameEs: 'a'.repeat(201) }),
      (err: unknown) =>
        typeof err === 'object' &&
        err !== null &&
        (err as { errorCode?: string }).errorCode === 'INVALID_INPUT',
    );
  });

  it('allows partial updates with undefined sibling fields', () => {
    const clean = sanitizeCategoryPatch({
      nameEn: '  Food Safety ',
      nameEs: undefined,
    });

    assert.deepEqual(clean, { nameEn: 'Food Safety' });
  });
});
