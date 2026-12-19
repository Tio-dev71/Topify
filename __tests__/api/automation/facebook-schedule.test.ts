import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  historyForTarget, scanSources, scheduleResult, scheduleScanLimit,
} from '../../../electron-app/frontend/src/components/automation/facebookSchedule';


const post = (id: number, age = 10) => ({
  id: String(id), content: 'Logo Festival Hoa Đà Lạt',
  url: `https://www.facebook.com/groups/1/posts/${id}/`,
  postedAt: new Date(Date.now() - age * 3600000).toISOString(),
});

describe('scheduled Facebook scans', () => {
  it('distinguishes zero browser reads from one cached item that was already handled', async () => {
    const result = await scanSources([
      async () => ({ success: false, posts: [], error: 'Phiên đã đăng nhập đọc được 0 bài.' }),
      async () => ({ success: true, source: 'database', posts: [post(9)] }),
    ], [post(9).url]);
    expect(result.posts).toEqual([]);
    expect(result.message).toContain('đọc được 0 bài');
    expect(result.message).toContain('Bộ nhớ đệm trên máy chủ trả về 1 bài');
    expect(result.message).toContain('bỏ qua 1 bài');
  });

  it('only shares history between matching destinations, including pending reviews', () => {
    const schedules = [
      { pageUrl: 'facebook.com/groups/1/', interactedPostUrls: [post(1).url], pendingReviewPostUrls: [post(2).url] },
      { pageUrl: 'https://www.facebook.com/groups/10/', interactedPostUrls: [post(3).url] },
    ];
    expect(historyForTarget('https://m.facebook.com/groups/1?ref=abc', schedules)).toEqual([post(1).url, post(2).url]);
  });

  it('reports the desktop read even when every post was filtered before IPC', async () => {
    const server = vi.fn();
    const result = await scanSources([async () => ({
      success: true, posts: [], skippedCount: 63, readCount: 68, filteredOutOldCount: 3, unknownTimeCount: 2,
      source: 'local_playwright_auth', scrolls: 14, stopReason: 'budget',
    }), server]);
    expect(result.message).toContain('đã đọc 68 bài');
    expect(result.message).toContain('bỏ qua 63 bài');
    expect(result.message).toContain('có thể còn bài');
    expect(server).not.toHaveBeenCalled();
  });

  it('stops on a login challenge even if another source is available', async () => {
    const server = vi.fn();
    const result = await scanSources([async () => ({success: false, stopScan: true, error: 'Checkpoint'}), server]);
    expect(result.error).toBe('Checkpoint');
    expect(server).not.toHaveBeenCalled();
  });

  it('finds a 10-hour post after the first five, skipping alternative links to the same IDs', async () => {
    const posts = [1, 2, 3, 4, 5, 6].map(id => post(id));
    const skip = posts.slice(0, 5).map(p => p.url.replace('www.', 'm.').replace('/posts/', '/permalink/') + '?ref=test');
    const fallback = vi.fn();
    const result = await scanSources([
      async () => ({ success: true, posts: posts.slice(0, scheduleScanLimit(skip)) }), fallback,
    ], skip);
    expect(result.posts).toEqual([posts[5]]);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('uses another source only when there is no usable read', async () => {
    const fresh = post(4);
    for (const first of [
      { success: true, posts: [] },
      { success: true, posts: [{ ...post(3), postedAtKnown: false }] },
      { success: true, posts: [post(4, -10)] },
      { success: false, error: 'HTTP 429' },
    ]) {
      const result = await scanSources([async () => first, async () => ({ success: true, posts: [fresh] })], [post(1).url]);
      expect(result.posts).toEqual([fresh]);
    }
  });

  it('ends the cycle on handled or old posts without billing a fallback', async () => {
    const fallback = vi.fn();
    for (const first of [
      { success: true, posts: [], noRecentPosts: true },
      { success: true, posts: [post(2, 49)] },
      { success: true, posts: [post(1), post(2, 49), { ...post(3), postedAtKnown: false }] },
    ]) {
      const result = await scanSources([async () => first, fallback], [post(1).url]);
      expect(result.success).toBe(true);
      expect(result.posts).toEqual([]);
      expect(fallback).not.toHaveBeenCalled();
    }
  });

  it('keeps the scan error distinct from no recent posts', async () => {
    const result = await scanSources([
      async () => ({ success: false, error: 'Cần đăng nhập' }),
      async () => { throw { response: { data: { error: 'RapidAPI 429' } } }; },
    ]);
    expect(result.error).toContain('RapidAPI 429');
    expect(result.error).toContain('Cần đăng nhập');
    expect(result.noRecentPosts).toBeFalsy();
    const old = await scanSources([async () => ({ success: true, posts: [post(2, 49)] })]);
    expect(old.noRecentPosts).toBe(true);
    expect(old.posts).toEqual([]);
  });

  it('never retries a confirmed or pending post using a different link', async () => {
    const skip = ['https://facebook.com/story.php?story_fbid=6&id=1'];
    const result = await scanSources([async () => ({ success: true, posts: [post(6)] })], skip);
    expect(result.posts).toEqual([]);
    expect(result.message).toContain('bỏ qua 1 bài');
  });

  it('records only confirmed interactions and keeps ambiguous clicks separate', () => {
    const url = post(6).url;
    expect(scheduleResult(undefined, url).progress).toEqual({});
    expect(scheduleResult({totalLikesExecuted: 0, totalCommentsExecuted: 0}, url).progress).toEqual({});
    expect(scheduleResult({results: [{ needsReview: true }]}, url).progress).toEqual({ pendingReviewPostUrls: [url] });
    for (const result of [{ totalLikesExecuted: 1 }, { totalCommentsExecuted: 1 }, { results: [{ alreadyInteracted: true }] }]) {
      expect(scheduleResult(result, url).progress).toEqual({ interactedPostUrls: [url], lastScannedPostUrl: url });
    }
  });

  it('propagates a group posts 429 without logging request headers', async () => {
    vi.stubEnv('FACEBOOK_API4_USE_FACEBOOK_KEYS', 'false');
    vi.stubEnv('FACEBOOK_RAPIDAPI_KEYS', 'test-only');
    const dir = mkdtempSync(join(tmpdir(), 'topify-schedule-'));
    vi.stubEnv('FACEBOOK_RAPIDAPI_STATE_DIR', dir);
    vi.stubEnv('FACEBOOK_RAPIDAPI_DAILY_LIMIT', '18');
    const { getFacebookDeepPosts, rapidApiClient } = await import('@/lib/rapidapi/client');
    const get = vi.spyOn(rapidApiClient, 'get').mockRejectedValue({ isAxiosError: true, response: { status: 429 }, headers: { secret: 'redact' } });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const response = await getFacebookDeepPosts('https://www.facebook.com/groups/123/');
      expect(response.rateLimited).toBe(true);
      expect(JSON.stringify([error.mock.calls, warn.mock.calls])).not.toContain('redact');
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true });
      get.mockRestore();
      error.mockRestore();
      warn.mockRestore();
    }
  });
});

it('shows skipped accounts without marking the post as processed', () => {
  const result = scheduleResult({ results: [{ skipped: true, error: 'Facebook yêu cầu xác minh.' }] }, post(1).url);
  expect(result.message).toContain('Bỏ qua 1 tài khoản. Facebook yêu cầu xác minh.');
  expect(result.confirmed).toBe(false);
  expect(result.progress).toEqual({});
});

it('reports the specific server timestamp issue instead of saying no articles were found', async () => {
  const error = 'Máy chủ đã bỏ qua 6 bài vì chưa xác định được giờ đăng trong 48h gần nhất.';
  const result = await scanSources([
    async () => ({ success: false, error: 'Không đọc được bài nào trên trang hoặc nhóm.' }),
    async () => { throw { response: { data: { code: 'FACEBOOK_UNKNOWN_POST_TIME', error } } }; },
  ]);
  expect(result).toEqual({ success: false, posts: [], error });
});
