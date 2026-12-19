const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pending = new Map();
const busy = new Set();
const messages = {
  CHECKPOINT: 'Facebook yêu cầu xác minh. Đã dừng tài khoản.',
  SESSION_EXPIRED: 'Phiên không còn hợp lệ. Hãy đăng nhập đúng tài khoản và kiểm tra phiên.',
  DEAD: 'Tài khoản đang bị khóa.',
};

function failure(message, status) {
  return Object.assign(new Error(message), { healthError: true, accountStatus: status });
}

function hold(status) {
  return failure(messages[status] || 'Tài khoản chưa sẵn sàng.', status);
}

async function exclusive(profile, work) {
  if (!profile || !/^[a-zA-Z0-9_-]+$/.test(profile)) throw failure('Không xác định được hồ sơ Facebook.');
  if (busy.has(profile)) throw failure('Hồ sơ đang được sử dụng. Đã bỏ qua lượt này.');
  busy.add(profile);
  try { return await work(); } finally { busy.delete(profile); }
}

async function request(route, body, { authToken, workspaceId } = {}) {
  if (!authToken || !body.id) throw failure('Thiếu phiên Topify hoặc mã tài khoản.');
  try {
    const res = await fetch((process.env.API_URL || 'https://topify.vn/api') + '/facebook-accounts/' + route, {
      method: route === 'login' ? 'PATCH' : 'POST',
      headers: {
        'Content-Type': 'application/json', Authorization: 'Bearer ' + authToken,
        ...(workspaceId ? { 'x-workspace-id': workspaceId } : {}),
      },
      redirect: 'error', signal: AbortSignal.timeout(8000), body: JSON.stringify(body),
    });
    if (res.status === 409) throw failure('Trạng thái đã thay đổi. Hãy kiểm tra lại phiên.');
    if (!res.ok) throw new Error();
    const data = await res.json();
    if (!data?.success) throw new Error();
    return data;
  } catch (err) {
    if (err.healthError) throw err;
    throw failure('Không đồng bộ được trạng thái với Topify. Đã dừng lượt này.');
  }
}

async function readStatus(account, auth) {
  const data = await request('check-live', { id: account?.id }, auth);
  if (data.id !== account.id || !data.updatedAt || !data.profileId || data.profileId !== account.profileId ||
      String(data.uid || '') !== String(account.uid || '')) throw failure('Hồ sơ đã thay đổi. Hãy tải lại danh sách.');
  return data;
}

// Only persist a hold code, never cookies, credentials or profile contents.
function fileFor(id) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw failure('Mã tài khoản không hợp lệ.');
  return path.join(os.homedir(), '.autopost', 'holds', id + '.txt');
}

function localStatus(id) {
  if (pending.has(id)) return pending.get(id);
  try {
    const status = fs.readFileSync(fileFor(id), 'utf8');
    return status === 'SESSION_EXPIRED' ? status : 'CHECKPOINT';
  } catch (err) {
    if (err.code !== 'ENOENT') throw failure('Không đọc được trạng thái tạm dừng cục bộ.');
  }
}

function clearHold(id) {
  try { fs.rmSync(fileFor(id), { force: true }); }
  catch { throw failure('Không xóa được trạng thái tạm dừng cục bộ.'); }
  pending.delete(id);
}

async function reportHold(account, status, auth) {
  const { id } = account;
  if (status !== 'CHECKPOINT' && status !== 'SESSION_EXPIRED') return;
  if (localStatus(id) === 'CHECKPOINT') status = 'CHECKPOINT';
  pending.set(id, status);
  try {
    const file = fileFor(id);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, status, { mode: 0o600 });
  } catch { console.warn('[Facebook] Không ghi được trạng thái tạm dừng xuống đĩa.'); }
  try {
    const data = await request('login', { id, status }, auth);
    if (data.status === status) clearHold(id);
  } catch { console.warn('[Facebook] Chờ đồng bộ trạng thái tạm dừng.'); }
}

async function preflight(account, auth) {
  const data = await readStatus(account, auth);
  const saved = localStatus(account.id);
  if (saved) {
    if (data.status === 'LIVE' || (saved === 'CHECKPOINT' && data.status === 'SESSION_EXPIRED')) {
      await reportHold(account, saved, auth);
      throw hold(saved);
    }
    clearHold(account.id);
  }
  if (data.status !== 'LIVE') throw hold(data.status);
}

function facebookUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:' && /(^|\.)facebook\.com$/i.test(url.hostname)) return url;
  } catch {}
}

