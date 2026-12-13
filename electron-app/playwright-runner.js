const { chromium } = require('playwright');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { anonymizeProxy, closeAnonymizedProxy } = require('proxy-chain');
const captchaSolver = require('./captcha-solver');
const { getOrCreateDeviceProfile, injectDeviceFingerprint } = require('./device-fingerprint');


const activeBrowsers = new Map();

// Generate a fake fingerprint matching host platform
function generateFingerprint() {
  const isMac = process.platform === 'darwin';
  const isWin = process.platform === 'win32';

  if (isMac) {
    return {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
      locale: 'vi-VN',
      timezoneId: 'Asia/Ho_Chi_Minh',
      platform: 'MacIntel',
    };
  }

  if (isWin) {
    return {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
      locale: 'vi-VN',
      timezoneId: 'Asia/Ho_Chi_Minh',
      platform: 'Win32',
    };
  }

  return {
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    locale: 'vi-VN',
    timezoneId: 'Asia/Ho_Chi_Minh',
    platform: 'Linux x86_64',
  };
}

// Parse proxy string - supports multiple formats:
// 1. http://host:port
// 2. http://user:pass@host:port
// 3. host:port
// 4. host:port:user:pass
function isNetworkOrProxyFailure(err) {
  if (!err) return false;
  const msg = (err.message || String(err)).toLowerCase();
  return (
    msg.includes('net::') ||
    msg.includes('err_connection_closed') ||
    msg.includes('err_connection_reset') ||
    msg.includes('err_connection_refused') ||
    msg.includes('err_connection_aborted') ||
    msg.includes('err_tunnel_connection_failed') ||
    msg.includes('err_proxy_connection_failed') ||
    msg.includes('err_empty_response') ||
    msg.includes('err_http2_protocol_error') ||
    msg.includes('err_name_not_resolved') ||
    msg.includes('err_internet_disconnected') ||
    msg.includes('err_network_changed') ||
    msg.includes('err_timed_out') ||
    msg.includes('timeout')
  );
}

function parseProxy(proxyStr) {
  if (!proxyStr) return null;

  try {
    const trimmed = String(proxyStr).trim();
    if (!trimmed) return null;

    // Format: protocol://... (URL format)
    if (trimmed.includes('://')) {
      const url = new URL(trimmed);
      const result = {
        server: `${url.protocol}//${url.hostname}:${url.port || 80}`
      };
      if (url.username && url.password) {
        result.username = decodeURIComponent(url.username);
        result.password = decodeURIComponent(url.password);
      }
      return result;
    }
    // Format: user:pass@host:port
    if (trimmed.includes('@') && !trimmed.includes('://')) {
      const [credentials, hostPort] = trimmed.split('@');
      const [username, password] = credentials.split(':');
      const [host, port] = (hostPort || '').split(':');
      if (host && port) {
        return {
          server: `http://${host}:${port}`,
          username,
          password
        };
      }
    }

    // Format: host:port or host:port:user:pass
    const parts = trimmed.split(':');
    if (parts.length === 2) {
      return { server: `http://${parts[0]}:${parts[1]}` };
    } else if (parts.length === 4) {
      return {
        server: `http://${parts[0]}:${parts[1]}`,
        username: parts[2],
        password: parts[3]
      };
    }
  } catch (e) {
    console.error('[parseProxy] Failed to parse:', proxyStr, e);
  }

  return null;
}

function getStickyProxySlotUser(profileKey) {
  if (!profileKey) return null;
  let hash = 0;
  const str = String(profileKey);
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash) + str.charCodeAt(i);
    hash |= 0;
  }
  const slot = (Math.abs(hash) % 20) + 1;
  return `p${String(slot).padStart(2, '0')}`;
}

async function prepareProxyForBrowser(proxyString, profileKey = null) {
  if (!proxyString) return { proxyOptions: null, cleanup: null };
  const trimmed = String(proxyString).trim();
  if (!trimmed) return { proxyOptions: null, cleanup: null };

  const parsed = parseProxy(trimmed);
  if (!parsed) return { proxyOptions: null, cleanup: null };

  // Distribute accounts sharing the HAProxy 157.66.100.35:56789 pool onto dedicated sticky slots p01..p20
  let effectiveUsername = parsed.username;
  if (
    profileKey &&
    parsed.server.includes('157.66.100.35:56789') &&
    parsed.username === 'admin' &&
    parsed.password
  ) {
    const slotUser = getStickyProxySlotUser(profileKey);
    if (slotUser) {
      effectiveUsername = slotUser;
    }
  }

  // If proxy has username & password, create an anonymized local tunnel with proxy-chain
  // This avoids Chromium's known TLS/HTTPS handshake drops with authenticated proxies
  if (effectiveUsername && parsed.password) {
    try {
      const serverUrl = new URL(parsed.server);
      const fullUrl = `${serverUrl.protocol}//${encodeURIComponent(effectiveUsername)}:${encodeURIComponent(parsed.password)}@${serverUrl.host}`;
      const anonymizedUrl = await anonymizeProxy(fullUrl);
      console.log(`[Proxy] Anonymized proxy tunnel created: ${anonymizedUrl} for ${parsed.server} (user: ${effectiveUsername})`);
      return {
        proxyOptions: { server: anonymizedUrl },
        cleanup: async () => {
          try {
            await closeAnonymizedProxy(anonymizedUrl, true);
          } catch (e) { }
        }
      };
    } catch (anonymizeErr) {
      console.warn('[Proxy] anonymizeProxy error, falling back to direct credentials:', anonymizeErr.message);
    }
  }

  const proxyOptions = { server: parsed.server };
  if (effectiveUsername && parsed.password) {
    proxyOptions.username = effectiveUsername;
    proxyOptions.password = parsed.password;
  }
  return { proxyOptions, cleanup: null };
}


