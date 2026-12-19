/**
 * Shared Facebook post timestamp extraction, parsing, and max-age filtering helpers
 * for Electron local Playwright scanner & automation runner.
 */

const DEFAULT_MAX_POST_AGE_HOURS = 48;

const EN_MONTHS = {
  january: 0, jan: 0,
  february: 1, feb: 1,
  march: 2, mar: 2,
  april: 3, apr: 3,
  may: 4,
  june: 5, jun: 5,
  july: 6, jul: 6,
  august: 7, aug: 7,
  september: 8, sep: 8, sept: 8,
  october: 9, oct: 9,
  november: 10, nov: 10,
  december: 11, dec: 11,
};

function cleanTimestampText(raw) {
  return String(raw || '')
    .replace(/[\u00a0\u200b\u200c\u200d\ufeff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseClockTime(hourRaw, minRaw, ampmRaw) {
  let hour = parseInt(hourRaw, 10);
  const minute = parseInt(minRaw, 10);
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || minute < 0 || minute > 59) {
    return null;
  }
  if (ampmRaw) {
    const mod = ampmRaw.toLowerCase();
    if ((mod === 'pm' || mod === 'ch') && hour < 12) hour += 12;
    else if ((mod === 'am' || mod === 'sa') && hour === 12) hour = 0;
  }
  if (hour < 0 || hour > 23) return null;
  return { hour, minute };
}

function resolveCalendarDate(year, monthIndex, day, timeParts, nowMs, explicitYear) {
  if (monthIndex < 0 || monthIndex > 11 || day < 1 || day > 31) return null;
  const target = new Date(
    year,
    monthIndex,
    day,
    timeParts ? timeParts.hour : 0,
    timeParts ? timeParts.minute : 0,
    0,
    0
  );
  if (Number.isNaN(target.getTime()) || target.getMonth() !== monthIndex || target.getDate() !== day) {
    return null;
  }
  // Handle year-boundary wrap when Facebook omits the year (e.g., "28 Tháng 12" read in January)
  if (!explicitYear && target.getTime() > nowMs + 24 * 3600 * 1000) {
    target.setFullYear(year - 1);
  }
  return target;
}

/**
 * Parse a Facebook timestamp string (VN/EN relative or absolute, or epoch/ISO) into { date, precision }.
 * Precision rank: 3 = epoch/ISO or exact date + time, 2 = exact date only, 1 = relative time.
 */
function parseFacebookPostDateWithMeta(rawStr, nowMs = Date.now()) {
  const clean = cleanTimestampText(rawStr);
  if (!clean) return null;

  // 1. Numeric unix epoch (seconds or ms)
  if (/^\d{10,13}$/.test(clean)) {
    const num = Number(clean);
    const ms = clean.length === 10 ? num * 1000 : num;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime()) && d.getFullYear() >= 2005) {
      return { date: d, precision: 3 };
    }
  }

  // 2. ISO-8601 timestamp (must have T or YYYY-MM-DD)
  if (/^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}|$)/.test(clean)) {
    const d = new Date(clean);
    if (!Number.isNaN(d.getTime())) {
      return { date: d, precision: clean.includes(':') ? 3 : 2 };
    }
  }

  const lower = clean.toLowerCase();
  const nowDate = new Date(nowMs);
  const currentYear = nowDate.getFullYear();

  const extractTimeMatch = (str) => {
    const m =
      str.match(/(?:lúc|luc|at)\s*(\d{1,2}):(\d{2})(?:\s*(am|pm|sa|ch))?/i) ||
      str.match(/\b(\d{1,2}):(\d{2})(?:\s*(am|pm|sa|ch))?\b/i);
    if (!m) return null;
    return parseClockTime(m[1], m[2], m[3]);
  };

  // 3. Vietnamese numeric date: "15 Tháng 12, 2026 lúc 12:48", "12 thg 11", "15/12/2026"
  const viDateMatch = lower.match(/(?:^|\b)(\d{1,2})\s*(?:tháng|thg|\/|-)\s*(\d{1,2})(?:(?:,\s*|\s+|\/|-)(\d{4}))?(?=\s|,|$)/i);
  if (viDateMatch) {
    const day = parseInt(viDateMatch[1], 10);
    const month = parseInt(viDateMatch[2], 10) - 1;
    const explicitYear = Boolean(viDateMatch[3]);
    const year = explicitYear ? parseInt(viDateMatch[3], 10) : currentYear;
    const timeParts = extractTimeMatch(lower);
    const d = resolveCalendarDate(year, month, day, timeParts, nowMs, explicitYear);
    if (d) {
      return { date: d, precision: timeParts ? 3 : 2 };
    }
  }

  // 4. English month name dates: "December 15, 2026 at 12:48 PM" or "15 Dec at 14:30"
  const enMonthFirst = lower.match(/\b([a-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?/i);
  if (enMonthFirst && Object.prototype.hasOwnProperty.call(EN_MONTHS, enMonthFirst[1])) {
    const month = EN_MONTHS[enMonthFirst[1]];
    const day = parseInt(enMonthFirst[2], 10);
    const explicitYear = Boolean(enMonthFirst[3]);
    const year = explicitYear ? parseInt(enMonthFirst[3], 10) : currentYear;
    const timeParts = extractTimeMatch(lower);
    const d = resolveCalendarDate(year, month, day, timeParts, nowMs, explicitYear);
    if (d) {
      return { date: d, precision: timeParts ? 3 : 2 };
    }
  }

  const enDayFirst = lower.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3,9})(?:,?\s*(\d{4}))?/i);
  if (enDayFirst && Object.prototype.hasOwnProperty.call(EN_MONTHS, enDayFirst[2])) {
    const day = parseInt(enDayFirst[1], 10);
    const month = EN_MONTHS[enDayFirst[2]];
    const explicitYear = Boolean(enDayFirst[3]);
    const year = explicitYear ? parseInt(enDayFirst[3], 10) : currentYear;
    const timeParts = extractTimeMatch(lower);
    const d = resolveCalendarDate(year, month, day, timeParts, nowMs, explicitYear);
    if (d) {
      return { date: d, precision: timeParts ? 3 : 2 };
    }
  }

  // 5. "Vừa xong" / "Just now"
  if (
    lower === 'now' ||
    lower === 'vừa xong' ||
    lower === 'vua xong' ||
    lower.includes('vừa xong') ||
    lower.includes('just now')
  ) {
    return { date: new Date(nowMs), precision: 1 };
  }

  // 6. "Hôm qua" / "Yesterday"
  if (lower.includes('hôm qua') || lower.includes('hom qua') || lower.includes('yesterday')) {
    const timeParts = extractTimeMatch(lower);
    const d = new Date(nowMs);
    d.setDate(d.getDate() - 1);
    if (timeParts) {
      d.setHours(timeParts.hour, timeParts.minute, 0, 0);
      return { date: d, precision: 3 };
    }
    return { date: d, precision: 1 };
  }

  // 7. Relative units (strictly ordered from smallest to largest; handle non-ASCII endings like "giờ")
  const nonLetterTail = '(?![a-z0-9\\u00c0-\\u024f\\u1e00-\\u1eff])';
  const matchUnit = (unitsPattern) =>
    lower.match(
      new RegExp(`(?:^|\\b)(\\d+)\\s*(?:${unitsPattern})(?:\\s+(?:trước|truoc|ago))?${nonLetterTail}`, 'i')
    );

  const secMatch = matchUnit('giây|giay|secs?|seconds?|s');
  if (secMatch) {
    return { date: new Date(nowMs - parseInt(secMatch[1], 10) * 1000), precision: 1 };
  }

  const minMatch = matchUnit('phút|phut|mins?|minutes?|p|m(?!o)');
  if (minMatch) {
    return { date: new Date(nowMs - parseInt(minMatch[1], 10) * 60 * 1000), precision: 1 };
  }

  const hrMatch = matchUnit('giờ|gio|hours?|hrs?|g|h');
  if (hrMatch) {
    return { date: new Date(nowMs - parseInt(hrMatch[1], 10) * 3600 * 1000), precision: 1 };
  }

  const dayMatch = matchUnit('ngày|ngay|days?|d');
  if (dayMatch) {
    const days = parseInt(dayMatch[1], 10);
    // Facebook switches from "1 ngày"/"Hôm qua" to "2 ngày"/"2d" at >= 48h.
    // Offset >= 2 days by +60s so deterministic 48h checks never treat "2 ngày" (48h-71h) as < 48h.
    const extraMs = days >= 2 ? 60 * 1000 : 0;
    return { date: new Date(nowMs - days * 86400 * 1000 - extraMs), precision: 1 };
  }

  const weekMatch = matchUnit('tuần|tuan|weeks?|wks?|w');
  if (weekMatch) {
    return { date: new Date(nowMs - parseInt(weekMatch[1], 10) * 7 * 86400 * 1000), precision: 1 };
  }

  const monthRelMatch = matchUnit('tháng|thang|months?|mos?|mo');
  if (monthRelMatch) {
    return { date: new Date(nowMs - parseInt(monthRelMatch[1], 10) * 30 * 86400 * 1000), precision: 1 };
  }

  const yearRelMatch = matchUnit('năm|nam|years?|yrs?|y');
  if (yearRelMatch) {
    return { date: new Date(nowMs - parseInt(yearRelMatch[1], 10) * 365 * 86400 * 1000), precision: 1 };
  }

  return null;
}

