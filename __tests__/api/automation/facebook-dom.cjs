// Offline integration test. Run with node __tests__/api/automation/facebook-dom.cjs
const assert = require('node:assert/strict');
const { chromium } = require('../../../electron-app/node_modules/playwright');
const { extractPostsFromLoadedPage, emptyScanResult } = require('../../../electron-app/automation-runner');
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
