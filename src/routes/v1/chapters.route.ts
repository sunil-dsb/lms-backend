import express, { type Router } from 'express';
import {
  listChapters,
  getChapter,
  deleteChapter,
  reorderChapters,
} from '../../controllers/v1/chapters.controller.ts';
import { requireAuth } from '../../middleware/require-auth.ts';
import { requireRoles } from '../../middleware/requireRoles.middleware.ts';

const chaptersRoute: Router = express.Router({ mergeParams: true });

// Read routes
chaptersRoute.get('/', requireAuth, listChapters);
chaptersRoute.get('/:id', requireAuth, getChapter);

// Course authoring mutation routes (matches `canManageCourses`: super_admin + manager).
// The course editor calls these endpoints to reorder and remove chapters.
chaptersRoute.patch(
  '/reorder',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  reorderChapters,
);

chaptersRoute.delete(
  '/:id',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  deleteChapter,
);

export default chaptersRoute;
