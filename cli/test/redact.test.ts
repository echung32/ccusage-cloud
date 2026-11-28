import { describe, expect, it } from 'vitest';
import { redactPath } from '../src/redact';

describe('redactPath', () => {
  it('is a stable sha256 hex with no plaintext', () => {
    expect(redactPath('-work-secret')).toBe(redactPath('-work-secret'));
    expect(redactPath('-work-secret')).toMatch(/^[0-9a-f]{64}$/);
    expect(redactPath('-work-secret')).not.toBe(redactPath('-work-other'));
  });
});
