// Offline integration test. Run with node __tests__/api/automation/facebook-dom.cjs
const assert = require('node:assert/strict');
const { chromium } = require('../../../electron-app/node_modules/playwright');
const { activeBrowsers } = require('../../../electron-app/playwright-runner');
const { scanFacebookPostsLocal, extractPostsFromLoadedPage, emptyScanResult } = require('../../../electron-app/automation-runner');
const { countVisibleComments } = require('../../../electron-app/automation-actions');

async function main() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage({ offline: true });
    const base = 'https://www.facebook.com/groups/1/';
    const article = (id, time, body) => `<div role="article">
      <div><h3>TOP Community</h3><a href="${base}posts/${id}/">${time}</a></div>
      <div dir="auto">${body}</div>
      <div role="article" aria-label="Bình luận"><a href="${base}posts/${id}/?comment_id=5">5 phút</a></div>
    </div>`;
    await page.setContent([
      article(1, '10 giờ', 'BẢN QUYỀN LOGO FESTIVAL HOA ĐÀ LẠT<br>Ngày 9/12/2020'),
      article(2, '2 ngày', '10 giờ trước'),
      article(3, '', 'mới 10 giờ'),
      article(4, '', 'đang tải'),
      article(5, '47h', 'test'),
    ].join(''));
    const scanPage = {
      url: () => base, title: () => page.title(), evaluate: fn => page.evaluate(fn),
      isClosed: () => false, waitForTimeout: async () => {},
      mouse: { wheel: async () => page.locator('a[href$="/4/"]').evaluate(a => a.textContent = '10 giờ') },
    };
    const result = await extractPostsFromLoadedPage(scanPage, base, 10, 48);
    assert.deepEqual(result.posts.map(p => p.id), ['1', '5', '4']);
    assert.equal(result.filteredOutOldCount, 1);
    assert.equal(result.unknownTimeCount, 1);
    assert.equal(emptyScanResult({ ...result, posts: [] }, 48, 'fixture').success, false);
    assert.equal(emptyScanResult({ filteredOutOldCount: 1 }, 48, 'fixture').noRecentPosts, true);
    // Route every request to fixtures. Fail immediately if a public browser is opened.
    const session = await browser.newContext({ offline: true });
    await session.addCookies([{ name: 'c_user', value: '1', domain: '.facebook.com', path: '/' }]);
    const visits = [];
    await session.route('**/*', route => {
      visits.push(route.request().url());
      const target = route.request().url().split('?')[0];
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: article(9, '10 giờ', 'Bài thử').replaceAll(base, target) });
    });
    activeBrowsers.set('fixture', session);
    const launch = chromium.launch;
    const originalFetch = global.fetch;
    global.fetch = async () => Response.json({ id: 'test', uid: '1', success: true, status: 'LIVE', updatedAt: 'fixture', profileId: 'fixture' });
    let anonymousLaunches = 0;
    chromium.launch = async () => { anonymousLaunches++; throw new Error('unexpected public browser'); };
    try {
      const accounts = [{ id: 'test', uid: '1', profileId: 'fixture', status: 'LIVE' }];
      for (const targetUrl of [base, 'facebook.com/SomePage']) {
        const scan = await scanFacebookPostsLocal({ targetUrl, limit: 1, accounts, authToken: "fixture" });
        assert.ok(scan.success, scan.error);
        assert.equal(scan.source, 'local_playwright_auth');
        assert.equal(scan.posts[0].id, '9');
        assert.equal(session.pages().length, 0);
      }
      assert.equal((await scanFacebookPostsLocal({ targetUrl: 'https://example.org', accounts })).success, false);
      assert.equal(anonymousLaunches, 0);
      assert.ok(visits.some(url => url.includes('/SomePage/')));
      assert.ok(visits.some(url => url.includes('/groups/1/')));
      // Chronological group feed has no usable links. Retry the same group's normal feed.
      session.on('page', tab => { tab.waitForTimeout = async () => {}; });
      await session.route('**/groups/2/**', route => {
        const url = new URL(route.request().url());
        const body = url.searchParams.has('sorting_setting') ? '<main></main>' :
          '<main><section><h3>Group</h3><a href="/groups/2/?multi_permalinks=321">14 giờ</a>' +
          '<div data-ad-preview="message">Bài trong nhóm</div></section></main>';
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body });
      });
      const progress = [];
      const recovered = await scanFacebookPostsLocal({ targetUrl: 'facebook.com/groups/2', limit: 1,
        accounts, authToken: 'fixture', onProgress: event => progress.push(event) });
      assert.deepEqual(recovered.posts.map(p => p.id), ['321']);
      assert.ok(progress.some(event => event.standard));
      assert.equal(anonymousLaunches, 0);
    } finally {
      global.fetch = originalFetch;
      chromium.launch = launch;
      activeBrowsers.delete('fixture');
      await session.close();
    }
    const text = 'Đây là bình luận thử';
    await page.setContent(`<div role="main"><div contenteditable="true"></div></div>`);
    assert.equal(await page.evaluate(countVisibleComments, text), 0);
    const row = `<div role="article"><div dir="auto">${text}</div></div>`;
    await page.setContent(`<div role="main">${row}<div contenteditable="true">${text}</div></div>`);
    assert.equal(await page.evaluate(countVisibleComments, text), 1);
    await page.setContent(`<div role="main">${row}${row}<div role="article">${text}\nChờ phê duyệt</div></div>`);
    assert.equal(await page.evaluate(countVisibleComments, text), 2);
    console.log('Offline Chrome scan and comment assertions passed.');
  } finally {
    await browser.close();
  }
}

// playwright-runner owns a process-wide periodic timer.
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
