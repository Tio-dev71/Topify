// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import prisma from '@/lib/db';
import { api4Result } from '@/lib/rapidapi/facebook-api4';
import { getFacebookDeepPosts } from '@/lib/rapidapi/client';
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
  getFacebookDeepPosts: vi.fn(async () => ({ posts: [], rateLimited: true })),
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

describe('API4 post times in the 48-hour scanner', () => {
  it.each(['/group/posts', '/page/posts'] as const)('uses publication metadata for six %s results', async endpoint => {
    const url = endpoint.startsWith('/group/') ? 'https://www.facebook.com/groups/123/' : 'https://www.facebook.com/example/';
    const ago = (hours: number) => new Date(Date.now() - hours * 3600000).toISOString();
    const recent = ago(10), old = ago(51);
    const values = [
      { publish_time: recent, created_time: old, text: 'Bài trong 48 giờ' },
      { publish_time: old, created_time: recent },
      { publish_time: '', created_time: recent },
      { shared_post_details: { publish_time: recent } },
      { publish_time: ago(-2) },
      { publish_time: 'invalid' },
    ];
    const posts = values.map((v, i) => ({
      details: { post_id: String(i + 1), post_link: url + 'posts/' + (i + 1) },
      values: v, top_comments: [{ created_time: recent }],
    }));
    const normalized = api4Result(endpoint, { data: { posts } });
    if (!normalized || !('results' in normalized) || !Array.isArray(normalized.results)) throw new Error('API4 mapping failed');
    vi.mocked(getFacebookDeepPosts).mockResolvedValueOnce({ posts: normalized.results, pagesScanned: 2 });
    vi.mocked(prisma.competitorPage.findFirst).mockResolvedValueOnce({ workspaceId: 'other' } as any);
    const result = await scrapeFacebookPostsUnified(url, 10, 'ws', { maxAgeHours: 48 });
    expect(result.posts.map(p => p.id)).toEqual(['1', '3']);
    expect(result.posts[0]).toMatchObject({ content: 'Bài trong 48 giờ', postedAt: recent, postedAtKnown: true });
    expect(result.filteredOutOldCount).toBe(1);
    expect(result.unknownTimeCount).toBe(3);
  });
});
