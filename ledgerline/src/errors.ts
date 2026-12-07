export type ErrorCode =
  | 'validation_error'
  | 'idempotency_key_required'
  | 'idempotency_key_reuse'
  | 'idempotency_in_progress'
  | 'account_not_found'
  | 'transfer_not_found'
  | 'account_exists'
  | 'insufficient_funds'
  | 'currency_mismatch'
  | 'invalid_transfer'
  | 'serialization_conflict'
  | 'internal_error';

export class ApiError extends Error {
  readonly statusCode: number;
  readonly code: ErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    statusCode: number,
    code: ErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }

  toJSON(): { error: { type: string; code: string; message: string; details?: Record<string, unknown> } } {
    const type = this.statusCode >= 500 ? 'api_error' : this.statusCode === 409 ? 'idempotency_error' : 'invalid_request_error';
    return {
      error: {
        type,
        code: this.code,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

export function isPgSerializationFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { code?: unknown }).code;
  // 40001 serialization_failure, 40P01 deadlock_detected
  return code === '40001' || code === '40P01';
}

export function isPgUniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return (error as { code?: unknown }).code === '23505';
}
