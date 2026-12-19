export interface ScannedPost {
  id: string;
  externalId?: string;
  url: string;
  content: string;
  mediaUrl?: string | null;
  likesCount?: number;
  commentsCount?: number;
  sharesCount?: number;
  postedAt?: string;
  postedAtKnown?: boolean;
}

export const MAX_POST_AGE_HOURS = 48; // Chỉ quét và tương tác bài trong vòng 48 giờ gần nhất

function extractPostDedupeKeys(rawUrl: string): string[] {
  const keys = new Set<string>();
  const rawStr = String(rawUrl || '').trim();
  if (!rawStr) return [];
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
  return Array.from(keys);
}

function isPostWithin48Hours(post: ScannedPost, nowMs: number = Date.now()): boolean {
  if (post.postedAtKnown === false) return false;
  if (!post.postedAt) return false;
  const ts = Date.parse(String(post.postedAt));
  if (!Number.isFinite(ts)) return false;
  return ts <= nowMs && nowMs - ts <= MAX_POST_AGE_HOURS * 3600 * 1000;
}

interface ScanResponse {
  success: boolean;
  posts?: ScannedPost[];
  stopScan?: boolean;
  priorMessage?: string;
  readCount?: number;
  skippedCount?: number;
  filteredOutOldCount?: number;
  unknownTimeCount?: number;
  scrolls?: number;
  stopReason?: string;
  noRecentPosts?: boolean;
  message?: string;
  pageName?: string;
  source?: string;
  error?: string;
}

