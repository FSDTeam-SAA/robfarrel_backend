import type { Request } from 'express';

export interface ClientInfo {
  userAgent: string;
  ip: string;
}

const clean = (value: unknown, max: number) =>
  (typeof value === 'string' ? value : '').replace(/[^\x20-\x7e]/g, '').trim().slice(0, max);

/**
 * Device shown in the "active sessions" list. The website signs in from its own server, so it
 * forwards the browser's values. They are labels only and must never be used for access checks.
 */
export function clientInfo(req: Request): ClientInfo {
  return {
    userAgent: clean(req.headers['x-client-user-agent'] ?? req.headers['user-agent'], 300),
    ip: clean(req.headers['x-client-ip'] ?? req.ip, 64),
  };
}
