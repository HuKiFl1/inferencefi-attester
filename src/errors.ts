/**
 * Error codes. Codes that FlopReceiptRoot v0.3.2 can raise use its custom
 * error names, so a failure reads the same here and on-chain. The rest are
 * the attester node's own.
 */
export const ErrorCode = {
  INVALID_INPUT: "INVALID_INPUT",
  // FlopReceiptRoot.submit / freeze (upstream names)
  IsFrozen: "IsFrozen",
  WrongGenesis: "WrongGenesis",
  WrongEpoch: "WrongEpoch",
  WrongFromBlock: "WrongFromBlock",
  BadRange: "BadRange",
  EmptyRoot: "EmptyRoot",
  BelowThreshold: "BelowThreshold",
  NotEquivocation: "NotEquivocation",
  BadHookData: "BadHookData",
  // Attester node
  CONFIG: "CONFIG",
  SOURCE: "SOURCE",
  DEDUPE_CONFLICT: "DEDUPE_CONFLICT",
  BAD_SIGNATURE: "BAD_SIGNATURE",
  NOT_ATTESTER: "NOT_ATTESTER",
  KEYSTORE: "KEYSTORE",
  NOT_FOUND: "NOT_FOUND",
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export class ReceiptRootError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "ReceiptRootError";
    this.code = code;
  }
}

export function isReceiptRootError(error: unknown, code?: ErrorCode): error is ReceiptRootError {
  return error instanceof ReceiptRootError && (code === undefined || error.code === code);
}

export function fail(code: ErrorCode, message: string): never {
  throw new ReceiptRootError(code, message);
}
