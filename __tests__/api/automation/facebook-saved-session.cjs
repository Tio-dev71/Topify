// Run with node __tests__/api/automation/facebook-saved-session.cjs.
// Real Chrome persistence, isolated home, mock Topify, all browser requests intercepted offline.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { chromium } = require('../../../electron-app/node_modules/playwright');
const { activeBrowsers } = require('../../../electron-app/playwright-runner');
const { manualSession } = require('../../../electron-app/facebook-health');
const { scanFacebookPostsLocal } = require('../../../electron-app/automation-runner');

async function test() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'topify-verify-'));
  const original = { homedir: os.homedir, fetch: global.fetch, launch: chromium.launchPersistentContext };
  const account = { id: 'test', uid: '42', profileId: 'fixture', authToken: 'offline', proxy: 'http://127.0.0.1:8001' };
  const directory = path.join(home, '.autopost', 'profiles', account.profileId);
  const verify = () => manualSession({ ...account, verifyOnly: true });
  const writes = [];
  const contexts = new Set();
  let html = '<div role="navigation"></div><div role="feed"></div>';
  let status = 'CHECKPOINT', busy = false, launches = 0;
  try {
    os.homedir = () => home;
    global.fetch = async (url, opts) => {
      if (url.endsWith('/check-live')) return Response.json({ id: 'test', profileId: 'fixture', uid: '42', updatedAt: 'v1', status, success: true });
      assert.ok(url.endsWith('/login'));
      const data = JSON.parse(opts.body);
      writes.push(data);
      status = data.status;
      return Response.json({ success: true, status });
    };
    chromium.launchPersistentContext = async (dir, opts) => {
      assert.equal(dir, directory);
      assert.equal(opts.proxy.server, account.proxy);
      launches++;
      if (busy) throw new Error('profile is locked');
      const ctx = await original.launch.call(chromium, dir, { ...opts, headless: true, offline: true, serviceWorkers: 'block' });
      contexts.add(ctx);
      ctx.once('close', () => contexts.delete(ctx));
      await ctx.route('**/*', route => html === null ? route.abort('connectionfailed') :
        route.fulfill({ contentType: 'text/html', body: html }));
      return ctx;
    };

    await assert.rejects(verify(), /chưa có hồ sơ/);
    assert.equal(launches, 0);
    assert.ok(!fs.existsSync(directory));
    assert.equal(writes.length, 0);
    // Simulate a local session saved by a previous Desktop process.
    const seed = await original.launch.call(chromium, directory, { channel: 'chrome', headless: true, offline: true });
    await seed.addCookies([{ name: 'c_user', value: '42', domain: '.facebook.com', path: '/', expires: Math.floor(Date.now()/1000) + 3600 }]);
    await seed.close();
    assert.equal(activeBrowsers.size, 0);
    busy = true;
    await assert.rejects(verify(), /đang được dùng/);
    assert.equal(launches, 1);
    assert.equal(writes.length, 0);
    busy = false;
    assert.deepEqual(await verify(), { success: true, sessionVerified: true, windowOpen: false });
    assert.equal(contexts.size, 0);
    assert.equal(activeBrowsers.size, 0);
    assert.equal(writes[0].verifiedAtVersion, 'v1');
    assert.equal(writes[0].cookie, 'c_user=42');
    assert.equal(status, 'LIVE');
    const scan = () => scanFacebookPostsLocal({
      accounts: [{ ...account, status: 'LIVE' }], authToken: 'offline',
      targetUrl: 'facebook.com/groups/123/', limit: 1,
    });
    const fixture = '<div role="article"><a href="/groups/123/posts/111/">5h</a></div>';
    html = fixture;
    assert.equal((await scan()).posts[0].id, '111');
    assert.equal(contexts.size, 0);
    html = null;
    await assert.rejects(verify(), /mạng hoặc proxy/);
    assert.equal(contexts.size, 0);
    assert.equal(writes.length, 1);
    html = '<input autocomplete="one-time-code">';
    await assert.rejects(verify(), { accountStatus: 'CHECKPOINT' });
    assert.equal(status, 'CHECKPOINT');
    assert.equal(contexts.size, 0);

    html = '<div role="navigation"></div><div role="feed"></div>';
    await manualSession(account);
    const ctx = activeBrowsers.get('fixture');
    const [originalPage] = ctx.pages();
    await originalPage.goto('https://www.facebook.com/fixture/');
    const before = launches;
    await assert.rejects(manualSession({ ...account, proxy: 'http://127.0.0.1:8002', verifyOnly: true }), /Proxy/);
    assert.equal(writes.length, 2);
    assert.deepEqual(await verify(), { success: true, sessionVerified: true, windowOpen: true });
    assert.equal(launches, before);
    assert.equal(ctx.pages().length, 1);
    assert.equal(originalPage.url(), 'https://www.facebook.com/fixture/');
    assert.equal(originalPage.isClosed(), false);
    assert.equal(writes.length, 3);
    html = fixture;
    const read = await scan();
    assert.equal(read.source, 'local_playwright_auth');
    assert.equal(read.posts[0].id, '111');
    assert.equal(launches, before);
    assert.equal(ctx.pages().length, 1);
    assert.equal(originalPage.url(), 'https://www.facebook.com/fixture/');
    html = '<input autocomplete="one-time-code">';
    const blocked = await scan();
    assert.equal(blocked.stopScan, true);
    assert.equal(status, 'CHECKPOINT');
    assert.equal(ctx.pages().length, 1);
    await ctx.close();
    assert.equal(activeBrowsers.size, 0);
    console.log('Saved and open Chrome sessions, locks, proxy mismatch, offline failure, challenge, and cleanup passed.');
  } finally {
    for (const ctx of contexts) await ctx.close().catch(() => {});
    chromium.launchPersistentContext = original.launch;
    os.homedir = original.homedir;
    global.fetch = original.fetch;
    fs.rmSync(home, { recursive: true, force: true });
  }
}
test().then(() => process.exit(0), err => { console.error(err); process.exit(1); });
