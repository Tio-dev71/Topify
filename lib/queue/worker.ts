import { Worker, Job } from 'bullmq';
import IORedis from 'ioredis';
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { encryptToken, decryptToken } from '../crypto';
import { getPublisher } from '../publishers';
import { scheduleTokenMonitor, scheduleKeywordScraper, enqueuePublish } from './index';
import { getKeywordInsights, getFacebookGroupPosts, getFacebookPagePosts, getRealTimeNews } from '../rapidapi/client';

const prisma = new PrismaClient();

console.log("=== WORKER INIT ===");
console.log("CWD:", process.cwd());
console.log("REDIS_URL defined?", !!process.env.REDIS_URL);
if (process.env.REDIS_URL) {
  console.log("REDIS_URL starts with:", process.env.REDIS_URL.substring(0, 10));
}

import { publishPostDirectly, checkAndPublishDuePosts } from './publisher-service';

const connection = new IORedis(process.env.REDIS_URL || 'redis://localhost:6379', {
  maxRetriesPerRequest: null,
  lazyConnect: true,
  enableOfflineQueue: false,
  retryStrategy(times) {
    if (times > 3) return null;
    return Math.min(times * 500, 2000);
  },
});

if (connection && typeof connection.on === 'function') {
  connection.on('error', (err: any) => {
    if (err.code !== 'ECONNREFUSED') {
      console.warn('[Worker IORedis Warning]:', err.message);
    }
  });
}

async function processPublishJob(job: Job<{ postId: string }>) {
  const { postId } = job.data;
  console.log(`🚀 [Worker] Processing publish job for post: ${postId}`);
  await publishPostDirectly(postId);
}


async function processTokenMonitorJob(_job: Job) {
  console.log(`🔍 Checking token expirations...`);
  // Find accounts expiring in less than 7 days, or already expired
  const sevenDaysFromNow = new Date();
  sevenDaysFromNow.setDate(sevenDaysFromNow.getDate() + 7);

  const expiringAccounts = await prisma.socialAccount.findMany({
    where: {
      status: 'CONNECTED',
      expiresAt: {
        lte: sevenDaysFromNow,
      }
    }
  });

  for (const acc of expiringAccounts) {
    console.log(`⚠️ Account ${acc.id} (${acc.provider}) is expiring soon or expired.`);
    
    // Attempt refresh if refresh token or method exists
    try {
      if (acc.provider === 'YOUTUBE' || acc.provider === 'GOOGLE_DRIVE') {
        if (!acc.refreshToken) {
          if (acc.expiresAt && acc.expiresAt < new Date()) {
            await prisma.socialAccount.update({
              where: { id: acc.id },
              data: { status: 'EXPIRED' }
            });
            console.log(`❌ Account ${acc.id} has no refresh token and marked as EXPIRED.`);
          }
          continue;
        }

        const { getValidAccessToken } = await import('@/lib/publishers/googleAuth');
        await getValidAccessToken(acc as any);
        console.log(`✅ Google/YouTube Token for ${acc.id} refreshed successfully.`);
        continue;
      }

      let newAccessToken = acc.accessToken;
      let newRefreshToken = acc.refreshToken;
      let newExpiresAt = acc.expiresAt;

      if (acc.provider === 'META') {
        // Meta long-lived token refresh
        const clientId = process.env.NEXT_PUBLIC_FACEBOOK_APP_ID || process.env.META_APP_ID;
        const clientSecret = process.env.FACEBOOK_APP_SECRET || process.env.META_APP_SECRET;
        if (clientId && clientSecret && acc.accessToken) {
          const rawToken = decryptToken(acc.accessToken);
          const res = await fetch(`https://graph.facebook.com/v19.0/oauth/access_token?grant_type=fb_exchange_token&client_id=${clientId}&client_secret=${clientSecret}&fb_exchange_token=${rawToken}`);
          const data = await res.json();
          if (data.access_token) {
            newAccessToken = encryptToken(data.access_token);
            newExpiresAt = data.expires_in
              ? new Date(Date.now() + data.expires_in * 1000)
              : new Date(Date.now() + 60 * 24 * 60 * 60 * 1000);
          }
        }
      } else if (acc.provider === 'TIKTOK') {
        // TikTok token refresh
        const clientKey = process.env.TIKTOK_CLIENT_KEY;
        const clientSecret = process.env.TIKTOK_CLIENT_SECRET;
        if (clientKey && clientSecret && acc.refreshToken) {
          const rawRefresh = decryptToken(acc.refreshToken);
          const res = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              client_key: clientKey,
              client_secret: clientSecret,
              grant_type: 'refresh_token',
              refresh_token: rawRefresh,
            })
          });
          const data = await res.json();
          if (data.access_token) {
            newAccessToken = encryptToken(data.access_token);
            if (data.refresh_token) {
              newRefreshToken = encryptToken(data.refresh_token);
            }
            newExpiresAt = new Date(Date.now() + (data.expires_in || 86400) * 1000);
          }
        }
      } else if (acc.provider === 'ZALO') {
        // Zalo token refresh
        const appId = process.env.ZALO_APP_ID;
        const secretKey = process.env.ZALO_APP_SECRET;
        if (appId && secretKey && acc.refreshToken) {
          const rawRefresh = decryptToken(acc.refreshToken);
          const res = await fetch('https://oauth.zaloapp.com/v4/oa/access_token', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              'secret_key': secretKey
            },
            body: new URLSearchParams({
              app_id: appId,
              grant_type: 'refresh_token',
              refresh_token: rawRefresh
            })
          });
          const data = await res.json();
          if (data.access_token) {
            newAccessToken = encryptToken(data.access_token);
            if (data.refresh_token) {
              newRefreshToken = encryptToken(data.refresh_token);
            }
            newExpiresAt = new Date(Date.now() + (parseInt(data.expires_in) || 86400) * 1000);
          }
        }
      }
      
      await prisma.socialAccount.update({
        where: { id: acc.id },
        data: {
          accessToken: newAccessToken,
          refreshToken: newRefreshToken,
          expiresAt: newExpiresAt,
          status: 'CONNECTED',
        }
      });
      console.log(`✅ Token for ${acc.id} refreshed successfully.`);
    } catch (err: unknown) {
      console.error(`❌ Failed to refresh token for ${acc.id}:`, err instanceof Error ? err.message : String(err));
      if (acc.expiresAt && acc.expiresAt < new Date()) {
        await prisma.socialAccount.update({
          where: { id: acc.id },
          data: { status: 'EXPIRED' }
        }).catch(() => {});
        console.log(`❌ Account ${acc.id} marked as EXPIRED after failed refresh.`);
      }
    }
  }
}

