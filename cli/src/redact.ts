import { createHash } from 'node:crypto';

/** sha256 hex of a project path; stable, so redacted projects still group. */
export function redactPath(p: string): string {
  return createHash('sha256').update(p).digest('hex');
}
