// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { facebookUsage, reserveFacebookCall } from '@/lib/rapidapi/facebook-budget';

let dir: string;
const group = 'https://www.facebook.com/groups/123/';
const page = 'https://www.facebook.com/Example/';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'topify-usage-'));
  vi.stubEnv('FACEBOOK_RAPIDAPI_STATE_DIR', dir);
  vi.stubEnv('FACEBOOK_RAPIDAPI_DAILY_LIMIT', '2');
  vi.stubEnv('FACEBOOK_API4_USE_FACEBOOK_KEYS', 'false');
  vi.stubEnv('FACEBOOK_RAPIDAPI_KEYS', 'mock1,mock2');
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-19T16:59:59Z'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('Facebook fallback budget', () => {
  it('shares the cap across independent module instances and resets at Vietnam midnight', async () => {
    const worker = await import('@/lib/rapidapi/facebook-budget');
    worker.reserveFacebookCall(page, 'a');
    reserveFacebookCall(group, 'b');
    expect(() => worker.reserveFacebookCall(page)).toThrow('daily');
    const usage = facebookUsage()!;
    expect(usage.total).toEqual({ used: 2, limit: 2, resetAt: Date.parse('2026-12-19T17:00:00Z') });
    expect(usage.forTarget('https://m.facebook.com/example?ref=abc', 'a')).toBe(1);
    expect(usage.forTarget(page, 'b')).toBe(0);
    expect(usage.forTarget(group, 'b')).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(worker.facebookUsage()?.total.used).toBe(0);
    reserveFacebookCall(page);
    expect(worker.facebookUsage()?.total.used).toBe(1);
  });

  it('fails closed on invalid configuration and storage failure', () => {
    for (const value of ['-1', '0', 'NaN']) {
      vi.stubEnv('FACEBOOK_RAPIDAPI_DAILY_LIMIT', value);
      expect(() => reserveFacebookCall(group)).toThrow('daily');
    }
    vi.stubEnv('FACEBOOK_RAPIDAPI_DAILY_LIMIT', '18');
    writeFileSync(join(dir, 'usage'), 'not a directory');
    expect(() => reserveFacebookCall(group)).toThrow('storage');
    expect(facebookUsage()).toBeNull();
  });

  it('coalesces simultaneous reads, stops at minPosts and reuses metadata for 24h', async () => {
    const { getFacebookDeepPosts: scan, rapidApiClient } = await import('@/lib/rapidapi/client');
    const get = vi.spyOn(rapidApiClient, 'get')
      .mockResolvedValueOnce({ data: { results: { page_id: '12' } } })
      .mockResolvedValue({ data: { results: [{ id: '99' }], cursor: 'next' } });
    const read = () => scan(page, { minPosts: 1, workspaceId: 'a' });
    const reads = await Promise.all([read(), read(), read()]);
    expect(reads.every(r => r.posts.length === 1)).toBe(true);
    expect(get).toHaveBeenCalledTimes(2);
    expect(facebookUsage()!.forTarget(page, 'a')).toBe(2);
    vi.advanceTimersByTime(5 * 60000);
    await read();
    expect(get).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(6 * 60000);
    await read();
    expect(get).toHaveBeenCalledTimes(3);
    expect(get.mock.calls[2][0]).toContain('/page/posts');
    expect(facebookUsage()!.total.used).toBe(1);
  });

  it('charges only outgoing attempts, including a quota response and its retry', async () => {
    const { getFacebookDeepPosts: scan, rapidApiClient } = await import('@/lib/rapidapi/client');
    const get = vi.spyOn(rapidApiClient, 'get')
      .mockRejectedValueOnce({ isAxiosError: true, response: { status: 429, headers: {
        'x-ratelimit-requests-remaining': '0', 'x-ratelimit-requests-reset': '500',
      } } })
      .mockResolvedValue({ data: { posts: [{ id: '7' }], cursor: 'next' } });
    expect(await scan(group)).toMatchObject({ budgetError: 'daily', posts: [{ id: '7' }], pagesScanned: 1 });
    expect(await scan(page)).toMatchObject({ budgetError: 'daily', posts: [] });
    expect(get).toHaveBeenCalledTimes(2);
    expect(facebookUsage()!.forTarget(group)).toBe(2);
    expect(facebookUsage()!.forTarget(page)).toBe(0);
  });

  it('does not count a blocked key or re-request details on a failed read', async () => {
    const { getFacebookDeepPosts: scan, rapidApiClient } = await import('@/lib/rapidapi/client');
    const get = vi.spyOn(rapidApiClient, 'get').mockRejectedValue({
      isAxiosError: true, response: { status: 429, headers: { 'retry-after': '30' } },
    });
    for (const target of [page, page, group]) {
      expect(await scan(target)).toMatchObject({ rateLimited: true, retryAt: Date.now() + 30000 });
    }
    expect(get).toHaveBeenCalledTimes(1);
    expect(facebookUsage()!.total.used).toBe(1);
  });

  it('does not cache failures or empty reads and stops on a repeated cursor', async () => {
    vi.stubEnv('FACEBOOK_RAPIDAPI_DAILY_LIMIT', '5');
    const { getFacebookDeepPosts: scan, rapidApiClient } = await import('@/lib/rapidapi/client');
    const get = vi.spyOn(rapidApiClient, 'get').mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ data: { posts: [] } })
      .mockResolvedValue({ data: { posts: [{ id: '8' }], cursor: 'same' } });
    await scan(group);
    await scan(group);
    expect(await scan(group)).toMatchObject({ pagesScanned: 2 });
    expect(get).toHaveBeenCalledTimes(4);
    expect(facebookUsage()!.total.used).toBe(4);
  });
});