function parseFacebookPostDate(rawStr, nowMs = Date.now()) {
  const res = parseFacebookPostDateWithMeta(rawStr, nowMs);
  return res ? res.date : null;
}

/**
 * Choose the best timestamp among multiple DOM candidate strings for the same post
 * (prefers exact date+time over exact date over relative strings).
 */
function pickBestPostDate(candidates, nowMs = Date.now()) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { date: null, rawDateStr: '', known: false };
  }

  let best = null;
  for (const raw of candidates) {
    const clean = cleanTimestampText(raw);
    if (!clean) continue;
    const parsed = parseFacebookPostDateWithMeta(clean, nowMs);
    if (!parsed) continue;
    if (!best || parsed.precision > best.precision) {
      best = { date: parsed.date, rawDateStr: clean, precision: parsed.precision };
      if (best.precision === 3) break;
    }
  }

  if (!best) {
    return { date: null, rawDateStr: '', known: false };
  }
  return { date: best.date, rawDateStr: best.rawDateStr, known: true };
}

/**
 * Returns true if the post timestamp is known and within maxAgeHours from nowMs.
 */
function isPostWithinMaxAge(postedAt, maxAgeHours = DEFAULT_MAX_POST_AGE_HOURS, postedAtKnown = true, nowMs = Date.now()) {
  if (!maxAgeHours || maxAgeHours <= 0) return true;
  if (postedAtKnown === false) return false;
  if (!postedAt) return false;

  const ts = postedAt instanceof Date ? postedAt.getTime() : Date.parse(String(postedAt));
  if (!Number.isFinite(ts)) return false;

  const ageMs = nowMs - ts;
  return ageMs >= 0 && ageMs <= maxAgeHours * 3600 * 1000;
}

