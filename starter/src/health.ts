export interface Health {
  status: 'ok' | 'degraded';
  failing: string[];
}

/** Combine named checks into one answer. The service is ok only when every check passes. */
export function health(checks: Readonly<Record<string, boolean>>): Health {
  const failing = Object.entries(checks)
    .filter(([, passed]) => !passed)
    .map(([name]) => name);
  return { status: failing.length === 0 ? 'ok' : 'degraded', failing };
}
