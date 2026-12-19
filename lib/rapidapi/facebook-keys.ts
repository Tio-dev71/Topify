import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isAxiosError, type AxiosInstance } from 'axios';

import { api4Request, api4Result } from './facebook-api4';

const hour = 3600_000;
export type Endpoint = '/page/details' | '/group/details' | '/page/posts' | '/group/posts';
type Headers = Record<string, unknown>;

export class FacebookApiError extends Error {
  constructor(readonly status: number, readonly retryAt?: number) {
    super(`Facebook Scraper HTTP ${status}`);
  }
}

function resetAt(headers: Headers, quota: boolean, now: number) {
  const reset = Number(headers[quota ? 'x-ratelimit-requests-reset' : 'x-ratelimit-reset']);
  const retry = String(headers['retry-after'] ?? '');
  const retryAt = /^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry);
  const until = Number.isFinite(reset) && reset > 0
    ? (reset > 1e9 ? reset : now / 1000 + reset) * 1000 : 0;
  return Math.max(until, retryAt || 0) > now
    ? Math.max(until, retryAt || 0) : now + (quota ? hour : 60_000);
}

// Only hashes and cooldown deadlines are shared by the web server and PM2 worker.
export function facebookKeyPool(raw: string, stateDir?: string, provider: 'api3' | 'api4' = 'api3') {
  const backup = provider === 'api4';
  const host = backup ? 'facebook-scraper-api4.p.rapidapi.com' : 'facebook-scraper3.p.rapidapi.com';
  const stateFile = (id: string) => join(stateDir!, backup ? 'api4-' + id : id);
  const keys = [...new Set(raw.split(/[,;\s]+/).filter(Boolean))];
  const ids = keys.map(key => createHash('sha256').update(key).digest('hex'));
  const deadlines = new Map<string, number>();
  let current = 0;
  function getUntil(id: string) {
    const local = deadlines.get(id) || 0;
    if (!stateDir || local > Date.now()) return local;
    try {
      return Number(readFileSync(stateFile(id), 'utf8')) || 0;
    } catch { return 0; }
  }
  function pause(id: string, until: number) {
    const deadline = Math.max(until, getUntil(id));
    deadlines.set(id, deadline);
    if (!stateDir) return;
    const file = stateFile(id);
    const tmp = file + '.' + process.pid;
    try {
      writeFileSync(tmp, String(deadline), { mode: 0o600 });
      renameSync(tmp, file);
    } catch {
      console.warn('[Facebook Scraper] Cannot persist cooldown, using process memory');
    }
  }

  return async function request(client: AxiosInstance, path: Endpoint, params: Record<string, string>, beforeSend?: () => void) {
    if (!keys.length) throw new FacebookApiError(503);
    const conflict = backup ? getUntil('conflict') : 0;
    if (conflict > Date.now()) throw new FacebookApiError(209, conflict);
    const request = backup ? api4Request(path, params) : { path, params };
    const start = current;
    let next = Infinity;

    for (let offset = 0; offset < keys.length; offset++) {
      const index = (start + offset) % keys.length;
      const id = ids[index];
      if (getUntil('auth-' + id) > Date.now()) continue;
      const until = getUntil(id);
      if (until > Date.now()) {
        next = Math.min(next, until);
        continue;
      }
      const throttle = getUntil('throttle');
      if (throttle > Date.now()) throw new FacebookApiError(429, throttle);
      beforeSend?.();
      try {
        const res = await client.get('https://' + host + request.path, {
          headers: { 'X-RapidAPI-Host': host, 'X-RapidAPI-Key': keys[index] },
          params: request.params, maxRedirects: 0, timeout: 20000,
        });
        if (String(res.headers?.['x-ratelimit-requests-remaining']) === '0') {
          pause(id, resetAt(res.headers, true, Date.now()));
          current = (index + 1) % keys.length;
        } else {
          current = index;
        }
        // RapidAPI can return a billable access conflict as a successful HTTP 2xx.
        // Stop the entire provider, including other subscriptions and the worker.
        if (backup && (res.status === 209 || /access conflict/i.test(String(res.data?.message || '')))) {
          const retryAt = Math.max(Date.now() + hour, resetAt(res.headers || {}, false, Date.now()));
          pause('conflict', retryAt);
          throw new FacebookApiError(209, retryAt);
        }
        if (!backup) return res.data;
        const result = api4Result(path, res.data);
        if (!result || res.data?.success === false) throw new FacebookApiError(502);
        return result;
      } catch (err) {
        if (err instanceof FacebookApiError) throw err;
        // Raw Axios errors include the request credentials. Keep them inside this boundary.
        const response = isAxiosError(err) ? err.response : undefined;
        const status = response?.status || 502;
        const headers = response?.headers || {};
        const message = String(response?.data?.message || '');
        if (status === 429) {
          const quota = String(headers['x-ratelimit-requests-remaining']) === '0'
            || /(?:monthly|daily) quota|quota (?:exceeded|exhausted)/i.test(message);
          const deadline = resetAt(headers, quota, Date.now());
          if (!quota) {
            pause('throttle', deadline);
            throw new FacebookApiError(429, deadline);
          }
          pause(id, deadline);
          next = Math.min(next, deadline);
        } else if (status === 401 || (status === 403 && /not subscribed|invalid api key/i.test(message))) {
          pause('auth-' + id, Date.now() + hour);
        } else {
          throw new FacebookApiError(status);
        }
        current = (index + 1) % keys.length;
      }
    }
    if (!Number.isFinite(next)) throw new FacebookApiError(403);
    throw new FacebookApiError(429, next);
  };
}
