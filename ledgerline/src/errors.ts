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
  | 'authorization_not_found'
  | 'authorization_expired'
  | 'authorization_not_capturable'
  | 'capture_exceeds_authorization'
  | 'invalid_authorization'
  | 'transfer_fully_refunded'
  | 'refund_exceeds_transfer'
  | 'refund_not_possible'
  | 'invalid_refund'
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
    // Only idempotency conflicts use the dedicated error type; other 409s
    // (a captured authorization, a fully refunded transfer) are request errors.
    const type =
      this.statusCode >= 500
        ? 'api_error'
        : this.code.startsWith('idempotency_')
          ? 'idempotency_error'
          : 'invalid_request_error';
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
