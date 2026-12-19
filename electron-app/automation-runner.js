const { chromium } = require('playwright');
const path = require('path');
const os = require('os');
const fs = require('fs');
const {
  activeBrowsers,
  prepareProxyForBrowser,
  isNetworkOrProxyFailure,
  cleanStaleLockFiles,
  dismissFacebookPopups,
  buildPlaywrightLaunchOptions,
} = require('./playwright-runner');
const { getOrCreateDeviceProfile, injectDeviceFingerprint } = require('./device-fingerprint');
const {
  DEFAULT_MAX_POST_AGE_HOURS,
  pickBestPostDate,
  isPostWithinMaxAge,
} = require('./fb-post-time');


const stopFlags = new Set(); // Keep track of stopped tasks
const runningTasks = new Set(); // Keep track of actively executing task IDs
const taskProfileMap = new Map(); // Map taskId -> Set of profileIds

function getRunningTasks() {
  return Array.from(runningTasks);
}

async function stopTask(taskId, extraProfileIds = []) {
  if (taskId) {
    stopFlags.add(taskId);
    runningTasks.delete(taskId);
  }

  const pIds = new Set([
    ...((taskId && taskProfileMap.get(taskId)) || []),
    ...(Array.isArray(extraProfileIds) ? extraProfileIds : [])
  ]);

  for (const pId of pIds) {
    const b = activeBrowsers.get(pId);
    if (b && !b.manualSession) {
      console.log(`[Automation] Dừng và đóng browser cho profile ${pId}`);
      try {
        await b.close().catch(() => {});
      } catch (e) {}
      activeBrowsers.delete(pId);
    }
  }

  if (taskId) {
    taskProfileMap.delete(taskId);
  }
}


async function safeWait(page, ms) {
  try {
    if (page && !page.isClosed()) {
      await page.waitForTimeout(ms);
    } else {
      await new Promise(resolve => setTimeout(resolve, ms));
    }
  } catch (e) {
    // Page/context closed mid-wait — fall back to simple setTimeout
    if (e.message && (e.message.includes('closed') || e.message.includes('destroyed'))) {
      await new Promise(resolve => setTimeout(resolve, ms));
    } else {
      throw e;
    }
  }
}

async function logHistory(profileId, actionType, link, message) {
  try {
    const apiUrl = process.env.API_URL || 'https://topify.vn/api';
    await fetch(`${apiUrl}/automation-logs`, {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId, actionType, link, message })
    });
  } catch(e) {}
}

const {
  taskFbFarmReels,
  taskFbAutoInteract,
  taskFbAddFriendsGroup,
  taskFbInviteToGroup,
  taskFbBuffPost,
  taskFbAutoPostsInteract,
  taskFbPostGroup
} = require('./automation-actions');

const health = require('./facebook-health');

