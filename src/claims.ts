import type { JWTPayload } from 'jose';
import { ForbiddenError } from './errors.js';

export function assertClaimMatches(
  identity: JWTPayload | undefined,
  claimName: string,
  suppliedValue: unknown
): void {
  // undefined is a no-op, but an explicit null is still checked -- otherwise a caller could bypass
  // an ownership check by nulling out the field instead of omitting it.
  if (suppliedValue === undefined) return;
  if (suppliedValue !== identity?.[claimName]) {
    throw new ForbiddenError(`${claimName} does not match the authenticated caller's registered claim`);
  }
}
