export const fmtTime = (s: string | null) => (s ? s.replace('T', ' ').replace('Z', ' UTC') : '—');
