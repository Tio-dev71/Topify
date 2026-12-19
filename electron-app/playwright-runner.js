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
    console.warn('[parseProxy] Proxy không hợp lệ.');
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
  if (!trimmed) throw new Error('Proxy không hợp lệ');

  const parsed = parseProxy(trimmed);
  if (!parsed) throw new Error('Proxy không hợp lệ');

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
      console.warn('[Proxy] Không tạo được kết nối trung gian.');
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
  const { id, uid, profileId, proxy } = accountData;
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
          throw new Error('Không thể khởi động trình duyệt qua proxy.');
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
      browser.manualSession = true;
      activeBrowsers.set(safeProfileId, browser);
    }

    // Login Flow
    let pages = browser.pages();
    let page = pages.find(p => p.url().includes('facebook.com') && !p.isClosed()) || (pages.length > 0 ? pages[0] : await browser.newPage());

    await cleanupExtraTabs(browser, page);
    await page.bringToFront();

    // The user completes sign-in in this window. Opening it never releases a hold.
    const response = await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
    if (!response?.ok()) throw new Error('Không tải được Facebook.');
    return { success: true, manualOnly: true };
  } catch (error) {
    throw new Error(isNetworkOrProxyFailure(error)
      ? 'Không kết nối được Facebook. Kiểm tra mạng hoặc proxy.'
      : 'Không mở được hồ sơ Facebook. Hãy kiểm tra trình duyệt và proxy.');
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
    if (!activeBrowsers.has(profileId) || activeBrowsers.get(profileId)?.manualSession) {
      latestScreenshots.delete(profileId);
      try {
        const p = path.join(screenshotsDir, `${profileId}.jpg`);
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch (e) { }
    }
  }

  for (const [profileId, browser] of activeBrowsers.entries()) {
    try {
      if (!browser || browser.manualSession) continue;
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