export function historyForTarget(url: string, schedules: Array<{
  pageUrl: string; interactedPostUrls: string[]; pendingReviewPostUrls?: string[];
}>) {
  function target(raw: string) {
    const value = raw.trim().toLowerCase().replace(/^(?:https?:\/\/)?(?:[\w-]+\.)*(?:facebook|fb)\.com\//, '');
    if (value.startsWith('profile.php?')) return new URLSearchParams(value.split('?')[1]).get('id');
    const parts = value.split(/[?#]/)[0].split('/').filter(Boolean);
    return parts.slice(0, parts[0] === 'groups' ? 2 : 1).join('/');
  }
  const key = target(url);
  const shared = key === 'share';
  return [...new Set(schedules.filter(s => shared || (key && target(s.pageUrl) === key))
    .flatMap(s => [...(s.interactedPostUrls || []), ...(s.pendingReviewPostUrls || [])]))];
}

function scanSummary(result: ScanResponse, eligible: number, skipped: number) {
  const source = result.source === 'local_playwright_auth' ? 'Phiên Facebook đã đăng nhập'
    : result.source === 'local_playwright' ? 'Trình duyệt công khai' : 'Máy chủ';
  const details = [source + ' đã đọc ' + result.readCount + ' bài sau ' + result.scrolls + ' lần cuộn.'];
  if (skipped) details.push('Đã bỏ qua ' + skipped + ' bài trong lịch sử hoặc chờ kiểm tra.');
  if (result.filteredOutOldCount) details.push(result.filteredOutOldCount + ' bài quá 48 giờ.');
  if (result.unknownTimeCount) details.push(result.unknownTimeCount + ' bài chưa rõ giờ đăng.');
  details.push('Còn ' + eligible + ' bài trong 48 giờ.');
  if (result.stopReason === 'budget') details.push('Đã tới giới hạn quét, có thể còn bài phía dưới.');
  if (result.stopReason === 'stalled') details.push('Facebook không tải thêm bài.');
  if (result.stopReason === 'older') details.push('Đã gặp liên tiếp các bài quá 48 giờ.');
  return details.join(' ');
}

export function scheduleScanLimit(skip: string[]) {
  // The server still accepts a numeric limit. Full-window desktop scans filter while scrolling.
  return Math.min(50, 5 + new Set(skip).size);
}

export async function scanSources(
  sources: Array<() => Promise<ScanResponse>>,
  skip: string[] = [],
): Promise<ScanResponse & { posts: ScannedPost[] }> {
  const excluded = new Set(skip.flatMap(extractPostDedupeKeys));
  const errors = new Set<string>();
  for (const source of sources) {
    let result: ScanResponse;
    try {
      result = await source();
    } catch (err: any) {
      const data = err?.response?.data;
      if (data?.code === 'FACEBOOK_UNKNOWN_POST_TIME' && data.error) {
        // A partial server read supersedes the less informative empty browser result.
        return { success: false, posts: [], error: data.error };
      }
      errors.add(data?.error || 'Không kết nối được nguồn quét.');
      continue;
    }
    if (!result?.success) {
      if (result?.stopScan) return { ...result, posts: [] };
      errors.add(result?.error || 'Không đọc được danh sách bài viết.');
      continue;
    }
    const priorMessage = [...errors, result.priorMessage].filter(Boolean).join(' ');
    const report = (summary: string) => ({
      ...result, posts, priorMessage, message: [priorMessage, summary].filter(Boolean).join(' '),
    });
    const now = Date.now();
    const skipped = new Set<string>();
    let sawOld = false;
    const posts = (result.posts || []).filter(post => {
      const keys = extractPostDedupeKeys(post.url);
      if (!keys.length || post.postedAtKnown === false || !post.postedAt) return false;
      const ts = Date.parse(post.postedAt);
      if (!Number.isFinite(ts) || ts > now) return false;
      if (!isPostWithin48Hours(post, now)) {
        sawOld = true;
        return false;
      }
      const key = keys.find(k => excluded.has(k));
      if (key) skipped.add(key);
      return !key;
    });
    if (result.readCount && (posts.length || result.skippedCount || skipped.size || result.noRecentPosts || sawOld)) {
      return report(scanSummary(result, posts.length, (result.skippedCount || 0) + skipped.size));
    }
    const label = result.source === 'database' ? 'Bộ nhớ đệm trên máy chủ'
      : result.source === 'rapidapi' ? 'RapidAPI'
      : result.source === 'playwright' ? 'Trình duyệt trên máy chủ' : 'Nguồn dự phòng';
    const origin = result.source || priorMessage ? label + ' trả về ' + (result.posts?.length || 0) + ' bài. ' : '';
    if (posts.length) return origin ? report(origin + 'Còn ' + posts.length + ' bài phù hợp.') : { ...result, posts };
    if (skipped.size) {
      return report(origin + 'Đã bỏ qua ' + skipped.size + ' bài trong 48h có trong lịch sử hoặc chờ kiểm tra.');
    }
    if (result.noRecentPosts || sawOld) {
      return { ...report(origin + (result.message || 'Chỉ thấy bài ngoài khoảng 48 giờ trong phần đã quét.')), noRecentPosts: true };
    }
    errors.add('Chưa đọc được bài hoặc giờ đăng.');
  }
  return { success: false, posts: [], error: Array.from(errors).join(' ') || 'Không có nguồn quét.' };
}

interface RunnerResult {
  totalLikesExecuted?: number;
  totalCommentsExecuted?: number;
  results?: { skipped?: boolean; error?: string; alreadyInteracted?: boolean; needsReview?: boolean }[];
}

export function scheduleResult(result: RunnerResult | undefined, url: string) {
  const likes = result?.totalLikesExecuted || 0;
  const comments = result?.totalCommentsExecuted || 0;
  const confirmed = likes > 0 || comments > 0 || !!result?.results?.some(r => r.alreadyInteracted);
  const needsReview = !!result?.results?.some(r => r.needsReview);
  const progress = confirmed
    ? { lastScannedPostUrl: url, interactedPostUrls: [url] }
    : needsReview ? { pendingReviewPostUrls: [url] } : {};
  let message = confirmed
    ? (likes || comments ? `Đã xác nhận ${likes} lượt thích, ${comments} bình luận.` : 'Phát hiện tương tác trước đó.')
      + (needsReview ? ' Một số thao tác chưa xác nhận được.' : '')
    : needsReview ? 'Đã thao tác nhưng chưa xác nhận được. Tạm bỏ qua bài để tránh gửi trùng.'
      : 'Không ghi nhận tương tác nào. Bài vẫn được xét ở lần quét sau.';
  const skipped = result?.results?.filter(r => r.skipped) || [];
  if (skipped.length) message = `Bỏ qua ${skipped.length} tài khoản. ${skipped[0].error || ''} ${message}`;
  return { likes, comments, confirmed, progress, message };
}