async function runAutomationStub(profileId, actionType, config, accountData, authContext = {}) {
  const safeProfileId = accountData?.profileId || profileId || (accountData?.uid ? `profile_${accountData.uid}` : `profile_${accountData?.id || Date.now()}`);
  let browser = activeBrowsers.get(safeProfileId);
  if (browser?.manualSession) return { success: false, profileId, skipped: true, error: 'Hồ sơ đang mở thủ công. Hãy đóng cửa sổ khi hoàn tất.' };
  let interrupted;
  let result;

  try {
    const userDataDir = path.join(os.homedir(), '.autopost', 'profiles', safeProfileId);

    // Nếu browser cũ trong activeBrowsers bị đổi proxy hoặc đã mất kết nối thì đóng để khởi tạo mới
    const desiredProxy = accountData?.proxy || '';
    if (browser) {
      let alive = true;
      try {
        browser.pages();
      } catch (e) {
        alive = false;
      }
      if (!alive || browser.proxyConfigStr !== desiredProxy) {
        console.log(`[Automation] Khởi động lại browser cho ${safeProfileId} (alive=${alive}, proxyChanged=${browser.proxyConfigStr !== desiredProxy})...`);
        await browser.close().catch(() => {});
        activeBrowsers.delete(safeProfileId);
        browser = null;
      }
    }

    // Lấy hoặc tạo cấu hình thiết bị phần cứng & hệ điều hành giả lập riêng biệt cho nick này
    const deviceProfile = getOrCreateDeviceProfile(safeProfileId, userDataDir);
    console.log(`[Automation] Profile [${safeProfileId}] áp dụng cấu hình máy: ${deviceProfile.name}`);

    let currentProxyCleanup = null;

    const buildLaunchOptions = async (proxyString) => {
      let proxyOptions = null;
      if (proxyString) {
        const { proxyOptions: resolvedProxy, cleanup } = await prepareProxyForBrowser(proxyString, safeProfileId);
        if (resolvedProxy) {
          proxyOptions = resolvedProxy;
          currentProxyCleanup = cleanup;
        }
      }
      return buildPlaywrightLaunchOptions(deviceProfile, proxyOptions, { headless: false, viewport: null });
    };

    const launchBrowserInstance = async (opts) => {
      try {
        return await chromium.launchPersistentContext(userDataDir, { ...opts, channel: 'chrome' });
      } catch (err) {
        console.log('[Automation] Không tìm thấy Chrome, sử dụng Chromium mặc định...');
        const fallbackOpts = { ...opts };
        delete fallbackOpts.channel;
        return await chromium.launchPersistentContext(userDataDir, fallbackOpts);
      }
    };

    if (!browser) {
      cleanStaleLockFiles(userDataDir);

      let currentProxyToUse = accountData?.proxy || null;
      let launchOpts = await buildLaunchOptions(currentProxyToUse);

      try {
        browser = await launchBrowserInstance(launchOpts);
        browser._proxyCleanup = currentProxyCleanup;
      } catch (launchErr) {
        if (currentProxyCleanup) {
          await currentProxyCleanup().catch(() => {});
          currentProxyCleanup = null;
        }
        if (currentProxyToUse) {
          console.error('[Automation] Khởi động với proxy thất bại:', launchErr.message);
          cleanStaleLockFiles(userDataDir);
          throw new Error('Không thể khởi động trình duyệt qua proxy.');
        } else {
          throw launchErr;
        }
      }

      browser.proxyConfigStr = currentProxyToUse || '';

      // Tiêm toàn diện fingerprint phần cứng: CPU cores, RAM, GPU WebGL, Screen, Client Hints, WebDriver
      await injectDeviceFingerprint(browser, deviceProfile);

      browser.on('close', async () => {
        if (browser._proxyCleanup) {
          await browser._proxyCleanup().catch(() => {});
        }
        activeBrowsers.delete(safeProfileId);
      });
      activeBrowsers.set(safeProfileId, browser);
    }

    console.log(`[Automation] Starting task ${actionType} for profile ${safeProfileId}`);
    
    let pages = browser.pages();
    let page = pages.find(p => p.url().includes('facebook.com') && !p.isClosed()) || (pages.length > 0 ? pages[0] : await browser.newPage());
    await page.bringToFront();
    
    // Scheduled work must never submit credentials or retry a challenge.
    await health.verifySession(browser, page, accountData);
    page.on('framenavigated', frame => {
      if (frame !== page.mainFrame() || interrupted) return;
      const status = health.gateFromUrl(frame.url());
      if (status) {
        interrupted = health.hold(status);
        page.close().catch(() => {});
      }
    });
    const shouldStop = config.checkStop;
    config.checkStop = () => Boolean(interrupted || shouldStop?.());

    // Đóng các tab rác (about:blank, chrome://...) chỉ giữ lại tab Facebook chính
    for (const p of browser.pages()) {
      if (p !== page && !p.isClosed()) {
        const url = p.url();
        if (url === 'about:blank' || url.startsWith('chrome://') || !url.includes('facebook.com')) {
          await p.close().catch(() => {});
        }
      }
    }
    await page.bringToFront();

    const perform = async () => {
      switch (actionType) {
        case 'fb_farm_reels':
          await taskFbFarmReels(page, config, safeProfileId);
          break;
        case 'fb_buff_post': {
          const buffRes = await taskFbBuffPost(page, config, safeProfileId);
          console.log(`[Automation] Hoàn thành fb_buff_post cho ${safeProfileId}:`, buffRes);
          return {
            success: Boolean(buffRes?.success),
            profileId: safeProfileId,
            message: buffRes?.commentSkipped ? 'Bỏ qua bình luận vì chưa có nội dung phù hợp' : buffRes?.alreadyLiked ? 'Bài viết đã được thích từ trước' : 'Hoạt động thành công',
            liked: Boolean(buffRes?.liked),
            alreadyLiked: Boolean(buffRes?.alreadyLiked),
            commented: Boolean(buffRes?.commented),
            shared: Boolean(buffRes?.shared),
          };
        }
        case 'fb_auto_posts_interact': {
          const interactRes = await taskFbAutoPostsInteract(page, config, safeProfileId);
          console.log(`[Automation] Hoàn thành fb_auto_posts_interact cho ${safeProfileId}:`, interactRes);
          return {
            success: Boolean(interactRes?.success),
            profileId: safeProfileId,
            alreadyInteracted: Boolean(interactRes?.alreadyInteracted),
            needsReview: Boolean(interactRes?.needsReview),
            message: interactRes?.success ? 'Đã xác nhận tương tác' : 'Chưa xác nhận được tương tác',
            totalLikesDone: interactRes?.totalLikesDone || 0,
            totalCommentsDone: interactRes?.totalCommentsDone || 0,
            totalCost: interactRes?.totalCost || 0,
          };
        }
        case 'fb_auto_interact':
          await taskFbAutoInteract(page, config, safeProfileId);
          break;
        case 'fb_add_friends_group':
          await taskFbAddFriendsGroup(page, config, safeProfileId);
          break;
        case 'fb_invite_to_group':
          await taskFbInviteToGroup(page, config, safeProfileId);
          break;
        case 'fb_post_group':
          await taskFbPostGroup(page, config, safeProfileId);
          break;
        default:
          console.warn(`[Automation] Unknown task type: ${actionType}`);
          await safeWait(page, 2000);
      }

      console.log(`[Automation] Finished action for ${safeProfileId}`);
      return { success: true, profileId: safeProfileId, message: 'Hoạt động thành công' };
    };
    result = await perform();
    if (interrupted) throw Object.assign(interrupted, { partial: result });
    if (!page.isClosed()) await health.checkGate(page);
    return result;
  } catch (error) {
    const reason = interrupted || error;
    if (reason.accountStatus) await health.reportHold(accountData, reason.accountStatus, authContext);
    const message = reason.healthError ? reason.message : isNetworkOrProxyFailure(reason)
      ? 'Mất kết nối mạng hoặc proxy. Đã dừng lượt này.' : 'Không hoàn thành tác vụ. Hãy kiểm tra trình duyệt.';
    await logHistory(safeProfileId, actionType, '', message);
    return { ...result, ...error.partial, success: false, profileId: safeProfileId, error: message,
      accountStatus: reason.accountStatus, skipped: !!reason.healthError || isNetworkOrProxyFailure(reason) };
  } finally {
    console.log(`[Automation] Xong task cho ${safeProfileId}, tiến hành đóng trình duyệt...`);
    if (browser) {
      try {
        // Close extra pages first (not the main page, which may already be gone)
        try {
          const allPages = browser.pages ? browser.pages() : [];
          for (const p of allPages) {
            if (!p.isClosed()) {
              await p.close().catch(() => {});
            }
          }
        } catch (pageCloseErr) {
          // Browser may already be closed, ignore
        }
        await Promise.race([
          browser.close().catch(() => {}),
          new Promise(resolve => setTimeout(resolve, 5000))
        ]);
      } catch (e) {
        console.error(`[Automation] Lỗi khi đóng trình duyệt ${safeProfileId}:`, e);
      } finally {
        activeBrowsers.delete(safeProfileId);
      }
    }
  }
}

