import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export class FacebookBudgetError extends Error {
  constructor(readonly reason: 'daily' | 'storage', readonly retryAt?: number) {
    super('Facebook budget: ' + reason);
  }
}

// Vietnam is UTC+7, with no daylight saving time.
function vietnamDay(now: number) {
  const date = new Date(now + 7 * 3600000).toISOString().slice(0, 10);
  return { date, resetAt: Date.parse(date + 'T00:00:00+07:00') + 86400000 };
}

export function facebookTarget(raw: string) {
  const value = raw.trim().toLowerCase();
  try {
    const url = new URL(value.includes('://') ? value : 'https://' + value);
    if (/(^|\.)(facebook|fb)\.com$/.test(url.hostname)) {
      const [, first, second] = url.pathname.split('/');
      if (first === 'groups') return 'groups/' + second;
      if (first === 'profile.php') return url.searchParams.get('id') || value;
      return first;
    }
  } catch { /* slug or numeric ID */ }
  return value.replace(/^\/+|\/+$/g, '');
}

function targetId(url: string, workspace?: string | null) {
  return createHash('sha256').update(JSON.stringify([workspace || null, facebookTarget(url)])).digest('hex');
}

function config() {
  const raw = process.env.FACEBOOK_RAPIDAPI_DAILY_LIMIT?.trim() || '18';
  const limit = /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : 0;
  const root = process.env.FACEBOOK_RAPIDAPI_STATE_DIR || join(homedir(), '.topify', 'facebook-quota');
  const { date, resetAt } = vietnamDay(Date.now());
  return { limit, resetAt, dir: join(root, 'usage', date) };
}

// One exclusive file creation per HTTP attempt. Web and worker can never reserve the same slot.
export function reserveFacebookCall(url: string, workspace?: string | null) {
  const { limit, resetAt, dir } = config();
  if (limit === 0) throw new FacebookBudgetError('daily', resetAt);
  const id = targetId(url, workspace);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (let i = 1; i <= limit; i++) {
      try {
        writeFileSync(join(dir, String(i)), id, { flag: 'wx', mode: 0o600 });
        return;
      } catch (err: any) {
        if (err.code !== 'EEXIST') throw err;
      }
    }
  } catch {
    throw new FacebookBudgetError('storage');
  }
  throw new FacebookBudgetError('daily', resetAt);
}

export function facebookUsage() {
  const { limit, resetAt, dir } = config();
  const counts = new Map<string, number>();
  let used = 0;
  try {
    for (const file of readdirSync(dir)) {
      if (!/^\d+$/.test(file)) continue;
      used++;
      const id = readFileSync(join(dir, file), 'utf8');
      counts.set(id, (counts.get(id) || 0) + 1);
    }
  } catch (err: any) {
    if (err.code !== 'ENOENT') return null;
  }
  return {
    total: { used, limit, resetAt },
    forTarget: (url: string, workspace?: string | null) => counts.get(targetId(url, workspace)) || 0,
  };
}
