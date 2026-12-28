import express, { type Router } from 'express';
import {
  createProcedure,
  getAllProcedures,
  filterProcedures,
  getProcedure,
  getProcedureVersions,
  publishProcedure,
  updateProcedureStations,
  archiveProcedure,
  unarchiveProcedure,
  updateProcedure,
  updateProcedurePromo,
  deleteProcedure,
  getAssignedProcedures,
  importProcedure,
  markProcedureReviewed,
} from '../../controllers/v1/procedures.controller.ts';
import { requireAuth } from '../../middleware/require-auth.ts';
import { requireRoles } from '../../middleware/requireRoles.middleware.ts';
import { createLimiter } from '../../middleware/rateLimit.middleware.ts';
import { documentUpload } from '../../middleware/upload.middleware.ts';

const proceduresRoute: Router = express.Router();

// Filter route (must be before /:slug so 'filter' isn't treated as a slug)
proceduresRoute.get(
  '/filter',
  requireAuth,
  requireRoles(['super_admin', 'manager', 'supervisor']),
  filterProcedures,
);

// Public read route (any logged-in employee)
proceduresRoute.get('/assigned', requireAuth, getAssignedProcedures);

proceduresRoute.post('/:id/review', requireAuth, markProcedureReviewed);

// Procedure versions history route (must be before /:slug)
// Authoring/oversight roles only: version bodies include unpublished drafts.
proceduresRoute.get(
  '/:id/versions',
  requireAuth,
  requireRoles(['super_admin', 'manager', 'supervisor']),
  getProcedureVersions,
);

// Public read route (any logged-in employee)
proceduresRoute.get('/:slug', requireAuth, getProcedure);

// Admin / Manager procedure authoring routes
proceduresRoute.post(
  '/',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  createLimiter({
    limit: 20,
    message: 'Too many procedures created, please try again later.',
  }),
  createProcedure,
);

proceduresRoute.post(
  '/import',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  createLimiter({
    limit: 20,
    message: 'Too many procedure import requests, please try again later.',
  }),
  documentUpload.single('file'),
  importProcedure,
);

proceduresRoute.patch(
  '/:id',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  updateProcedure,
);

proceduresRoute.delete(
  '/:id',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  createLimiter({
    limit: 20,
    message: 'Too many procedure deletions, please try again later.',
  }),
  deleteProcedure,
);

proceduresRoute.get(
  '/',
  requireAuth,
  requireRoles(['super_admin', 'manager', 'supervisor']),
  getAllProcedures,
);

proceduresRoute.patch(
  '/:id/station',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  updateProcedureStations,
);

proceduresRoute.patch(
  '/:id/promo',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  updateProcedurePromo,
);

// Archive / unarchive / publish (super_admin & manager)
proceduresRoute.post(
  '/:id/publish',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  publishProcedure,
);

proceduresRoute.post(
  '/:id/archive',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  archiveProcedure,
);

proceduresRoute.post(
  '/:id/unarchive',
  requireAuth,
  requireRoles(['super_admin', 'manager']),
  unarchiveProcedure,
);

export default proceduresRoute;
