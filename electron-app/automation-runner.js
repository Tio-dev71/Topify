const { chromium } = require('playwright');
const path = require('path');
const os = require('os');
const fs = require('fs');
const {
  activeBrowsers,
  launchFacebookProfile,
  prepareProxyForBrowser,
  isNetworkOrProxyFailure,
  dismissFacebookPopups,
  buildPlaywrightLaunchOptions,
} = require('./playwright-runner');
const { getOrCreateDeviceProfile, injectDeviceFingerprint } = require('./device-fingerprint');
const {
  DEFAULT_MAX_POST_AGE_HOURS,
} = require('./fb-post-time');
const { extractPostsFromLoadedPage } = require('./facebook-feed');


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
      const post = parsed.pathname.match(/^\/groups\/[^/]+\/(?:posts|permalink)\/([\w-]+)\/?$/i)?.[1] ||
        parsed.searchParams.get('multi_permalinks');
      if (post && /^[\w-]+$/.test(post)) return base + 'permalink/' + post + '/';
      return base + '?sorting_setting=CHRONOLOGICAL';
    }
    return ('https://www.facebook.com' + parsed.pathname).replace(/\/+$/, '') + '/';
  } catch {
    return '';
  }
}

const directPost = url => /^\/share\/p\/|^\/groups\/[^/]+\/(?:permalink|posts)\//i.test(new URL(url).pathname);

function emptyScanResult(res, hours, source) {
  const base = { ...res, source, posts: [] };
  const label = source === 'local_playwright_auth' ? 'Phiên đã đăng nhập' : 'Trình duyệt công khai';
  if (res.skippedCount) return { ...base, success: true };
  if (res.unknownTimeCount) {
    return { ...base, success: false, error: `${label} chưa đọc được giờ đăng của ${res.unknownTimeCount} bài.` };
  }
  if (res.filteredOutOldCount) {
    return { ...base, success: true, noRecentPosts: true,
      message: `Chỉ đọc được ${res.filteredOutOldCount} bài ngoài khoảng ${hours}h.` };
  }
  const why = res.blocked ? 'Facebook đang hiển thị hộp thoại đăng nhập.'
    : res.containers ? 'Có nội dung nhưng thiếu liên kết bài viết hợp lệ.' : 'Chưa thấy bài viết hiển thị.';
  return { ...base, success: false, error: label + ' đọc được 0 bài sau ' + res.scrolls + ' lần cuộn. ' + why };
}

/**
 * Quét bài viết mới trực tiếp từ trình duyệt Playwright cục bộ (IP dân cư / Profile LIVE).
 * Chỉ đọc bằng phiên cục bộ sẵn có hoặc trình duyệt công khai. Không tự đăng nhập để quét.
 */
