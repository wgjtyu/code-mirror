import { RequestError } from "./api";

export function isDefinitivePiApprovalError(error: unknown): boolean {
  return error instanceof RequestError
    && (error.status === 403
      || error.status === 404
      || (error.status === 501 && error.code === "approval_operation_unsupported"));
}
