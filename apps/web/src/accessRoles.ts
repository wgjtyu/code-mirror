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

// 会话删除允许 owner 与 operator；viewer 只能查看。
export function canDeleteSession(role: AccessRole) {
  return role === "owner" || role === "operator";
}

// 项目删除会级联删除全部会话，只有 owner 可以执行。
export function canDeleteProject(role: AccessRole) {
  return role === "owner";
}

export function isViewOnly(role: AccessRole) {
  return !canOperate(role);
}