async function generateTOTP(secret) {
  try {
    const cleanSecret = (secret || '')
      .toUpperCase()
      .replace(/[^A-Z2-7]/g, (char) => {
        if (char === '0') return 'O';
        if (char === '1') return 'I';
        if (char === '8') return 'B';
        if (char === '9') return 'Q';
        return '';
      });

    // Try using otpauth if available
    const { TOTP, Secret } = require('otpauth');
    const totp = new TOTP({
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: Secret.fromBase32(cleanSecret)
    });
    return totp.generate();
  } catch (e) {
    // Fallback: try totp-generator
    try {
      const cleanSecret = (secret || '')
        .toUpperCase()
        .replace(/[^A-Z2-7]/g, (char) => {
          if (char === '0') return 'O';
          if (char === '1') return 'I';
          if (char === '8') return 'B';
          if (char === '9') return 'Q';
          return '';
        });
      const { TOTP: TotpGen } = require('totp-generator');
      const { otp } = await TotpGen.generate(cleanSecret);
      return otp;
    } catch (e2) {
      console.error('[TOTP] Both otpauth and totp-generator failed:', e.message, e2.message);
      throw new Error('Không thể tạo mã 2FA. Kiểm tra lại secret key.');
    }
  }
}

function parseCookies(cookieInput, defaultDomain = '.facebook.com') {
  if (!cookieInput) return [];
  const cookies = [];

  // Try parsing as JSON first
  if (typeof cookieInput === 'string' && (cookieInput.trim().startsWith('[') || cookieInput.trim().startsWith('{'))) {
    try {
      const parsed = JSON.parse(cookieInput);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of list) {
        const name = item.name || item.key;
        const value = item.value;
        if (name && value !== undefined) {
          cookies.push({
            name: String(name).trim(),
            value: String(value).trim(),
            domain: item.domain || defaultDomain,
            path: item.path || '/',
            httpOnly: !!item.httpOnly,
            secure: item.secure !== undefined ? !!item.secure : true,
            sameSite: item.sameSite || 'Lax'
          });
        }
      }
      if (cookies.length > 0) return cookies;
    } catch (e) { }
  }

  // Format: key=value; key2=value2;
  if (typeof cookieInput === 'string') {
    const pairs = cookieInput.split(';');
    for (const pair of pairs) {
      const trimmed = pair.trim();
      if (!trimmed) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx > 0) {
        const name = trimmed.substring(0, eqIdx).trim();
        const value = trimmed.substring(eqIdx + 1).trim();
        if (name) {
          cookies.push({
            name,
            value,
            domain: defaultDomain,
            path: '/',
            secure: true,
            sameSite: 'Lax'
          });
        }
      }
    }
  }

  return cookies;
}

function cleanStaleLockFiles(userDataDir) {
  if (!fs.existsSync(userDataDir)) return;
  const lockFiles = ['SingletonLock', 'SingletonCookie', 'SingletonSocket'];
  const lockPath = path.join(userDataDir, 'SingletonLock');

  let targetPid = null;
  try {
    const link = fs.readlinkSync(lockPath);
    const match = link.match(/-?(\d+)$/);
    if (match) targetPid = parseInt(match[1], 10);
  } catch (e) { }

  if (targetPid && targetPid !== process.pid) {
    try {
      process.kill(targetPid, 0); // Check if alive
      console.log(`[LockCleaner] Dọn dẹp tiến trình Chrome cũ (PID: ${targetPid}) cho ${userDataDir}...`);
      process.kill(targetPid, 'SIGKILL');
    } catch (e) { }
  }

  for (const file of lockFiles) {
    const p = path.join(userDataDir, file);
    try {
      fs.unlinkSync(p);
    } catch (e) { }
  }
}

async function safePageEvaluate(page, pageFunction, ...args) {
  try {
    return await page.evaluate(pageFunction, ...args);
  } catch (error) {
    if (error.message.includes('Execution context was destroyed')) {
      console.warn('[Playwright] Bỏ qua lỗi Execution context was destroyed.');
      return false;
    }
    throw error;
  }
}

/**
 * Build unified browser launch options without automation flags or stale User-Agent mismatches.
 */
function buildPlaywrightLaunchOptions(deviceProfile = {}, proxyOptions = null, extraOpts = {}) {
  const args = [
    '--disable-notifications',
    '--disable-save-password-bubble',
    '--password-store=basic',
    '--disable-features=PasswordManager,PasswordManagerOnboarding,CredentialManagementAPI,AutofillServerCommunication',
    '--start-maximized',
    '--disable-blink-features=AutomationControlled',
    '--no-default-browser-check',
    '--no-first-run',
    '--enforce-webrtc-ip-permission-check',
    '--force-webrtc-ip-handling-policy=default_public_interface_only',
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
  ];

  if (process.platform === 'linux') {
    args.push('--no-sandbox', '--disable-setuid-sandbox');
  }

  const options = {
    headless: Boolean(extraOpts.headless),
    ignoreDefaultArgs: ['--enable-automation'],
    args,
    viewport: extraOpts.viewport !== undefined ? extraOpts.viewport : null,
    locale: deviceProfile?.locale || 'vi-VN',
    timezoneId: deviceProfile?.timezoneId || 'Asia/Ho_Chi_Minh',
  };

  if (proxyOptions) {
    options.proxy = proxyOptions;
  }

  return options;
}

/**
 * Type into an input field with natural keystroke delays so Meta telemetry does not see 0ms bot fills.
 */
