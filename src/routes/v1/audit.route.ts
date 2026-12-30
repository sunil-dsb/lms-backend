import express, { type Router } from 'express';
import { listAuditLogs } from '../../controllers/v1/audit.controller.ts';
import { requireAuth } from '../../middleware/require-auth.ts';
import { requireRoles } from '../../middleware/requireRoles.middleware.ts';
import { createLimiter } from '../../middleware/rateLimit.middleware.ts';

const auditRoute: Router = express.Router();
// test commit
// Read-only, admin-only: the whole log across every entity.
auditRoute.get(
  '/',
  requireAuth,
  requireRoles(['super_admin']),
  createLimiter({
    limit: 60,
    message: 'Too many audit log requests, please try again later.',
  }),
  listAuditLogs,
);

export default auditRoute;
