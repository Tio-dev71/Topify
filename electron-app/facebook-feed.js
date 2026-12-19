const { pickBestPostDate, extractPostDedupeKeys, isPostWithinMaxAge } = require('./fb-post-time');

// Runs in the scan tab. Feed units can disappear as soon as we scroll past them.
function readFeed() {
  const root = document.querySelector('[role="main"]:not([aria-hidden="true"]),main:not([aria-hidden="true"])') || document;
  const feed = root.querySelector('[role="feed"]:not([aria-hidden="true"])');
  const article = '[role="article"],article';
  const body = '[data-ad-preview="message"],[data-ad-comet-preview="message"],[data-ad-rendering-role="story_message"]';
  const unit = '[data-pagelet^="FeedUnit_"],[data-pagelet^="GroupFeedUnit_"]';
  const hidden = '[aria-hidden="true"],[hidden],[role="dialog"],[role="complementary"],[role="navigation"]';
  const rows = new Set();
  const isComment = el => /^(?:bình luận|comment|phản hồi|reply)/i.test(el?.getAttribute('aria-label') || '');
  // Some layouts give only comments an article role. Resolve each post from its header,
  // not from the first feed (which may be a sidebar) or a shared feed container.
  const isPost = a => /(^|\.)facebook\.com$/i.test(a.hostname) && a.protocol === 'https:' &&
    !/[?&](?:reply_)?comment_id=/.test(a.search) &&
    (/\/(?:posts|permalink|photos|videos|reels?)\/[^/]+/i.test(a.pathname) ||
      /[?&](story_fbid|multi_permalinks)=/.test(a.search));
  const header = 'h2,h3,h4,[role="heading"],[data-ad-rendering-role="profile_name"]';
  const placeholder = [];
  for (const a of root.querySelectorAll('a[href],a[role="link"]')) {
    if (a.closest(hidden) || a.closest(body)) continue;
    const parent = a.closest(article);
    if (isComment(parent) || parent?.parentElement.closest(article)) continue;
    const wrapper = parent || a.closest(unit);
    if (!isPost(a)) {
      // Facebook can populate the timestamp's permalink on hover.
      if (!a.hasAttribute('data-topify-scan-link') && placeholder.length < 6 && (!a.getAttribute('href') || a.getAttribute('href').startsWith('#')) &&
          /^(?:\d+\s*(?:gio|phut|ngay|thg|thang|[hmgdp]|hours?|days?)\b|hom qua|vua xong|yesterday|just now)/iu.test(
            (a.getAttribute('aria-label') || a.innerText || '').trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC')
          ) && a.getBoundingClientRect().bottom > 0 && a.getBoundingClientRect().top < innerHeight) {
        placeholder.push(a);
      }
      if (wrapper && (wrapper.querySelector(body) || wrapper.querySelector(header))) rows.add(wrapper);
      continue;
    }
    if (wrapper) {
      rows.add(wrapper);
      continue;
    }
    // On profiles without FeedUnit or article roles, stop at the smallest story container.
    let scope = null;
    for (let el = a.parentElement; el && el !== root && el !== feed && el !== document.body; el = el.parentElement) {
      if (el.querySelectorAll(body).length > 1 || el.querySelectorAll(unit).length) break;
      if (el.querySelector(header)) scope ||= el;
      if (el.querySelector(body)) { scope = el; break; }
      if (el.parentElement === feed && !scope) scope = el;
    }
    if (scope) rows.add(scope);
  }
  for (const el of root.querySelectorAll(unit + ',' + article)) {
    if (!el.closest(hidden) && !isComment(el) && !el.parentElement.closest(article) && el.querySelector(body)) rows.add(el);
  }
  const hover = [];
  for (const el of placeholder) {
    if (el.hasAttribute('data-topify-scan-link')) continue;
    const token = crypto.randomUUID();
    el.setAttribute('data-topify-scan-link', token);
    hover.push(token);
  }
  const items = [];
  for (const row of rows) {
    if (row.closest('[aria-hidden="true"]')) continue;
    const own = selector => Array.from(row.querySelectorAll(selector)).filter(el => {
      const parent = el.closest(article);
      return (!parent || parent === row) && !el.closest('[aria-hidden="true"]');
    });
    const links = own('a[href]').filter(isPost);
    const link = links.find(a => !a.closest(body) && (/\/(posts|permalink)\//.test(a.pathname) ||
      /[?&](story_fbid|multi_permalinks)=/.test(a.search))) ||
      links.find(a => !a.closest(body));
    if (!link) continue;
    const dates = [];
    for (const time of own('[data-utime],time[datetime]')) {
      if (time.closest(body) || (time.closest('a') && time.closest('a') !== link)) continue;
      dates.push(time.getAttribute('data-utime'), time.getAttribute('datetime'), time.title);
    }
    for (const el of [link, ...link.querySelectorAll('[aria-label],[title],[aria-labelledby]')]) {
      dates.push(el.getAttribute('aria-label'), el.title);
      for (const id of (el.getAttribute('aria-labelledby') || '').split(/\s+/)) {
        const ref = id && document.getElementById(id);
        if (ref && !ref.closest(body) && (!ref.closest(article) || ref.closest(article) === row)) dates.push(ref.textContent);
      }
    }
    dates.push(link.innerText, link.textContent);
    const header = own('h2,h3,h4,[role="heading"]').find(h => !h.closest(body));
    const headerDates = [];
    if (header && header.parentElement !== row && !header.parentElement.querySelector(body + ',' + article)) {
      const text = header.parentElement.innerText || '';
      if (text.length <= 160) headerDates.push(...text.split(/[·\n]/).slice(1));
    }
    const messages = own(body);
    const texts = (messages.length ? messages : own('div[dir="auto"]'))
      .map(el => (el.innerText || el.textContent || '').trim())
      .filter(t => t && (messages.length || t.length > 5));
    const content = [...new Set(texts)].filter(t => !texts.some(other => other !== t && other.includes(t))).join('\n\n');
    const img = own('img').find(i => i.src.startsWith('https://') && !/emoji\.php|rsrc\.php|static\.xx\.fbcdn/.test(i.src));
    items.push({ href: link.href, dates: dates.filter(Boolean), headerDates, content, mediaUrl: img?.src || null });
  }
  let scroller = feed;
  while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) {
    scroller = scroller.parentElement;
  }
  scroller ||= document.scrollingElement;
  return {
    items, hover, containers: rows.size,
    blocked: !!document.querySelector('[role="dialog"] input[type="password"],[role="dialog"] form[action*="/login"]') &&
      !!document.querySelector('[role="main"][aria-hidden="true"],[aria-hidden="true"] [role="main"]'),
    top: scroller.scrollTop, height: scroller.scrollHeight, viewport: scroller.clientHeight,
    loading: !!root.querySelector('[aria-busy="true"],[role="progressbar"]'),
    nested: scroller !== document.scrollingElement,
  };
}

