// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import prisma from '@/lib/db';
import { scrapeFacebookPostsUnified } from '@/lib/facebook-scraper';

vi.mock('@/lib/db', () => ({
  default: { competitorPage: { findFirst: vi.fn() } },
}));
vi.mock('axios', () => ({ default: { get: vi.fn().mockResolvedValue({ data: '<html></html>' }) } }));
vi.mock('playwright', () => ({
  chromium: { launch: async () => ({
    isConnected: () => true, on: vi.fn(),
    newContext: async () => ({
      close: async () => {},
      newPage: async () => ({ goto: vi.fn(), waitForTimeout: vi.fn(), url: () => '/login' }),
    }),
  }) },
}));
vi.mock('@/lib/rapidapi/client', () => ({
  getFacebookDeepPosts: async () => ({ posts: [], rateLimited: true }),
}));

describe('Facebook 48h cache when live access fails', () => {
  it('does not turn competitor placeholders or a 429 into a successful scan', async () => {
    const url = 'https://www.facebook.com/groups/123/';
    const placeholders = ['sync_today_test', 'fb_vtv24_20261031_01', 'fb_123_1', 'fb_post_123_2', url + '#post-init-1']
      .map(externalId => ({ externalId, postedAt: new Date() }));
    const lookup = vi.mocked(prisma.competitorPage.findFirst);
    lookup.mockResolvedValueOnce({ name: 'A', posts: placeholders } as any);
    const result = await scrapeFacebookPostsUnified(url, 10, 'ws', {maxAgeHours: 48});
    expect(result.posts).toEqual([]);
    expect(result.rateLimited).toBe(true);
    expect(result.noRecentPosts).toBe(false);
    expect(lookup.mock.calls[0][0]?.where).toMatchObject({ workspaceId: 'ws', url: { in: expect.arrayContaining([url]) } });
  });

  it('retains a real 10-hour cached post without refreshing its timestamp', async () => {
    const url = 'https://www.facebook.com/groups/123/';
    const postedAt = new Date(Date.now() - 36000000);
    vi.mocked(prisma.competitorPage.findFirst).mockResolvedValueOnce({
      name: 'A', posts: [{ externalId: '888', postedAt }],
    } as any);
    const result = await scrapeFacebookPostsUnified(url, 10, 'ws', {maxAgeHours: 48});
    expect(result.source).toBe('database');
    expect(result.posts[0]).toMatchObject({ url: url + 'posts/888', postedAt: postedAt.toISOString() });
  });
});
