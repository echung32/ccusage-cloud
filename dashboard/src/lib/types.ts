export interface Me {
  id: string;
  email: string | null;
  devices: DeviceInfo[];
}
export interface DeviceInfo {
  id: string;
  label: string;
  createdAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
}
/** One `/api/sessions` row (worker `SessionRow`). */
export interface SessionItem {
  source: string;
  sessionId: string;
  deviceId: string;
  /** A ccusage-era session rather than one built from hourly usage. */
  legacy: boolean;
  tokens: number;
  costUsd: number;
  firstActivity: string | null;
  lastActivity: string | null;
  modelsUsed: string[];
  projectPath: string;
}
export interface SessionsPage {
  sessions: SessionItem[];
  nextCursor: string | null;
}
export interface Filters {
  from?: string;
  to?: string;
  source?: string;
  device?: string;
}
export interface EnrollCode {
  code: string;
  expiresAt: number;
}