function advanceNestedFeed() {
  let el = document.querySelector('[role="main"] [role="feed"],main [role="feed"]') || document.querySelector('[role="feed"]');
  while (el) {
    if (el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY)) {
      el.scrollTop += Math.max(1, Math.floor(el.clientHeight * 0.8));
      return;
    }
    el = el.parentElement;
  }
}

function postLink(href, baseUrl) {
  const url = new URL(href);
  const group = new URL(baseUrl).pathname.match(/^\/groups\/([^/]+)/i)?.[1];
  const owner = url.pathname.match(/^\/groups\/([^/]+)/i)?.[1];
  if (group && owner && /^\d+$/.test(group) && /^\d+$/.test(owner) && group !== owner) return;
  if (group && !owner && !url.searchParams.has('story_fbid')) return;
  const multi = url.searchParams.get('multi_permalinks');
  if (owner && multi && /^\d+$/.test(multi)) url.pathname = '/groups/' + owner + '/posts/' + multi + '/';
  const id = url.pathname.match(/\/(?:posts|permalink|photos|videos|reels?)\/([^/]+)/i)?.[1];
  const story = url.searchParams.get('story_fbid');
  if (!id && !story) return;
  const entity = url.searchParams.get('id');
  url.search = '';
  url.hash = '';
  if (!id) {
    url.searchParams.set('story_fbid', story);
    if (entity) url.searchParams.set('id', entity);
  }
  return { id: id || story, url: url.href };
}

