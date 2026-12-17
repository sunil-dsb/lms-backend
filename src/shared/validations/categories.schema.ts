import { z } from 'zod';

export const categoryCreateSchema = z.object({
  nameEn: z.string().min(1).max(200),
  nameEs: z.string().min(1).max(200),
  categoryIcon: z.string().min(1).max(100),
});

export const categoryPatchSchema = z.object({
  nameEn: z.string().min(1).max(200).optional(),
  nameEs: z.string().min(1).max(200).optional(),
  categoryIcon: z.string().min(1).max(100).optional(),
});
