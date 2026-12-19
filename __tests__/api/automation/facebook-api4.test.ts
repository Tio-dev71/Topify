// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { facebookUsage } from '@/lib/rapidapi/facebook-budget';
import { api4Result } from '@/lib/rapidapi/facebook-api4';

const group = 'https://www.facebook.com/groups/123/';
const page = 'https://www.facebook.com/example/';
const quota = { isAxiosError: true, response: { status: 429, headers: {
  'x-ratelimit-requests-remaining': '0', 'x-ratelimit-requests-reset': '86400',
} } };
const post = { details: { post_id: '99', post_link: page + 'posts/99', timestamp: 1700000000, share_count: '1' },
  content: { text: 'An Thới', images: ['image'] } };
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'topify-api4-'));
  vi.stubEnv('FACEBOOK_RAPIDAPI_STATE_DIR', dir);
  vi.stubEnv('FACEBOOK_RAPIDAPI_DAILY_LIMIT', '18');
  vi.stubEnv('FACEBOOK_RAPIDAPI_KEYS', 'mock');
  vi.stubEnv('FACEBOOK_API4_USE_FACEBOOK_KEYS', 'true');
  vi.resetModules();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('Facebook API4 fallback', () => {
  it('maps Page ID, post fields and pagination, sharing the budget across both providers', async () => {
    const { getFacebookDeepPosts, rapidApiClient } = await import('@/lib/rapidapi/client');
    const get = vi.spyOn(rapidApiClient, 'get').mockRejectedValueOnce(quota)
      .mockResolvedValueOnce({ data: { facebook_id: '55' } })
      .mockResolvedValueOnce({ data: { data: { posts: [post], page_info: { end_cursor: 'abcd', has_next: true } } } })
      .mockResolvedValueOnce({ data: { data: { posts: [], page_info: { has_next: false } } } });
    const result = await getFacebookDeepPosts(page);
    expect(result.posts[0]).toMatchObject({ id: '99', url: page + 'posts/99', timestamp: 1700000000, message: 'An Thới', shares_count: 1, image: 'image' });
    expect(get.mock.calls.map(c => new URL(c[0]).pathname)).toEqual([
      '/page/details', '/get_facebook_page_id', '/get_facebook_page_posts_details_from_id', '/get_facebook_page_posts_details_from_id',
    ]);
    expect(get.mock.calls[1][1]?.params).toEqual({ link: page });
    expect(get.mock.calls[3][1]?.params).toEqual({ profile_id: '55', end_cursor: 'abcd' });
    expect(get.mock.calls[3][1]?.headers?.['X-RapidAPI-Host']).toBe('facebook-scraper-api4.p.rapidapi.com');
    expect(facebookUsage()?.forTarget(page)).toBe(4);
  });

  it('skips ID lookup for numeric groups and does not fabricate dates or targets', async () => {
    const { getFacebookDeepPosts, rapidApiClient } = await import('@/lib/rapidapi/client');
    const get = vi.spyOn(rapidApiClient, 'get').mockRejectedValueOnce(quota)
      .mockResolvedValueOnce({ data: { data: { posts: [{ details: { post_id: '21', post_link: 'https://example.org/' } }, {}] } } });
    const response = await getFacebookDeepPosts(group);
    expect(get.mock.calls[1][0]).toContain('/get_facebook_group_posts_details_from_id');
    expect(get.mock.calls[1][1]?.params).toEqual({ group_id: '123' });
    expect(response.posts).toHaveLength(1);
    expect(response.posts[0].timestamp).toBeUndefined();
    expect(response.posts[0].url).toBeUndefined();
    expect(api4Result('/group/details', { facebook_id: '45' })).toEqual({ group_details: { id: '45' } });
  });

  it('pauses the entire backup on HTTP 209 without switching keys, across processes', async () => {
    vi.stubEnv('FACEBOOK_RAPIDAPI_KEYS', 'mock,another');
    const client = await import('@/lib/rapidapi/client');
    const get = vi.spyOn(client.rapidApiClient, 'get').mockRejectedValueOnce(quota).mockRejectedValueOnce(quota)
      .mockResolvedValue({ status: 209, data: { success: false, message: 'Access conflict' } });
    const result = await client.getFacebookDeepPosts(group);
    expect(result.accessConflict).toBe(true);
    expect(get).toHaveBeenCalledTimes(3);
    vi.resetModules();
    const worker = await import('@/lib/rapidapi/client');
    const repeat = vi.spyOn(worker.rapidApiClient, 'get').mockRejectedValue(new Error('unexpected'));
    expect(await worker.getFacebookDeepPosts(page)).toMatchObject({ accessConflict: true, retryAt: result.retryAt });
    expect(repeat).not.toHaveBeenCalled();
    expect(facebookUsage()?.total.used).toBe(3);
  });

  it('never sends API3 cursors to API4 or switches after the local limit', async () => {
    const client = await import('@/lib/rapidapi/client');
    const get = vi.spyOn(client.rapidApiClient, 'get').mockResolvedValueOnce({ data: { results: [{ id: '1' }], cursor: 'primary' } })
      .mockRejectedValueOnce(quota);
    expect(await client.getFacebookDeepPosts(group)).toMatchObject({ rateLimited: true, posts: [{ id: '1' }] });
    vi.stubEnv('FACEBOOK_RAPIDAPI_DAILY_LIMIT', '2');
    expect(await client.getFacebookDeepPosts(page)).toMatchObject({ budgetError: 'daily' });
    expect(get).toHaveBeenCalledTimes(2);
  });
});
