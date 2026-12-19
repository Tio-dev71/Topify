import { chromium, Browser } from 'playwright';
import axios from 'axios';
import * as cheerio from 'cheerio';
import prisma from '@/lib/db';
import { getFacebookDeepPosts, getFacebookPageInfo } from '@/lib/rapidapi/client';
import { isPostWithinMaxAge, pickBestPostDate } from '@/lib/facebook-post-time';

export interface ScrapedFacebookPost {
  id: string;
  externalId: string;
  url: string;
  content: string;
  mediaUrl: string | null;
  likesCount: number;
  commentsCount: number;
  sharesCount: number;
  postedAt: string; // ISO string
  postedAtKnown?: boolean;
}

export interface FacebookScrapeResult {
  pageName: string;
  avatarUrl: string | null;
  pageId?: string;
  posts: ScrapedFacebookPost[];
  source: 'playwright' | 'rapidapi' | 'mobile_meta' | 'database';
  filteredOutOldCount?: number;
  noRecentPosts?: boolean;
  rateLimited?: boolean;
  accessConflict?: boolean;
  budgetError?: 'daily' | 'storage';
  retryAt?: number;
  unknownTimeCount?: number;
}

/**
 * Clean & normalize a Facebook URL or slug into standard format
 */
export function normalizeFacebookUrl(input: string): {
  normalizedUrl: string;
  slug: string;
  isGroup: boolean;
} {
  let raw = (input || '').trim();
  if (!raw.startsWith('http://') && !raw.startsWith('https://')) {
    if (raw.includes('facebook.com') || raw.includes('fb.watch') || raw.includes('fb.com')) {
      raw = `https://${raw}`;
    } else {
      raw = `https://www.facebook.com/${raw.replace(/^\/+/, '')}`;
    }
  }

  // Strip trailing slashes and tracking query params
  try {
    const parsed = new URL(raw);
    const isGroup = parsed.pathname.includes('/groups/');
    
    // Extract slug
    let slug = '';
    if (isGroup) {
      const match = parsed.pathname.match(/\/groups\/([^/?#]+)/i);
      slug = match ? match[1] : 'group';
    } else {
      const match = parsed.pathname.match(/\/([^/?#]+)/i);
      const profileId = parsed.pathname === '/profile.php' && parsed.searchParams.get('id');
      slug = profileId && /^\d+$/.test(profileId) ? profileId : match && !['watch', 'reel', 'stories', 'share', 'permalink.php'].includes(match[1])
        ? match[1]
        : 'page';
    }

    const cleanUrl = isGroup
      ? `https://www.facebook.com/groups/${slug}/`
      : `https://www.facebook.com/${slug}/`;

    return { normalizedUrl: cleanUrl, slug, isGroup };
  } catch {
    return {
      normalizedUrl: raw.replace(/\/+$/, '') + '/',
      slug: 'facebook_page',
      isGroup: raw.includes('/groups/'),
    };
  }
}

/**
 * Clean a Facebook post URL by removing tracking tokens (__cft__, __tn__, etc.)
 * Preserves essential identifiers like story_fbid, fbid, and entity id for groups and stories.
 */
export function cleanFacebookPostUrl(rawUrl: string, fallbackBaseUrl: string): string {
  if (!rawUrl) return fallbackBaseUrl;
  try {
    const parsed = new URL(rawUrl, fallbackBaseUrl);
    const searchParams = parsed.searchParams;

    // Check for story_fbid, fbid, or permalink parameters
    const storyFbid = searchParams.get('story_fbid') || searchParams.get('fbid');
    const entityId = searchParams.get('id');

    if (
      parsed.pathname.includes('permalink.php') ||
      parsed.pathname.includes('story.php') ||
      parsed.pathname.includes('photo.php') ||
      storyFbid !== null
    ) {
      const retained: string[] = [];
      if (storyFbid) retained.push(`story_fbid=${encodeURIComponent(storyFbid)}`);
      if (entityId && entityId !== storyFbid) retained.push(`id=${encodeURIComponent(entityId)}`);
      return `${parsed.origin}${parsed.pathname}${retained.length > 0 ? '?' + retained.join('&') : ''}`;
    }

    const isPostPath =
      parsed.pathname.includes('/posts/') ||
      parsed.pathname.includes('/permalink/') ||
      parsed.pathname.includes('/photos/') ||
      parsed.pathname.includes('/videos/') ||
      parsed.pathname.includes('/reel/') ||
      parsed.pathname.includes('/reels/');

    // For standard clean paths like /posts/pfbid... or /videos/... or /groups/.../permalink/...
    if (isPostPath) {
      parsed.search = '';
      parsed.hash = '';
      return parsed.toString();
    }

    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    const match = rawUrl.match(/(https?:\/\/[^?]+)/);
    return match ? match[1] : rawUrl.split('?')[0];
  }
}

/**
 * Singleton Playwright Browser instance management
 * Reuses a single headless browser across requests, creating lightweight isolated contexts per scrape.
 * Saves ~80% CPU and prevents memory spikes on VPS.
 */
let sharedBrowser: Browser | null = null;
let browserLaunchPromise: Promise<Browser> | null = null;

async function getOrCreateBrowser(): Promise<Browser> {
  if (sharedBrowser && sharedBrowser.isConnected()) {
    return sharedBrowser;
  }
  if (browserLaunchPromise) {
    return browserLaunchPromise;
  }
  browserLaunchPromise = chromium
    .launch({
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--disable-gpu',
      ],
    })
    .then((b) => {
      sharedBrowser = b;
      browserLaunchPromise = null;
      b.on('disconnected', () => {
        sharedBrowser = null;
      });
      return b;
    })
    .catch((err) => {
      browserLaunchPromise = null;
      throw err;
    });
  return browserLaunchPromise;
}

/**
 * Extract Facebook Page basic info from mobile OpenGraph meta tags
 */
export async function fetchFacebookPageMobileMeta(targetUrl: string): Promise<{
  title: string | null;
  description: string | null;
  avatarUrl: string | null;
  pageNumericId: string | null;
}> {
  try {
    const mobileUrl = targetUrl.replace('www.facebook.com', 'm.facebook.com').replace('web.facebook.com', 'm.facebook.com');
    const res = await axios.get(mobileUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.5 Mobile/15E148 Safari/604.1',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7',
      },
      timeout: 8000,
    });

    const $ = cheerio.load(res.data);
    const title = $('meta[property="og:title"]').attr('content') || $('title').text() || null;
    const description = $('meta[property="og:description"]').attr('content') || null;
    const avatarUrl = $('meta[property="og:image"]').attr('content') || null;

    let pageNumericId: string | null = null;
    const alIos = $('meta[property="al:ios:url"]').attr('content');
    if (alIos) {
      const match = alIos.match(/profile\/(\d+)/);
      if (match) pageNumericId = match[1];
    }

    return {
      title: title ? title.replace(/\s*\|\s*Facebook$/i, '').trim() : null,
      description,
      avatarUrl,
      pageNumericId,
    };
  } catch (err) {
    console.warn('[FB_SCRAPER] Mobile meta fetch warning:', err instanceof Error ? err.message : err);
    return { title: null, description: null, avatarUrl: null, pageNumericId: null };
  }
}

/**
 * Primary Headless Scraper via Playwright (works on macOS and Linux VPS)
 */
export async function scrapeFacebookWithPlaywright(
  targetUrl: string,
  limit: number = 10,
  maxAgeHours?: number
): Promise<{
  pageName: string;
  avatarUrl: string | null;
  posts: ScrapedFacebookPost[];
  filteredOutOldCount: number;
  unknownTimeCount?: number;
}> {
  const browser = await getOrCreateBrowser();
  const context = await browser.newContext({
    viewport: { width: 1280, height: 1800 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    locale: 'vi-VN',
  });

  try {
    const page = await context.newPage();
    const isGroupTarget = targetUrl.includes('/groups/');
    let navUrl = targetUrl;
    if (isGroupTarget && !targetUrl.includes('sorting_setting=')) {
      navUrl = `${targetUrl}${targetUrl.includes('?') ? '&' : '?'}sorting_setting=CHRONOLOGICAL`;
    }
    await page.goto(navUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForTimeout(2500);

    // Bail out immediately if Facebook redirected to login/checkpoint wall
    if (page.url().includes('/login') || page.url().includes('checkpoint')) {
      console.warn(`[FB_SCRAPER] Redirected to login/checkpoint for ${targetUrl}`);
      return { pageName: 'Facebook Fanpage', avatarUrl: null, posts: [], filteredOutOldCount: 0 };
    }

    // Close any popup dialogs/cookie banners
    try {
      const closeButtons = await page.$$('div[role="button"][aria-label="Đóng"], div[role="button"][aria-label="Close"], [aria-label="Decline optional cookies"]');
      for (const btn of closeButtons) {
        await btn.click().catch(() => {});
      }
    } catch {}

    // Extract Page Title
    const rawTitle = await page.title();
    const cleanPageName = rawTitle.replace(/\s*\|\s*Facebook$/i, '').trim();

    // Extract Avatar / Cover image
    const avatar = await page.evaluate(() => {
      const profileImg = document.querySelector('image[*|href], svg image, div[role="main"] img');
      if (profileImg) {
        return profileImg.getAttribute('xlink:href') || (profileImg as HTMLImageElement).src || null;
      }
      return null;
    });

    const collected: ScrapedFacebookPost[] = [];
    const seenKeys = new Set<string>();
    const unknownKeys = new Set<string>();
    const filteredOldKeys = new Set<string>();

    // Scroll 3 to 5 times to load dynamic feed
    for (let scroll = 0; scroll < 5; scroll++) {
      const articles = await page.evaluate((baseUrl) => {
        const items: any[] = [];
        const arts = Array.from(document.querySelectorAll('div[role="article"]'));

        function parseCount(str: string): number {
          if (!str) return 0;
          const cleaned = str.trim().replace(/\s+/g, '');
          const match = cleaned.match(/^(\d+(?:[.,]\d+)?)([kKmM])?$/);
          if (!match) {
            const numOnly = cleaned.replace(/[^\d]/g, '');
            return numOnly ? parseInt(numOnly, 10) : 0;
          }
          let val = parseFloat(match[1].replace(',', '.'));
          const unit = match[2] ? match[2].toUpperCase() : '';
          if (unit === 'K') val *= 1000;
          else if (unit === 'M') val *= 1000000;
          return Math.round(val);
        }

        arts.forEach((art, artIdx) => {
          // Skip nested comment articles so comment timestamps/links do not leak into parent post
          if (art.parentElement?.closest('div[role="article"]')) return;
          const artAria = (art.getAttribute('aria-label') || '').toLowerCase();
          if (artAria.includes('bình luận') || artAria.includes('comment')) return;

          const ownLinks = Array.from(art.querySelectorAll('a')).filter(
            (a) => a.closest('div[role="article"]') === art
          );

          // Find permalink anchor
          const links = ownLinks
            .map((a) => (a as HTMLAnchorElement).href)
            .filter(
              (h) =>
                (h.includes('/posts/') ||
                  h.includes('/permalink/') ||
                  h.includes('/photos/') ||
                  h.includes('/videos/') ||
                  h.includes('/reel/') ||
                  h.includes('/reels/') ||
                  h.includes('permalink.php') ||
                  h.includes('story_fbid')) &&
                !h.includes('comment_id') &&
                !h.includes('reply_comment_id')
            );

          const mainLink = links[0] || '';

          // Text content (exclude nested comments)
          const textNodes = Array.from(art.querySelectorAll('div[dir="auto"]'))
            .filter((e) => e.closest('div[role="article"]') === art)
            .map((e) => e.textContent?.trim() || '')
            .filter((t) => t.length > 5);

          const uniqueTexts: string[] = [];
          textNodes.forEach((t) => {
            if (!uniqueTexts.some((u) => u.includes(t) || t.includes(u))) {
              uniqueTexts.push(t);
            }
          });
          const content = uniqueTexts.join('\n\n');

          // Image (exclude nested comments)
          const imgs = Array.from(art.querySelectorAll('img'))
            .filter((img) => img.closest('div[role="article"]') === art)
            .map((img) => (img as HTMLImageElement).src)
            .filter(
              (s) =>
                s &&
                s.startsWith('https://') &&
                !s.includes('emoji.php') &&
                !s.includes('rsrc.php') &&
                !s.includes('static.xx.fbcdn')
            );
          const mediaUrl = imgs[0] || null;

          // Real engagement metrics extraction
          let likesCount = 0;
          let commentsCount = 0;
          let sharesCount = 0;
          const dateCandidates: string[] = [];

          // 1. Reactions (Likes)
          const reactionEls = art.querySelectorAll(
            '[aria-label*="cảm xúc"], [aria-label*="bày tỏ cảm xúc"], [aria-label*="reactions"], [aria-label*="reaction"], [aria-label*="lượt thích"], [aria-label*="người thích"]'
          );
          for (const el of Array.from(reactionEls)) {
            if (el.closest('div[role="article"]') !== art) continue;
            const label = el.getAttribute('aria-label') || '';
            const m =
              label.match(/(\d+(?:[.,]\d+)?\s*[kKmM]?)\s*(?:người|lượt thích|thích|reactions?)/i) ||
              label.match(/bày tỏ cảm xúc:?\s*(\d+(?:[.,]\d+)?\s*[kKmM]?)/i);
            if (m && m[1]) {
              likesCount = parseCount(m[1]);
              break;
            }
          }

          if (likesCount === 0) {
            const toolbar = art.querySelector('span[role="toolbar"]');
            if (toolbar && toolbar.closest('div[role="article"]') === art && toolbar.parentElement) {
              const txt = toolbar.parentElement.textContent || '';
              const m = txt.match(/(\d+(?:[.,]\d+)?\s*[kKmM]?)/);
              if (m && m[1]) likesCount = parseCount(m[1]);
            }
          }

          // 2. Comments & Shares
          const interactiveElements = Array.from(art.querySelectorAll('div[role="button"], span, a'));
          for (const el of interactiveElements) {
            if (el.closest('div[role="article"]') !== art) continue;
            const t = (el.textContent || '').trim();
            const aria = (el.getAttribute('aria-label') || '').trim();
            const fullText = `${t} ${aria}`;

            if (commentsCount === 0) {
              const cMatch = fullText.match(/(\d+(?:[.,]\d+)?\s*[kKmM]?)\s*(?:bình luận|comments?)/i);
              if (cMatch && cMatch[1]) {
                commentsCount = parseCount(cMatch[1]);
              }
            }

            if (sharesCount === 0) {
              const sMatch = fullText.match(/(\d+(?:[.,]\d+)?\s*[kKmM]?)\s*(?:lượt chia sẻ|chia sẻ|shares?)/i);
              if (sMatch && sMatch[1]) {
                sharesCount = parseCount(sMatch[1]);
              }
            }
          }

          // 3. Post Date / Timestamp candidates (only from own article scope)
          const timeTags = Array.from(art.querySelectorAll('abbr[data-utime], [data-utime], time[datetime]')).filter(
            (el) => el.closest('div[role="article"]') === art
          );
          for (const tt of timeTags) {
            const utime = tt.getAttribute('data-utime');
            const datetime = tt.getAttribute('datetime');
            const tAria = tt.getAttribute('aria-label');
            const tTitle = tt.getAttribute('title');
            if (utime) dateCandidates.push(utime);
            if (datetime) dateCandidates.push(datetime);
            if (tAria) dateCandidates.push(tAria);
            if (tTitle) dateCandidates.push(tTitle);
          }

          const dateLinks = ownLinks.filter((a) => {
            const h = (a as HTMLAnchorElement).href || '';
            return (
              (h.includes('/posts/') ||
                h.includes('/permalink/') ||
                h.includes('/videos/') ||
                h.includes('/photos/') ||
                h.includes('/reel/') ||
                h.includes('/reels/') ||
                h.includes('permalink.php') ||
                h.includes('story_fbid')) &&
              !h.includes('comment_id') &&
              !h.includes('reply_comment_id')
            );
          });

          for (const dl of dateLinks) {
            const aria = dl.getAttribute('aria-label');
            const title = dl.getAttribute('title');
            const labelled = dl.getAttribute('aria-labelledby');
            const txt = ((dl as HTMLElement).innerText || dl.textContent || '').trim();
            if (aria) dateCandidates.push(aria);
            if (labelled) {
              for (const id of labelled.split(/\s+/)) {
                const ref = id ? document.getElementById(id) : null;
                if (ref && ref.textContent) dateCandidates.push(ref.textContent);
              }
            }
            if (title) dateCandidates.push(title);
            if (txt) dateCandidates.push(txt);
          }

          // Never let dates in the body or a nested comment override the post's time.
          const headerDates = Array.from(art.querySelectorAll('h2, h3, h4, [role="heading"]'))
            .filter(el => el.closest('[role="article"]') === art)
            .map(el => (el.parentElement?.innerText || '').trim())
            .filter(text => text.length <= 160)
            .flatMap(text => text.split(/[·\n]/).map(part => part.trim()));

          if (content || mainLink || mediaUrl) {
            items.push({
              mainLink,
              content: content || 'Bài viết trên Facebook',
              mediaUrl,
              likesCount,
              commentsCount,
              sharesCount,
              dateCandidates, headerDates,
              artIdx,
            });
          }
        });
        return items;
      }, targetUrl);

      for (const item of articles) {
        const cleanLink = cleanFacebookPostUrl(item.mainLink, targetUrl);
        const isPostLink = cleanLink &&
                           cleanLink !== targetUrl &&
                           (cleanLink.includes('/posts/') ||
                            cleanLink.includes('/permalink/') ||
                            cleanLink.includes('/photos/') ||
                            cleanLink.includes('/videos/') ||
                            cleanLink.includes('/reel/') ||
                            cleanLink.includes('/reels/') ||
                            cleanLink.includes('permalink.php') ||
                            cleanLink.includes('story_fbid'));

        if (!isPostLink) {
          // Bỏ qua các mục không có link bài viết riêng biệt để tránh rơi về URL fanpage gốc
          continue;
        }

        const postKey = cleanLink;

        if (postKey && !seenKeys.has(postKey)) {

          // Extract ID from link or fallback
          let postId = '';
          const matchId = cleanLink.match(/\/(posts|permalink|photos|videos|reel|reels)\/([^/?#]+)/i);
          if (matchId) {
            postId = matchId[2];
          } else {
            const params = new URL(cleanLink, targetUrl).searchParams;
            postId = params.get('story_fbid') || params.get('fbid') || `fb_${Date.now()}_${collected.length + 1}`;
          }

          const primary = pickBestPostDate(item.dateCandidates || []);
          const { date: parsedDate, known: postedAtKnown } = primary.known
            ? primary : pickBestPostDate(item.headerDates || []);
          const safeDate = parsedDate || new Date();

          // React can populate the timestamp after the link. Recheck unknowns on the next scroll.
          if (maxAgeHours && maxAgeHours > 0 && !postedAtKnown) {
            unknownKeys.add(postKey);
            continue;
          }
          unknownKeys.delete(postKey);
          seenKeys.add(postKey);
          if (maxAgeHours && maxAgeHours > 0 && !isPostWithinMaxAge(safeDate, maxAgeHours, postedAtKnown)) {
            filteredOldKeys.add(postKey);
            continue;
          }

          collected.push({
            id: postId,
            externalId: postId,
            url: cleanLink || targetUrl,
            content: item.content,
            mediaUrl: item.mediaUrl,
            likesCount: Number(item.likesCount) || 0,
            commentsCount: Number(item.commentsCount) || 0,
            sharesCount: Number(item.sharesCount) || 0,
            postedAt: safeDate.toISOString(),
            postedAtKnown,
          });
        }
      }

      if (collected.length >= limit) break;

      await page.mouse.wheel(0, 1600);
      await page.waitForTimeout(2000);
    }

    return {
      pageName: cleanPageName || 'Facebook Fanpage',
      avatarUrl: avatar,
      posts: collected.slice(0, limit),
      filteredOutOldCount: filteredOldKeys.size,
      unknownTimeCount: unknownKeys.size,
    };
  } finally {
    await context.close().catch(() => {});
  }
}

/**
 * Comprehensive Unified Scraper
 * Combines Playwright, RapidAPI, Mobile Meta, and Database caching
 */
export async function scrapeFacebookPostsUnified(
  inputUrl: string,
  limit: number = 10,
  userWorkspaceId?: string | null,
  options?: { maxAgeHours?: number }
): Promise<FacebookScrapeResult> {
  const maxAgeHours = options?.maxAgeHours && options.maxAgeHours > 0 ? options.maxAgeHours : undefined;
  const { normalizedUrl, slug } = normalizeFacebookUrl(inputUrl);
  let resolvedPageName = slug.replace(/[-_.]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  let resolvedAvatar: string | null = null;
  let finalPosts: ScrapedFacebookPost[] = [];
  let source: FacebookScrapeResult['source'] = 'playwright';
  let liveFilteredOutOld = 0;
  let unknownTimeCount = 0;
  let rateLimited = false;
  let accessConflict = false;
  let budgetError: FacebookScrapeResult['budgetError'];
  let retryAt: number | undefined;

  // 1. Fetch Mobile Meta info first (super fast and lightweight)
  try {
    const meta = await fetchFacebookPageMobileMeta(normalizedUrl);
    if (meta.title) resolvedPageName = meta.title;
    if (meta.avatarUrl) resolvedAvatar = meta.avatarUrl;
  } catch {}

  // 2. Try Playwright Live Scraper
  try {
    const pwResult = await scrapeFacebookWithPlaywright(normalizedUrl, limit, maxAgeHours);
    if (pwResult.pageName && pwResult.pageName !== 'Facebook Fanpage') {
      resolvedPageName = pwResult.pageName;
    }
    if (pwResult.avatarUrl) {
      resolvedAvatar = pwResult.avatarUrl;
    }
    liveFilteredOutOld += pwResult.filteredOutOldCount || 0;
    unknownTimeCount = pwResult.unknownTimeCount || 0;
    if (pwResult.posts && pwResult.posts.length > 0) {
      finalPosts = pwResult.posts;
      source = 'playwright';
    }
  } catch (pwErr) {
    console.warn('[FB_SCRAPER] Playwright scrape warning:', pwErr instanceof Error ? pwErr.message : pwErr);
  }

  // 3. If Playwright returned nothing (and wasn't simply filtered to 0 by 48h window), try RapidAPI
  if (finalPosts.length === 0 && liveFilteredOutOld === 0) {
    try {
      const rapidRes = await getFacebookDeepPosts(normalizedUrl, { maxPages: 2, minPosts: limit, workspaceId: userWorkspaceId });
      rateLimited = Boolean(rapidRes?.rateLimited);
      accessConflict = Boolean(rapidRes?.accessConflict);
      budgetError = rapidRes?.budgetError;
      retryAt = rapidRes?.retryAt;
      if (rapidRes?.posts && rapidRes.posts.length > 0) {
        source = 'rapidapi';
        const mappedRapid: ScrapedFacebookPost[] = rapidRes.posts.map((p: any, idx: number) => {
          const pId = String(p.id || p.post_id || p.external_id || `fb_post_${Date.now()}_${idx}`);
          const rawUrl = p.url || p.post_url || p.link || `${normalizedUrl}posts/${pId}`;
          const cleanUrl = cleanFacebookPostUrl(rawUrl, normalizedUrl);
          const rawDate = p.created_time || p.timestamp || p.time || p.publish_time || p.created_at;
          let postedAtDate: Date | null = null;
          if (rawDate !== undefined && rawDate !== null && rawDate !== '') {
            const candidate =
              typeof rawDate === 'number' || /^\d+$/.test(String(rawDate))
                ? new Date(parseInt(String(rawDate), 10) * (String(rawDate).length >= 13 ? 1 : 1000))
                : new Date(rawDate);
            if (Number.isFinite(candidate.getTime()) && candidate.getTime() <= Date.now()) {
              postedAtDate = candidate;
            }
          }
          const known = Boolean(postedAtDate);
          return {
            id: pId,
            externalId: pId,
            url: cleanUrl,
            content: p.message || p.text || p.content || p.caption || 'Bài viết trên Fanpage Facebook',
            mediaUrl: p.image || p.full_picture || p.media_url || p.thumbnail || null,
            likesCount: Number(p.likes_count ?? p.reactions_count ?? 0),
            commentsCount: Number(p.comments_count ?? 0),
            sharesCount: Number(p.shares_count ?? 0),
            postedAt: (postedAtDate || new Date()).toISOString(),
            postedAtKnown: known,
          };
        });

        if (maxAgeHours) {
          const recentRapid = mappedRapid.filter((p) =>
            isPostWithinMaxAge(p.postedAt, maxAgeHours, p.postedAtKnown)
          );
          const unknown = mappedRapid.filter(p => !p.postedAtKnown).length;
          unknownTimeCount += unknown;
          liveFilteredOutOld += mappedRapid.length - recentRapid.length - unknown;
          finalPosts = recentRapid.slice(0, limit);
        } else {
          finalPosts = mappedRapid.slice(0, limit);
        }
      }
    } catch (rapidErr) {
      console.warn('[FB_SCRAPER] RapidAPI scrape warning:', rapidErr instanceof Error ? rapidErr.message : rapidErr);
    }
  }

  // 4. Fallback to existing posts in DB if live sources failed (never leak posts older than maxAgeHours)
  if (finalPosts.length === 0 && liveFilteredOutOld === 0) {
    const cutoffDate = maxAgeHours ? new Date(Date.now() - maxAgeHours * 3600 * 1000) : undefined;
    const existingPage = await prisma.competitorPage.findFirst({
      where: maxAgeHours ? {
        workspaceId: userWorkspaceId || null,
        url: { in: [normalizedUrl, normalizedUrl.replace(/\/$/, ''), inputUrl] },
      } : {
        OR: [
          { url: { contains: slug } },
          { url: { contains: normalizedUrl } },
        ],
      },
      include: {
        posts: {
          ...(cutoffDate ? { where: {
            postedAt: { gte: cutoffDate, lte: new Date() },
            NOT: [
              { externalId: { startsWith: 'sync_today_' } },
              { externalId: { startsWith: 'fb_vtv24_' } },
              { externalId: { contains: '#post-init-' } },
            ],
          } } : {}),
          orderBy: { postedAt: 'desc' },
          take: limit,
        },
      },
    }).catch(() => null);

    if (existingPage && existingPage.posts.length > 0) {
      source = 'database';
      resolvedPageName = existingPage.name || resolvedPageName;
      resolvedAvatar = existingPage.avatar || resolvedAvatar;
      // Competitor sync also stores synthetic placeholders. They cannot be used as interaction targets.
      const cachedPosts = maxAgeHours
        ? existingPage.posts.filter(p => p.externalId && !/^(?:sync_today_|fb_vtv24_|fb_\d+_|fb_post_)|#post-init-/i.test(p.externalId))
        : existingPage.posts;
      finalPosts = cachedPosts.map((p) => ({
        id: p.id,
        externalId: p.externalId || p.id,
        url: p.externalId && !p.externalId.startsWith('http')
          ? `${normalizedUrl}posts/${p.externalId}`
          : (p.externalId || normalizedUrl),
        content: p.content || 'Bài viết đã lưu',
        mediaUrl: p.mediaUrl,
        likesCount: p.likesCount,
        commentsCount: p.commentsCount,
        sharesCount: p.sharesCount,
        postedAt: p.postedAt ? p.postedAt.toISOString() : new Date().toISOString(),
        postedAtKnown: Boolean(p.postedAt),
      }));
    }
  }

  const result: FacebookScrapeResult = {
    pageName: resolvedPageName,
    avatarUrl: resolvedAvatar,
    posts: finalPosts,
    source,
    filteredOutOldCount: liveFilteredOutOld,
    unknownTimeCount,
    rateLimited, budgetError, retryAt, accessConflict,
    noRecentPosts: finalPosts.length === 0 && liveFilteredOutOld > 0 && !unknownTimeCount && !rateLimited && !budgetError && !accessConflict,
  };

  // 5. Save or Sync with Competitor Database (F051)
  if (finalPosts.length > 0 && source !== 'database') {
    try {
      // URLs are globally unique. Never update another workspace's cached posts.
      let compPage = await prisma.competitorPage.findFirst({
        where: { url: { in: [normalizedUrl, normalizedUrl.replace(/\/$/, ''), inputUrl] } },
      });
      if (compPage && compPage.workspaceId !== (userWorkspaceId || null)) {
        return result;
      }

      if (!compPage) {
        compPage = await prisma.competitorPage.create({
          data: {
            url: normalizedUrl,
            name: resolvedPageName,
            avatar: resolvedAvatar,
            workspaceId: userWorkspaceId || null,
          },
        });
      } else {
        await prisma.competitorPage.update({
          where: { id: compPage.id },
          data: {
            name: resolvedPageName || compPage.name,
            avatar: resolvedAvatar || compPage.avatar,
          },
        });
      }

      // Upsert Posts
      for (const p of finalPosts) {
        if (!p.externalId) continue;
        const safePostedAt = p.postedAtKnown === false ? null : new Date(p.postedAt);

        const existingPost = await prisma.competitorPost.findFirst({
          where: {
            pageId: compPage.id,
            externalId: p.externalId,
          },
        });

        if (existingPost) {
          await prisma.competitorPost.update({
            where: { id: existingPost.id },
            data: {
              content: p.content,
              mediaUrl: p.mediaUrl || existingPost.mediaUrl,
              likesCount: p.likesCount,
              commentsCount: p.commentsCount,
              sharesCount: p.sharesCount,
              postedAt: safePostedAt,
              scrapedAt: new Date(),
            },
          });
        } else {
          await prisma.competitorPost.create({
            data: {
              pageId: compPage.id,
              externalId: p.externalId,
              content: p.content,
              mediaUrl: p.mediaUrl,
              likesCount: p.likesCount,
              commentsCount: p.commentsCount,
              sharesCount: p.sharesCount,
              postedAt: safePostedAt,
              scrapedAt: new Date(),
            },
          });
        }
      }
    } catch (dbErr) {
      console.warn('[FB_SCRAPER] Database sync warning:', dbErr);
    }
  }

  return result;
}

