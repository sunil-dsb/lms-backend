import type { Response, NextFunction } from 'express';
import type { AuthedRequest } from '../../config/middleware.ts';

/**
 * Supervisors must finish their own assigned training before they can manage
 * their team, see team progress, or assign completed courses to employees.
 * Managers and super admins are never gated.
 */
export function requireSupervisorPortalUnlocked(
  req: AuthedRequest,
  res: Response,
  next: NextFunction,
): void {
  if (
    req.employee?.role === 'supervisor' &&
    !req.employee.supervisorPortalUnlocked
  ) {
    res.status(403).json({
      error: {
        code: 'SUPERVISOR_PORTAL_LOCKED',
        message:
          'Complete all of your assigned training to unlock this feature.',
      },
    });
    return;
  }

  next();
}

/**
 * Same gate, but a supervisor may still read their own employee record.
 * Team member detail pages pass `:id`, so compare it to the session employee.
 */
export function requireSupervisorPortalUnlockedUnlessSelf(
  req: AuthedRequest,
  res: Response,
  next: NextFunction,
): void {
  if (
    req.employee?.role === 'supervisor' &&
    !req.employee.supervisorPortalUnlocked &&
    req.params.id !== req.employee.id
  ) {
    res.status(403).json({
      error: {
        code: 'SUPERVISOR_PORTAL_LOCKED',
        message:
          'Complete all of your assigned training to unlock this feature.',
      },
    });
    return;
  }

  next();
}
