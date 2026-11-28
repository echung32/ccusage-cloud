import { createHash } from 'node:crypto';
import type { TaggedSession } from './types';

/** sha256 hex of a project path; stable, so redacted projects still group. */
export function redactPath(p: string): string {
  return createHash('sha256').update(p).digest('hex');
}

export function redactProjects(sessions: TaggedSession[]): TaggedSession[] {
  return sessions.map((s) => {
    if (s.projectPath == null) return { ...s };
    return { ...s, projectPath: redactPath(s.projectPath) };
  });
}