async function startAutomationTask(taskData) {
  const { taskId, actionType, profileIds, accounts, config, onProgress, authToken, workspaceId } = taskData;
  console.log(`[Automation] Starting Task ${taskId} with ${profileIds ? profileIds.length : 0} profiles`);
  
  if (!profileIds || profileIds.length === 0) {
    return { success: false, error: 'Chưa có tài khoản Facebook nào được chọn cho tác vụ này.' };
  }

  stopFlags.delete(taskId);
  runningTasks.add(taskId);
  taskProfileMap.set(taskId, new Set(profileIds));

  let globalLikesDone = 0;
  let globalCommentsDone = 0;

  const handleTaskProgress = (prog) => {
    if (prog.likesDelta) globalLikesDone += prog.likesDelta;
    if (prog.commentsDelta) globalCommentsDone += prog.commentsDelta;

    if (typeof onProgress === 'function') {
      try {
        onProgress({
          taskId,
          currentPostIndex: prog.currentPostIndex,
          totalPosts: prog.totalPosts,
          executedLikes: globalLikesDone,
          executedComments: globalCommentsDone,
          profileId: prog.profileId,
        });
      } catch (err) {
        console.warn('[Automation] Error invoking onProgress:', err.message);
      }
    }
  };

  try {
    const results = [];
    
    // Hỗ trợ chọn ngẫu nhiên tài khoản từ pool nick để tránh trùng lặp
    let activeProfiles = [...profileIds];
    if (config?.randomAccounts && Number(config?.accountsPerRun) > 0 && Number(config.accountsPerRun) < activeProfiles.length) {
      for (let i = activeProfiles.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [activeProfiles[i], activeProfiles[j]] = [activeProfiles[j], activeProfiles[i]];
      }
      activeProfiles = activeProfiles.slice(0, Number(config.accountsPerRun));
      console.log(`[Automation] Đã chọn ngẫu nhiên ${activeProfiles.length} tài khoản từ pool ${profileIds.length} nick.`);
    }

    // Giới hạn số trình duyệt mở cùng lúc để tránh treo máy (mặc định 3 hoặc theo cấu hình ví dụ 5)
    const concurrency = Number(config?.concurrency) > 0 ? Number(config.concurrency) : 3;
    
    const accountMap = new Map();
    if (Array.isArray(accounts)) {
      for (const acc of accounts) {
        if (acc.profileId) accountMap.set(acc.profileId, acc);
        if (acc.id) accountMap.set(acc.id, acc);
        if (acc.uid) accountMap.set(acc.uid, acc);
      }
    }

    let apiAccountsLoaded = false;
    const getAccount = async (pId) => {
      if (accountMap.has(pId)) return accountMap.get(pId);
      if (!apiAccountsLoaded) {
        apiAccountsLoaded = true;
        try {
          const apiUrl = process.env.API_URL || 'https://topify.vn/api';
          const headers = {};
          if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
          if (workspaceId) headers['x-workspace-id'] = workspaceId;
          const res = await fetch(`${apiUrl}/facebook-accounts`, { headers });
          if (res.ok) {
            const apiAccounts = await res.json();
            if (Array.isArray(apiAccounts)) {
              for (const a of apiAccounts) {
                if (a.profileId) accountMap.set(a.profileId, a);
                if (a.id) accountMap.set(a.id, a);
                if (a.uid) accountMap.set(a.uid, a);
              }
            }
          }
        } catch (err) {
          console.warn('[Automation] Error fetching accounts from API:', err.message);
        }
      }
      return accountMap.get(pId) || null;
    };

    const totalBatches = Math.ceil(activeProfiles.length / concurrency);
    for (let i = 0; i < activeProfiles.length; i += concurrency) {
      if (stopFlags.has(taskId)) {
        console.log(`[Automation] Task ${taskId} was stopped.`);
        break;
      }
      
      const chunk = activeProfiles.slice(i, i + concurrency);
      const currentBatch = Math.floor(i / concurrency) + 1;
      console.log(`[Automation] Chạy Batch ${currentBatch}/${totalBatches} (${chunk.length} tài khoản)...`);
      
      const promises = chunk.map(async (profileId) => {
        if (stopFlags.has(taskId)) {
          return { success: false, profileId, error: 'Task stopped by user' };
        }
        const accData = await getAccount(profileId);
        const profileConfig = {
          ...config,
          taskId,
          currentBatch,
          totalBatches,
          checkStop: () => stopFlags.has(taskId),
          onProgress: handleTaskProgress,
        };
        try {
          return await health.exclusive(accData?.profileId, async () => {
            const auth = { authToken, workspaceId };
            await health.preflight(accData, auth);
            if (stopFlags.has(taskId)) return { success: false, profileId, error: 'Task stopped by user' };
            return runAutomationStub(profileId, actionType, profileConfig, accData, auth);
          });
        } catch (err) {
          return { success: false, profileId, skipped: true, accountStatus: err.accountStatus,
            error: err.healthError ? err.message : 'Không thể kiểm tra hồ sơ.' };
        }
      });

      const chunkResults = await Promise.all(promises);
      results.push(...chunkResults);
      
      // Đợi 3 giây giữa các batch để giải phóng RAM & hạ nhiệt CPU trước khi mở batch tiếp theo
      if (i + concurrency < activeProfiles.length) {
        await new Promise(resolve => setTimeout(resolve, 3000));
      }
    }

    const totalLikesExecuted = results.reduce((sum, r) => sum + (r.totalLikesDone || 0), 0);
    const totalCommentsExecuted = results.reduce((sum, r) => sum + (r.totalCommentsDone || 0), 0);

    const allSkipped = results.length > 0 && results.every(r => r.skipped);
    return {
      success: !allSkipped,
      ...(allSkipped && { error: results[0].error }),
      results,
      totalLikesExecuted: Math.max(totalLikesExecuted, globalLikesDone),
      totalCommentsExecuted: Math.max(totalCommentsExecuted, globalCommentsDone),
    };
  } finally {
    runningTasks.delete(taskId);
    taskProfileMap.delete(taskId);
    stopFlags.delete(taskId);
  }
}

