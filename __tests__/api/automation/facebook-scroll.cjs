// Run with node __tests__/api/automation/facebook-scroll.cjs. No Facebook network access.
const assert = require('node:assert/strict');
const { chromium } = require('../../../electron-app/node_modules/playwright');
const { extractPostsFromLoadedPage } = require('../../../electron-app/facebook-feed');

async function main() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const base = 'https://www.facebook.com/groups/1758426611189018/';
  const row = (id, time = '10 giờ') => '<article><a href="' + base + 'posts/' + id + '/">' + time +
    '</a><div data-ad-preview="message">Bài thử có nhắc đến 5 phút</div></article>';
  try {
    const page = await browser.newPage({ offline: true, viewport: { width: 960, height: 600 } });
    await page.route('**/*', r => r.fulfill({ contentType: 'text/html; charset=utf-8', body: '<main></main>' }));
    await page.goto(base + '?sorting_setting=CHRONOLOGICAL');
    const frames = [
      row('pinned', '4 ngày'),
      ...Array.from({ length: 9 }, (_, i) => Array.from({ length: 7 }, (_, j) => row(i * 7 + j + 1)).join('')),
      row(64, '') + row('unknown', '') + row('future', '2099-01-01T10:20:00Z'),
      row(64, '12 giờ') + row(65, '47h') + row(66, '2 ngày') + row(67, '8 giờ'),
      '<div data-pagelet="FeedUnit_0"><a href="' + base + '?multi_permalinks=68"><span aria-label="30 phút"></span></a>' +
        '<div role="article" aria-label="Bình luận"><a href="' + base + 'posts/999/">2 phút</a></div></div>',
      ...[70, 73, 76].map(id => row(id, '2 ngày') + row(id + 1, '55h') + row(id + 2, '3 ngày')),
    ];
    const put = html => page.evaluate(value => document.querySelector('main').innerHTML = '<div role="feed">' + value + '</div>', html);
    await put(frames[0]);
    let index = 0;
    const tab = {
      url: () => page.url(), isClosed: () => false, title: () => page.title(), evaluate: fn => page.evaluate(fn),
      mouse: { wheel: async () => {} },
      waitForTimeout: async () => { if (++index < frames.length) await put(frames[index]); },
    };
    const skip = Array.from({ length: 63 }, (_, i) => base.replace('www.', 'm.') + 'permalink/' + (i + 1) + '/?x=1');
    const scan = await extractPostsFromLoadedPage(tab, base, 5, 48, { fullWindow: true, skip });
    assert.deepEqual(scan.posts.map(p => p.id), ['64','65','67','68']);
    assert.equal(scan.skippedCount, 63);
    assert.equal(scan.unknownTimeCount, 2);
    assert.equal(scan.filteredOutOldCount, 11);
    assert.equal(scan.readCount, 80);
    assert.equal(scan.stopReason, 'older');
    assert.equal(scan.scrolls, frames.length - 1);

    // A feed with only known items must not loop, or return its items as new.
    await put(row(2) + row(2) + row(3));
    const done = await extractPostsFromLoadedPage(tab, base, 1, 48, { fullWindow: true, skip });
    assert.equal(done.stopReason, 'stalled');
    assert.equal(done.skippedCount, 2);
    assert.deepEqual(done.posts, []);

    // The page can have a second, unrelated feed, or just comments with article roles.
    await page.evaluate(() => {
      document.querySelector('main').innerHTML = '<div role="feed"></div>' +
        '<section><header><h3>Stayea</h3><a href="/Stayea/posts/12345">14 giờ</a></header>' +
        '<div data-ad-preview="message">Nội dung 1 giờ</div>' +
        '<div role="article" aria-label="Bình luận"><a href="/Stayea/posts/9123/">1 phút</a></div></section>' +
        '<section><h3>Stayea</h3><a href="#">15 giờ</a><div data-ad-preview="message">Bài tiếp theo</div></section>';
      document.querySelector('a[href="#"]').addEventListener('mouseenter', e => e.target.href = '/Stayea/posts/12346');
    });
    const stayea = 'https://www.facebook.com/Stayea/';
    const timed = await extractPostsFromLoadedPage(page, stayea, 2, 48);
    assert.deepEqual(timed.posts.map(p => p.id), ['12345', '12346']);
    assert.equal(Math.round((Date.now() - Date.parse(timed.posts[0].postedAt)) / 3600000), 14);
    // A moving scroll position is not evidence that the post parser is working.
    let turns = 0;
    const blank = await extractPostsFromLoadedPage({
      ...tab, evaluate: async fn => fn.name === 'readFeed' ? {
        top: 500 * turns++, height: 1, viewport: 1, items: [], containers: 3, hover: [],
      } : null, waitForTimeout: async () => {},
    }, base, 5, 48, { fullWindow: true });
    assert.equal(blank.stopReason, 'unreadable');
    assert.ok(blank.scrolls < 16);
    assert.equal(blank.readCount, 0);
    await put(row(87) + row(88, '14 giờ') + row(89));
    const shared = { ...tab, url: () => base + 'permalink/88/' };
    const direct = await extractPostsFromLoadedPage(shared, 'https://www.facebook.com/share/p/sample/', 5, 48, {fullWindow:true});
    assert.deepEqual(direct.posts.map(p => p.id), ['88']);
    const handled = await extractPostsFromLoadedPage(shared, base + 'permalink/88/', 5, 48, {skip:[base + 'posts/88/']});
    assert.equal(handled.skippedCount, 1);
    assert.deepEqual(handled.posts, []);

    // Exercise real Chrome scrolling and lazy loading, including a nested scroll container.
    for (const nested of [true, false]) {
      await page.evaluate(({ base, nested }) => {
        document.body.innerHTML = '<main><div role="feed"></div></main>';
        const feed = document.querySelector('[role=feed]');
        if (nested) feed.style.cssText = 'height:420px;overflow-y:auto';
        let i = 0;
        const add = () => {
          const el = document.createElement('div');
          el.style.height = '720px';
          el.innerHTML = '<a href="' + base + 'posts/' + (++i) + '/">10 giờ</a>';
          feed.appendChild(el);
        };
        add();
        (nested ? feed : window).addEventListener('scroll', () => {
          if (i < 10) add();
        });
      }, { base, nested });
      const actual = await extractPostsFromLoadedPage({ ...tab, waitForTimeout: () => page.waitForTimeout(65) },
        base, 1, 48, { fullWindow: true, skip: skip.slice(0, 8) });
      assert.deepEqual(actual.posts.map(p => p.id), ['9','10']);
      assert.equal(actual.stopReason, 'stalled');
      assert.ok(actual.scrolls > 5);
    }
    // A never-ending feed must remain bounded even if every scroll yields new items.
    await page.reload();
    index = 0;
    await put(row(0));
    const capped = await extractPostsFromLoadedPage({ ...tab, waitForTimeout: () => put(row(++index)) },
      base, 5, 48, { fullWindow: true });
    assert.equal(capped.stopReason, 'budget');
    assert.equal(capped.posts.length, 161);
    console.log('Passed: 80 unique posts, late dates, delayed feed, nested and window scrolling, history, scan budget.');
  } finally { await browser.close(); }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
