import { describe, it, expect } from 'vitest';
import {
  DEFAULT_MAX_POST_AGE_HOURS,
  parseFacebookPostDate,
  pickBestPostDate,
  isPostWithinMaxAge,
} from '@/lib/facebook-post-time';

// CommonJS helper used inside electron-app
// eslint-disable-next-line @typescript-eslint/no-require-imports
const electronTime = require('../../electron-app/fb-post-time');

describe('Facebook Post 48h Timestamp Parser & Filter', () => {
  // Reference "now": 2026-12-16 14:50:00 local time
  const NOW_MS = new Date(2026, 11, 16, 14, 50, 0, 0).getTime();

  it('defaults max post age to 48 hours in both TS and Electron modules', () => {
    expect(DEFAULT_MAX_POST_AGE_HOURS).toBe(48);
    expect(electronTime.DEFAULT_MAX_POST_AGE_HOURS).toBe(48);
  });

  it('accepts recent Vietnamese and English relative posts within 48h', () => {
    const recentSamples = [
      'Vừa xong',
      'Just now',
      '13 phút',
      '15 mins',
      '8 giờ',
      '12h',
      '1 ngày',
      '1 day',
      'Thứ Ba, 15 Tháng 12, 2026 lúc 12:48',
      '14 Tháng 12 lúc 16:00',
      'December 15, 2026 at 1:30 PM',
      'Hôm qua lúc 15:00',
    ];

    for (const sample of recentSamples) {
      const tsDate = parseFacebookPostDate(sample, NOW_MS);
      const elDate = electronTime.parseFacebookPostDate(sample, NOW_MS);
      expect(tsDate, `TS failed to parse: ${sample}`).not.toBeNull();
      expect(elDate, `Electron failed to parse: ${sample}`).not.toBeNull();
      expect(isPostWithinMaxAge(tsDate, 48, true, NOW_MS), `TS 48h rejected: ${sample}`).toBe(true);
      expect(electronTime.isPostWithinMaxAge(elDate, 48, true, NOW_MS), `Electron 48h rejected: ${sample}`).toBe(true);
    }
  });

  it('rejects posts older than 48h (including 2+ days, weeks, months, old calendar dates)', () => {
    const oldSamples = [
      '2 ngày',
      '2 days',
      '3d',
      '4 tuần',
      '5 tuần',
      '2w',
      '1 tháng',
      '1 năm',
      '14 Tháng 12 lúc 10:00', // 52h 50m ago from 16/12 14:50
      '23 Tháng 11 lúc 12:49',
      'Thứ Hai, 9 Tháng 11, 2026 lúc 20:36',
      '6 Tháng 11',
      'November 12, 2026',
      '12/11/2026',
    ];

    for (const sample of oldSamples) {
      const tsDate = parseFacebookPostDate(sample, NOW_MS);
      const elDate = electronTime.parseFacebookPostDate(sample, NOW_MS);
      expect(tsDate, `TS failed to parse old sample: ${sample}`).not.toBeNull();
      expect(elDate, `Electron failed to parse old sample: ${sample}`).not.toBeNull();
      expect(isPostWithinMaxAge(tsDate, 48, true, NOW_MS), `TS 48h wrongly accepted: ${sample}`).toBe(false);
      expect(electronTime.isPostWithinMaxAge(elDate, 48, true, NOW_MS), `Electron 48h wrongly accepted: ${sample}`).toBe(false);
    }
  });

  it('rejects unknown/unverified timestamps when 48h filter is enabled', () => {
    expect(isPostWithinMaxAge(new Date(NOW_MS), 48, false, NOW_MS)).toBe(false);
    expect(isPostWithinMaxAge(null, 48, true, NOW_MS)).toBe(false);
    expect(electronTime.isPostWithinMaxAge(new Date(NOW_MS), 48, false, NOW_MS)).toBe(false);
    expect(electronTime.pickBestPostDate(['Chuyện của Phú Quốc', ''], NOW_MS).known).toBe(false);
  });

  it('prefers higher-precision exact date+time over coarse relative text', () => {
    const picked = pickBestPostDate(
      ['2 ngày', '14 Tháng 12, 2026 lúc 16:00'],
      NOW_MS
    );
    expect(picked.known).toBe(true);
    expect(picked.rawDateStr).toBe('14 Tháng 12, 2026 lúc 16:00');
    expect(isPostWithinMaxAge(picked.date, 48, picked.known, NOW_MS)).toBe(true);
  });

  it('handles year wrap-around when year is omitted in January', () => {
    const janNowMs = new Date(2027, 0, 2, 10, 0, 0, 0).getTime(); // Jan 2, 2027
    const decPost = parseFacebookPostDate('28 Tháng 12 lúc 12:00', janNowMs);
    expect(decPost).not.toBeNull();
    expect(decPost!.getFullYear()).toBe(2026);
    expect(isPostWithinMaxAge(decPost, 48, true, janNowMs)).toBe(false);
  });

  it('normalizes cross-format post URLs and IDs for duplicate prevention', () => {
    const keysA = electronTime.extractPostDedupeKeys(
      'https://m.facebook.com/groups/2579114458867951/posts/30060352673650759/?comment_id=999'
    );
    const keysB = electronTime.extractPostDedupeKeys(
      'https://www.facebook.com/groups/2579114458867951/permalink/30060352673650759/'
    );
    const overlap = Array.from(keysA).some((k) => keysB.has(k));
    expect(overlap).toBe(true);
  });
});