async function extractPostsFromLoadedPage(page, baseUrl, limit = 5, hours = 48, options = {}) {
  const { fullWindow = false, skip = [], check, progress } = options;
  const requested = new URL(baseUrl);
  const direct = /^\/share\/p\//i.test(requested.pathname);
  const postPath = /^\/groups\/[^/]+\/(?:posts|permalink)\/([\w-]+)\/?$/i;
  const resolved = new URL(page.url());
  const postId = postPath.exec(direct ? resolved.pathname : requested.pathname)?.[1] ||
    (direct && resolved.pathname.startsWith('/groups/') && resolved.searchParams.get('multi_permalinks'));
  if (direct && (!postId || !/^[\w-]+$/.test(postId))) {
    throw Object.assign(new Error('Không xác định được bài trong nhóm từ link chia sẻ.'), { healthError: true });
  }
  const excluded = new Set();
  for (const url of skip) for (const key of extractPostDedupeKeys(url)) excluded.add(key);
  const posts = [];
  const known = new Set(), unknown = new Set();
  let old = 0, skipped = 0, stale = 0, scrolls = 0, oldBatches = 0, oldRun = 0;
  let withoutPosts = 0, containers = 0, blocked = false;
  let previous, stopReason = 'limit';
  const deadline = Date.now() + (fullWindow ? 120000 : 30000);
  const title = await page.title().catch(() => '');
  const avatarUrl = await page.evaluate(() => document.querySelector('svg image, div[role="main"] img')?.getAttribute('xlink:href') || null).catch(() => null);
  for (;;) {
    if (check) await check();
    if (page.isClosed() || /\/(?:login|checkpoint)(?:[/?#]|$)/.test(page.url())) throw new Error('Scan tab unavailable');
    let frame = await page.evaluate(readFeed);
    if (frame.hover.length && page.locator) {
      for (const token of frame.hover) {
        const anchor = page.locator('[data-topify-scan-link="' + token + '"]');
        if (await anchor.isVisible()) await anchor.hover({ timeout: 350 }).catch(() => {});
      }
      await page.waitForTimeout(250);
      if (check) await check();
      frame = await page.evaluate(readFeed);
    }
    containers = Math.max(containers, frame.containers);
    if (frame.blocked && !frame.items.length) {
      blocked = true;
      stopReason = 'dialog';
      break;
    }
    let newOld = 0, newRecent = 0, newUnknown = 0;
    for (const item of frame.items) {
      const link = postLink(item.href, direct ? resolved.href : baseUrl);
      if (!link || (postId && link.id !== postId)) continue;
      const key = link.id.toLowerCase();
      if (known.has(key)) continue;
      const now = Date.now();
      const main = pickBestPostDate(item.dates, now);
      const { date, known: dated } = main.known ? main : pickBestPostDate(item.headerDates, now);
      if (!dated || date.getTime() > now) {
        if (!unknown.has(key)) newUnknown++;
        unknown.add(key);
        continue;
      }
      unknown.delete(key);
      known.add(key);
      if (!isPostWithinMaxAge(date, hours, true, now)) {
        old++;
        newOld++;
        continue;
      }
      newRecent++;
      if ([...extractPostDedupeKeys(link.url)].some(k => excluded.has(k))) {
        skipped++;
        continue;
      }
      posts.push({
        ...link, externalId: link.id, content: item.content || 'Bài viết trên Facebook',
        mediaUrl: item.mediaUrl, likesCount: 0, commentsCount: 0, sharesCount: 0,
        postedAt: date.toISOString(), postedAtKnown: true,
      });
      if (!fullWindow && posts.length >= limit) break;
    }
    progress?.({ scrolls, read: known.size + unknown.size, skipped, eligible: posts.length });
    if (postId && (known.size || scrolls >= 3)) break;
    if (!fullWindow && posts.length >= limit) break;
    if (newRecent || newUnknown) {
      oldBatches = oldRun = 0;
    } else if (newOld) {
      oldBatches++;
      oldRun += newOld;
    }
    // Never rely on a pinned post or assume a relevance-sorted feed is chronological.
    if (oldBatches >= 3 && oldRun >= 8 && new URL(page.url()).searchParams.get('sorting_setting') === 'CHRONOLOGICAL') {
      stopReason = 'older';
      break;
    }
    // A moving scrollbar alone is not evidence that any posts have been read.
    withoutPosts = newRecent || newUnknown || newOld ? 0 : withoutPosts + 1;
    if (!known.size && !unknown.size && withoutPosts >= (frame.loading ? 16 : 12)) {
      stopReason = 'unreadable';
      break;
    }
    const moved = previous && (frame.top > previous.top + 1 || frame.height > previous.height);
    stale = moved || newOld || newRecent || newUnknown ? 0 : stale + 1;
    if (stale >= (frame.loading ? 8 : 5)) {
      stopReason = 'stalled';
      break;
    }
    if (Date.now() >= deadline || scrolls >= (fullWindow ? 160 : 32)) {
      stopReason = 'budget';
      break;
    }
    previous = frame;
    if (frame.nested) await page.evaluate(advanceNestedFeed);
    else if (frame.height > frame.viewport) await page.evaluate(() => window.scrollBy(0, Math.floor(innerHeight * 0.8)));
    else await page.mouse.wheel(0, Math.max(1, Math.floor(frame.viewport * 0.8)));
    scrolls++;
    await page.waitForTimeout(stale || frame.loading ? 1500 : 700);
  }
  return {
    pageName: title.replace(/\s*\|\s*Facebook$/i, '').trim() || 'Facebook', avatarUrl,
    posts: fullWindow ? posts : posts.slice(0, limit),
    filteredOutOldCount: old, unknownTimeCount: unknown.size, skippedCount: skipped,
    readCount: known.size + unknown.size, scrolls, stopReason, containers, blocked,
  };
}

module.exports = { extractPostsFromLoadedPage };