async function humanTypeIntoInput(page, locator, text) {
  if (!locator || !text) return false;
  try {
    const visible = await locator.isVisible({ timeout: 2500 }).catch(() => false);
    if (!visible) return false;

    await locator.click({ timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(120 + Math.random() * 140);

    const existingVal = await locator.inputValue().catch(() => '');
    if (existingVal) {
      const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';
      await page.keyboard.press(`${modKey}+A`).catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
      await page.waitForTimeout(80);
    }

    for (const ch of String(text)) {
      await page.keyboard.type(ch, { delay: 32 + Math.floor(Math.random() * 55) });
    }
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * Detect whether the current page is gated by a CAPTCHA or anti-bot human verification challenge
 * (e.g. Google reCAPTCHA Enterprise on Meta two_step_verification, Arkose FunCaptcha, or image captcha).
 * Never clicks, waits out, or attempts to bypass the challenge.
 */
async function detectHumanVerificationGate(page) {
  try {
    const url = page.url();
    const frameFound = page.frames().some((f) => {
      const u = (f.url() || '').toLowerCase();
      return (
        u.includes('recaptcha') ||
        u.includes('arkoselabs') ||
        u.includes('funcaptcha') ||
        u.includes('hcaptcha')
      );
    });

    const domCheck = await safePageEvaluate(page, () => {
      const hasCaptchaEl = Boolean(
        document.querySelector(
          'iframe[src*="recaptcha"], .g-recaptcha, #arkose-captcha, iframe[src*="arkose"], iframe[src*="funcaptcha"], img[src*="/captcha/"]'
        )
      );
      const bodyText = (document.body ? document.body.innerText : '').toLowerCase();
      const hasRecaptchaText =
        bodyText.includes('tôi không phải là người máy') ||
        bodyText.includes("i'm not a robot") ||
        bodyText.includes('recaptcha enterprise') ||
        bodyText.includes('chống lại hành vi có hại') ||
        bodyText.includes('arkose labs') ||
        bodyText.includes('matchkey');

      const has2FAInput = Array.from(
        document.querySelectorAll(
          'input[name="approvals_code"], #approvals_code, input[inputmode="numeric"], input[autocomplete="one-time-code"], input[type="tel"], input[type="number"]'
        )
      ).some((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && !el.disabled;
      });

      return { hasCaptchaEl, hasRecaptchaText, has2FAInput };
    }).catch(() => ({ hasCaptchaEl: false, hasRecaptchaText: false, has2FAInput: false }));

    const isBlockedByCaptcha = Boolean(frameFound || domCheck?.hasCaptchaEl || domCheck?.hasRecaptchaText);
    return {
      isBlockedByCaptcha,
      has2FAInput: Boolean(domCheck?.has2FAInput),
      url,
    };
  } catch (e) {
    return { isBlockedByCaptcha: false, has2FAInput: false, url: '' };
  }
}

async function checkAndSolveImageCaptcha(page) {
  const gate = await detectHumanVerificationGate(page);
  if (gate.isBlockedByCaptcha) {
    console.warn(`[Playwright] Phát hiện thử thách CAPTCHA trên trang (${gate.url}) — dừng tự động hóa để người dùng tự xác minh trên cửa sổ Chrome.`);
  }
  return false;
}

async function checkAndSolveFunCaptcha(page) {
  const gate = await detectHumanVerificationGate(page);
  if (gate.isBlockedByCaptcha) {
    console.warn(`[Playwright] Phát hiện thử thách CAPTCHA / xác minh con người (${gate.url}) — không tự động giải/vượt CAPTCHA.`);
  }
  return false;
}

async function dismissFacebookPopups(page) {
  try {
    const dismissSelectors = [
      'div[role="button"]:has-text("Dismiss")',
      'div[role="button"]:has-text("Bỏ qua")',
      'button:has-text("Dismiss")',
      'button:has-text("Bỏ qua")',
      'div[aria-label="Lúc khác"]',
      'div[aria-label="Not Now"]',
      'div[aria-label="Đóng"]',
      'div[aria-label="Close"]',
      'div[role="button"]:has-text("Lúc khác")',
      'div[role="button"]:has-text("Not now")'
    ];
    for (const sel of dismissSelectors) {
      const el = page.locator(sel).first();
      if (await el.isVisible({ timeout: 1000 }).catch(() => false)) {
        await el.click({ force: true });
        await page.waitForTimeout(1000);
      }
    }
  } catch (e) { }
}

async function checkFacebookLoggedIn(browser, page) {
  try {
    const currentUrl = page.url();
    const isLoginOrCheckpoint = currentUrl.includes('/login') ||
      currentUrl.includes('/checkpoint') ||
      currentUrl.includes('/recover') ||
      currentUrl.includes('two_step_verification') ||
      currentUrl.includes('stype=lo');
    if (isLoginOrCheckpoint) return false;

    const cookies = await browser.cookies('https://www.facebook.com').catch(() => []);
    const hasCUser = cookies.some(c => c.name === 'c_user' && c.value && String(c.value).trim() !== '');
    if (!hasCUser) return false;

    const domStatus = await safePageEvaluate(page, () => {
      // 1. Kiểm tra nếu có trường mật khẩu hoặc form đăng nhập đang hiển thị (kể cả modal lưu tài khoản)
      const passInputs = Array.from(document.querySelectorAll('input[type="password"], input[name="pass"], #pass'));
      const hasVisiblePassInput = passInputs.some(el => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
      if (hasVisiblePassInput) return { loggedIn: false, reason: 'has_password_input' };

      const emailInputs = Array.from(document.querySelectorAll('input[name="email"], #email'));
      const hasVisibleEmailInput = emailInputs.some(el => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
      if (hasVisibleEmailInput) return { loggedIn: false, reason: 'has_email_input' };

      // 2. Kiểm tra dấu hiệu đã đăng nhập thành công vào trang cá nhân / bảng tin
      const hasFeedOrMain = !!document.querySelector('div[role="feed"], div[role="main"], div[aria-label*="Bạn đang nghĩ gì"], div[aria-label*="What\'s on your mind"]');
      const hasAccountMenu = !!document.querySelector('div[aria-label="Account"], div[aria-label="Tài khoản"], svg[aria-label="Your profile"], svg[aria-label*="Trang cá nhân"]');
      const hasSearch = !!document.querySelector('input[placeholder*="Tìm kiếm"], input[placeholder*="Search Facebook"]');
      const hasNav = !!document.querySelector('div[role="navigation"], div[role="banner"]');

      const pageText = document.body ? document.body.innerText : '';
      if (
        !hasFeedOrMain && !hasAccountMenu && (
          pageText.includes('Khám phá những điều bạn yêu thích') ||
          pageText.includes('Explore the things you love')
        )
      ) {
        return { loggedIn: false, reason: 'caa_lock_screen' };
      }

      if ((hasFeedOrMain || hasAccountMenu || hasSearch) && hasNav) {
        return { loggedIn: true };
      }

      return { loggedIn: false, reason: 'no_authenticated_nav' };
    }).catch(() => ({ loggedIn: false, reason: 'eval_error' }));

    return Boolean(domStatus && domStatus.loggedIn);
  } catch (e) {
    return false;
  }
}

/**
 * Chờ tối đa maxWaitMs để React Facebook render xong qua proxy chậm trước khi kết luận chưa đăng nhập.
 * Nếu có cookie c_user nhưng DOM chưa hydrate xong, tiếp tục đợi; nếu không có c_user hoặc thấy form login thì dừng ngay.
 */
async function waitAndCheckFacebookLoggedIn(browser, page, maxWaitMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    if (!page || page.isClosed()) return false;

    const currentUrl = page.url();
    if (
      currentUrl.includes('/login') ||
      currentUrl.includes('/checkpoint') ||
      currentUrl.includes('/recover') ||
      currentUrl.includes('two_step_verification') ||
      currentUrl.includes('stype=lo')
    ) {
      return false;
    }

    const cookies = await browser.cookies('https://www.facebook.com').catch(() => []);
    const hasCUser = cookies.some(c => c.name === 'c_user' && c.value && String(c.value).trim() !== '');
    if (!hasCUser) return false;

    if (await checkFacebookLoggedIn(browser, page)) {
      return true;
    }

    // Nếu thấy form nhập mật khẩu/email hoặc màn CAA hiện rõ, không cần chờ thêm
    const hasLoginForm = await safePageEvaluate(page, () => {
      const inputs = Array.from(document.querySelectorAll('input[type="password"], input[name="pass"], #pass, input[name="email"], #email'));
      return inputs.some(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
    }).catch(() => false);
    if (hasLoginForm) return false;

    await new Promise(r => setTimeout(r, 1000));
  }
  return await checkFacebookLoggedIn(browser, page);
}

async function syncCookiesToApi(browser, accountId, authToken = null, workspaceId = null) {
  if (!accountId) return;
  try {
    const cookies = await browser.cookies('https://www.facebook.com');
    const hasCUser = cookies.some(c => c.name === 'c_user' && c.value && String(c.value).trim() !== '');
    if (!hasCUser) {
      // Tuyệt đối không ghi đè cookie DB bằng cookie khách chưa có c_user
      return;
    }
    const cookieStr = cookies.map(c => `${c.name}=${c.value}`).join('; ');
    if (cookieStr) {
      const apiUrl = process.env.API_URL || 'https://topify.vn/api';
      const headers = { 'Content-Type': 'application/json' };
      if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
      if (workspaceId) headers['x-workspace-id'] = workspaceId;
      await fetch(`${apiUrl}/facebook-accounts/login`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          id: accountId,
          status: 'LIVE',
          cookie: cookieStr
        })
      }).catch(() => { });
    }
  } catch (e) { }
}

async function cleanupExtraTabs(browser, mainPage) {
  try {
    if (!browser) return;
    const allPages = browser.pages();
    for (const p of allPages) {
      if (p !== mainPage && !p.isClosed()) {
        const url = p.url();
        if (url === 'about:blank' || url === '' || url.startsWith('chrome://') || !url.includes('facebook.com')) {
          await p.close().catch(() => { });
        }
      }
    }
    if (mainPage && !mainPage.isClosed()) {
      await mainPage.bringToFront().catch(() => { });
    }
  } catch (e) { }
}

async function runPlaywrightLogin(accountData) {
  const { id, uid, password, twoFactorCode, cookie, profileId, proxy, authToken, workspaceId } = accountData;
  const safeProfileId = profileId || (uid ? `profile_${String(uid).replace(/[^a-zA-Z0-9]/g, '')}` : `profile_${id || Date.now()}`);
  let browser = activeBrowsers.get(safeProfileId);

  try {
    if (browser && browser.proxyConfigStr !== (proxy || '')) {
      console.log('[Playwright] Cấu hình proxy thay đổi, khởi động lại trình duyệt...');
      await browser.close().catch(() => { });
      activeBrowsers.delete(safeProfileId);
      browser = null;
    }

    // Nếu trình duyệt đã đang mở và người dùng bấm Mở lại, ưu tiên focus vào tab hiện tại
    if (browser) {
      try {
        const pages = browser.pages();
        let page = pages.find(p => p.url().includes('facebook.com') && !p.isClosed()) || (pages.length > 0 ? pages[0] : null);
        if (page && !page.isClosed()) {
          await page.bringToFront().catch(() => { });
          return { success: true, message: 'Trình duyệt đang mở sẵn', alreadyRunning: true };
        }
      } catch (e) {
        console.warn('[Playwright] Trình duyệt cũ không phản hồi, khởi động lại:', e.message);
        browser = null;
        activeBrowsers.delete(safeProfileId);
      }
    }

    const userDataDir = path.join(os.homedir(), '.autopost', 'profiles', safeProfileId);

    // Lấy hoặc tạo cấu hình thiết bị phần cứng & hệ điều hành giả lập riêng biệt cho nick này
    const deviceProfile = getOrCreateDeviceProfile(safeProfileId, userDataDir);
    console.log(`[Playwright] Profile [${safeProfileId}] áp dụng cấu hình máy: ${deviceProfile.name}`);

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
        console.log('[Playwright] Không tìm thấy Chrome, sử dụng Chromium mặc định...');
        const fallbackOpts = { ...opts };
        delete fallbackOpts.channel;
        return await chromium.launchPersistentContext(userDataDir, fallbackOpts);
      }
    };

    if (!browser) {
      cleanStaleLockFiles(userDataDir);

      let currentProxyToUse = proxy || null;
      let launchOpts = await buildLaunchOptions(currentProxyToUse);

      try {
        browser = await launchBrowserInstance(launchOpts);
        browser._proxyCleanup = currentProxyCleanup;
      } catch (launchErr) {
        if (currentProxyCleanup) {
          await currentProxyCleanup().catch(() => { });
          currentProxyCleanup = null;
        }
        if (currentProxyToUse) {
          console.error('[Playwright] Khởi động với proxy thất bại:', launchErr.message);
          cleanStaleLockFiles(userDataDir);
          throw new Error(`Không thể khởi động trình duyệt qua proxy [${currentProxyToUse}]: ${launchErr.message}. Vui lòng kiểm tra lại proxy.`);
        } else {
          throw launchErr;
        }
      }

      browser.proxyConfigStr = currentProxyToUse || '';

      // Tiêm toàn diện fingerprint phần cứng: CPU cores, RAM, GPU WebGL, Screen, Client Hints, WebDriver
      await injectDeviceFingerprint(browser, deviceProfile);

      browser.on('page', async (newPage) => {
        try {
          await newPage.waitForLoadState('domcontentloaded').catch(() => { });
          if (newPage.url() === 'about:blank' && browser.pages().length > 1) {
            await newPage.close().catch(() => { });
          }
        } catch (e) { }
      });

      browser.on('close', async () => {
        if (browser._proxyCleanup) {
          await browser._proxyCleanup().catch(() => { });
        }
        activeBrowsers.delete(safeProfileId);
      });
      activeBrowsers.set(safeProfileId, browser);
    }

    // Login Flow
    let pages = browser.pages();
    let page = pages.find(p => p.url().includes('facebook.com') && !p.isClosed()) || (pages.length > 0 ? pages[0] : await browser.newPage());

    await cleanupExtraTabs(browser, page);
    await page.bringToFront();

    // Chỉ nạp Cookie từ DB nếu profile Chrome hiện tại CHƯA có c_user VÀ cookie DB có c_user hợp lệ
    if (cookie) {
      const existingCookies = await browser.cookies('https://www.facebook.com').catch(() => []);
      const alreadyHasSession = existingCookies.some(c => c.name === 'c_user' && c.value && String(c.value).trim() !== '');
      const parsedCookies = parseCookies(cookie, '.facebook.com');
      const dbCookieHasSession = parsedCookies.some(c => c.name === 'c_user' && c.value && String(c.value).trim() !== '');
      if (!alreadyHasSession && dbCookieHasSession) {
        console.log(`[Playwright] Nạp ${parsedCookies.length} cookie phiên hợp lệ cho UID ${uid}...`);
        await browser.addCookies(parsedCookies).catch(e => console.warn('[Playwright] addCookies error:', e.message));
      } else if (parsedCookies.length > 0 && !dbCookieHasSession) {
        console.log(`[Playwright] Bỏ qua cookie DB cho UID ${uid} vì không chứa c_user (giữ nguyên phiên Chrome cục bộ).`);
      }
    }

    // Điều hướng vào Facebook
    const navigateToFacebook = async (targetPage, timeout = 35000) => {
      try {
        await targetPage.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout });
        await cleanupExtraTabs(browser, targetPage);
        return true;
      } catch (err) {
        return err;
      }
    };

    let navResult = await navigateToFacebook(page, 30000);
    if (navResult !== true) {
      const isNetFail = isNetworkOrProxyFailure(navResult);
      console.warn(`[Playwright] Điều hướng lần 1 gặp sự cố (${navResult.message || navResult}).`);

      if (isNetFail) {
        console.warn(`[Playwright] Thử lại điều hướng Facebook lần 2 qua proxy...`);
        await page.waitForTimeout(3000);
        navResult = await navigateToFacebook(page, 40000);
      }

      if (navResult !== true) {
        throw new Error(`Không thể kết nối vào Facebook (${navResult.message || navResult}). Vui lòng kiểm tra lại proxy.`);
      }
    }

    await page.waitForTimeout(2000);
    await cleanupExtraTabs(browser, page);
    await dismissFacebookPopups(page);

    // Kiểm tra xem đã đăng nhập chưa (chờ thêm tối đa 8s nếu mạng proxy chậm chưa render kịp)
    if (await waitAndCheckFacebookLoggedIn(browser, page, 8000)) {
      console.log(`[Playwright] Tài khoản ${uid} đã đăng nhập sẵn thành công.`);
      let cookieStr = '';
      try {
        const cookies = await browser.cookies('https://www.facebook.com');
        if (cookies.some(c => c.name === 'c_user' && c.value)) {
          cookieStr = cookies.map(c => `${c.name}=${c.value}`).join('; ');
        }
      } catch (e) { }
      await syncCookiesToApi(browser, id, authToken, workspaceId);
      return { success: true, message: 'Already logged in', ...(cookieStr ? { cookie: cookieStr } : {}) };
    }

    // Xử lý màn hình đăng nhập hoặc màn hình CAA "Lưu tài khoản" (Saved Profile)
    // 1. Kiểm tra nếu hộp thoại mật khẩu đã mở sẵn trên màn hình
    const passInputDirect = page.locator('input[type="password"], input[name="pass"], #pass').first();
    const isDirectPassVisible = await passInputDirect.isVisible({ timeout: 2000 }).catch(() => false);

    if (isDirectPassVisible) {
      console.log(`[Playwright] Nhập mật khẩu theo thao tác người thật cho tài khoản đã lưu ${uid}...`);
      await humanTypeIntoInput(page, passInputDirect, password);
    }

    let emailInput = page.locator('input[name="email"], #email').first();
    let hasEmail = !isDirectPassVisible && await emailInput.isVisible({ timeout: 2500 }).catch(() => false);

    if (!hasEmail) {
      const otherProfileBtn = page.locator(
        'div[role="button"]:has-text("Use another profile"), ' +
        'div[role="button"]:has-text("Dùng trang cá nhân khác"), ' +
        'div[role="button"]:has-text("Đăng nhập bằng tài khoản khác"), ' +
        'div[aria-label*="another profile"], ' +
        'div[aria-label*="trang cá nhân khác"]'
      ).first();

      if (await otherProfileBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
        console.log('[Playwright] Nhấp "Dùng trang cá nhân khác"...');
        await otherProfileBtn.click();
        await page.waitForSelector('input[name="email"], #email, input[name="pass"]', { timeout: 7000 }).catch(() => { });
        hasEmail = await emailInput.isVisible({ timeout: 2500 }).catch(() => false);
      }
    }

    if (hasEmail) {
      console.log(`[Playwright] Nhập tài khoản và mật khẩu tự nhiên cho UID ${uid}...`);
      await humanTypeIntoInput(page, emailInput, uid);
      await page.waitForTimeout(450 + Math.random() * 400);
      const passInput = page.locator('input[name="pass"], #pass').first();
      await humanTypeIntoInput(page, passInput, password);
    } else {
      const continueBtn = page.locator(
        'div[role="button"]:has-text("Continue"), ' +
        'div[role="button"]:has-text("Tiếp tục"), ' +
        'div[aria-label*="Continue"], ' +
        'div[aria-label*="Tiếp tục"]'
      ).first();

      if (await continueBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
        console.log('[Playwright] Nhấp "Tiếp tục" cho tài khoản đã lưu...');
        await continueBtn.click().catch(() => { });
        await page.waitForSelector('input[type="password"], input[name="pass"], #pass', { timeout: 5000 }).catch(() => { });
        const passInput = page.locator('input[type="password"], input[name="pass"], #pass').first();
        await humanTypeIntoInput(page, passInput, password);
      } else {
        // Fallback: chuyển đến trang login trực tiếp
        console.log('[Playwright] Chuyển đến facebook.com/login/...');
        await page.goto('https://www.facebook.com/login/', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => { });
        await page.waitForTimeout(2000);
        emailInput = page.locator('input[name="email"], #email').first();
        if (await emailInput.isVisible({ timeout: 5000 }).catch(() => false)) {
          await humanTypeIntoInput(page, emailInput, uid);
          await page.waitForTimeout(450 + Math.random() * 400);
          const passInput = page.locator('input[type="password"], input[name="pass"], #pass').first();
          await humanTypeIntoInput(page, passInput, password);
        }
      }
    }

    await page.waitForTimeout(700 + Math.random() * 400);

    // Bấm nút đăng nhập (không dùng force: true để sự kiện click tự nhiên)
    const submitBtn = page.locator(
      'button[name="login"], ' +
      'button[type="submit"], ' +
      'button[data-loginbutton="true"], ' +
      '[data-testid="royal_login_button"], ' +
      '#loginbutton, ' +
      'button:has-text("Đăng nhập"), ' +
      'button:has-text("Log in"), ' +
      'button:has-text("Log In")'
    ).first();

    if (await submitBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
      await submitBtn.click({ timeout: 5000 }).catch(() => {
        submitBtn.click({ force: true }).catch(() => { });
      });
    } else {
      if (!page.url().includes('two_step_verification') && !page.url().includes('checkpoint')) {
        await page.keyboard.press('Enter').catch(() => { });
      }
    }

    await page.waitForTimeout(5000);

    // Nếu Facebook bật trang xác minh con người / reCAPTCHA, dừng thao tác tự động ngay để người dùng tự xử lý trên cửa sổ mở sẵn
    const postSubmitGate = await detectHumanVerificationGate(page);
    if (postSubmitGate.isBlockedByCaptcha) {
      await page.bringToFront().catch(() => { });
      return {
        success: false,
        needsManualVerification: true,
        error: 'Facebook đang yêu cầu xác minh CAPTCHA / bảo mật ("Tôi không phải là người máy"). Vui lòng tự xác minh trên cửa sổ Chrome đang mở.'
      };
    }

    // Kiểm tra sai mật khẩu (chỉ tìm trong các khối thông báo lỗi cụ thể để tránh false positive từ bài đăng feed)
    const loginError = await safePageEvaluate(page, () => {
      // Các selector thường chứa thông báo lỗi đăng nhập của Facebook
      const errorContainers = document.querySelectorAll('#error_box, ._9ay7, ._5v-0, ._4rbf, [data-testid="login_error"]');
      let foundError = false;

      for (const container of errorContainers) {
        if (!container) continue;
        const text = container.innerText.toLowerCase();
        if (
          text.includes('không kết nối với tài khoản nào') ||
          text.includes('không chính xác') ||
          text.includes('the password that you') ||
          text.includes('find your account') ||
          text.includes('sai mật khẩu') ||
          text.includes('mật khẩu không đúng') ||
          text.includes('không khớp') ||
          text.includes('nhập sai')
        ) {
          foundError = true;
          break;
        }
      }
      return foundError;
    });

    if (loginError) {
      throw new Error('Sai tài khoản hoặc mật khẩu');
    }

    // Xử lý 2FA (cả dạng modern /two_step_verification lẫn legacy checkpoint)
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
        await page.bringToFront().catch(() => { });
        return {
          success: false,
          needsManualVerification: true,
          error: 'Trang xác thực 2FA đang bị chặn bởi reCAPTCHA / kiểm tra bảo mật. Vui lòng tự xác minh trên cửa sổ Chrome đang mở.'
        };
      }

      if (!twoFactorCode) {
        throw new Error('Tài khoản yêu cầu mã 2FA nhưng không có Secret Key');
      }

      console.log(`[Playwright] Tạo mã 2FA TOTP cho UID ${uid}...`);
      const token = await generateTOTP(twoFactorCode);
      console.log(`[Playwright] Mã 2FA TOTP đã tạo: ${token}`);

      // Kiểm tra xem đã có cookie c_user chưa
      let alreadyLoggedIn = false;
      try {
        const curCookies = await browser.cookies('https://www.facebook.com');
        alreadyLoggedIn = curCookies.some(c => c.name === 'c_user');
      } catch (e) { }

      if (alreadyLoggedIn) {
        console.log('[Playwright] ✅ Tài khoản đã đăng nhập thành công (phát hiện cookie c_user)!');
      } else {
        // Tạo mã TOTP mới nhất để tránh mã cũ bị quá hạn 30s trong thời gian giải captcha
        const freshToken = await generateTOTP(twoFactorCode);
        console.log(`[Playwright] Tạo mã 2FA TOTP mới nhất: ${freshToken}`);

        // === DIAGNOSTIC: Log tất cả input trên trang để debug ===
        await page.waitForTimeout(2000); // Chờ trang 2FA load xong
        try {
          const allInputs = await safePageEvaluate(page, () => {
            const inputs = document.querySelectorAll('input');
            return Array.from(inputs).map((el, i) => ({
              index: i,
              type: el.type,
              name: el.name,
              id: el.id,
              placeholder: el.placeholder,
              inputmode: el.inputMode,
              autocomplete: el.autocomplete,
              ariaLabel: el.getAttribute('aria-label'),
              dataTestId: el.getAttribute('data-testid'),
              visible: el.offsetParent !== null,
              className: el.className.substring(0, 80),
            }));
          });
          console.log(`[Playwright][2FA-DEBUG] Tìm thấy ${allInputs.length} input trên trang:`);
          allInputs.forEach(inp => {
            console.log(`  [input #${inp.index}] type="${inp.type}" name="${inp.name}" id="${inp.id}" placeholder="${inp.placeholder}" inputmode="${inp.inputmode}" autocomplete="${inp.autocomplete}" aria-label="${inp.ariaLabel}" data-testid="${inp.dataTestId}" visible=${inp.visible} class="${inp.className}"`);
          });
        } catch (debugErr) {
          console.log('[Playwright][2FA-DEBUG] Lỗi khi log inputs:', debugErr.message);
        }

        // === Tìm ô nhập 2FA với selector mở rộng (loại trừ input đang disabled/busy khi Facebook đang tự submit) ===
        const codeInput = page.locator(
          'input[type="text"]:not([disabled]):not([aria-busy="true"]):visible, ' +
          'input[type="tel"]:not([disabled]):not([aria-busy="true"]):visible, ' +
          'input[type="number"]:not([disabled]):not([aria-busy="true"]):visible, ' +
          'input[inputmode="numeric"]:not([disabled]):not([aria-busy="true"]):visible, ' +
          'input[autocomplete="one-time-code"]:not([disabled]):not([aria-busy="true"]):visible, ' +
          '#approvals_code:not([disabled]):visible, ' +
          'input[name="approvals_code"]:not([disabled]):visible'
        ).first();

        let found2FAInput = await codeInput.isVisible({ timeout: 10000 }).catch(() => false);
        let filledByFallback = false;

        // Kiểm tra lại xem trang đã tự chuyển sang remember_browser hoặc đã có cookie c_user chưa
        const alreadySubmitted2FA = page.url().includes('remember_browser') ||
          (await browser.cookies('https://www.facebook.com').catch(() => [])).some(c => c.name === 'c_user');

        // === Fallback: Dùng JS evaluate tìm input nếu locator thất bại ===
        if (!found2FAInput && !alreadySubmitted2FA) {
          console.log('[Playwright] Locator không tìm thấy, thử fallback JS evaluate...');
          try {
            const fallbackResult = await safePageEvaluate(page, (totpCode) => {
              // Tìm tất cả input, ưu tiên input visible và chưa bị disabled
              const allInputs = Array.from(document.querySelectorAll('input'));
              const candidates = allInputs.filter(el => {
                if (el.disabled || el.getAttribute('aria-busy') === 'true') return false;
                const rect = el.getBoundingClientRect();
                const style = window.getComputedStyle(el);
                const isVisible = rect.width > 0 && rect.height > 0 &&
                  style.display !== 'none' && style.visibility !== 'hidden';
                const isHiddenType = el.type === 'hidden' || el.type === 'submit' || el.type === 'checkbox' || el.type === 'radio';
                return isVisible && !isHiddenType;
              });

              if (candidates.length === 0) return { success: false, reason: 'Không tìm thấy input visible/enabled nào' };

              // Ưu tiên theo thứ tự: numeric inputmode > tel type > text type > bất kỳ
              const prioritized = candidates.sort((a, b) => {
                const score = (el) => {
                  if (el.inputMode === 'numeric' || el.autocomplete === 'one-time-code') return 0;
                  if (el.type === 'tel' || el.type === 'number') return 1;
                  if (el.name?.includes('code') || el.name?.includes('approvals') || el.id?.includes('code')) return 2;
                  if (el.type === 'text') return 3;
                  return 4;
                };
                return score(a) - score(b);
              });

              const target = prioritized[0];
              // Nếu ô đã chứa sẵn mã 6 số và đang xử lý, không ghi đè
              if (target.value && target.value.trim() === totpCode) {
                return { success: true, alreadyFilled: true, inputInfo: { type: target.type, id: target.id } };
              }
              // Focus, clear, và nhập mã
              target.focus();
              target.value = '';
              // Dispatch input event để React nhận
              target.dispatchEvent(new Event('input', { bubbles: true }));
              target.dispatchEvent(new Event('change', { bubbles: true }));

              // Set value qua nativeInputValueSetter (bypass React controlled input)
              const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
                window.HTMLInputElement.prototype, 'value'
              ).set;
              nativeInputValueSetter.call(target, totpCode);
              target.dispatchEvent(new Event('input', { bubbles: true }));
              target.dispatchEvent(new Event('change', { bubbles: true }));

              return {
                success: true,
                inputInfo: {
                  type: target.type,
                  name: target.name,
                  id: target.id,
                  placeholder: target.placeholder,
                },
                totalCandidates: candidates.length,
              };
            }, freshToken);

            if (fallbackResult && fallbackResult.success) {
              console.log(`[Playwright] Fallback JS đã điền mã 2FA thành công vào input:`, JSON.stringify(fallbackResult.inputInfo));
              found2FAInput = true;
              filledByFallback = true;
            } else {
              console.log(`[Playwright] Fallback JS thất bại:`, fallbackResult?.reason || 'unknown');
            }
          } catch (fallbackErr) {
            console.log('[Playwright] Fallback JS lỗi:', fallbackErr.message);
          }
        }

        if (alreadySubmitted2FA) {
          console.log('[Playwright] Facebook đang xử lý/chuyển trang remember_browser sau 2FA, bỏ qua bước điền lại.');
          await page.waitForTimeout(3000);
        } else if (found2FAInput) {
          // Chỉ fill bằng locator nếu fallback chưa điền VÀ input vẫn còn enabled
          if (!filledByFallback && await codeInput.isVisible({ timeout: 1000 }).catch(() => false)) {
            const isEnabled = await codeInput.isEnabled({ timeout: 1500 }).catch(() => false);
            if (isEnabled) {
              console.log('[Playwright] Tìm thấy ô nhập 2FA bằng locator, tiến hành điền mã...');
              await codeInput.fill(freshToken, { timeout: 6000 }).catch(err => {
                console.warn('[Playwright] Bỏ qua lỗi fill 2FA (có thể trang đã chuyển tiếp):', err.message);
              });
            } else {
              console.log('[Playwright] Ô nhập 2FA đã disabled/đang submit, bỏ qua bước điền.');
            }
          }
          await page.waitForTimeout(500);

          if (!page.url().includes('remember_browser')) {
            // Tìm nút Continue/Submit
            const continue2FA = page.locator(
              'div[role="button"]:has-text("Continue"):visible, ' +
              'div[role="button"]:has-text("Tiếp tục"):visible, ' +
              'button:has-text("Continue"):visible, ' +
              'button:has-text("Tiếp tục"):visible, ' +
              'button:has-text("Submit"):visible, ' +
              'button:has-text("Gửi"):visible, ' +
              'button:has-text("Xác nhận"):visible, ' +
              '#checkpointSubmitButton:visible, ' +
              'button[type="submit"]:visible'
            ).first();

            if (await continue2FA.isVisible({ timeout: 3000 }).catch(() => false)) {
              console.log('[Playwright] Tìm thấy nút Continue/Submit (2FA), click...');
              await continue2FA.click({ force: true }).catch(() => { });
            } else {
              console.log('[Playwright] Không tìm thấy nút Continue, thử nhấn Enter...');
              try {
                await page.keyboard.press('Enter');
              } catch (e) {
                console.log('[Playwright] Lỗi nhấn Enter:', e.message);
              }
            }
          }

          await page.waitForTimeout(7000);
        } else {
          console.log('[Playwright] KHÔNG tìm thấy ô nhập 2FA bằng cả locator lẫn fallback JS.');
        }
      }
    }

    console.log('[Playwright] Đang xử lý các popup Lưu trình duyệt nếu có...');
    // Xử lý màn hình "Lưu trình duyệt" (Save Browser) hoặc thông báo tạm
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
        await page.waitForTimeout(3000);
      }
    } catch (e) { }

    await dismissFacebookPopups(page);

    // Xác minh chắc chắn đã vào được Facebook thật sự trước khi báo thành công
    const verifiedLoggedIn = await waitAndCheckFacebookLoggedIn(browser, page, 5000);
    let cookieStr = '';
    try {
      const cookies = await browser.cookies('https://www.facebook.com');
      if (cookies.some(c => c.name === 'c_user' && c.value && String(c.value).trim() !== '')) {
        cookieStr = cookies.map(c => `${c.name}=${c.value}`).join('; ');
      }
    } catch (e) { }

    if (!verifiedLoggedIn || !cookieStr) {
      const endGate = await detectHumanVerificationGate(page);
      return {
        success: false,
        needsManualVerification: true,
        error: endGate.isBlockedByCaptcha
          ? 'Facebook yêu cầu xác minh CAPTCHA ("Tôi không phải là người máy"). Vui lòng tự xác minh trên cửa sổ Chrome đang mở.'
          : `Đăng nhập chưa hoàn tất (URL: ${page.url()}). Vui lòng hoàn tất xác minh trên cửa sổ Chrome đang mở.`
      };
    }

    await syncCookiesToApi(browser, id, authToken, workspaceId);

    return { success: true, message: 'Login completed', cookie: cookieStr };

  } catch (error) {
    console.error('[Playwright Runner Error]', error);
    throw error;
  }
}

