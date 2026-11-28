import { basename } from 'node:path';
import type { Source } from './types.js';

/** Claude-style project encoding: every non-alphanumeric becomes '-', so both tools group together. */
export function encodeProjectPath(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

/** The session ids ccusage would have uploaded for this file, so the server can supersede them. */
export function legacyIdsFor(source: Source, sessionId: string, filePath: string): string[] {
  // An empty Claude session id would match nothing ccusage uploaded, so it gets no legacy id.
  if (source === 'claude') return sessionId ? [sessionId] : [];
  if (source === 'pi' || source === 'opencode') return sessionId ? [sessionId] : [];
  const stem = basename(filePath).replace(/\.jsonl(\.zst)?$/, '');
  const date = /^rollout-(\d{4})-(\d{2})-(\d{2})/.exec(stem);
  // A date path, not a filesystem path: ccusage ids always use '/'.
  return date ? [stem, `${date[1]}/${date[2]}/${date[3]}/${stem}`] : [stem];
}
