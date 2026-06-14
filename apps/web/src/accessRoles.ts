import { ResourceAccessRole } from "./api";

export type AccessRole = ResourceAccessRole | undefined;

export function effectiveAccessRole(sessionRole: AccessRole, projectRole: AccessRole, deviceRole: AccessRole): AccessRole {
  return sessionRole || projectRole || deviceRole;
}

export function canOperate(role: AccessRole) {
  return role !== "viewer";
}

export function canShare(role: AccessRole) {
  return role === "owner";
}

export function isViewOnly(role: AccessRole) {
  return !canOperate(role);
}
