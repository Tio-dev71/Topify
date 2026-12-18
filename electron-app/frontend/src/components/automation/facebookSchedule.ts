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
  return nowMs - ts <= MAX_POST_AGE_HOURS * 3600 * 1000;
}

interface ScanResponse {
  success: boolean;
  posts?: ScannedPost[];
  noRecentPosts?: boolean;
  message?: string;
  pageName?: string;
  source?: string;
  error?: string;
}

export function scheduleScanLimit(skip: string[]) {
  // Leave room for unseen posts after the first batch, within the scanner's scroll budget.
  return Math.min(50, 5 + new Set(skip).size);
}

export async function scanSources(
  sources: Array<() => Promise<ScanResponse>>,
  skip: string[] = [],
): Promise<ScanResponse & { posts: ScannedPost[] }> {
  const excluded = new Set(skip.flatMap(extractPostDedupeKeys));
  const errors = new Set<string>();
  const skipped = new Set<string>();
  let empty: ScanResponse | undefined;
  for (const source of sources) {
    let result: ScanResponse;
    try {
      result = await source();
    } catch (err: any) {
      errors.add(err?.response?.data?.error || 'Không kết nối được nguồn quét.');
      continue;
    }
    if (!result?.success) {
      errors.add(result?.error || 'Không đọc được danh sách bài viết.');
      continue;
    }
    const now = Date.now();
    const posts = (result.posts || []).filter(post => {
      if (!isPostWithin48Hours(post, now)) return false;
      const keys = extractPostDedupeKeys(post.url);
      const key = keys.find(k => excluded.has(k));
      if (key) skipped.add(key);
      return keys.length > 0 && !key;
    });
    if (posts.length) return { ...result, posts };
    if (result.noRecentPosts) empty = result;
    else if (!result.posts?.length || result.posts.some(p => !p.postedAt || p.postedAtKnown === false || !Number.isFinite(Date.parse(p.postedAt)))) {
      errors.add('Chưa đọc được bài hoặc giờ đăng.');
    }
  }
  const details = Array.from(errors).join(' ');
  if (skipped.size) {
    return { success: true, posts: [], message: `Đã bỏ qua ${skipped.size} bài trong 48h có trong lịch sử hoặc chờ kiểm tra. ${details}`.trim() };
  }
  if (details) return { success: false, posts: [], error: details };
  return { ...empty, success: true, posts: [], noRecentPosts: true, message: 'Chỉ thấy bài ngoài khoảng 48 giờ trong phần đã quét.' };
}

interface RunnerResult {
  totalLikesExecuted?: number;
  totalCommentsExecuted?: number;
  results?: { alreadyInteracted?: boolean; needsReview?: boolean }[];
}

export function scheduleResult(result: RunnerResult | undefined, url: string) {
  const likes = result?.totalLikesExecuted || 0;
  const comments = result?.totalCommentsExecuted || 0;
  const confirmed = likes > 0 || comments > 0 || !!result?.results?.some(r => r.alreadyInteracted);
  const needsReview = !!result?.results?.some(r => r.needsReview);
  const progress = confirmed
    ? { lastScannedPostUrl: url, interactedPostUrls: [url] }
    : needsReview ? { pendingReviewPostUrls: [url] } : {};
  const message = confirmed
    ? (likes || comments ? `Đã xác nhận ${likes} lượt thích, ${comments} bình luận.` : 'Phát hiện tương tác trước đó.')
      + (needsReview ? ' Một số thao tác chưa xác nhận được.' : '')
    : needsReview ? 'Đã thao tác nhưng chưa xác nhận được. Tạm bỏ qua bài để tránh gửi trùng.'
      : 'Không ghi nhận tương tác nào. Bài vẫn được xét ở lần quét sau.';
  return { likes, comments, confirmed, progress, message };
}
