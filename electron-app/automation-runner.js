const { chromium } = require('playwright');
const path = require('path');
const os = require('os');
const fs = require('fs');
const {
  activeBrowsers,
  parseProxy,
  prepareProxyForBrowser,
  isNetworkOrProxyFailure,
  generateFingerprint,
  generateTOTP,
  parseCookies,
  cleanStaleLockFiles,
  dismissFacebookPopups,
  checkFacebookLoggedIn,
  waitAndCheckFacebookLoggedIn,
  buildPlaywrightLaunchOptions,
  humanTypeIntoInput,
  detectHumanVerificationGate,
  syncCookiesToApi
} = require('./playwright-runner');
const { getOrCreateDeviceProfile, injectDeviceFingerprint } = require('./device-fingerprint');
const {
  DEFAULT_MAX_POST_AGE_HOURS,
  extractPostDedupeKeys,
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
    if (b) {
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


async function safePageEvaluate(page, fn, ...args) {
  let retries = 3;
  while (retries > 0) {
    try {
      return await page.evaluate(fn, ...args);
    } catch (e) {
      if (e.message && e.message.includes('Execution context was destroyed')) {
        retries--;
        if (retries === 0) throw e;
        await new Promise(r => setTimeout(r, 1000));
      } else {
        throw e;
      }
    }
  }
}

async function safePageEvaluateHandle(page, fn, ...args) {
  let retries = 3;
  while (retries > 0) {
    try {
      return await page.evaluateHandle(fn, ...args);
    } catch (e) {
      if (e.message && e.message.includes('Execution context was destroyed')) {
        retries--;
        if (retries === 0) throw e;
        await new Promise(r => setTimeout(r, 1000));
      } else {
        throw e;
      }
    }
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

/**
 * Đảm bảo tài khoản đã đăng nhập 100% tự động
 * 1. Tự động nạp Cookie đã lưu vào browser context
 * 2. Nếu Cookie chưa có hoặc hết hạn -> Tự động chạy kịch bản Auto-login (UID, Password, 2FA TOTP)
 */
async function ensureFacebookAuthenticated(browser, page, accountData, profileId, authContext = {}) {
  const { authToken, workspaceId } = authContext || {};
  console.log(`[Automation] Kiểm tra phiên đăng nhập Facebook cho profile ${profileId}...`);

  // Bước 1: Chỉ nạp Cookie từ DB nếu profile Chrome hiện tại CHƯA có c_user VÀ cookie DB có c_user hợp lệ
  if (accountData?.cookie) {
    const existingCookies = await browser.cookies('https://www.facebook.com').catch(() => []);
    const alreadyHasSession = existingCookies.some(c => c.name === 'c_user' && c.value && String(c.value).trim() !== '');
    const cookiesToInject = parseCookies(accountData.cookie, '.facebook.com');
    const dbCookieHasSession = cookiesToInject.some(c => c.name === 'c_user' && c.value && String(c.value).trim() !== '');
    if (!alreadyHasSession && dbCookieHasSession) {
      console.log(`[Automation] Tự động nạp ${cookiesToInject.length} cookie phiên hợp lệ cho profile ${profileId}...`);
      try {
        await browser.addCookies(cookiesToInject);
      } catch (err) {
        console.warn(`[Automation] Lỗi khi nạp cookie cho ${profileId}:`, err.message);
      }
    } else if (cookiesToInject.length > 0 && !dbCookieHasSession) {
      console.log(`[Automation] Bỏ qua cookie DB cho profile ${profileId} vì không chứa c_user (giữ nguyên phiên Chrome cục bộ).`);
    }
  }

  // Bước 2: Tải trang Facebook với cơ chế tự động thử lại khi mạng chập chờn
  const loadFacebook = async () => {
    if (page.url() === 'about:blank' || !page.url().includes('facebook.com')) {
      await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 40000 });
    } else {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 40000 });
    }
  };

  try {
    await loadFacebook();
  } catch (loadErr) {
    if (isNetworkOrProxyFailure(loadErr)) {
      console.warn(`[Automation] Lỗi tải trang Facebook lần 1 (${loadErr.message}), thử lại sau 2 giây...`);
      await safeWait(page, 2000);
      await loadFacebook();
    } else {
      throw loadErr;
    }
  }

  await safeWait(page, 2000);
  await dismissFacebookPopups(page);

  // Bước 3: Kiểm tra đã đăng nhập chưa (chờ tối đa 8s nếu mạng proxy chậm chưa hydrate React UI)
  let isAuthed = await waitAndCheckFacebookLoggedIn(browser, page, 8000);
  if (isAuthed) {
    console.log(`[Automation] Profile ${profileId} đã đăng nhập thành công (Session/Cookie hợp lệ).`);
    await syncCookiesToApi(browser, accountData?.id, authToken, workspaceId);
    return true;
  }

  // Bước 4: Nếu chưa đăng nhập, chạy kịch bản Auto-login bằng UID + Password + 2FA
  const uid = accountData?.uid;
  const password = accountData?.password;

  if (!uid || !password) {
    throw new Error(`Profile ${profileId} chưa đăng nhập và không có thông tin UID/Mật khẩu để tự động đăng nhập.`);
  }

  console.log(`[Automation] Profile ${profileId} chưa có phiên đăng nhập hợp lệ. Bắt đầu Auto-login với UID: ${uid}...`);

  // Xử lý form đăng nhập hoặc CAA Remembered Profile
  // 1. Kiểm tra nếu hộp thoại mật khẩu đã mở sẵn trên màn hình
  const passInputDirect = page.locator('input[type="password"], input[name="pass"], #pass').first();
  const isDirectPassVisible = await passInputDirect.isVisible({ timeout: 2000 }).catch(() => false);

  if (isDirectPassVisible) {
    console.log(`[Automation] Phát hiện hộp thoại mật khẩu cho tài khoản đã lưu ${uid}, đang nhập mật khẩu...`);
    await humanTypeIntoInput(page, passInputDirect, password);
  } else {
    let emailInput = page.locator('input[name="email"], #email, input[autocomplete="username"]').first();
    let hasEmail = await emailInput.isVisible({ timeout: 2500 }).catch(() => false);

    // Ưu tiên kiểm tra nút "Continue / Tiếp tục" ở màn hình nhớ tài khoản (CAA) trước
    if (!hasEmail) {
      const continueBtn = page.locator(
        'div[role="button"]:has-text("Continue"), ' +
        'div[role="button"]:has-text("Tiếp tục"), ' +
        'button:has-text("Continue"), ' +
        'button:has-text("Tiếp tục"), ' +
        'div[aria-label*="Continue"], ' +
        'div[aria-label*="Tiếp tục"]'
      ).first();

      if (await continueBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
        console.log(`[Automation] Phát hiện màn hình tài khoản đã lưu, nhấp "Tiếp tục" cho ${profileId}...`);
        await continueBtn.click({ force: true });
        await safeWait(page, 3000);
        if (await waitAndCheckFacebookLoggedIn(browser, page, 6000)) {
          console.log(`[Automation] Đăng nhập thành công sau khi bấm Continue cho ${profileId}!`);
          await syncCookiesToApi(browser, accountData?.id, authToken, workspaceId);
          return true;
        }
        hasEmail = await emailInput.isVisible({ timeout: 2000 }).catch(() => false);
      }
    }

    if (!hasEmail && !(await passInputDirect.isVisible({ timeout: 1000 }).catch(() => false))) {
      const otherProfileBtn = page.locator(
        'div[role="button"]:has-text("Use another profile"), ' +
        'div[role="button"]:has-text("Dùng trang cá nhân khác"), ' +
        'div[role="button"]:has-text("Đăng nhập bằng tài khoản khác"), ' +
        'div[aria-label*="another profile"], ' +
        'div[aria-label*="trang cá nhân khác"]'
      ).first();

      if (await otherProfileBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
        console.log(`[Automation] Nhấp "Dùng trang cá nhân khác" cho profile ${profileId}...`);
        await otherProfileBtn.click();
        await page.waitForSelector('input[name="email"], #email, input[autocomplete="username"], input[type="password"], input[name="pass"]', { timeout: 8000 }).catch(() => {});
        hasEmail = await emailInput.isVisible({ timeout: 2500 }).catch(() => false);
      }
    }

    if (hasEmail) {
      console.log(`[Automation] Điền tài khoản và mật khẩu cho UID ${uid}...`);
      await humanTypeIntoInput(page, emailInput, uid);
      await safeWait(page, 450 + Math.random() * 350);
      const passInput = page.locator('input[type="password"], input[name="pass"], #pass').first();
      await humanTypeIntoInput(page, passInput, password);
    } else if (await passInputDirect.isVisible({ timeout: 1500 }).catch(() => false)) {
      console.log(`[Automation] Điền mật khẩu vào form đã nhớ UID cho ${uid}...`);
      await humanTypeIntoInput(page, passInputDirect, password);
    } else {
      await page.goto('https://www.facebook.com/login/', { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForSelector('input[name="email"], #email, input[autocomplete="username"], input[type="password"], input[name="pass"]', { timeout: 10000 }).catch(() => {});
      await safeWait(page, 1500);

      if (await waitAndCheckFacebookLoggedIn(browser, page, 5000)) {
        console.log(`[Automation] Đã tự động đăng nhập khi mở /login cho ${profileId}!`);
        await syncCookiesToApi(browser, accountData?.id, authToken, workspaceId);
        return true;
      }

      emailInput = page.locator('input[name="email"], #email, input[autocomplete="username"]').first();
      if (await emailInput.isVisible({ timeout: 4000 }).catch(() => false)) {
        await humanTypeIntoInput(page, emailInput, uid);
        await safeWait(page, 450 + Math.random() * 350);
        const passInput = page.locator('input[type="password"], input[name="pass"], #pass').first();
        await humanTypeIntoInput(page, passInput, password);
      } else if (await passInputDirect.isVisible({ timeout: 2000 }).catch(() => false)) {
        await humanTypeIntoInput(page, passInputDirect, password);
      } else if (page.url().includes('checkpoint')) {
        throw new Error(`Tài khoản ${uid} đang bị Checkpoint trên Facebook.`);
      } else {
        throw new Error(`Không tìm thấy form đăng nhập Facebook cho profile ${profileId} (URL: ${page.url()})`);
      }
    }
  }

  await safeWait(page, 700 + Math.random() * 350);

  // Bấm nút đăng nhập
  const submitBtn = page.locator(
    'button[name="login"], ' +
    'button[type="submit"], ' +
    'button[data-loginbutton="true"], ' +
    '[data-testid="royal_login_button"], ' +
    '#loginbutton, ' +
    'button:has-text("Đăng nhập"), ' +
    'button:has-text("Log in"), ' +
    'button:has-text("Log In"), ' +
    'div[role="button"]:has-text("Đăng nhập"), ' +
    'div[role="button"]:has-text("Log In")'
  ).first();

  if (await submitBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
    await submitBtn.click({ timeout: 5000 }).catch(() => {
      submitBtn.click({ force: true }).catch(() => {});
    });
  } else {
    await page.keyboard.press('Enter');
  }

  await safeWait(page, 4500);

  const postSubmitGate = await detectHumanVerificationGate(page);
  if (postSubmitGate.isBlockedByCaptcha) {
    throw new Error(`Tài khoản ${uid} bị Facebook yêu cầu xác minh CAPTCHA / bảo mật (${postSubmitGate.url}). Hãy mở ở mục Tài khoản Facebook để tự xác minh.`);
  }

  // Kiểm tra lỗi đăng nhập
  const loginError = await safePageEvaluate(page, () => {
    // Only check for login errors if we are still on the login page or a login failure page
    const url = window.location.href;
    if (!url.includes('login') && !url.includes('recover')) return false;

    // Check specific error containers on the login page
    const errorContainers = document.querySelectorAll('#error_box, ._9ay7, ._4rbf, [role="alert"]');
    for (const el of errorContainers) {
      const text = el.innerText.toLowerCase();
      if (text.includes('không kết nối với tài khoản nào') || 
          text.includes('không chính xác') ||
          text.includes('the password that you') ||
          text.includes('find your account') ||
          text.includes('sai mật khẩu') ||
          text.includes('mật khẩu không đúng')) {
        return true;
      }
    }
    return false;
  });

  if (loginError) {
    throw new Error(`Sai tài khoản hoặc mật khẩu cho UID ${uid}`);
  }

  // Xử lý 2FA nếu có yêu cầu
  const pageText = await safePageEvaluate(page, () => document.body ? document.body.innerText : '');
  const isTwoFactor = page.url().includes('two_step_verification') ||
                      page.url().includes('two_factor') ||
                      page.url().includes('checkpoint') ||
                      pageText.includes('two-factor') ||
                      pageText.includes('6-digit code') ||
                      pageText.includes('authentication app') ||
                      pageText.includes('Xác thực hai yếu tố') ||
                      pageText.includes('Xác thực 2 yếu tố') ||
                      pageText.includes('Nhập mã');

  if (isTwoFactor) {
    const twoFactorGate = await detectHumanVerificationGate(page);
    if (twoFactorGate.isBlockedByCaptcha) {
      throw new Error(`Tài khoản ${uid} bị Facebook yêu cầu xác minh CAPTCHA ở bước 2FA (${twoFactorGate.url}). Hãy mở ở mục Tài khoản Facebook để tự xác minh.`);
    }

    if (!accountData.twoFactorCode) {
      throw new Error(`Tài khoản ${uid} yêu cầu mã 2FA nhưng chưa cấu hình 2FA Secret Key.`);
    }

    const curCookies = await browser.cookies('https://www.facebook.com').catch(() => []);
    const alreadyHasSessionAfterCaptcha = curCookies.some(c => c.name === 'c_user' && c.value);

    if (!alreadyHasSessionAfterCaptcha && !page.url().includes('remember_browser')) {
      console.log(`[Automation] Đang sinh mã 2FA TOTP cho UID ${uid}...`);
      const token = await generateTOTP(accountData.twoFactorCode);
      console.log(`[Automation] Mã 2FA sinh thành công: ${token}, đang nhập vào form xác thực...`);

      const codeInput = page.locator(
        'input[type="text"]:not([disabled]):not([aria-busy="true"]):visible, ' +
        'input[type="tel"]:not([disabled]):not([aria-busy="true"]):visible, ' +
        'input[type="number"]:not([disabled]):not([aria-busy="true"]):visible, ' +
        'input[inputmode="numeric"]:not([disabled]):not([aria-busy="true"]):visible, ' +
        'input[autocomplete="one-time-code"]:not([disabled]):not([aria-busy="true"]):visible, ' +
        '#approvals_code:not([disabled]):visible, ' +
        'input[name="approvals_code"]:not([disabled]):visible'
      ).first();

      let found2FA = await codeInput.isVisible({ timeout: 8000 }).catch(() => false);
      let filledViaLocator = false;
      if (found2FA && await codeInput.isEnabled({ timeout: 1500 }).catch(() => false)) {
        await codeInput.fill(token, { timeout: 6000 }).then(() => { filledViaLocator = true; }).catch(() => {});
      }
      if (!filledViaLocator && !page.url().includes('remember_browser')) {
        // Fallback JS evaluate cho form React 2FA mới
        found2FA = await safePageEvaluate(page, (totpCode) => {
          const candidates = Array.from(document.querySelectorAll('input')).filter(el => {
            if (el.disabled || el.getAttribute('aria-busy') === 'true') return false;
            const rect = el.getBoundingClientRect();
            const style = window.getComputedStyle(el);
            const isHidden = el.type === 'hidden' || el.type === 'submit' || el.type === 'checkbox' || el.type === 'radio';
            return !isHidden && rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
          });
          if (candidates.length === 0) return false;
          const target = candidates[0];
          if (target.value && target.value.trim() === totpCode) return true;
          target.focus();
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(target, totpCode);
          target.dispatchEvent(new Event('input', { bubbles: true }));
          target.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        }, token).catch(() => false);
      }

      if (found2FA && !page.url().includes('remember_browser')) {
        await safeWait(page, 500);
        const continue2FA = page.locator(
          'div[role="button"]:has-text("Continue"):visible, ' +
          'div[role="button"]:has-text("Tiếp tục"):visible, ' +
          'button:has-text("Continue"):visible, ' +
          'button:has-text("Tiếp tục"):visible, ' +
          'button:has-text("Submit"):visible, ' +
          'button:has-text("Xác nhận"):visible, ' +
          '#checkpointSubmitButton:visible, ' +
          'button[type="submit"]:visible'
        ).first();

        if (await continue2FA.isVisible({ timeout: 3000 }).catch(() => false)) {
          await continue2FA.click({ force: true }).catch(() => {});
        } else {
          await page.keyboard.press('Enter').catch(() => {});
        }
        await safeWait(page, 6000);
      }
    } else if (page.url().includes('remember_browser')) {
      await safeWait(page, 3000);
    }
  }

  // Xử lý nút "Lưu trình duyệt" (Save Browser) và Checkpoint dismiss
  await dismissFacebookPopups(page);
  try {
    const trustBtn = page.locator(
      'div[role="button"]:has-text("Trust this device"):visible, ' +
      'button:has-text("Trust this device"):visible, ' +
      'div[role="button"]:has-text("Tin cậy thiết bị"):visible, ' +
      'button:has-text("Tin cậy thiết bị"):visible, ' +
      'div[role="button"]:has-text("Continue"):visible, ' +
      'div[role="button"]:has-text("Tiếp tục"):visible, ' +
      'button:has-text("Save Browser"):visible, ' +
      'button:has-text("Lưu trình duyệt"):visible, ' +
      'button[value="OK"]:visible, ' +
      '#checkpointSubmitButton:visible'
    ).first();
    if (await trustBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
      await trustBtn.click({ force: true });
      await safeWait(page, 3000);
    }
  } catch (e) {}

  await dismissFacebookPopups(page);
  await safeWait(page, 2000);

  // Xác nhận lại lần cuối (chờ tối đa 8s qua proxy trước khi kết luận)
  const finalCheck = await waitAndCheckFacebookLoggedIn(browser, page, 8000);
  if (!finalCheck) {
    if (page.url().includes('checkpoint') && !page.url().includes('checkpoint/601051028565049')) {
      throw new Error(`Tài khoản ${uid} bị Checkpoint bởi Facebook.`);
    }
    throw new Error(`Đăng nhập tự động chưa hoàn tất cho UID ${uid} (URL hiện tại: ${page.url()}). Vui lòng mở lại ở mục Tài khoản Facebook để xác minh.`);
  }

  console.log(`[Automation] Auto-login thành công cho ${profileId}! Đồng bộ cookie phiên mới...`);
  await syncCookiesToApi(browser, accountData?.id, authToken, workspaceId);
  return true;
}

async function runAutomationStub(profileId, actionType, config, accountData, authContext = {}) {
  const safeProfileId = accountData?.profileId || profileId || (accountData?.uid ? `profile_${accountData.uid}` : `profile_${accountData?.id || Date.now()}`);
  let browser = activeBrowsers.get(safeProfileId);
  let isNewBrowser = false;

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
          throw new Error(`Không thể khởi động trình duyệt qua proxy [${currentProxyToUse}]: ${launchErr.message}. Vui lòng kiểm tra lại proxy.`);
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
      isNewBrowser = true;
    }

    console.log(`[Automation] Starting task ${actionType} for profile ${safeProfileId}`);
    
    let pages = browser.pages();
    let page = pages.find(p => p.url().includes('facebook.com') && !p.isClosed()) || (pages.length > 0 ? pages[0] : await browser.newPage());
    await page.bringToFront();
    
    // TỰ ĐỘNG ĐĂNG NHẬP / NẠP COOKIE TRƯỚC KHI THỰC HIỆN TÁC VỤ
    try {
      await ensureFacebookAuthenticated(browser, page, accountData, safeProfileId, authContext);
    } catch (authErr) {
      const isProxyFailure = isNetworkOrProxyFailure(authErr);

      if (browser.proxyConfigStr && isProxyFailure) {
        console.warn(`[Automation] Proxy gặp sự cố khi xác thực (${authErr.message}), thử lại 1 lần...`);
        await safeWait(page, 3000);
        try {
          await ensureFacebookAuthenticated(browser, page, accountData, safeProfileId, authContext);
        } catch (retryErr) {
          throw new Error(`Proxy [${browser.proxyConfigStr}] không kết nối được hoặc timeout khi đăng nhập. Dừng tác vụ để bảo vệ an toàn cho tài khoản.`);
        }
      } else {
        throw authErr;
      }
    }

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
  } catch (error) {
    console.error(`[Automation] Error for profile ${safeProfileId}:`, error);
    await logHistory(safeProfileId, actionType, '', `Lỗi: ${error.message}`);
    return { success: false, profileId: safeProfileId, error: error.message };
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
        return await runAutomationStub(profileId, actionType, profileConfig, accData, { authToken, workspaceId });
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

    return {
      success: true,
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
  if (!clean.startsWith('http://') && !clean.startsWith('https://')) {
    clean = `https://www.facebook.com/${clean.replace(/^\/+/, '')}`;
  }
  try {
    const parsed = new URL(clean);
    if (parsed.pathname.includes('/groups/')) {
      const m = parsed.pathname.match(/\/groups\/([^/?#]+)/i);
      const slug = m ? m[1] : '';
      const base = slug ? `https://www.facebook.com/groups/${slug}/` : `${parsed.origin}${parsed.pathname}`;
      return `${base}?sorting_setting=CHRONOLOGICAL`;
    }
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '') + '/';
  } catch {
    return clean;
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
 * Ưu tiên chạy ẩn nhẹ nhàng (headless), nếu Group yêu cầu đăng nhập sẽ mượn 1 nick LIVE đã có sẵn phiên.
 */
async function scanFacebookPostsLocal({
  targetUrl,
  limit = 5,
  maxAgeHours = DEFAULT_MAX_POST_AGE_HOURS,
  accounts = [],
  skipUrls = [],
  authToken,
  workspaceId,
} = {}) {
  const navUrl = buildScanNavigationUrl(targetUrl);
  if (!navUrl) {
    return { success: false, posts: [], error: 'URL mục tiêu không hợp lệ' };
  }
  const resolvedMaxAgeHours = maxAgeHours === undefined ? DEFAULT_MAX_POST_AGE_HOURS : (Number(maxAgeHours) || 0);

  console.log(`[LocalScan] Bắt đầu quét bài viết cục bộ (<= ${resolvedMaxAgeHours}h) cho: ${navUrl}`);

  // Tier 1: Mở trình duyệt sạch headless bằng IP máy người dùng (nhanh, không đụng vào profile nick)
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
      const skipped = new Set(skipUrls.flatMap(url => Array.from(extractPostDedupeKeys(url))));
      const hasUnseen = res.posts.some(p => !Array.from(extractPostDedupeKeys(p.url)).some(k => skipped.has(k)));
      if (hasUnseen || (!navUrl.includes('/groups/') && anonymousResult.success)) return anonymousResult;
    } else {
      console.log(`[LocalScan] Facebook yêu cầu đăng nhập (${page.url()}), chuyển sang thử bằng profile nick LIVE...`);
    }
  } catch (err) {
    console.warn('[LocalScan] Lỗi Tier 1 (anonymous):', err.message);
  } finally {
    if (anonymousBrowser) {
      await anonymousBrowser.close().catch(() => {});
    }
  }

  // Tier 2: Group riêng tư / yêu cầu đăng nhập -> mượn 1 nick LIVE (ưu tiên nick đang mở sẵn hoặc đã có profile cục bộ)
  const liveAccounts = Array.isArray(accounts)
    ? accounts.filter((a) => a && (a.status === 'LIVE' || a.status === 'ACTIVE'))
    : [];

  if (liveAccounts.length === 0) {
    if (anonymousResult) return anonymousResult;
    return { success: false, posts: [], error: 'Không quét được bài (Group yêu cầu đăng nhập và chưa có nick LIVE).' };
  }

  // Chọn nick đang mở sẵn trước; nếu không có thì chọn nick đã có thư mục profile cục bộ
  let chosenAcc = liveAccounts.find((a) => {
    const pid = a.profileId || a.id || (a.uid ? `profile_${a.uid}` : '');
    return pid && activeBrowsers.has(pid);
  });
  if (!chosenAcc) {
    chosenAcc = liveAccounts.find((a) => {
      const pid = a.profileId || a.id || (a.uid ? `profile_${a.uid}` : '');
      const dir = pid ? path.join(os.homedir(), '.autopost', 'profiles', pid) : '';
      return dir && fs.existsSync(dir);
    }) || liveAccounts[0];
  }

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
      await injectDeviceFingerprint(browser, deviceProfile);
      openedTempBrowser = true;
    }

    const page = await browser.newPage();
    try {
      await ensureFacebookAuthenticated(browser, page, chosenAcc, safeProfileId, { authToken, workspaceId });
      await page.goto(navUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await safeWait(page, 2500);
      await dismissFacebookPopups(page);

      if (page.url().includes('/login') || page.url().includes('checkpoint')) {
        return { success: false, posts: [], error: 'Tài khoản chưa đăng nhập được để xem Group này.' };
      }

      const res = await extractPostsFromLoadedPage(page, navUrl, limit, resolvedMaxAgeHours);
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
      if (anonymousResult?.posts.length && !res.unknownTimeCount) return anonymousResult;
      return emptyScanResult(res, resolvedMaxAgeHours, 'local_playwright_auth');
    } finally {
      await page.close().catch(() => {});
    }
  } catch (err) {
    console.warn('[LocalScan] Lỗi Tier 2 (authenticated):', err.message);
    return { success: false, posts: [], error: err.message };
  } finally {
    if (openedTempBrowser && browser) {
      const cleanup = browser._proxyCleanup;
      await browser.close().catch(() => {});
      if (cleanup) await cleanup().catch(() => {});
    }
  }
}

module.exports = { extractPostsFromLoadedPage, emptyScanResult, startAutomationTask, stopTask, getRunningTasks, scanFacebookPostsLocal };