const latestScreenshots = new Map();

// Bắt đầu vòng lặp chụp màn hình cho Live Dashboard (mỗi 2.5 giây)
const screenshotsDir = path.join(__dirname, '..', 'public', 'screenshots');
if (!fs.existsSync(screenshotsDir)) {
  try {
    fs.mkdirSync(screenshotsDir, { recursive: true });
  } catch (e) { }
}

setInterval(async () => {
  // Clean up stale screenshots if browser is closed
  for (const profileId of latestScreenshots.keys()) {
    if (!activeBrowsers.has(profileId)) {
      latestScreenshots.delete(profileId);
      try {
        const p = path.join(screenshotsDir, `${profileId}.jpg`);
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch (e) { }
    }
  }

  for (const [profileId, browser] of activeBrowsers.entries()) {
    try {
      if (!browser) continue;
      const pages = await browser.pages();
      // Ưu tiên tab Facebook, hoặc tab đang active
      let page = pages.find(p => p.url().includes('facebook.com') && !p.isClosed());
      if (!page) {
        page = pages.find(p => !p.isClosed());
      }

      if (page && !page.isClosed()) {
        const title = await page.title().catch(() => 'Facebook');
        const url = page.url();
        const buffer = await page.screenshot({ type: 'jpeg', quality: 50, timeout: 4000 }).catch(() => null);

        if (buffer) {
          const base64 = `data:image/jpeg;base64,${buffer.toString('base64')}`;
          latestScreenshots.set(profileId, {
            screenshot: base64,
            url,
            title,
            timestamp: Date.now()
          });

          try {
            const screenshotPath = path.join(screenshotsDir, `${profileId}.jpg`);
            fs.writeFileSync(screenshotPath, buffer);
          } catch (e) { }
        }
      }
    } catch (e) {
      // Bỏ qua lỗi chụp màn hình để không làm gián đoạn tiến trình
    }
  }
}, 2500);

module.exports = {
  runPlaywrightLogin,
  activeBrowsers,
  parseProxy,
  prepareProxyForBrowser,
  isNetworkOrProxyFailure,
  generateFingerprint,
  latestScreenshots,
  generateTOTP,
  parseCookies,
  cleanStaleLockFiles,
  dismissFacebookPopups,
  checkFacebookLoggedIn,
  waitAndCheckFacebookLoggedIn,
  buildPlaywrightLaunchOptions,
  humanTypeIntoInput,
  detectHumanVerificationGate,
  checkAndSolveFunCaptcha,
  checkAndSolveImageCaptcha,
  syncCookiesToApi
};