function gateFromUrl(raw) {
  const url = facebookUrl(raw);
  if (!url) return;
  if (/^\/(checkpoint|captcha|recover|two_step_verification|two_factor|auth_platform|challenge)(\/|$)/i.test(url.pathname)) return 'CHECKPOINT';
  if (/^\/login(?:\.php|\/|$)/i.test(url.pathname) || url.searchParams.get('stype') === 'lo') return 'SESSION_EXPIRED';
}

async function checkGate(page) {
  if (!facebookUrl(page.url())) throw failure('Không xác nhận được trang Facebook. Đã dừng lượt này.');
  const status = gateFromUrl(page.url());
  if (status === 'CHECKPOINT') throw hold(status);
  const challenge = await page.locator('iframe[src*="recaptcha"]:visible, iframe[src*="arkose"]:visible, iframe[src*="hcaptcha"]:visible, img[src*="/captcha/"]:visible, input[name="approvals_code"]:visible, input[autocomplete="one-time-code"]:visible, #arkose-captcha:visible').count();
  if (challenge) throw hold('CHECKPOINT');
  if (status || await page.locator('form input[name="pass"]:visible, form input[type="password"]:visible').count()) throw hold('SESSION_EXPIRED');
}

async function identity(browser, account) {
  const cookies = await browser.cookies('https://www.facebook.com');
  if (!/^\d+$/.test(account.uid || '')) throw failure('Hãy cập nhật UID Facebook dạng số trong hồ sơ trên web trước khi kiểm tra phiên.');
  const users = cookies.filter(c => c.name === 'c_user');
  if (users.length !== 1 || users[0].value !== String(account.uid)) throw hold('SESSION_EXPIRED');
  return cookies;
}

async function verifySession(browser, page, account) {
  const { waitAndCheckFacebookLoggedIn } = require('./playwright-runner');
  const response = await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
  if (!response?.ok()) throw failure('Không tải được Facebook. Kiểm tra mạng hoặc proxy.');
  await checkGate(page);
  await identity(browser, account);
  const valid = await waitAndCheckFacebookLoggedIn(browser, page, 8000);
  await checkGate(page);
  if (!valid) throw failure('Chưa xác nhận được phiên trình duyệt. Đã dừng lượt này.');
  return identity(browser, account);
}

async function checkSavedSession(account) {
  const { activeBrowsers, launchFacebookProfile } = require('./playwright-runner');
  const existing = activeBrowsers.get(account.profileId);
  if (existing && (existing.proxyConfigStr || '') !== (account.proxy || '')) {
    throw failure('Proxy của cửa sổ đang mở khác cấu hình hồ sơ. Hãy đóng cửa sổ đó rồi kiểm tra lại.');
  }
  const browser = existing || await launchFacebookProfile(account.profileId, account.proxy, { temporary: true });
  let page;
  try {
    // Never navigate or close the user's tab, even when it contains a login form.
    page = await browser.newPage();
    const cookies = await verifySession(browser, page, account);
    return { cookies, windowOpen: Boolean(existing) };
  } catch (err) {
    if (err.healthError) throw err;
    throw failure('Chưa kiểm tra được phiên. Hãy kiểm tra cửa sổ Chrome, mạng hoặc proxy rồi thử lại.');
  } finally {
    if (!existing) await browser.close().catch(() => {});
    else if (page) await page.close().catch(() => {});
  }
}

async function manualSession(account) {
  const { activeBrowsers, runPlaywrightLogin } = require('./playwright-runner');
  return exclusive(account.profileId, async () => {
    const snapshot = await readStatus(account, account);
    if (account.batch && (snapshot.status !== 'LIVE' || localStatus(account.id))) throw hold(localStatus(account.id) || snapshot.status);
    try {
      if (!account.verifyOnly) {
        const result = await runPlaywrightLogin(account);
        const page = activeBrowsers.get(account.profileId)?.pages().find(p => facebookUrl(p.url()));
        if (page) await checkGate(page);
        return result;
      }
      const { cookies, windowOpen } = await checkSavedSession(account);
      const cookie = cookies.map(c => c.name + '=' + c.value).join('; ');
      const data = await request('login', { id: account.id, status: 'LIVE', cookie, verifiedAtVersion: snapshot.updatedAt }, account);
      if (data.status !== 'LIVE') throw failure('Chưa xác nhận được trạng thái trên máy chủ.');
      clearHold(account.id);
      return { success: true, sessionVerified: true, windowOpen };
    } catch (err) {
      if (err.accountStatus && snapshot.status !== 'DEAD' && snapshot.status !== 'CHECKPOINT') await reportHold(account, err.accountStatus, account);
      throw err;
    }
  });
}

module.exports = { exclusive, preflight, reportHold, facebookUrl, gateFromUrl, hold, checkGate, identity, verifySession, manualSession };
