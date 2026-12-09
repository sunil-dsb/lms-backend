import express, { type Router } from 'express';
import { requireAuth } from '../../config/middleware.ts';
import { requireRoles } from '../../shared/middleware/requireRoles.middleware.ts';
import * as notificationsController from '../../controllers/v1/notifications.controller.ts';

const router: Router = express.Router();

router.use(requireAuth);

router.get('/', notificationsController.listNotifications);
router.patch('/read-all', notificationsController.markAllAsRead);
router.patch('/:id/read', notificationsController.markAsRead);
router.get('/preferences', notificationsController.getPreferences);
router.put('/preferences', notificationsController.updatePreferences);
router.post(
  '/broadcast',
  requireRoles(['super_admin']),
  notificationsController.broadcastPromo,
);

export default router;
