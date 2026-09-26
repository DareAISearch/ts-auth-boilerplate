import { describe, expect, it } from 'vitest';
import { assertClaimMatches } from '../src/claims.js';
import { ForbiddenError } from '../src/errors.js';

describe('assertClaimMatches', () => {
  it('is a no-op when suppliedValue is undefined (caller did not send the field at all)', () => {
    expect(() =>
      assertClaimMatches({ webhook_url: 'https://caller.example.com/hook' }, 'webhook_url', undefined)
    ).not.toThrow();
  });

  it('is a no-op even when identity itself is undefined, as long as suppliedValue is undefined', () => {
    expect(() => assertClaimMatches(undefined, 'webhook_url', undefined)).not.toThrow();
  });

  it('passes when suppliedValue matches the registered claim', () => {
    expect(() =>
      assertClaimMatches(
        { webhook_url: 'https://caller.example.com/hook' },
        'webhook_url',
        'https://caller.example.com/hook'
      )
    ).not.toThrow();
  });

  it('throws ForbiddenError when suppliedValue does not match the registered claim', () => {
    expect(() =>
      assertClaimMatches(
        { webhook_url: 'https://caller.example.com/hook' },
        'webhook_url',
        'https://someone-else.example.com/hook'
      )
    ).toThrow(ForbiddenError);
  });

  it('treats an explicit null as a real asserted value, not a no-op -- rejects it against a non-null registered claim', () => {
    expect(() =>
      assertClaimMatches({ webhook_url: 'https://caller.example.com/hook' }, 'webhook_url', null)
    ).toThrow(ForbiddenError);
  });

  it('an explicit null matches when the registered claim is itself null', () => {
    expect(() => assertClaimMatches({ webhook_url: null }, 'webhook_url', null)).not.toThrow();
  });
});
