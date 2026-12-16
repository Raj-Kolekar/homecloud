// Signed-in devices (Settings). A device is one browser, recognised by a long-lived random cookie; a session is one
// sign-in on it. The two stay separate on purpose: the device cookie only says "same browser as last time" and can't
// sign anyone in, while the session token is new at every sign-in and ends by itself (30 min idle, 12 h at most).
import { randomBytes } from 'node:crypto';
import { DEVICE_KEEP_DAYS, type AccountDevice } from '@homecloud/shared';
import type { Db } from '../db.ts';
import { newToken, sha256 } from './crypto.ts';

export const DEVICE_COOKIE = 'hc_device';
export const DEVICE_COOKIE_MAX_AGE = 365 * 86_400; // renewed at every sign-in

/** "Chrome on Windows", from the User-Agent. Browsers hide the exact model, so people can give a device a name. */
export function describeBrowser(ua: string): string {
  const browser = /\bEdg(e|A|iOS)?\//.test(ua) ? 'Edge'
    : /\bOPR\//.test(ua) ? 'Opera'
    : /\bSamsungBrowser\//.test(ua) ? 'Samsung Internet'
    : /\b(Firefox|FxiOS)\//.test(ua) ? 'Firefox'
    : /\b(Chrome|CriOS)\//.test(ua) ? 'Chrome'
    : /\bSafari\//.test(ua) ? 'Safari' : null;
  const os = /\biPhone\b/.test(ua) ? 'iPhone'
    : /\biPad\b/.test(ua) ? 'iPad'
    : /\bAndroid\b/.test(ua) ? (/\bMobile\b/.test(ua) ? 'Android phone' : 'Android tablet')
    : /\bWindows\b/.test(ua) ? 'Windows'
    : /\bMacintosh\b/.test(ua) ? 'Mac'
    : /\bCrOS\b/.test(ua) ? 'ChromeOS'
    : /\bLinux\b/.test(ua) ? 'Linux' : null;
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? (os ? `Browser on ${os}` : 'Unknown browser');
}

interface Live { seen: number; created: number }
interface Row { id: string; label: string; name: string | null; created_at: number; last_seen: number; session: string | null; signed_in_at: number | null }

export class Devices {
  private db: Db;
  private liveSince: () => Live;
  constructor(db: Db, liveSince: () => Live) { this.db = db; this.liveSince = liveSince; }

  /**
   * Ties a finished sign-in (password + code) to its browser and ends that browser's older sessions. Returns the
   * cookie value to set. A cookie HomeCloud doesn't know gets a new value, so nobody can choose one for someone else.
   */
  signedIn(userId: number, sessionHash: string, cookie: string | null, ua: string): string {
    const now = Date.now();
    const known = cookie !== null && !!this.db.prepare('SELECT 1 FROM devices WHERE key_hash = ?').get(sha256(cookie));
    const key = known ? cookie! : newToken();
    this.db.exec('BEGIN');
    try {
      // Same browser, other user: each user has their own row, and only sees their own.
      this.db.prepare(`INSERT INTO devices (id, user_id, key_hash, label, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, key_hash) DO UPDATE SET label = excluded.label, last_seen = excluded.last_seen`)
        .run(randomBytes(6).toString('hex'), userId, sha256(key), describeBrowser(ua), now, now);
      const { id } = this.db.prepare('SELECT id FROM devices WHERE user_id = ? AND key_hash = ?').get(userId, sha256(key)) as { id: string };
      this.db.prepare('DELETE FROM sessions WHERE id_hash != ? AND id_hash IN (SELECT session_hash FROM session_devices WHERE device_id = ?)').run(sessionHash, id);
      this.db.prepare('INSERT OR REPLACE INTO session_devices (session_hash, device_id) VALUES (?, ?)').run(sessionHash, id);
      this.db.prepare('DELETE FROM devices WHERE last_seen < ?').run(now - DEVICE_KEEP_DAYS * 86_400_000);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return key;
  }

  seen(sessionHash: string, at: number): void {
    this.db.prepare('UPDATE devices SET last_seen = ? WHERE id = (SELECT device_id FROM session_devices WHERE session_hash = ?)').run(at, sessionHash);
  }

  /** One row per browser: this one first, then signed-in ones, then the most recently used. */
  list(userId: number, currentSession: string): AccountDevice[] {
    const t = this.liveSince();
    const rows = this.db.prepare(`SELECT d.id, d.label, d.name, d.created_at, d.last_seen, s.id_hash AS session, s.created_at AS signed_in_at
      FROM devices d LEFT JOIN session_devices sd ON sd.device_id = d.id
      LEFT JOIN sessions s ON s.id_hash = sd.session_hash AND s.totp_ok = 1 AND s.last_seen >= ? AND s.created_at >= ?
      WHERE d.user_id = ?`).all(t.seen, t.created, userId) as unknown as Row[];
    // A device has one session at most, except in the moment a new one replaces it: keep the live row.
    const byId = new Map<string, AccountDevice>();
    for (const r of rows) {
      if (byId.get(r.id)?.signedIn) continue;
      byId.set(r.id, { id: r.id, label: r.label, name: r.name, current: r.session === currentSession, signedIn: r.session !== null, signedInAt: r.signed_in_at, firstSeen: r.created_at, lastSeen: r.last_seen, known: true });
    }
    // Signed in before devices were recorded: shown until they sign in again (12 h at most).
    const old = this.db.prepare(`SELECT id_hash, created_at, last_seen FROM sessions WHERE user_id = ? AND totp_ok = 1 AND last_seen >= ? AND created_at >= ?
      AND id_hash NOT IN (SELECT session_hash FROM session_devices)`).all(userId, t.seen, t.created) as { id_hash: string; created_at: number; last_seen: number }[];
    const out = [...byId.values(), ...old.map((s): AccountDevice => ({
      id: s.id_hash.slice(0, 12), label: 'Unknown browser', name: null, current: s.id_hash === currentSession, signedIn: true,
      signedInAt: s.created_at, firstSeen: s.created_at, lastSeen: s.last_seen, known: false,
    }))];
    return out.sort((a, b) => Number(b.current) - Number(a.current) || Number(b.signedIn) - Number(a.signedIn) || b.lastSeen - a.lastSeen);
  }

  rename(id: string, name: string | null): void { this.db.prepare('UPDATE devices SET name = ? WHERE id = ?').run(name, id); }

  /** Ends every session of one row from list(). */
  signOut(userId: number, d: AccountDevice): void {
    if (d.known) this.db.prepare('DELETE FROM sessions WHERE user_id = ? AND id_hash IN (SELECT session_hash FROM session_devices WHERE device_id = ?)').run(userId, d.id);
    else this.db.prepare('DELETE FROM sessions WHERE user_id = ? AND substr(id_hash, 1, 12) = ?').run(userId, d.id);
  }

  forget(id: string): void { this.db.prepare('DELETE FROM devices WHERE id = ?').run(id); }
}
