// Offline only. Use a temporary home for simulated holds and no Facebook accounts.
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('../../../electron-app/node_modules/playwright');
const { activeBrowsers, prepareProxyForBrowser } = require('../../../electron-app/playwright-runner');
const { startAutomationTask } = require('../../../electron-app/automation-runner');
const health = require('../../../electron-app/facebook-health');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'topify-health-'));
const account = { id: 'a', profileId: 'offline', uid: '42', status: 'LIVE', authToken: 'test', workspaceId: 'w' };
const holdFile = path.join(home, '.autopost', 'holds', 'a.txt');

async function main() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const originalHome = os.homedir;
  const originalFetch = global.fetch;
  os.homedir = () => home;
  let status = 'CHECKPOINT', offline = false, html = '', failure = false;
  const writes = [];
  global.fetch = async (url, opts) => {
    assert.equal(opts.headers.Authorization, 'Bearer test');
    assert.equal(opts.headers['x-workspace-id'], 'w');
    if (offline) throw new Error('offline');
    if (url.endsWith('/check-live')) return Response.json({ success: true, id: 'a', profileId: 'offline', uid: '42', status, updatedAt: 'rev' });
    assert.ok(url.endsWith('/login'));
    const body = JSON.parse(opts.body);
    writes.push(body);
    status = body.status;
    return Response.json({ success: true, status });
  };
  try {
    const ctx = await browser.newContext({ offline: true });
    ctx.manualSession = true;
    ctx.proxyConfigStr = '';
    activeBrowsers.set('offline', ctx);
    await ctx.route('**/*', r => failure ? r.abort('connectionfailed') : r.fulfill({ contentType: 'text/html', body: html }));
    const page = await ctx.newPage();
    assert.equal(health.facebookUrl('https://facebook.com.invalid/'), undefined);
    assert.equal(health.gateFromUrl('https://www.facebook.com/posts/42?next=/login'), undefined);
    await assert.rejects(prepareProxyForBrowser('invalid'), /Proxy/);
    await assert.rejects(health.manualSession({ ...account, batch: true }), { accountStatus: 'CHECKPOINT' });
    await assert.rejects(health.preflight({ ...account, uid: '3' }, account), /Hồ sơ/);
    await assert.rejects(health.exclusive('offline', () => health.exclusive('offline', () => {})), /đang được sử dụng/);
    const run = () => startAutomationTask({ ...account, accounts: [account], profileIds: ['offline'], taskId: 'simulated', config: {} });
    const blocked = await run();
    assert.equal(blocked.success, false);
    assert.equal(blocked.results[0].accountStatus, 'CHECKPOINT');
    assert.equal(blocked.results[0].success, false);
    assert.equal(writes.length, 0);
    status = 'LIVE';
    assert.equal((await run()).results[0].skipped, true);
    assert.equal(page.isClosed(), false);
    for (const [route, expected] of [['checkpoint/1', 'CHECKPOINT'], ['two_step_verification/', 'CHECKPOINT'], ['login.php', 'SESSION_EXPIRED']]) {
      await page.goto('https://www.facebook.com/' + route);
      await assert.rejects(health.checkGate(page), { accountStatus: expected });
    }
    html = '<input autocomplete="one-time-code">';
    const verify = () => health.manualSession({ ...account, verifyOnly: true });
    await assert.rejects(verify(), { accountStatus: 'CHECKPOINT' });
    assert.deepEqual(writes, [{ id: 'a', status: 'CHECKPOINT' }]);
    html = '<form><input type="password"></form>';
    await assert.rejects(verify(), { accountStatus: 'SESSION_EXPIRED' });
    assert.equal(writes.length, 1);
    html = '<div role="navigation"></div><div role="feed"></div>';
    const setUid = value => ctx.addCookies([{ name: 'c_user', value, domain: '.facebook.com', path: '/' }]);
    await setUid('999');
    await assert.rejects(verify(), { accountStatus: 'SESSION_EXPIRED' });
    assert.equal(status, 'CHECKPOINT');
    await setUid('42');
    assert.equal((await verify()).sessionVerified, true);
    assert.equal(writes.at(-1).verifiedAtVersion, 'rev');
    assert.equal(status, 'LIVE');
    failure = true;
    await assert.rejects(verify());
    assert.equal(writes.length, 2);
    assert.equal(status, 'LIVE');
    offline = true;
    await assert.rejects(health.preflight(account, account), /đồng bộ/);
    await health.reportHold(account, 'CHECKPOINT', account);
    assert.equal(fs.readFileSync(holdFile, 'utf8'), 'CHECKPOINT');
    offline = false;
    await assert.rejects(health.preflight(account, account), { accountStatus: 'CHECKPOINT' });
    assert.equal(status, 'CHECKPOINT');
    assert.equal(fs.existsSync(holdFile), false);
    await assert.rejects(health.preflight(account, account), { accountStatus: 'CHECKPOINT' });
    assert.equal(writes.length, 3);
    console.log('Offline browser, workspace, batch, local hold, proxy, and manual verification tests passed.');
  } finally {
    activeBrowsers.clear();
    await browser.close();
    global.fetch = originalFetch;
    os.homedir = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
}
main().then(() => process.exit(0), err => { console.error(err); process.exit(1); });