/**
 * Normalize a Facebook post URL and extract canonical IDs for reliable deduplication.
 */
function extractPostDedupeKeys(rawUrl) {
  const keys = new Set();
  if (!rawUrl) return keys;
  const rawStr = String(rawUrl).trim();
  if (!rawStr) return keys;

  try {
    const parsed = new URL(rawStr.startsWith('http') ? rawStr : `https://www.facebook.com/${rawStr.replace(/^\/+/, '')}`);
    const host = parsed.hostname.replace(/^(m|mbasic|web|touch)\./i, 'www.');
    const pathClean = parsed.pathname.replace(/\/+$/, '');
    const fbid = parsed.searchParams.get('story_fbid') || parsed.searchParams.get('fbid');
    const idParam = parsed.searchParams.get('id');

    if (fbid) {
      keys.add(`https://${host}${pathClean}?fbid=${fbid}${idParam ? `&id=${idParam}` : ''}`.toLowerCase());
      keys.add(`postid:${fbid}`.toLowerCase());
    } else {
      keys.add(`https://${host}${pathClean}`.toLowerCase());
    }

    const segMatch = pathClean.match(/\/(posts|permalink|photos|videos|reel|reels)\/([^/?#]+)/i);
    if (segMatch && segMatch[2]) {
      keys.add(`postid:${segMatch[2]}`.toLowerCase());
    }
  } catch {
    keys.add(rawStr.split('?')[0].replace(/\/+$/, '').toLowerCase());
  }

  return keys;
}

module.exports = {
  DEFAULT_MAX_POST_AGE_HOURS,
  parseFacebookPostDate,
  parseFacebookPostDateWithMeta,
  pickBestPostDate,
  isPostWithinMaxAge,
  extractPostDedupeKeys,
};
