// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AxiosInstance } from 'axios';
import { facebookKeyPool } from '@/lib/rapidapi/facebook-keys';

const endpoint = '/group/posts';
const params = { group_id: '123', cursor: 'same' };
const ok = { data: { posts: [1] }, headers: {} };
const failure = (status: number, headers = {}, message = '') => ({
  isAxiosError: true, response: { status, headers, data: { message } },
  config: { headers: { 'X-RapidAPI-Key': 'sensitive' } },
});
const quota = failure(429, { 'x-ratelimit-requests-remaining': '0', 'x-ratelimit-requests-reset': '600' });

function setup(keys = 'alpha,bravo,charlie', dir?: string) {
  const get = vi.fn().mockResolvedValue(ok);
  const request = facebookKeyPool(keys, dir);
  return {
    get, run: () => request({ get } as unknown as AxiosInstance, endpoint, params),
    used: () => get.mock.calls.map(c => c[1].headers['X-RapidAPI-Key']),
  };
}

afterEach(() => vi.useRealTimers());

describe('Facebook Scraper subscription selection', () => {
  it('keeps using the active key until its quota is exhausted and replays the same cursor once', async () => {
    const { get, run, used } = setup('alpha, alpha; bravo\ncharlie');
    await run();
    get.mockRejectedValueOnce(quota);
    expect(await run()).toEqual(ok.data);
    await run();
    expect(used()).toEqual(['alpha', 'alpha', 'bravo', 'bravo']);
    expect(get.mock.calls.every(([url, config]) => url.endsWith(endpoint) && config.params === params)).toBe(true);
  });

  it('returns the last successful response without replay and wraps after reset', async () => {
    vi.useFakeTimers();
    const { run, get, used } = setup('alpha,bravo');
    get.mockResolvedValueOnce({ ...ok, headers: quota.response.headers });
    expect(await run()).toEqual(ok.data);
    vi.advanceTimersByTime(601000);
    get.mockRejectedValueOnce(failure(429, {}, 'You have exceeded the MONTHLY quota'));
    await run();
    expect(used()).toEqual(['alpha', 'bravo', 'alpha']);
  });

  it('stops after one pass, suppresses repeated requests and recovers on reset', async () => {
    vi.useFakeTimers();
    const { run, get, used } = setup();
    get.mockRejectedValue(quota);
    await expect(run()).rejects.toMatchObject({ status: 429 });
    await expect(run()).rejects.toMatchObject({ status: 429 });
    expect(used()).toEqual(['alpha', 'bravo', 'charlie']);
    vi.advanceTimersByTime(600001);
    get.mockResolvedValue(ok);
    await run();
    expect(used().at(-1)).toBe('alpha');
  });

  it('respects temporary throttling without consuming another subscription', async () => {
    vi.useFakeTimers();
    const { run, get, used } = setup();
    get.mockRejectedValueOnce(failure(429, { 'retry-after': '30' }));
    await expect(run()).rejects.toMatchObject({ status: 429 });
    await expect(run()).rejects.toMatchObject({ status: 429 });
    expect(used()).toEqual(['alpha']);
    vi.advanceTimersByTime(30001);
    await run();
    expect(used()).toEqual(['alpha', 'alpha']);
  });

  it('skips revoked or unsubscribed keys, preserving auth status when none work', async () => {
    const { run, get, used } = setup('alpha,bravo');
    get.mockRejectedValueOnce(failure(401)).mockRejectedValueOnce(failure(403, {}, 'not subscribed'));
    await expect(run()).rejects.toMatchObject({ status: 403 });
    await expect(run()).rejects.toMatchObject({ status: 403 });
    expect(used()).toEqual(['alpha', 'bravo']);
  });

  it.each([400, 403, 404, 500])('does not retry HTTP %i across keys or expose headers', async status => {
    const { run, get } = setup();
    get.mockRejectedValue(failure(status));
    const error = await run().catch(e => e);
    expect(error.status).toBe(status);
    expect(JSON.stringify(error)).not.toContain('sensitive');
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('shares cooldowns across separate workers and never persists raw keys', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'topify-keys-'));
    try {
      const first = setup('alpha,bravo', dir);
      first.get.mockRejectedValueOnce(quota);
      await first.run();
      const second = setup('alpha,bravo', dir);
      await second.run();
      expect(second.used()).toEqual(['bravo']);
      const files = readdirSync(dir);
      expect(files).toHaveLength(1);
      expect(files[0]).not.toContain('alpha');
      expect(readFileSync(join(dir, files[0]), 'utf8')).toMatch(/^\d+$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requires credentials before contacting the provider', async () => {
    const { run, get } = setup(' , ');
    await expect(run()).rejects.toMatchObject({ status: 503 });
    expect(get).not.toHaveBeenCalled();
  });
});