async function scanFacebookPostsLocal({
  targetUrl,
  limit = 5,
  maxAgeHours = DEFAULT_MAX_POST_AGE_HOURS,
  accounts = [], authToken, workspaceId, fullWindow, skip, onProgress,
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
  const options = {
    fullWindow: fullWindow === true,
    skip: Array.isArray(skip) ? skip.filter(x => typeof x === 'string') : [],
    progress: data => onProgress?.({ ...data, source: 'local_playwright_auth' }),
  };
  const matches = a => !!a.profileId && /^[a-zA-Z0-9_-]+$/.test(a.profileId);
  const available = liveAccounts.filter(matches);
  // Use one authorized profile. A manual window is read in a separate tab only.
  const opened = available.filter(a => {
    const ctx = activeBrowsers.get(a.profileId);
    return ctx && (ctx.proxyConfigStr || '') === (a.proxy || '');
  });
  const chosen = opened.find(a => activeBrowsers.get(a.profileId).pages().some(page =>
    buildScanNavigationUrl(page.url()) === navUrl
  )) || opened[0] || available.find(a => fs.existsSync(path.join(os.homedir(), '.autopost', 'profiles', a.profileId, 'Default', 'Preferences')));
  const session = chosen && await health.exclusive(chosen.profileId, async () => {
    const auth = { authToken, workspaceId };
    await health.preflight(chosen, auth);
    return scanProfile(chosen, navUrl, limit, resolvedMaxAgeHours, auth, options);
  }).catch(err => ({ success: false, posts: [], stopScan: !!err.accountStatus, error: err.healthError ? err.message : 'Không đọc được hồ sơ.' }));
  if (session?.success || session?.stopScan) return session;
  const priorMessage = session?.error || (available.length
    ? 'Máy này chưa có hồ sơ Chrome đã lưu của tài khoản LIVE.' : 'Chưa có hồ sơ Facebook LIVE sẵn sàng.');
  const result = await scanPublic(navUrl, limit, resolvedMaxAgeHours, {
    ...options, progress: data => onProgress?.({ ...data, source: 'local_playwright' }),
  });
  if (result?.success) return { ...result, priorMessage };
  return { success: false, posts: [], stopScan: directPost(navUrl), error: priorMessage + ' ' + (result?.error || 'Không đọc được bài công khai.') };
}

async function scanPublic(navUrl, limit, resolvedMaxAgeHours, options) {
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

    if (health.gateFromUrl(page.url())) {
      return { success: false, posts: [], error: 'Facebook yêu cầu đăng nhập để xem nội dung công khai.' };
    }
    if (/^https:\/\/(?:[a-z0-9-]+\.)*facebook\.com\//i.test(page.url())) {
      const res = await extractPostsFromLoadedPage(page, navUrl, limit, resolvedMaxAgeHours, options);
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

async function scanProfile(account, navUrl, limit, hours, auth, options) {
  const existing = activeBrowsers.get(account.profileId);
  if (existing && (existing.proxyConfigStr || '') !== (account.proxy || '')) {
    return { success: false, posts: [], error: 'Proxy của cửa sổ đang mở khác cấu hình hồ sơ.' };
  }
  const browser = existing || await launchFacebookProfile(account.profileId, account.proxy, { temporary: true });
  let page;
  try {
    await health.identity(browser, account);
    page = await browser.newPage();
    const response = await page.goto(navUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await health.checkGate(page);
    if (!response?.ok()) return { success: false, posts: [], error: 'Phiên Facebook không tải được trang hoặc nhóm.' };
    await safeWait(page, 1500);
    const check = async () => {
      await health.checkGate(page);
      await health.identity(browser, account);
      const target = new URL(navUrl);
      const current = new URL(page.url());
      if (target.pathname.startsWith('/groups/') && !current.pathname.startsWith('/groups/')) {
        throw Object.assign(new Error('Facebook đã chuyển khỏi nhóm cần quét.'), { healthError: true });
      }
    };
    let res = await extractPostsFromLoadedPage(page, navUrl, limit, hours, { ...options, check });
    // The chronological view can be empty even when the normal group feed is visible.
    // Reuse this tab once, only for a confirmed session and a completely unreadable feed.
    if (!res.readCount && !res.blocked && new URL(navUrl).searchParams.has('sorting_setting')) {
      await check();
      const standard = navUrl.split('?')[0];
      const response = await page.goto(standard, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await check();
      if (response?.ok()) {
        const offset = res.scrolls;
        res = await extractPostsFromLoadedPage(page, standard, limit, hours, {
          ...options, check,
          progress: data => options.progress?.({ ...data, scrolls: offset + data.scrolls, standard: true }),
        });
        res.scrolls += offset;
      }
    }
    await check();
    return res.posts.length
      ? { ...res, success: true, noRecentPosts: false, source: 'local_playwright_auth' }
      : emptyScanResult(res, hours, 'local_playwright_auth');
  } catch (err) {
    if (err.accountStatus) await health.reportHold(account, err.accountStatus, auth);
    return { success: false, posts: [], stopScan: !!err.accountStatus,
      error: err.healthError ? err.message : 'Không thể đọc phiên Facebook. Kiểm tra tab quét, mạng và proxy.' };
  } finally {
    if (!existing) await browser.close().catch(() => {});
    else if (page) await page.close().catch(() => {});
  }
}

module.exports = { extractPostsFromLoadedPage, emptyScanResult, startAutomationTask, stopTask, getRunningTasks, scanFacebookPostsLocal };