function buildScanNavigationUrl(rawUrl) {
  let clean = String(rawUrl || '').trim();
  if (!clean) return '';
  if (!/^https?:\/\//i.test(clean)) {
    clean = /^(?:[\w-]+\.)*(?:facebook\.com|fb\.com)(?:\/|$)/i.test(clean)
      ? 'https://' + clean : 'https://www.facebook.com/' + clean.replace(/^\/+/, '');
  }
  try {
    const parsed = new URL(clean);
    if (!/(^|\.)(facebook|fb)\.com$/i.test(parsed.hostname) || parsed.port || parsed.username || parsed.password) return '';
    if (parsed.pathname === '/profile.php') {
      const id = parsed.searchParams.get('id');
      return id && /^\d+$/.test(id) ? 'https://www.facebook.com/' + id + '/' : '';
    }
    if (parsed.pathname.includes('/groups/')) {
      const m = parsed.pathname.match(/\/groups\/([^/?#]+)/i);
      const slug = m ? m[1] : '';
      const base = slug ? `https://www.facebook.com/groups/${slug}/` : `${parsed.origin}${parsed.pathname}`;
      return `${base}?sorting_setting=CHRONOLOGICAL`;
    }
    return ('https://www.facebook.com' + parsed.pathname).replace(/\/+$/, '') + '/';
  } catch {
    return '';
  }
}

function cleanScannedPostUrl(rawUrl, fallbackBaseUrl) {
  if (!rawUrl) return fallbackBaseUrl;
  try {
    const parsed = new URL(rawUrl, fallbackBaseUrl);
    const storyFbid = parsed.searchParams.get('story_fbid') || parsed.searchParams.get('fbid');
    const entityId = parsed.searchParams.get('id');

    if (
      parsed.pathname.includes('permalink.php') ||
      parsed.pathname.includes('story.php') ||
      parsed.pathname.includes('photo.php') ||
      storyFbid !== null
    ) {
      const retained = [];
      if (storyFbid) retained.push(`story_fbid=${encodeURIComponent(storyFbid)}`);
      if (entityId && entityId !== storyFbid) retained.push(`id=${encodeURIComponent(entityId)}`);
      return `${parsed.origin}${parsed.pathname}${retained.length > 0 ? '?' + retained.join('&') : ''}`;
    }

    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return String(rawUrl).split('?')[0];
  }
}

async function extractPostsFromLoadedPage(page, baseUrl, limit = 5, maxAgeHours = DEFAULT_MAX_POST_AGE_HOURS) {
  const collected = [];
  const seenKeys = new Set();
  const unknownKeys = new Set();
  const filteredOldKeys = new Set();
  const resolvedMaxAgeHours = Number(maxAgeHours) > 0 ? Number(maxAgeHours) : 0;

  const rawTitle = await page.title().catch(() => '');
  const cleanPageName = rawTitle.replace(/\s*\|\s*Facebook$/i, '').trim() || 'Facebook';

  const avatarUrl = await page.evaluate(() => {
    const img = document.querySelector('image[*|href], svg image, div[role="main"] img');
    if (!img) return null;
    return img.getAttribute('xlink:href') || img.src || null;
  }).catch(() => null);

  for (let scroll = 0; scroll < 5; scroll++) {
    if (page.url().includes('/login') || page.url().includes('checkpoint')) {
      break;
    }

    const articles = await page.evaluate(() => {
      const items = [];
      const arts = Array.from(document.querySelectorAll('div[role="article"]'));

      for (const art of arts) {
        // Ignore nested comment articles inside a parent post
        if (art.parentElement && art.parentElement.closest('div[role="article"]')) continue;
        const artAria = (art.getAttribute('aria-label') || '').toLowerCase();
        if (artAria.includes('bình luận') || artAria.includes('comment')) continue;

        const ownLinks = Array.from(art.querySelectorAll('a')).filter(
          (a) => a.closest('div[role="article"]') === art
        );

        const links = ownLinks
          .map((a) => a.href)
          .filter(
            (h) =>
              h &&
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

        if (links.length === 0) continue;

        const textNodes = Array.from(art.querySelectorAll('div[dir="auto"]'))
          .filter((e) => e.closest('div[role="article"]') === art)
          .map((e) => (e.textContent || '').trim())
          .filter((t) => t.length > 5);

        const uniqueTexts = [];
        for (const t of textNodes) {
          if (!uniqueTexts.some((u) => u.includes(t) || t.includes(u))) {
            uniqueTexts.push(t);
          }
        }
        const content = uniqueTexts.join('\n\n');

        const imgs = Array.from(art.querySelectorAll('img'))
          .filter((img) => img.closest('div[role="article"]') === art)
          .map((img) => img.src)
          .filter((s) => s && s.startsWith('https://') && !s.includes('emoji.php') && !s.includes('rsrc.php') && !s.includes('static.xx.fbcdn'));

        // Extract post timestamp candidates exclusively within the article's own scope
        const dateCandidates = [];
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
          const h = a.href || '';
          return (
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
        });

        for (const dl of dateLinks) {
          const aria = dl.getAttribute('aria-label');
          const title = dl.getAttribute('title');
          const labelled = dl.getAttribute('aria-labelledby');
          const txt = (dl.innerText || dl.textContent || '').trim();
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

        items.push({
          mainLink: links[0],
          content: content || 'Bài viết trên Facebook',
          mediaUrl: imgs[0] || null,
          dateCandidates, headerDates,
        });
      }
      return items;
    });

    for (const item of articles) {
      const cleanLink = cleanScannedPostUrl(item.mainLink, baseUrl);
      const isPostLink =
        cleanLink &&
        cleanLink !== baseUrl &&
        (cleanLink.includes('/posts/') ||
          cleanLink.includes('/permalink/') ||
          cleanLink.includes('/photos/') ||
          cleanLink.includes('/videos/') ||
          cleanLink.includes('/reel/') ||
          cleanLink.includes('/reels/') ||
          cleanLink.includes('permalink.php') ||
          cleanLink.includes('story_fbid'));

      if (!isPostLink || seenKeys.has(cleanLink)) continue;

      const primary = pickBestPostDate(item.dateCandidates || []);
      const { date: parsedDate, known: postedAtKnown } = primary.known
        ? primary : pickBestPostDate(item.headerDates || []);
      const safeDate = parsedDate || new Date();

      // React can populate the timestamp after the link. Recheck unknowns on the next scroll.
      if (resolvedMaxAgeHours && resolvedMaxAgeHours > 0 && !postedAtKnown) {
        unknownKeys.add(cleanLink);
        continue;
      }
      unknownKeys.delete(cleanLink);
      seenKeys.add(cleanLink);
      if (resolvedMaxAgeHours && resolvedMaxAgeHours > 0 && !isPostWithinMaxAge(safeDate, resolvedMaxAgeHours, postedAtKnown)) {
        filteredOldKeys.add(cleanLink);
        continue;
      }

      const matchId = cleanLink.match(/\/(posts|permalink|photos|videos|reel|reels)\/([^/?#]+)/i);
      const postId = matchId ? matchId[2] : `fb_local_${Date.now()}_${collected.length + 1}`;

      collected.push({
        id: postId,
        externalId: postId,
        url: cleanLink,
        content: item.content,
        mediaUrl: item.mediaUrl,
        likesCount: 0,
        commentsCount: 0,
        sharesCount: 0,
        postedAt: safeDate.toISOString(),
        postedAtKnown,
      });

      if (collected.length >= limit) break;
    }

    if (collected.length >= limit) break;
    await page.mouse.wheel(0, 1600).catch(() => {});
    await safeWait(page, 1800);
  }

  return {
    pageName: cleanPageName,
    avatarUrl,
    posts: collected.slice(0, limit),
    filteredOutOldCount: filteredOldKeys.size,
    unknownTimeCount: unknownKeys.size,
  };
}

function emptyScanResult(res, hours, source) {
  const base = { ...res, source, posts: [] };
  if (res.unknownTimeCount) {
    return { ...base, success: false, error: `Chưa đọc được giờ đăng của ${res.unknownTimeCount} bài.` };
  }
  if (res.filteredOutOldCount) {
    return { ...base, success: true, noRecentPosts: true,
      message: `Chỉ đọc được ${res.filteredOutOldCount} bài ngoài khoảng ${hours}h.` };
  }
  return { ...base, success: false, error: 'Không đọc được bài nào trên trang hoặc nhóm.' };
}

/**
 * Quét bài viết mới trực tiếp từ trình duyệt Playwright cục bộ (IP dân cư / Profile LIVE).
 * Chỉ đọc bằng phiên cục bộ sẵn có hoặc trình duyệt công khai. Không tự đăng nhập để quét.
 */
async function scanFacebookPostsLocal({
  targetUrl,
  limit = 5,
  maxAgeHours = DEFAULT_MAX_POST_AGE_HOURS,
  accounts = [], authToken, workspaceId,
} = {}) {
  const navUrl = buildScanNavigationUrl(targetUrl);
  if (!navUrl) {
    return { success: false, posts: [], error: 'URL mục tiêu không hợp lệ' };
  }
  const resolvedMaxAgeHours = maxAgeHours === undefined ? DEFAULT_MAX_POST_AGE_HOURS : (Number(maxAgeHours) || 0);

  console.log(`[LocalScan] Bắt đầu quét bài viết cục bộ (<= ${resolvedMaxAgeHours}h) cho: ${navUrl}`);

  const liveAccounts = Array.isArray(accounts)
    ? accounts.filter(a => a && a.status === 'LIVE')
    : [];
  const profileId = a => a.profileId || a.id || (a.uid ? 'profile_' + a.uid : '');
  const available = liveAccounts.filter(a => !activeBrowsers.get(profileId(a))?.manualSession);
  const chosen = available.find(a => activeBrowsers.has(profileId(a)))
    || available.find(a => {
      const id = profileId(a);
      return id && /^[a-z0-9_-]+$/i.test(id) && fs.existsSync(path.join(os.homedir(), '.autopost', 'profiles', id));
    });
  const session = chosen && await health.exclusive(chosen.profileId, async () => {
    const auth = { authToken, workspaceId };
    await health.preflight(chosen, auth);
    return scanProfile(chosen, navUrl, limit, resolvedMaxAgeHours, auth);
  }).catch(err => ({ success: false, posts: [], error: err.healthError ? err.message : 'Không đọc được hồ sơ.' }));
  if (session?.success) return session;
  const result = await scanPublic(navUrl, limit, resolvedMaxAgeHours);
  return result || session || { success: false, posts: [], error: 'Không đọc được bài công khai hoặc phiên đăng nhập.' };
}

async function scanPublic(navUrl, limit, resolvedMaxAgeHours) {
  let anonymousBrowser = null;
  let anonymousResult = null;
  try {
    const launchOpts = {
      headless: true,
      ignoreDefaultArgs: ['--enable-automation'],
      args: [
        ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-setuid-sandbox'] : []),
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled',
      ],
    };
    try {
      anonymousBrowser = await chromium.launch({ ...launchOpts, channel: 'chrome' });
    } catch {
      anonymousBrowser = await chromium.launch(launchOpts);
    }

    const ctx = await anonymousBrowser.newContext({
      viewport: { width: 1280, height: 1800 },
      locale: 'vi-VN',
      timezoneId: 'Asia/Ho_Chi_Minh',
    });
    const page = await ctx.newPage();
    await page.goto(navUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await safeWait(page, 2500);
    await dismissFacebookPopups(page);

    if (!page.url().includes('/login') && !page.url().includes('checkpoint')) {
      const res = await extractPostsFromLoadedPage(page, navUrl, limit, resolvedMaxAgeHours);
      anonymousResult = res.posts.length
        ? { ...res, success: true, noRecentPosts: false, source: 'local_playwright' }
        : emptyScanResult(res, resolvedMaxAgeHours, 'local_playwright');
    }
  } catch (err) {
    console.warn('[LocalScan] Lỗi quét công khai:', err.message);
  } finally {
    if (anonymousBrowser) {
      await anonymousBrowser.close().catch(() => {});
    }
  }

  return anonymousResult;
}

async function scanProfile(chosenAcc, navUrl, limit, resolvedMaxAgeHours, auth) {
  const safeProfileId = chosenAcc.profileId || chosenAcc.id || (chosenAcc.uid ? `profile_${chosenAcc.uid}` : `profile_${Date.now()}`);
  let browser = activeBrowsers.get(safeProfileId);
  let openedTempBrowser = false;

  try {
    if (!browser) {
      const userDataDir = path.join(os.homedir(), '.autopost', 'profiles', safeProfileId);
      const deviceProfile = getOrCreateDeviceProfile(safeProfileId, userDataDir);
      cleanStaleLockFiles(userDataDir);

      let proxyOptions = null;
      let proxyCleanup = null;

      if (chosenAcc.proxy) {
        const { proxyOptions: resolvedProxy, cleanup } = await prepareProxyForBrowser(chosenAcc.proxy, safeProfileId);
        if (resolvedProxy) {
          proxyOptions = resolvedProxy;
          proxyCleanup = cleanup;
        }
      }

      const opts = buildPlaywrightLaunchOptions(deviceProfile, proxyOptions, {
        headless: true,
        viewport: { width: 1280, height: 1800 },
      });

      try {
        try {
          browser = await chromium.launchPersistentContext(userDataDir, { ...opts, channel: 'chrome' });
        } catch {
          const fallbackOpts = { ...opts };
          delete fallbackOpts.channel;
          browser = await chromium.launchPersistentContext(userDataDir, fallbackOpts);
        }
      } catch (launchErr) {
        if (proxyCleanup) await proxyCleanup().catch(() => {});
        throw launchErr;
      }

      browser._proxyCleanup = proxyCleanup;
      openedTempBrowser = true;
      await injectDeviceFingerprint(browser, deviceProfile);
    }

    if (!openedTempBrowser && (browser.proxyConfigStr || '') !== (chosenAcc.proxy || '')) return null;
    await health.identity(browser, chosenAcc);
    const page = await browser.newPage();
    try {
      const response = await page.goto(navUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      if (!response?.ok()) return null;
      await safeWait(page, 2500);
      await health.checkGate(page);
      await health.identity(browser, chosenAcc);
      await dismissFacebookPopups(page);

      const res = await extractPostsFromLoadedPage(page, navUrl, limit, resolvedMaxAgeHours);
      await health.checkGate(page);
      if (res.posts.length > 0) {
        console.log(`[LocalScan] ✅ Quét thành công ${res.posts.length} bài trong ${resolvedMaxAgeHours}h qua profile [${safeProfileId}].`);
        return {
          success: true,
          pageName: res.pageName,
          avatarUrl: res.avatarUrl,
          posts: res.posts,
          filteredOutOldCount: res.filteredOutOldCount,
          noRecentPosts: false,
          source: 'local_playwright_auth',
        };
      }
      return emptyScanResult(res, resolvedMaxAgeHours, 'local_playwright_auth');
    } finally {
      await page.close().catch(() => {});
    }
  } catch (err) {
    if (err.accountStatus) await health.reportHold(chosenAcc, err.accountStatus, auth);
    return { success: false, posts: [], error: err.healthError ? err.message : 'Không thể kết nối phiên Facebook.' };
  } finally {
    if (openedTempBrowser && browser) {
      const cleanup = browser._proxyCleanup;
      await browser.close().catch(() => {});
      if (cleanup) await cleanup().catch(() => {});
    }
  }
}

module.exports = { extractPostsFromLoadedPage, emptyScanResult, startAutomationTask, stopTask, getRunningTasks, scanFacebookPostsLocal };
