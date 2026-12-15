// Public employee service API. Implementations are split by responsibility.
export {
  normalizeName,
  sendInviteMagicLink,
  getActiveInviteUrl,
} from './employee-invites.service.ts';
export {
  type CreateEmployeeInput,
  createEmployeeTransaction,
} from './employee-create.service.ts';
export {
  type CompleteProfileInput,
  type UpdateMyProfileInput,
  completeProfileTransaction,
  updateMyProfileTransaction,
} from './employee-profile.service.ts';
export {
  type AdminUpdateEmployeeInput,
  updateEmployeeTransaction,
} from './employee-update.service.ts';
export {
  getEmployeeSupervisors,
  getSupervisorManagers,
  getSupervisorSubordinates,
  getManagerSubordinates,
  setSupervisorSubordinates,
  setManagerSupervisors,
  validateHierarchyTargets,
} from './employee-relationships.service.ts';
export { listSupervisors, listManagers } from './employee-directory.service.ts';