async function processKeywordScraperJob(_job: Job) {
  console.log(`🔍 [CRON 24H] Bắt đầu chu kỳ tự động cào dữ liệu: Từ khóa, Cảnh báo & Đối thủ...`);
  
  // 1. Quét và cập nhật Từ khóa (Keyword Insights)
  try {
    const keywords = await prisma.keywordTracker.findMany();
    console.log(`🤖 Đang xử lý ${keywords.length} từ khóa theo dõi...`);
    
    for (const kw of keywords) {
      try {
        console.log(`  -> Quét insight từ khóa: "${kw.keyword}"`);
        const rawData = await getKeywordInsights(kw.keyword);
        
        let volume = 0;
        let trend = 'FLAT';
        
        if (Array.isArray(rawData) && rawData.length > 0) {
          const match = rawData.find(item => item.text?.toLowerCase() === kw.keyword.toLowerCase()) || rawData[0];
          volume = match.volume || match.search_volume || 0;
          if (match.trend !== undefined && match.trend !== null) {
            const t = parseFloat(match.trend);
            if (t > 0) trend = 'UP';
            else if (t < 0) trend = 'DOWN';
          }
        }

        await prisma.keywordTracker.update({
          where: { id: kw.id },
          data: { volume, trend }
        });

        // 2. Đồng thời quét tin tức cảnh báo (Mention Alerts) theo từ khóa này
        try {
          const newsRes = await getRealTimeNews(kw.keyword);
          const newsList = newsRes?.data || [];
          for (const item of newsList.slice(0, 5)) { // lấy tối đa 5 tin mới nhất mỗi từ khóa
            const sourceUrl = item.link || item.url;
            if (!sourceUrl) continue;

            const existing = await prisma.mentionAlert.findFirst({ where: { sourceUrl } });
            if (!existing) {
              await prisma.mentionAlert.create({
                data: {
                  title: item.title || 'Tin mới',
                  message: item.snippet || item.description || '',
                  sourceUrl,
                  keyword: kw.keyword,
                  workspaceId: kw.workspaceId,
                }
              });
            }
          }
        } catch (newsErr) {
          console.error(`  ⚠️ Lỗi quét cảnh báo cho từ khóa ${kw.keyword}:`, newsErr);
        }
      } catch (err) {
        console.error(`  ⚠️ Lỗi khi cào dữ liệu từ khóa ${kw.keyword}:`, err);
      }
    }
  } catch (err) {
    console.error('❌ Lỗi xử lý khối từ khóa:', err);
  }

  // 3. Quét bài viết mới của các Fanpage Đối thủ
  try {
    const competitorPages = await prisma.competitorPage.findMany();
    console.log(`🤖 Đang quét bài viết mới cho ${competitorPages.length} fanpage đối thủ...`);
    
    for (const page of competitorPages) {
      try {
        console.log(`  -> Quét Fanpage: ${page.name || page.url}`);
        if (!/(^|[./])(?:facebook|fb)\.com\//i.test(page.url)) continue;
        const fetchPosts = page.url.includes('/groups/') ? getFacebookGroupPosts : getFacebookPagePosts;
        const rawPosts = await fetchPosts(page.url, undefined, page.workspaceId);
        const posts = rawPosts?.results || rawPosts?.data || rawPosts?.posts || [];

        for (const item of posts.slice(0, 10)) {
          const externalId = (item.id || item.post_id || '').toString();
          if (!externalId) continue;

          const content = item.message || item.text || item.content || item.caption || '';
          const rawMedia = item.video_url || item.image_url || item.media || item.video || item.image || null;
          let mediaUrl: string | null = null;
          if (typeof rawMedia === 'string') {
            mediaUrl = rawMedia;
          } else if (rawMedia && typeof rawMedia === 'object') {
            mediaUrl = (rawMedia as any).uri || (rawMedia as any).url || (rawMedia as any).src || (Array.isArray(rawMedia) ? ((rawMedia[0]?.uri || rawMedia[0]?.url || null)) : null) || null;
          }
          const likesCount = parseInt(item.likes || item.reactions || item.reactions_count || '0', 10);
          const commentsCount = parseInt(item.comments || item.comments_count || '0', 10);
          const sharesCount = parseInt(item.shares || item.reshare_count || '0', 10);

          let postedAtDate: Date | null = null;
          const ts = item.created_time || item.time || item.timestamp;
          if (ts) {
            if (typeof ts === 'number' || (typeof ts === 'string' && /^\d+$/.test(ts))) {
              postedAtDate = new Date(Number(ts) * (String(ts).length >= 13 ? 1 : 1000));
            } else {
              postedAtDate = new Date(ts);
            }
          }

          const existingPost = await prisma.competitorPost.findFirst({
            where: { pageId: page.id, externalId }
          });

          if (existingPost) {
            await prisma.competitorPost.update({
              where: { id: existingPost.id },
              data: {
                likesCount: isNaN(likesCount) ? 0 : likesCount,
                commentsCount: isNaN(commentsCount) ? 0 : commentsCount,
                sharesCount: isNaN(sharesCount) ? 0 : sharesCount,
                scrapedAt: new Date(),
              }
            });
          } else {
            await prisma.competitorPost.create({
              data: {
                pageId: page.id,
                externalId,
                content,
                mediaUrl,
                likesCount: isNaN(likesCount) ? 0 : likesCount,
                commentsCount: isNaN(commentsCount) ? 0 : commentsCount,
                sharesCount: isNaN(sharesCount) ? 0 : sharesCount,
                postedAt: postedAtDate && Number.isFinite(postedAtDate.getTime()) ? postedAtDate : null,
              }
            });
          }
        }
      } catch (pageErr) {
        console.error(`  ⚠️ Lỗi khi cào bài viết cho fanpage ${page.url}:`, pageErr);
      }
    }
  } catch (err) {
    console.error('❌ Lỗi xử lý khối đối thủ:', err);
  }

  console.log(`✅ [CRON 24H] Hoàn thành chu kỳ tự động cào dữ liệu.`);
}

async function checkDueScheduledPosts() {
  await checkAndPublishDuePosts();
}

export function startWorker() {
  const publishWorker = new Worker('publish-reel', processPublishJob, {
    connection: connection as never,
    concurrency: 2,
  });

  publishWorker.on('completed', (job) => {
    console.log(`✅ Publish Job ${job.id} completed`);
  });

  publishWorker.on('failed', (job, err) => {
    console.error(`❌ Publish Job ${job?.id} failed:`, err.message);
  });

  publishWorker.on('error', (err) => {
    console.warn('[PublishWorker Error Caught]:', err.message);
  });

  const tokenWorker = new Worker('token-monitor', processTokenMonitorJob, {
    connection: connection as never,
    concurrency: 1,
  });

  tokenWorker.on('completed', (job) => {
    console.log(`✅ Token Monitor Job ${job.id} completed`);
  });

  tokenWorker.on('failed', (job, err) => {
    console.error(`❌ Token Monitor Job ${job?.id} failed:`, err.message);
  });

  tokenWorker.on('error', (err) => {
    console.warn('[TokenWorker Error Caught]:', err.message);
  });

  const scraperWorker = new Worker('keyword-scraper', processKeywordScraperJob, {
    connection: connection as never,
    concurrency: 1,
  });

  scraperWorker.on('completed', (job) => {
    console.log(`✅ Keyword Scraper Job ${job.id} completed`);
  });

  scraperWorker.on('failed', (job, err) => {
    console.error(`❌ Keyword Scraper Job ${job?.id} failed:`, err.message);
  });

  scraperWorker.on('error', (err) => {
    console.warn('[ScraperWorker Error Caught]:', err.message);
  });

  console.log('🔄 BullMQ workers started (publish-reel, token-monitor, keyword-scraper)');
  
  // Schedule repeatable jobs
  scheduleTokenMonitor().catch(console.error);
  scheduleKeywordScraper().catch(console.error);

  // Check and run due scheduled posts immediately and every 30 seconds
  checkDueScheduledPosts().catch(console.error);
  setInterval(() => {
    checkDueScheduledPosts().catch(console.error);
  }, 30000);

  return { publishWorker, tokenWorker, scraperWorker };
}
