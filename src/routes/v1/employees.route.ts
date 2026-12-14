import express, { type Router } from 'express';
import * as employeesController from '../../controllers/v1/employees.controller.ts';
import { requireAuth } from '../../config/middleware.ts';
import { requireRoles } from '../../shared/middleware/requireRoles.middleware.ts';
import {
  requireSupervisorPortalUnlocked,
  requireSupervisorPortalUnlockedUnlessSelf,
} from '../../shared/middleware/requireSupervisorPortalUnlocked.middleware.ts';
import { validate } from '../../shared/middleware/validate.ts';
import { updateMyProfileSchema } from '../../shared/validations/employees.schema.ts';

const employeesRoute: Router = express.Router();
employeesRoute.use(requireAuth);

// ---- Specific lookup routes (must precede /:id) ---------------------------
employeesRoute.get(
  '/supervisors',
  requireRoles(['super_admin', 'manager']),
  employeesController.getSupervisors,
);

employeesRoute.get(
  '/managers',
  requireRoles(['super_admin', 'manager']),
  employeesController.getManagers,
);

employeesRoute.get(
  '/subordinates',
  requireRoles(['super_admin', 'manager', 'supervisor']),
  requireSupervisorPortalUnlocked,
  employeesController.getSubordinates,
);

employeesRoute.get(
  '/roles',
  requireRoles(['super_admin', 'manager']),
  employeesController.getOperationalRoles,
);

// ---- Employee Self-Profile (accessible by any authenticated employee) ------
employeesRoute.get(
  '/me/profile',
  requireRoles(['super_admin', 'manager', 'supervisor', 'employee']),
  employeesController.getMyProfile,
);

employeesRoute.patch(
  '/me/profile',
  requireRoles(['super_admin', 'manager', 'supervisor', 'employee']),
  validate(updateMyProfileSchema),
  employeesController.updateMyProfile,
);

// ---- Employees CRUD --------------------------------------------------------
employeesRoute.get(
  '/',
  requireRoles(['super_admin', 'manager', 'supervisor']),
  requireSupervisorPortalUnlocked,
  employeesController.listEmployees,
);

employeesRoute.get(
  '/:id',
  requireRoles(['super_admin', 'manager', 'supervisor', 'employee']),
  requireSupervisorPortalUnlockedUnlessSelf,
  employeesController.getEmployee,
);

employeesRoute.get(
  '/:id/training',
  requireRoles(['super_admin', 'manager', 'supervisor']),
  requireSupervisorPortalUnlocked,
  employeesController.getEmployeeTraining,
);

employeesRoute.post(
  '/',
  requireRoles(['super_admin', 'manager']),
  employeesController.createEmployee,
);

employeesRoute.patch(
  '/:id',
  requireRoles(['super_admin', 'manager']),
  employeesController.updateEmployee,
);

employeesRoute.put(
  '/:id/subordinates',
  requireRoles(['super_admin', 'manager']),
  employeesController.updateSubordinates,
);

employeesRoute.post(
  '/:id/invites',
  requireRoles(['super_admin', 'manager']),
  employeesController.resendInvite,
);

employeesRoute.post(
  '/:id/deactivate',
  requireRoles(['super_admin', 'manager']),
  employeesController.deactivate,
);

export default employeesRoute;
