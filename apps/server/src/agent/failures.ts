export type FailureCode =
  | "invalid_output"
  | "deadline_exceeded"
  | "provider_error"
  | "context_overflow"
  | "missing_credential"
  | "runtime_error";

/** 执行层失败（超时、provider 报错、缺凭据）。 */
export class StageError extends Error {
  override readonly name = "StageError";
  readonly code: FailureCode;

  constructor(code: FailureCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
  }
}
