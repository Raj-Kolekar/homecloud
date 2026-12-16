import { isLoopbackUrl } from '@homecloud/shared';
import { getSetting, type Db } from './db.ts';

/** The Console's address for pushes, emails and share links. Null when it isn't set, or when it only works on the
 *  laptop: Settings used to accept http://127.0.0.1:3000, and a push then opened the phone's own 127.0.0.1 (2026-12-17). */
export function savedConsoleUrl(db: Db): string | null {
  const url = getSetting<string | null>(db, 'consoleUrl', null);
  return url && !isLoopbackUrl(url) ? url : null;
}
