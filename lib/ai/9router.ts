import OpenAI from 'openai';

/**
 * 9router AI Gateway Adapter
 * Standardized OpenAI-compatible interface for 9router (hosted on server)
 * With intelligent Heuristic/Rule-Based fallback for development and offline testing.
 */

export interface ContentScoreResult {
  overallScore: number;
  hookScore: number;
  ctaScore: number;
  brandVoiceScore?: number;
  platformFitScore: number;
  hookAnalysis: string;
  ctaAnalysis: string;
  brandVoiceAnalysis?: string;
  platformFitAnalysis: string;
  strengths: string[];
  improvements: string[];
  suggestedCaption: string;
  isAiGenerated: boolean;
  modelUsed?: string;
}

export interface SuggestedRepliesResult {
  replies: Array<{
    id: string;
    text: string;
    tone: 'friendly' | 'professional' | 'closing';
    description: string;
  }>;
  isAiGenerated: boolean;
}

export interface ConversationSummaryResult {
  needsSummary: string;
  agreements: string;
  pendingIssues: string;
  nextAction: string;
  urgency: 'LOW' | 'MEDIUM' | 'HIGH';
  isAiGenerated: boolean;
}

export interface LeadDetectionResult {
  isLead: boolean;
  confidence: number;
  detectedPhone?: string | null;
  detectedEmail?: string | null;
  detectedAddress?: string | null;
  buyingIntent: string;
  suggestedDealName: string;
  suggestedDealValue?: number;
  reason: string;
  isAiGenerated: boolean;
}

/**
 * Check if 9router is configured in environment
 */
export function isNineRouterConfigured(): boolean {
  if (process.env.NODE_ENV === 'test') return false;
  return Boolean(process.env.NINE_ROUTER_API_KEY && process.env.NINE_ROUTER_API_KEY.trim() !== '');
}

/**
 * Get OpenAI client configured with 9router baseURL
 */
export function getNineRouterClient(): OpenAI | null {
  if (process.env.NODE_ENV === 'test') return null;
  const apiKey = process.env.NINE_ROUTER_API_KEY?.trim();
  if (!apiKey) return null;

  const baseURL = process.env.NINE_ROUTER_URL?.trim() || 'http://localhost:8000/v1';

  return new OpenAI({
    apiKey,
    baseURL,
    timeout: 15000,
    maxRetries: 0,
    dangerouslyAllowBrowser: true,
  });
}

export function cleanJsonOutput(text: string): string {
  if (!text) return '{}';
  let cleaned = text.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  }
  const firstBrace = cleaned.indexOf('{');
  const firstBracket = cleaned.indexOf('[');
  let startIdx = -1;
  if (firstBrace !== -1 && firstBracket !== -1) {
    startIdx = Math.min(firstBrace, firstBracket);
  } else if (firstBrace !== -1) {
    startIdx = firstBrace;
  } else if (firstBracket !== -1) {
    startIdx = firstBracket;
  }
  if (startIdx > 0) {
    cleaned = cleaned.substring(startIdx);
  }
  return cleaned.trim();
}

const DEFAULT_MODEL = process.env.NINE_ROUTER_MODEL?.trim() || 'mainTop';

function isInvalidModelSystemReply(text: string): boolean {
  const lower = (text || '').toLowerCase();
  return (
    lower.includes('is no longer available') ||
    lower.includes('please switch to') ||
    lower.includes('no longer supported') ||
    lower.includes('quota exceeded') ||
    lower.includes('rate limit') ||
    lower.includes('credits required') ||
    lower.includes('authentication_required') ||
    lower.includes('invalid_token') ||
    lower.includes('missing google projectid')
  );
}

// =========================================================================
// =========================================================================
// MODULE F084: AI CONTENT SCORE
// =========================================================================

/**
 * Clean technical artifacts from video file names/titles (e.g. resolution, downloader tags)
 */
export function cleanVideoTitle(raw?: string): string {
  if (!raw || typeof raw !== 'string') return '';
  let clean = raw.trim();
  // Remove file extensions
  clean = clean.replace(/\.(mp4|mov|avi|mkv|wmv|webm|flv)$/i, '');
  // Remove downloader artifacts like (in the -mp4_(360p) or (360p)
  clean = clean.replace(/\(?in the\s*[-_\w]*\d*p?\)?/gi, '');
  clean = clean.replace(/\(-?mp4[^\)]*\)?/gi, '');
  clean = clean.replace(/\(\s*\d+p\s*\)/gi, '');
  clean = clean.replace(/\[\s*\d+p\s*\]/gi, '');
  clean = clean.replace(/\b\d+p\b/gi, '');
  // Remove bracket tags like [SPECIAL CLIP], [OFFICIAL MV], [TEASER]
  clean = clean.replace(/\[(SPECIAL CLIP|OFFICIAL MV|TEASER|MV|AUDIO|LYRIC VIDEO|OFFICIAL VIDEO|CLIP)\]/gi, '');
  // Clean dangling brackets/parentheses and weird downloader artifacts
  clean = clean.replace(/[\(\[\{]\s*[\)\]\}]/g, '');
  clean = clean.replace(/[-_]{2,}/g, ' ');
  // Remove trailing/leading dashes, underscores, parentheses
  clean = clean.replace(/^[\s\-_()]+|[\s\-_()]+$/g, '');
  return clean.trim();
}

/**
 * Detect if caption is meaningless, random keyboard smash, or gibberish spam
 */
export function isMeaninglessOrGibberish(text?: string): { isGibberish: boolean; reason?: string } {
  if (!text || typeof text !== 'string') return { isGibberish: true, reason: 'Nội dung trống' };
  const trimmed = text.trim();
  if (trimmed.length === 0) return { isGibberish: true, reason: 'Nội dung trống' };
  if (trimmed.length < 5) return { isGibberish: true, reason: 'Nội dung quá ngắn, chưa đủ để truyền tải thông điệp' };

  // Remove common punctuation and spaces
  const clean = trimmed.replace(/[.,\/#!$%\^&\*;:{}=\-_`~()?"\x27+]/g, '').trim();
  if (clean.length === 0) return { isGibberish: true, reason: 'Chỉ chứa ký tự đặc biệt, không có thông điệp' };

  // Pure digits check (e.g. "123456", "999999")
  if (/^[0-9\s.,-]+$/.test(trimmed)) {
    return { isGibberish: true, reason: 'Nội dung chỉ gồm chữ số, thiếu thông điệp bài viết' };
  }

  // Check character repetition: 3 or more same characters consecutively (e.g. aaaaa, ......, 111111)
  if (/(.)\1{2,}/i.test(trimmed)) {
    return { isGibberish: true, reason: 'Chuỗi ký tự lặp vô nghĩa' };
  }

  // Tokenize into words
  const words = trimmed.split(/\s+/).filter(w => w.length > 0);
  
  // Vowels in Vietnamese & English
  const vowelList = 'aeiouyàáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵ';

  let gibberishWordCount = 0;
  for (const word of words) {
    const letters = word.replace(/[^a-zA-ZàáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđĐ]/g, '');
    if (letters.length >= 4) {
      let vCount = 0;
      for (const char of letters.toLowerCase()) {
        if (vowelList.includes(char)) vCount++;
      }
      const vRatio = vCount / letters.length;
      
      // If 4+ letters with 0 vowels (e.g. dsfsdfdsf, zxcvb)
      if (vCount === 0) {
        gibberishWordCount++;
        continue;
      }
      // If 6+ letters with less than 18% vowels (e.g. qwrtyp, bcdfghjkla)
      if (letters.length >= 6 && vRatio < 0.18) {
        gibberishWordCount++;
        continue;
      }
      // Check 5+ consecutive consonants
      const consonantCluster = /[^aeiouàáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữự\s0-9]{5,}/i;
      if (consonantCluster.test(letters)) {
        if (!/^(strengths|lengths|rhythms)$/i.test(letters)) {
          gibberishWordCount++;
          continue;
        }
      }
      // Repeated syllable/subpattern (e.g. qweqweqwe, asdasdasd)
      if (/^(.{2,4})\1{2,}$/i.test(letters)) {
        gibberishWordCount++;
        continue;
      }
    }
  }

  // If 1 word and it has gibberish
  if (words.length === 1 && gibberishWordCount === 1) {
    return { isGibberish: true, reason: 'Nội dung là từ đơn vô nghĩa, không tạo thành thông điệp' };
  }

  // If majority of words are gibberish (>= 50%)
  if (words.length > 0 && (gibberishWordCount / words.length) >= 0.5) {
    return { isGibberish: true, reason: 'Nội dung chứa các từ vô nghĩa, không có thông điệp' };
  }

  return { isGibberish: false };
}

/**
 * Detect CTA keywords in caption
 */
export function detectCta(text?: string): { hasCta: boolean; found: string[] } {
  if (!text || typeof text !== 'string') return { hasCta: false, found: [] };
  const lower = text.toLowerCase();
  const ctaKeywords = [
    'lưu ngay', 'lưu lại', 'follow', 'theo dõi', 'chia sẻ', 'share', 'comment',
    'bình luận', 'inbox', 'nhắn tin', 'link bio', 'mua ngay', 'đặt hàng',
    'tag bạn bè', 'xem thêm', 'liên hệ', 'bấm vào', 'nhận ngay', 'đăng ký',
    'thả tim', 'để lại bình luận', 'bình luận bên dưới', 'nhấn vào', 'truy cập',
    'click vào', 'nhắn cho', 'liên hệ ngay', 'check ngay'
  ];
  const found = ctaKeywords.filter(kw => lower.includes(kw));
  return { hasCta: found.length > 0, found };
}

/**
 * Detect Hook in caption
 */
export function detectHook(text?: string): { hasHook: boolean; score: number } {
  if (!text || typeof text !== 'string') return { hasHook: false, score: 0 };
  const trimmed = text.trim();
  if (trimmed.length < 5) return { hasHook: false, score: 0 };
  const lower = trimmed.toLowerCase();

  const hookKeywords = [
    'bí quyết', 'bật mí', 'tại sao', 'làm thế nào', 'cảnh báo', 'đừng', 'sai lầm',
    'bạn có biết', 'top', 'bí mật', 'check ngay', 'sốc', 'kinh nghiệm', 'sự thật',
    'hướng dẫn', 'cách để', 'ai cũng', 'nguy hiểm', 'chú ý', 'bất ngờ', 'sự cố',
    'sự thật về', 'có thể bạn chưa biết', 'dừng lại', 'đừng lướt vội'
  ];
  const hasHookKw = hookKeywords.some(kw => lower.includes(kw));
  const hasNumber = /(?:top\s*)?\d+\s*(?:bước|cách|mẹo|sai lầm|bí quyết|ngày|lý do|phút|giây|%)/i.test(lower) ||
    (/\b\d+\b/.test(trimmed.slice(0, 80)) && !/\d+p\b/i.test(trimmed.slice(0, 80)));
  const hasQuestion = trimmed.slice(0, 100).includes('?');
  const hasExclamation = trimmed.slice(0, 80).includes('!');
  const hasEmojiHook = /[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(trimmed.slice(0, 50));

  if (!hasHookKw && !hasNumber && !hasQuestion && !hasExclamation && !hasEmojiHook) {
    return { hasHook: false, score: 0 };
  }

  let score = 0;
  if (hasHookKw) score += 40;
  if (hasNumber) score += 25;
  if (hasQuestion) score += 20;
  if (hasExclamation) score += 10;
  if (hasEmojiHook) score += 10;
  if (trimmed.length >= 25) score += 10;

  return { hasHook: true, score: Math.min(95, score) };
}

/**
 * Analyze and score content (Hook, CTA, Brand Voice, Platform Fit)
 */
export async function analyzeContentScore(params: {
  title?: string;
  caption: string;
  platform?: string;
  brandVoice?: string;
}): Promise<ContentScoreResult> {
  const { title = '', caption, platform: rawPlatform, brandVoice } = params;
  const hasPlatform = Boolean(rawPlatform && rawPlatform.trim().length > 0 && rawPlatform !== 'ALL');
  const platform = hasPlatform ? rawPlatform!.trim() : '';
  const hasBrandVoice = Boolean(brandVoice && brandVoice.trim().length > 0);
  const cleanBrandVoice = hasBrandVoice ? brandVoice!.trim() : undefined;
  const cleanTitle = cleanVideoTitle(title);

  // 0. Meaningless / Gibberish Caption Fast Path (Give 0 scores and ZERO fake strengths)
  const gibberishCheck = isMeaninglessOrGibberish(caption);
  if (gibberishCheck.isGibberish) {
    const hookScore = 0;
    const ctaScore = 0;
    const platformFitScore = 0;
    const brandVoiceScore = hasBrandVoice ? 0 : undefined;
    const overallScore = 0;

    let suggestedCaption = '';
    if (cleanTitle && cleanTitle.length > 2) {
      suggestedCaption = `✨ Thưởng thức ngay những khoảnh khắc tuyệt vời từ "${cleanTitle}"!\n\n👉 Thả tim và lưu lại ngay để xem bất cứ khi nào nhé. Bạn ấn tượng nhất với đoạn nào? Hãy để lại bình luận bên dưới!\n\n#trending #viral #video #${cleanTitle.replace(/[^a-zA-Z0-9_\p{L}]/gu, '').slice(0, 15) || 'topify'}`;
    } else {
      suggestedCaption = `🔥 Bật mí bí quyết giữ chân người xem cực đỉnh mà ít ai nói cho bạn biết! Lưu lại ngay video này để áp dụng nhé.\n\n👉 Bạn nghĩ sao về điều này? Comment ngay bên dưới để cùng thảo luận!\n\n#trending #viral #chiase #kinhnghiem #topify`;
    }

    const improvements = [
      `Nội dung hiện tại là chuỗi ký tự vô nghĩa hoặc quá sơ sài (${gibberishCheck.reason || 'chưa có thông điệp'}), khó giữ chân khán giả.`,
      'Cần viết câu mở đầu (Hook) gây chú ý trong 3 giây đầu (vd: đặt câu hỏi tò mò, bí quyết hoặc cảnh báo sai lầm).',
      'Bổ sung lời kêu gọi hành động (CTA) cụ thể ở cuối bài (vd: "Lưu lại ngay khi cần", "Comment để nhận file").',
      'Thêm từ 3 - 5 hashtag thịnh hành liên quan đến chủ đề video để tăng lượt hiển thị.',
    ];
    if (!hasPlatform) {
      improvements.unshift('Vui lòng chọn ít nhất một nền tảng xuất bản (TikTok, Reels, Shorts) để tối ưu định dạng.');
    }

    return {
      overallScore: 0,
      hookScore: 0,
      ctaScore: 0,
      brandVoiceScore,
      platformFitScore: 0,
      hookAnalysis: 'Nội dung vô nghĩa hoặc quá ngắn, hoàn toàn không có yếu tố giữ chân người xem trong 3s đầu.',
      ctaAnalysis: 'Hoàn toàn thiếu lời kêu gọi hành động (CTA).',
      brandVoiceAnalysis: hasBrandVoice ? 'Nội dung vô nghĩa, không thể hiện được giọng điệu thương hiệu.' : undefined,
      platformFitAnalysis: hasPlatform
        ? `Chưa đạt chuẩn định dạng của ${platform}, thiếu hashtag và thông điệp rõ ràng.`
        : 'Chưa chọn nền tảng xuất bản để đánh giá chuẩn định dạng.',
      strengths: [],
      improvements,
      suggestedCaption,
      isAiGenerated: false,
      modelUsed: 'Heuristic Gibberish-Detector',
    };
  }

  const ctaCheck = detectCta(caption);
  const hookCheck = detectHook(caption);

  // 1. Try 9router if configured
  if (isNineRouterConfigured()) {
    try {
      const client = getNineRouterClient();
      if (client) {
        const systemPrompt = hasBrandVoice
          ? `Bạn là chuyên gia thẩm định nội dung video ngắn & mạng xã hội hàng đầu (TikTok, Facebook Reels, YouTube Shorts).
Nhiệm vụ của bạn là chấm điểm nội dung theo thang điểm 100 và 4 trụ cột:
1. Hook (Câu mở đầu 3s đầu): Đánh giá tính tò mò, số liệu, câu hỏi kích thích, giữ chân người xem. BẮT BUỘC: Nếu không có câu mở đầu gây chú ý hoặc nội dung sơ sài, chấm hookScore là 0 điểm.
2. CTA (Lời kêu gọi hành động): Đánh giá mức độ rõ ràng của hành động mong muốn (comment, lưu, chia sẻ, đặt mua). BẮT BUỘC: Nếu bài viết HOÀN TOÀN KHÔNG có lời kêu gọi hành động (CTA), chấm ctaScore là 0 điểm.
3. Brand Voice (Giọng điệu thương hiệu): Đánh giá phong cách, cảm xúc so với định hướng: "${cleanBrandVoice}".
4. Platform Fit (Độ phù hợp nền tảng ${hasPlatform ? platform : '(Chưa chọn nền tảng)'}): Đánh giá độ dài, cấu trúc, hashtag, tính viral của nền tảng. BẮT BUỘC: Nếu người dùng chưa chọn nền tảng xuất bản, chấm platformFitScore là 0 điểm.

Bạn BẮT BUỘC trả về định dạng JSON thuần túy (không kèm markdown) theo cấu trúc sau:
{
  "overallScore": number (0-100),
  "hookScore": number (0-100),
  "ctaScore": number (0-100),
  "brandVoiceScore": number (0-100),
  "platformFitScore": number (0-100),
  "hookAnalysis": "nhận xét chi tiết về câu mở đầu",
  "ctaAnalysis": "nhận xét chi tiết về lời kêu gọi hành động",
  "brandVoiceAnalysis": "nhận xét về phong cách và cảm xúc",
  "platformFitAnalysis": "nhận xét về định dạng và nền tảng",
  "strengths": ["điểm mạnh 1", "điểm mạnh 2"],
  "improvements": ["điểm cần sửa 1", "điểm cần sửa 2"],
  "suggestedCaption": "bản caption được viết lại tối ưu hơn để đạt > 90 điểm"
}`
          : `Bạn là chuyên gia thẩm định nội dung video ngắn & mạng xã hội hàng đầu (TikTok, Facebook Reels, YouTube Shorts).
Nhiệm vụ của bạn là chấm điểm nội dung theo thang điểm 100 và 3 trụ cột (Không có Brand Voice):
1. Hook (Câu mở đầu 3s đầu): Đánh giá tính tò mò, số liệu, câu hỏi kích thích, giữ chân người xem (Trọng số 45%). BẮT BUỘC: Nếu không có câu mở đầu gây chú ý hoặc nội dung sơ sài, chấm hookScore là 0 điểm.
2. CTA (Lời kêu gọi hành động): Đánh giá mức độ rõ ràng của hành động mong muốn (Trọng số 30%). BẮT BUỘC: Nếu không có lời kêu gọi hành động (CTA), chấm ctaScore là 0 điểm.
3. Platform Fit (Độ phù hợp nền tảng ${hasPlatform ? platform : '(Chưa chọn nền tảng)'}): Đánh giá độ dài, cấu trúc, hashtag, tính viral của nền tảng (Trọng số 25%). BẮT BUỘC: Nếu người dùng chưa chọn nền tảng xuất bản, chấm platformFitScore là 0 điểm.

LƯU Ý: KHÔNG chấm điểm Brand Voice vì không được cấu hình.
Bạn BẮT BUỘC trả về định dạng JSON thuần túy (không kèm markdown) theo cấu trúc sau:
{
  "overallScore": number (0-100),
  "hookScore": number (0-100),
  "ctaScore": number (0-100),
  "platformFitScore": number (0-100),
  "hookAnalysis": "nhận xét chi tiết về câu mở đầu",
  "ctaAnalysis": "nhận xét chi tiết về lời kêu gọi hành động",
  "platformFitAnalysis": "nhận xét về định dạng và nền tảng",
  "strengths": ["điểm mạnh 1", "điểm mạnh 2"],
  "improvements": ["điểm cần sửa 1", "điểm cần sửa 2"],
  "suggestedCaption": "bản caption được viết lại tối ưu hơn để đạt > 90 điểm"
}`;

        const userPrompt = `Tiêu đề: ${cleanTitle || title || '(Không có)'}
Nền tảng: ${hasPlatform ? platform : 'Chưa chọn nền tảng'}
Nội dung Caption cần thẩm định:
"""
${caption}
"""`;

        const completion = await client.chat.completions.create({
          model: DEFAULT_MODEL,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature: 0.4,
          response_format: { type: 'json_object' },
        });

        const raw = completion.choices[0]?.message?.content?.trim();
        if (raw) {
          const parsed = JSON.parse(cleanJsonOutput(raw));
          const rawHook = Number(parsed.hookScore);
          const rawCta = Number(parsed.ctaScore);
          const rawPlatform = Number(parsed.platformFitScore);
          const rawBv = Number(parsed.brandVoiceScore);

          const parsedHook = !isNaN(rawHook) ? Math.min(100, Math.max(0, rawHook)) : 0;
          const parsedCta = !isNaN(rawCta) ? Math.min(100, Math.max(0, rawCta)) : 0;
          const parsedPlatform = !isNaN(rawPlatform) ? Math.min(100, Math.max(0, rawPlatform)) : 0;

          // Programmatic guardrails:
          // 1. Chưa chọn nền tảng -> platformFitScore = 0
          const platformFitScore = hasPlatform ? parsedPlatform : 0;

          // 2. Chưa có CTA -> ctaScore = 0
          const ctaScore = ctaCheck.hasCta ? parsedCta : 0;

          // 3. Không có Hook -> hookScore = 0
          const hookScore = hookCheck.hasHook ? parsedHook : 0;

          const brandVoiceScore = hasBrandVoice
            ? (!isNaN(rawBv) ? Math.min(100, Math.max(0, rawBv)) : 0)
            : undefined;

          const overallScore = hasBrandVoice
            ? Math.round(hookScore * 0.35 + ctaScore * 0.25 + platformFitScore * 0.20 + brandVoiceScore! * 0.20)
            : Math.round(hookScore * 0.45 + ctaScore * 0.30 + platformFitScore * 0.25);

          const improvements: string[] = Array.isArray(parsed.improvements) ? parsed.improvements : [];
          if (!hasPlatform && !improvements.some(imp => imp.toLowerCase().includes('nền tảng'))) {
            improvements.unshift('Vui lòng chọn ít nhất một nền tảng xuất bản (TikTok, Reels, Shorts) để tối ưu định dạng.');
          }
          if (!ctaCheck.hasCta && !improvements.some(imp => imp.toLowerCase().includes('cta') || imp.toLowerCase().includes('kêu gọi'))) {
            improvements.push('Bổ sung lời kêu gọi hành động (CTA) cụ thể ở cuối bài (vd: "Lưu lại ngay khi cần", "Comment để nhận file").');
          }
          if (!hookCheck.hasHook && !improvements.some(imp => imp.toLowerCase().includes('hook') || imp.toLowerCase().includes('mở đầu'))) {
            improvements.push('Cần viết câu mở đầu (Hook) gây chú ý trong 3 giây đầu (vd: đặt câu hỏi tò mò, bí quyết hoặc cảnh báo sai lầm).');
          }

          let strengths: string[] = Array.isArray(parsed.strengths) ? parsed.strengths : [];
          if (!hasPlatform) {
            strengths = strengths.filter(s => !s.toLowerCase().includes('nền tảng') && !s.toLowerCase().includes('định dạng'));
          }
          if (!ctaCheck.hasCta) {
            strengths = strengths.filter(s => !s.toLowerCase().includes('cta') && !s.toLowerCase().includes('kêu gọi'));
          }
          if (!hookCheck.hasHook) {
            strengths = strengths.filter(s => !s.toLowerCase().includes('hook') && !s.toLowerCase().includes('mở đầu'));
          }

          return {
            overallScore,
            hookScore,
            ctaScore,
            brandVoiceScore,
            platformFitScore,
            hookAnalysis: hookCheck.hasHook
              ? (parsed.hookAnalysis || 'Mở đầu tương đối ổn định.')
              : 'Chưa có câu mở đầu thu hút trong 3 giây đầu để giữ chân khán giả.',
            ctaAnalysis: ctaCheck.hasCta
              ? (parsed.ctaAnalysis || 'Có lời kêu gọi hành động.')
              : 'Hoàn toàn thiếu lời kêu gọi hành động (CTA).',
            brandVoiceAnalysis: hasBrandVoice ? (parsed.brandVoiceAnalysis || 'Giọng văn tự nhiên, đúng định hướng.') : undefined,
            platformFitAnalysis: hasPlatform
              ? (parsed.platformFitAnalysis || 'Cấu trúc phù hợp với nền tảng.')
              : 'Chưa chọn nền tảng xuất bản để đánh giá chuẩn định dạng.',
            strengths,
            improvements,
            suggestedCaption: parsed.suggestedCaption || caption,
            isAiGenerated: true,
            modelUsed: DEFAULT_MODEL,
          };
        }
      }
    } catch (err) {
      console.warn('[9router] Request failed or timed out, falling back to heuristic engine:', err);
    }
  }

  // 2. Intelligent Heuristic Fallback Engine
  return calculateHeuristicContentScore({ title, caption, platform, brandVoice: cleanBrandVoice });
}

/**
 * Intelligent Rule-based NLP Scoring when 9router is offline or unconfigured
 */
function calculateHeuristicContentScore(params: {
  title?: string;
  caption: string;
  platform?: string;
  brandVoice?: string;
}): ContentScoreResult {
  const { title = '', caption, platform: rawPlatform, brandVoice } = params;
  const hasPlatform = Boolean(rawPlatform && rawPlatform.trim().length > 0 && rawPlatform !== 'ALL');
  const platform = hasPlatform ? rawPlatform!.trim() : '';
  const hasBrandVoice = Boolean(brandVoice && brandVoice.trim().length > 0);
  const cleanTitle = cleanVideoTitle(title);
  const trimmedCaption = caption.trim();
  const lowerCaption = trimmedCaption.toLowerCase();
  const charLength = trimmedCaption.length;
  const hashtagCount = (trimmedCaption.match(/#[a-zA-Z0-9_\p{L}]+/gu) || []).length;

  // 1. Hook Score calculation (evaluated strictly with detectHook)
  const hookCheck = detectHook(trimmedCaption);
  const hookScore = hookCheck.hasHook ? Math.min(95, hookCheck.score) : 0;

  // 2. CTA Score calculation (evaluated strictly with detectCta)
  const ctaCheck = detectCta(trimmedCaption);
  let ctaScore = 0;
  if (ctaCheck.hasCta) {
    if (ctaCheck.found.length >= 2) ctaScore = 85;
    else ctaScore = 65;
  } else {
    ctaScore = 0;
  }
  ctaScore = Math.min(95, ctaScore);

  // 3. Platform Fit Score (evaluated on platform selection, caption length & hashtags)
  // BẮT BUỘC: Chưa chọn nền tảng thì không được tính điểm Chuẩn nền tảng (0 điểm)
  let platformFitScore = 0;
  if (hasPlatform) {
    platformFitScore = 30;

    if (charLength >= 20 && charLength < 50) platformFitScore = 50;
    else if (charLength >= 50 && charLength <= 400) platformFitScore = 75;
    else if (charLength > 400) platformFitScore = 60;

    if (hashtagCount >= 3 && hashtagCount <= 8) {
      platformFitScore += 15;
    } else if (hashtagCount >= 1) {
      platformFitScore += 10;
    }
    platformFitScore = Math.min(95, platformFitScore);
  }

  // 4. Brand Voice Score (Only if brand voice was configured)
  let brandVoiceScore: number | undefined = undefined;
  if (hasBrandVoice) {
    let bvs = 0;
    if (charLength >= 15) {
      bvs = 40;
      const politeWords = ['dạ', 'ạ', 'mình', 'bạn', 'chúng mình', 'cả nhà', 'các bạn'];
      if (politeWords.some(w => lowerCaption.includes(w))) bvs += 25;
      if (charLength >= 40) bvs += 15;
      if (trimmedCaption.includes('!') || /[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(trimmedCaption)) bvs += 10;
    }
    brandVoiceScore = Math.min(95, bvs);
  }

  // Overall Score (Weighted: With BV = Hook 35%, CTA 25%, PlatformFit 20%, BV 20%; Without BV = Hook 45%, CTA 30%, PlatformFit 25%)
  const overallScore = hasBrandVoice
    ? Math.round(hookScore * 0.35 + ctaScore * 0.25 + platformFitScore * 0.20 + (brandVoiceScore || 0) * 0.20)
    : Math.round(hookScore * 0.45 + ctaScore * 0.30 + platformFitScore * 0.25);

  // Dynamic feedback
  const strengths: string[] = [];
  const improvements: string[] = [];

  if (hookCheck.hasHook && hookScore >= 60) {
    strengths.push('Câu mở đầu có yếu tố gây chú ý, kích thích người xem dừng lại 3s đầu.');
  } else {
    improvements.push('Cần viết câu mở đầu (Hook) gây chú ý trong 3 giây đầu (vd: đặt câu hỏi tò mò, bí quyết hoặc cảnh báo sai lầm).');
  }

  if (ctaCheck.hasCta && ctaScore > 0) {
    strengths.push(`Có lời kêu gọi hành động rõ ràng (${ctaCheck.found.slice(0, 2).join(', ')}).`);
  } else {
    improvements.push('Bổ sung lời kêu gọi hành động (CTA) cụ thể ở cuối bài (vd: "Lưu lại ngay khi cần", "Comment để nhận file").');
  }

  if (hasPlatform) {
    if (hashtagCount >= 3) {
      strengths.push(`Hashtag phong phú (${hashtagCount} thẻ) giúp thuật toán phân loại đúng đối tượng.`);
    } else {
      improvements.push('Cần bổ sung thêm từ 3 - 5 hashtag liên quan đến ngành và chủ đề video.');
    }
  } else {
    improvements.unshift('Vui lòng chọn ít nhất một nền tảng xuất bản (TikTok, Reels, Shorts) để tối ưu định dạng.');
  }

  if (hasBrandVoice && (brandVoiceScore || 0) >= 70) {
    strengths.push('Văn phong phù hợp với định hướng giọng điệu thương hiệu đã cấu hình.');
  } else if (hasBrandVoice && (brandVoiceScore || 0) < 60) {
    improvements.push('Điều chỉnh câu từ để thể hiện rõ hơn phong cách giọng điệu thương hiệu.');
  }

  if (improvements.length === 0) {
    improvements.push('Có thể test thử thêm emoji ở các đầu mục để bài viết thoáng mắt hơn.');
  }

  // Create an enhanced suggested caption
  let suggested = trimmedCaption;
  if (cleanTitle && cleanTitle.length > 2) {
    suggested = `🔥 [Khám phá ngay] ${cleanTitle}!\n\n${suggested || 'Cùng theo dõi những khoảnh khắc ấn tượng nhất.'}`;
  } else if (!hookCheck.hasHook) {
    suggested = `🔥 Bạn đã biết điều này chưa? Đừng bỏ qua nếu không muốn bỏ lỡ!\n\n${suggested}`;
  }
  if (!ctaCheck.hasCta) {
    suggested = `${suggested}\n\n👉 Lưu ngay video này để áp dụng & comment câu hỏi bên dưới mình giải đáp nhé!`;
  }
  if (hashtagCount < 3) {
    suggested = `${suggested}\n#topify #chiase #kinhnghiem #trending`;
  }

  return {
    overallScore,
    hookScore,
    ctaScore,
    brandVoiceScore,
    platformFitScore,
    hookAnalysis: hookCheck.hasHook
      ? 'Mở đầu ấn tượng, có yếu tố giữ chân người xem trong 3 giây vàng.'
      : 'Chưa có câu mở đầu thu hút trong 3 giây đầu để giữ chân khán giả.',
    ctaAnalysis: ctaCheck.hasCta
      ? 'CTA rõ ràng, hướng dẫn khán giả hành động cụ thể.'
      : 'Hoàn toàn thiếu lời kêu gọi hành động (CTA).',
    brandVoiceAnalysis: hasBrandVoice
      ? 'Văn phong tự nhiên, phù hợp với định hướng thương hiệu.'
      : undefined,
    platformFitAnalysis: hasPlatform
      ? `Định dạng tương thích tốt với ${platform}, độ dài vừa vặn với thói quen đọc nhanh.`
      : 'Chưa chọn nền tảng xuất bản để đánh giá chuẩn định dạng.',
    strengths,
    improvements,
    suggestedCaption: suggested,
    isAiGenerated: false,
    modelUsed: 'Heuristic Rule-Engine',
  };
}

// =========================================================================
// MODULE F087: AI SUGGESTED REPLY
// =========================================================================

export async function generateSuggestedReplies(params: {
  conversationHistory: Array<{ role: 'customer' | 'agent'; content: string }>;
  contactName?: string;
  brandVoice?: string;
}): Promise<SuggestedRepliesResult> {
  const { conversationHistory, contactName = 'khách hàng', brandVoice = 'Thân thiện, lễ phép, hỗ trợ tận tâm' } = params;
  const lastCustomerMsg = conversationHistory.filter(m => m.role === 'customer').slice(-1)[0]?.content || '';

  if (isNineRouterConfigured()) {
    try {
      const client = getNineRouterClient();
      if (client) {
        const systemPrompt = `Bạn là trợ lý chăm sóc khách hàng chuyên nghiệp cho thương hiệu.
Phong cách thương hiệu: "${brandVoice}".
Tên khách: ${contactName}.
Nhiệm vụ: Dựa vào lịch sử hội thoại, đề xuất chính xác 3 câu trả lời ngắn gọn, tự nhiên, hiệu quả theo 3 phong cách:
1. "friendly": Thân thiện, gần gũi, nhiều cảm xúc tích cực kèm emoji.
2. "professional": Chuyên nghiệp, súc tích, giải quyết thẳng vào vấn đề.
3. "closing": Hướng tới chốt đơn / xin SĐT / xin địa chỉ / hẹn lịch cụ thể.

BẮT BUỘC trả về JSON:
{
  "replies": [
    { "id": "1", "tone": "friendly", "text": "...", "description": "Gần gũi, niềm nở" },
    { "id": "2", "tone": "professional", "text": "...", "description": "Súc tích, đầy đủ thông tin" },
    { "id": "3", "tone": "closing", "text": "...", "description": "Kêu gọi chốt đơn & xin SĐT" }
  ]
}`;

        const completion = await client.chat.completions.create({
          model: DEFAULT_MODEL,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: JSON.stringify(conversationHistory.slice(-6)) },
          ],
          temperature: 0.5,
          response_format: { type: 'json_object' },
        });

        const raw = completion.choices[0]?.message?.content?.trim();
        if (raw) {
          const parsed = JSON.parse(cleanJsonOutput(raw));
          if (Array.isArray(parsed.replies) && parsed.replies.length > 0) {
            return {
              replies: parsed.replies,
              isAiGenerated: true,
            };
          }
        }
      }
    } catch (e) {
      console.warn('[9router] generateSuggestedReplies failed, using fallback:', e);
    }
  }

  // Heuristic Fallback
  return {
    replies: [
      {
        id: '1',
        tone: 'friendly',
        text: `Dạ em chào ${contactName} ạ! Cảm ơn ${contactName} đã nhắn shop. Bên em đang có sẵn hàng và hỗ trợ ship ngay trong ngày, mình cần em tư vấn thêm chi tiết nào không ạ? ✨`,
        description: 'Thân thiện, chào đón',
      },
      {
        id: '2',
        tone: 'professional',
        text: `Chào ${contactName}, bên mình đã nhận được yêu cầu của bạn. Thông tin sản phẩm và chính sách bảo hành đã được gửi kèm, bạn có thể kiểm tra giúp mình nhé.`,
        description: 'Chuyên nghiệp, thẳng vào vấn đề',
      },
      {
        id: '3',
        tone: 'closing',
        text: `Dạ mã này bên em đang có ưu đãi freeship duy nhất hôm nay ạ! ${contactName} để lại giúp em Số điện thoại và Địa chỉ nhận hàng để em lên đơn giữ khuyến mãi cho mình liền nha! 🎁`,
        description: 'Chốt đơn, xin thông tin giao hàng',
      },
    ],
    isAiGenerated: false,
  };
}

// =========================================================================
// MODULE F088: AI CONVERSATION SUMMARY
// =========================================================================

export async function generateConversationSummary(params: {
  conversationHistory: Array<{ role: 'customer' | 'agent'; content: string }>;
  contactName?: string;
}): Promise<ConversationSummaryResult> {
  const { conversationHistory, contactName = 'Khách' } = params;

  if (isNineRouterConfigured()) {
    try {
      const client = getNineRouterClient();
      if (client) {
        const systemPrompt = `Bạn là trợ lý quản lý hội thoại khách hàng.
Đọc hiểu toàn bộ lịch sử trao đổi và tóm tắt ngắn gọn thành 4 mục chuẩn cho nhân viên tiếp nhận:
1. needsSummary: Tóm tắt nhu cầu chính của khách hàng.
2. agreements: Những điều 2 bên đã thỏa thuận (sản phẩm, giá, mẫu mã).
3. pendingIssues: Vấn đề còn tồn đọng hoặc thắc mắc chưa giải quyết.
4. nextAction: Hành động tiếp theo nhân viên cần làm ngay.
5. urgency: "LOW" | "MEDIUM" | "HIGH"

BẮT BUỘC trả về JSON:
{
  "needsSummary": "...",
  "agreements": "...",
  "pendingIssues": "...",
  "nextAction": "...",
  "urgency": "HIGH"
}`;

        const completion = await client.chat.completions.create({
          model: DEFAULT_MODEL,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: JSON.stringify(conversationHistory) },
          ],
          temperature: 0.3,
          response_format: { type: 'json_object' },
        });

        const raw = completion.choices[0]?.message?.content?.trim();
        if (raw) {
          const parsed = JSON.parse(cleanJsonOutput(raw));
          return {
            needsSummary: parsed.needsSummary || 'Khách quan tâm đến sản phẩm.',
            agreements: parsed.agreements || 'Chưa có thỏa thuận cụ thể.',
            pendingIssues: parsed.pendingIssues || 'Chờ phản hồi thêm từ khách.',
            nextAction: parsed.nextAction || 'Nhắn tin chăm sóc lại sau 24h.',
            urgency: parsed.urgency || 'MEDIUM',
            isAiGenerated: true,
          };
        }
      }
    } catch (e) {
      console.warn('[9router] generateConversationSummary failed, using fallback:', e);
    }
  }

  // Fallback
  return {
    needsSummary: `${contactName} đang quan tâm thông tin sản phẩm và cần tư vấn chi tiết về giá cả & chính sách giao hàng.`,
    agreements: 'Đã cung cấp bảng thông số và giải đáp thắc mắc ban đầu.',
    pendingIssues: 'Đang đợi khách hàng xác nhận mẫu và chốt số lượng.',
    nextAction: 'Gửi bảng báo giá chi tiết kèm ưu đãi freeship để kích thích chốt đơn sớm.',
    urgency: 'MEDIUM',
    isAiGenerated: false,
  };
}

// =========================================================================
// MODULE F089: LEAD DETECTION
// =========================================================================

export async function detectLeadFromConversation(params: {
  conversationHistory: Array<{ role: 'customer' | 'agent'; content: string }>;
  contactName?: string;
}): Promise<LeadDetectionResult> {
  const { conversationHistory, contactName = 'Khách' } = params;
  const customerMessages = conversationHistory
    .filter(m => m.role === 'customer')
    .map(m => m.content)
    .join('\n');

  // Regex check for Vietnamese Phone Number
  const phoneRegex = /(?:\+84|0)(?:3[2-9]|5[6|8|9]|7[0|6-9]|8[1-9]|9[0-9])[0-9]{7}\b/;
  const phoneMatch = customerMessages.match(phoneRegex);
  const detectedPhone = phoneMatch ? phoneMatch[0] : null;

  // Regex check for Email
  const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;
  const emailMatch = customerMessages.match(emailRegex);
  const detectedEmail = emailMatch ? emailMatch[0] : null;

  // Buying Intent keywords
  const buyingKeywords = [
    'chốt', 'mua', 'đặt', 'ship', 'báo giá', 'giá sỉ', 'lấy cái này',
    'gửi về', 'địa chỉ', 'stk', 'chuyển khoản', 'thanh toán', 'số lượng'
  ];
  const lowerMsg = customerMessages.toLowerCase();
  const hasBuyingKeyword = buyingKeywords.some(kw => lowerMsg.includes(kw));

  const isPotentialLead = Boolean(detectedPhone || detectedEmail || (hasBuyingKeyword && customerMessages.length > 10));

  return {
    isLead: isPotentialLead,
    confidence: detectedPhone ? 95 : hasBuyingKeyword ? 75 : 30,
    detectedPhone,
    detectedEmail,
    detectedAddress: null,
    buyingIntent: detectedPhone
      ? 'Khách đã cung cấp thông tin liên hệ để nhận tư vấn hoặc nhận hàng.'
      : hasBuyingKeyword
      ? 'Khách đang bày tỏ nhu cầu mua sắm / hỏi giá rõ rệt.'
      : 'Chưa có tín hiệu mua hàng rõ ràng.',
    suggestedDealName: `Đơn hàng tiềm năng - ${contactName}`,
    suggestedDealValue: 500000,
    reason: detectedPhone
      ? `Phát hiện số điện thoại: ${detectedPhone}`
      : hasBuyingKeyword
      ? 'Phát hiện từ khóa có ý định đặt hàng trong tin nhắn khách'
      : 'Hội thoại thông thường',
    isAiGenerated: false,
  };
}

// =========================================================================
// MODULE F106: AI INSIGHT & RECOMMENDATION (M5. ANALYTICS)
// =========================================================================

export interface AnalyticsInsightsInput {
  timeframe?: string;
  totalPosts: number;
  avgPerformanceScore: number;
  topPosts: Array<{ title: string; score: number; platform: string }>;
  campaignsRoi: Array<{ name: string; roi: number; spent: number; revenue: number }>;
  funnelMetrics: {
    interactions: number;
    leads: number;
    deals: number;
    won: number;
    leadConversionRate: number;
    dealWonRate: number;
  };
  channelBenchmarks: Array<{
    platform: string;
    avgScore: number;
    avgEngagement: number;
  }>;
}

export interface AnalyticsInsightsResult {
  summary: string;
  keyDrivers: Array<{
    factor: string;
    impact: 'POSITIVE' | 'NEGATIVE' | 'NEUTRAL';
    description: string;
  }>;
  recommendations: Array<{
    id: string;
    priority: 'HIGH' | 'MEDIUM' | 'LOW';
    title: string;
    action: string;
    expectedOutcome: string;
  }>;
  benchmarkFeedback: string;
  isAiGenerated: boolean;
  modelUsed?: string;
}

export async function generateAnalyticsInsights(input: AnalyticsInsightsInput): Promise<AnalyticsInsightsResult> {
  if (isNineRouterConfigured()) {
    try {
      const client = getNineRouterClient();
      if (client) {
        const systemPrompt = `Bạn là Giám đốc Tăng trưởng & Phân tích Tiếp thị (CMO / Growth Marketing Director) cấp cao.
Nhiệm vụ: Phân tích số liệu hiệu quả nội dung (Content Score F103), ROI chiến dịch (F104), phễu chuyển đổi (Funnel F105) và so sánh kênh (F107).
Sau đó đưa ra:
1. "summary": Bản tóm tắt súc tích, chuyên nghiệp về tình hình kinh doanh (2-3 câu).
2. "keyDrivers": 3-4 nguyên nhân chính dẫn đến biến động số liệu (impact: "POSITIVE" | "NEGATIVE" | "NEUTRAL").
3. "recommendations": 3-4 đề xuất hành động cụ thể, thực tế theo thứ tự ưu tiên (priority: "HIGH" | "MEDIUM" | "LOW"), gồm tiêu đề, hành động chi tiết và kết quả kỳ vọng.
4. "benchmarkFeedback": Lời nhận xét so sánh giữa các kênh phân phối (kênh nào bứt phá, kênh nào cần tối ưu).

BẮT BUỘC TRẢ VỀ JSON FORMAT CHUẨN:
{
  "summary": "...",
  "keyDrivers": [
    { "factor": "...", "impact": "POSITIVE", "description": "..." }
  ],
  "recommendations": [
    { "id": "1", "priority": "HIGH", "title": "...", "action": "...", "expectedOutcome": "..." }
  ],
  "benchmarkFeedback": "..."
}`;

        const completion = await client.chat.completions.create({
          model: DEFAULT_MODEL,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: JSON.stringify(input) },
          ],
          temperature: 0.4,
          response_format: { type: 'json_object' },
        });

        const raw = completion.choices[0]?.message?.content?.trim();
        if (raw) {
          const parsed = JSON.parse(cleanJsonOutput(raw));
          if (parsed.summary && Array.isArray(parsed.recommendations)) {
            return {
              summary: parsed.summary,
              keyDrivers: Array.isArray(parsed.keyDrivers) ? parsed.keyDrivers : [],
              recommendations: parsed.recommendations,
              benchmarkFeedback: parsed.benchmarkFeedback || 'Hiệu suất các kênh đang duy trì ổn định.',
              isAiGenerated: true,
              modelUsed: DEFAULT_MODEL,
            };
          }
        }
      }
    } catch (e) {
      console.warn('[9router] generateAnalyticsInsights failed, using fallback:', e);
    }
  }

  // Heuristic Fallback Analysis Engine
  return generateHeuristicAnalyticsInsights(input);
}

function generateHeuristicAnalyticsInsights(input: AnalyticsInsightsInput): AnalyticsInsightsResult {
  const { avgPerformanceScore, campaignsRoi, funnelMetrics, channelBenchmarks, topPosts } = input;

  // Best channel
  const bestChannel = [...channelBenchmarks].sort((a, b) => b.avgScore - a.avgScore)[0] || { platform: 'TIKTOK', avgScore: 82 };
  
  // High ROI campaigns
  const highRoiCampaign = [...campaignsRoi].sort((a, b) => b.roi - a.roi)[0];
  const lowRoiCampaign = [...campaignsRoi].sort((a, b) => a.roi - b.roi)[0];

  const keyDrivers: AnalyticsInsightsResult['keyDrivers'] = [];

  if (avgPerformanceScore >= 70) {
    keyDrivers.push({
      factor: 'Chất lượng nội dung đạt mức cao',
      impact: 'POSITIVE',
      description: `Điểm hiệu quả nội dung trung bình đạt ${avgPerformanceScore.toFixed(1)}/100, tạo độ phủ tự nhiên tốt.`,
    });
  } else {
    keyDrivers.push({
      factor: 'Chất lượng Hook & CTA cần cải thiện',
      impact: 'NEGATIVE',
      description: `Điểm nội dung trung bình đạt ${avgPerformanceScore.toFixed(1)}/100, chưa tối ưu lượt giữ chân người xem.`,
    });
  }

  if (highRoiCampaign && highRoiCampaign.roi > 50) {
    keyDrivers.push({
      factor: `Chiến dịch "${highRoiCampaign.name}" bứt phá`,
      impact: 'POSITIVE',
      description: `Đạt tỷ suất sinh lời ROI ấn tượng +${highRoiCampaign.roi.toFixed(0)}%, đóng góp phần lớn doanh thu.`,
    });
  }

  if (funnelMetrics.leadConversionRate < 5) {
    keyDrivers.push({
      factor: 'Điểm nghẽn chuyển đổi từ Tương tác sang Lead',
      impact: 'NEGATIVE',
      description: `Tỷ lệ người tương tác để lại thông tin liên hệ chỉ đạt ${funnelMetrics.leadConversionRate.toFixed(1)}%, thất thoát lượng lớn khách tiềm năng.`,
    });
  } else {
    keyDrivers.push({
      factor: 'Tỷ lệ thu thập Lead ổn định',
      impact: 'POSITIVE',
      description: `Tỷ lệ chuyển đổi tương tác sang Lead đạt ${funnelMetrics.leadConversionRate.toFixed(1)}%, vận hành hiệu quả qua Hộp thư.`,
    });
  }

  const recommendations: AnalyticsInsightsResult['recommendations'] = [];

  // Top post to Evergreen
  if (topPosts.length > 0) {
    recommendations.push({
      id: 'rec_1',
      priority: 'HIGH',
      title: 'Tái sử dụng bài viết đạt điểm cao (Evergreen Recycle)',
      action: `Bài viết "${topPosts[0].title.slice(0, 40)}..." đạt ${topPosts[0].score} điểm. Hãy bật chế độ Evergreen Auto-Recycle để định kỳ đăng lại sau 30 ngày.`,
      expectedOutcome: 'Tận dụng nội dung viral để duy trì tương tác đều đặn mà không tốn công tạo mới.',
    });
  }

  // Reallocate budget
  if (highRoiCampaign && lowRoiCampaign && highRoiCampaign.name !== lowRoiCampaign.name) {
    recommendations.push({
      id: 'rec_2',
      priority: 'HIGH',
      title: 'Tái phân bổ ngân sách sang chiến dịch lợi nhuận cao',
      action: `Cắt giảm 30% ngân sách từ "${lowRoiCampaign.name}" (ROI ${lowRoiCampaign.roi.toFixed(0)}%) và dồn sang "${highRoiCampaign.name}" (ROI ${highRoiCampaign.roi.toFixed(0)}%).`,
      expectedOutcome: 'Tối ưu hóa chi phí quảng cáo, tăng tỷ suất ROI tổng thể toàn Workspace lên ít nhất 20%.',
    });
  }

  // Channel focus
  recommendations.push({
    id: 'rec_3',
    priority: 'MEDIUM',
    title: `Tập trung sản xuất nội dung ngắn cho ${bestChannel.platform}`,
    action: `Nền tảng ${bestChannel.platform} đang dẫn đầu với điểm hiệu quả trung bình ${bestChannel.avgScore.toFixed(0)}đ. Nên tăng tần suất đăng từ 1 lên 2 video/ngày.`,
    expectedOutcome: 'Chiếm lĩnh thuật toán đề xuất và mở rộng tệp khách hàng tiềm năng thế hệ mới.',
  });

  return {
    summary: `Tổng quan hệ thống ghi nhận ${input.totalPosts} bài viết với điểm hiệu quả trung bình ${avgPerformanceScore.toFixed(1)}/100. Phễu chuyển đổi ghi nhận ${funnelMetrics.leads} Leads và ${funnelMetrics.won} giao dịch chốt thành công. Kênh ${bestChannel.platform} đang có hiệu suất dẫn đầu.`,
    keyDrivers,
    recommendations,
    benchmarkFeedback: `Kênh ${bestChannel.platform} đạt điểm hiệu quả cao nhất (${bestChannel.avgScore.toFixed(0)}đ), trong khi các kênh khác cần bổ sung thêm Call-To-Action rõ ràng hơn để tăng lượng tương tác.`,
    isAiGenerated: false,
  };
}

// =========================================================================
// MODULE F114: REPURPOSE VIDEO HIGHLIGHTS (M7. MEDIA STUDIO)
// =========================================================================

export interface VideoHighlightClip {
  id: string;
  title: string;
  hookPoint: string;
  startTime: number; // in seconds
  endTime: number;   // in seconds
  duration: number;
  viralPotentialScore: number;
  suggestedCaption: string;
  suggestedTags: string[];
}

export interface RepurposeHighlightsResult {
  sourceTitle: string;
  totalDuration: number;
  clips: VideoHighlightClip[];
  isAiGenerated: boolean;
  modelUsed?: string;
}

export async function generateVideoRepurposeHighlights(params: {
  title: string;
  durationSeconds: number;
  transcriptText?: string;
}): Promise<RepurposeHighlightsResult> {
  const { title, durationSeconds, transcriptText } = params;

  if (isNineRouterConfigured()) {
    try {
      const client = getNineRouterClient();
      if (client) {
        const systemPrompt = `Bạn là Đạo diễn Biên tập Video Viral (Viral Video Editor & Repurposing Specialist).
Nhiệm vụ: Phân tích video dài hoặc bản ghi thoại để trích xuất ra 3-4 clip ngắn (Highlights/Shorts/Reels) có độ dài 30s-60s đạt tiềm năng giữ chân người xem cao nhất.
Với mỗi clip ngắn, cung cấp:
- "title": Tiêu đề giật tít hấp dẫn
- "hookPoint": Câu mở đầu giữ chân 3 giây đầu
- "startTime": Giây bắt đầu
- "endTime": Giây kết thúc
- "duration": Số giây
- "viralPotentialScore": Điểm tiềm năng viral (70-98)
- "suggestedCaption": Đoạn mô tả bài đăng kèm kêu gọi hành động
- "suggestedTags": Mảng 3-5 hashtag phù hợp

BẮT BUỘC TRẢ VỀ JSON:
{
  "clips": [
    {
      "id": "clip_1",
      "title": "...",
      "hookPoint": "...",
      "startTime": 0,
      "endTime": 45,
      "duration": 45,
      "viralPotentialScore": 95,
      "suggestedCaption": "...",
      "suggestedTags": ["#Shorts", "#Viral"]
    }
  ]
}`;

        const completion = await client.chat.completions.create({
          model: DEFAULT_MODEL,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: `Tiêu đề video gốc: "${title}", Độ dài: ${durationSeconds} giây.\nNội dung/Transcript: ${transcriptText || 'Video chia sẻ kinh nghiệm kinh doanh, tư vấn sản phẩm và giải đáp khách hàng.'}` },
          ],
          temperature: 0.5,
          response_format: { type: 'json_object' },
        });

        const raw = completion.choices[0]?.message?.content?.trim();
        if (raw) {
          const parsed = JSON.parse(cleanJsonOutput(raw));
          if (Array.isArray(parsed.clips) && parsed.clips.length > 0) {
            return {
              sourceTitle: title,
              totalDuration: durationSeconds,
              clips: parsed.clips,
              isAiGenerated: true,
              modelUsed: DEFAULT_MODEL,
            };
          }
        }
      }
    } catch (e) {
      console.warn('[9router] generateVideoRepurposeHighlights failed, using fallback:', e);
    }
  }

  // Heuristic Fallback for Repurpose
  const total = Math.max(10, Math.round(durationSeconds));
  const cleanTitle = title.replace(/\.[^/.]+$/, '').trim() || 'Video chia sẻ';

  // Extract keywords for hashtags
  const words = cleanTitle.split(/\s+/).filter(w => w.length > 2);
  const tag1 = words[0] ? `#${words[0].replace(/[^a-zA-Z0-9\u00C0-\u024F\u1E00-\u1EFF]/g, '')}` : '#Topify';
  const tag2 = words[1] ? `#${words[1].replace(/[^a-zA-Z0-9\u00C0-\u024F\u1E00-\u1EFF]/g, '')}` : '#Shorts';

  const clips: any[] = [];

  if (total <= 60) {
    const mid = Math.max(5, Math.floor(total * 0.45));
    clips.push({
      id: 'clip_1',
      title: `🔥 Đoạn Mở Đầu Gây Chú Ý: ${cleanTitle}`,
      hookPoint: `Bạn đã biết bí mật này về "${cleanTitle}" chưa?`,
      startTime: 0,
      endTime: mid,
      duration: mid,
      viralPotentialScore: 94,
      suggestedCaption: `Bí quyết quan trọng nhất trong "${cleanTitle}" giúp bạn bứt phá. Xem ngay đừng bỏ lỡ! ${tag1} ${tag2} #Topify #Trending`,
      suggestedTags: [tag1, tag2, '#Trending', '#Reels', '#Shorts'],
    });
    clips.push({
      id: 'clip_2',
      title: `🎯 Cao Trào & Hành Động: ${cleanTitle}`,
      hookPoint: `Chỉ cần làm đúng bước này, kết quả sẽ thay đổi hoàn toàn!`,
      startTime: mid,
      endTime: total,
      duration: total - mid,
      viralPotentialScore: 89,
      suggestedCaption: `Áp dụng ngay công thức này cho "${cleanTitle}" để đạt hiệu quả tối đa. Chia sẻ cho bạn bè cùng biết nhé! #HuongDan #KinhNghiem #Viral`,
      suggestedTags: [tag1, '#HuongDan', '#KinhNghiem', '#ViralVideo'],
    });
  } else {
    // 3 or 4 clips distributed across the video
    const clip1End = Math.min(45, Math.max(20, Math.floor(total * 0.25)));
    clips.push({
      id: 'clip_1',
      title: `🔥 Đoạn Mở Đầu Gây Sốc: Bí Mật "${cleanTitle}"`,
      hookPoint: `Nếu bạn vẫn đang làm theo cách cũ, đây là lý do bạn chưa đạt hiệu quả với ${cleanTitle}!`,
      startTime: 0,
      endTime: clip1End,
      duration: clip1End,
      viralPotentialScore: 95,
      suggestedCaption: `Bí quyết giúp tiết kiệm 50% thời gian mà kết quả vẫn tăng vọt trong "${cleanTitle}". Xem ngay kẻo lỡ! ${tag1} #Trending #Reels #Shorts`,
      suggestedTags: [tag1, '#Shorts', '#Trending', '#Reels', '#Topify'],
    });

    const clip2Start = Math.floor(total * 0.35);
    const clip2Duration = Math.min(50, Math.max(25, Math.floor(total * 0.28)));
    const clip2End = Math.min(total - 30, clip2Start + clip2Duration);
    clips.push({
      id: 'clip_2',
      title: `⚡ Cao Trào: Sai Lầm Đắt Giá Nhất Khi Làm "${cleanTitle}"`,
      hookPoint: `Tại sao 90% người mới bắt đầu đều vấp phải sai lầm nghiêm trọng này?`,
      startTime: clip2Start,
      endTime: clip2End,
      duration: clip2End - clip2Start,
      viralPotentialScore: 89,
      suggestedCaption: `Đừng mắc phải sai lầm ngớ ngẩn này nếu bạn muốn thành công với "${cleanTitle}". Chia sẻ ngay cho đồng đội cùng biết nha! #KinhNghiem #GocNhin #ViralVideo`,
      suggestedTags: [tag2, '#KinhNghiem', '#GocNhin', '#ViralVideo'],
    });

    if (total >= 180) {
      const clip3Start = Math.floor(total * 0.65);
      const clip3Duration = Math.min(45, Math.max(25, Math.floor(total * 0.22)));
      const clip3End = Math.min(total - 20, clip3Start + clip3Duration);
      clips.push({
        id: 'clip_3',
        title: `💡 Bí Quyết Đột Phá: Tư Duy Thực Chiến Về "${cleanTitle}"`,
        hookPoint: `Điểm mấu chốt quyết định 80% kết quả mà ít ai nói cho bạn biết.`,
        startTime: clip3Start,
        endTime: clip3End,
        duration: clip3End - clip3Start,
        viralPotentialScore: 88,
        suggestedCaption: `Tư duy đúng đắn sẽ giúp bạn đi nhanh hơn gấp 10 lần. Đúc kết bài học giá trị từ "${cleanTitle}" ngay hôm nay! #KienThuc #TuDuy #BíQuyet`,
        suggestedTags: ['#KienThuc', '#TuDuy', '#BiQuyet', '#Topify'],
      });
    }

    const clipFinalDuration = Math.min(55, Math.max(25, Math.floor(total * 0.3)));
    const clipFinalStart = Math.max(0, total - clipFinalDuration);
    clips.push({
      id: `clip_${clips.length + 1}`,
      title: `🎯 Hướng Dẫn Hành Động: Cách Tối Ưu "${cleanTitle}" Từng Bước`,
      hookPoint: `Chỉ cần làm đúng 3 bước này, kết quả sẽ đến ngay tuần đầu tiên!`,
      startTime: clipFinalStart,
      endTime: total,
      duration: total - clipFinalStart,
      viralPotentialScore: 86,
      suggestedCaption: `Lưu lại ngay hướng dẫn 3 bước đơn giản này để áp dụng cho kênh của bạn ngay hôm nay! #Tutorial #HuongDan #Topify #CongThuc`,
      suggestedTags: [tag1, '#HuongDan', '#CongThuc', '#Tutorial', '#Shorts'],
    });
  }

  return {
    sourceTitle: cleanTitle,
    totalDuration: total,
    clips,
    isAiGenerated: false,
  };
}

// =========================================================================
// MODULE F115: AUTO SUBTITLES & SPEECH TRANSCRIPTION (M7. MEDIA STUDIO)
// =========================================================================

export interface SubtitleCue {
  id: string;
  index: number;
  startTime: string; // e.g. "00:00:01.200"
  endTime: string;   // e.g. "00:00:03.500"
  startSeconds: number;
  endSeconds: number;
  text: string;
}

export interface AutoSubtitlesResult {
  vttContent: string;
  srtContent: string;
  cues: SubtitleCue[];
  language: string;
  isAiGenerated: boolean;
  modelUsed?: string;
}

export async function generateAutoSubtitles(params: {
  title: string;
  durationSeconds: number;
  speechText?: string;
}): Promise<AutoSubtitlesResult> {
  const { title, durationSeconds, speechText } = params;

  if (isNineRouterConfigured() && speechText) {
    try {
      const client = getNineRouterClient();
      if (client) {
        const systemPrompt = `Bạn là Trợ lý Phiên âm Phụ đề Video Chuyên nghiệp (Subtitle & Speech Recognition Assistant).
Nhiệm vụ: Cắt bản ghi lời thoại tiếng Việt thành từng câu phụ đề ngắn gọn (3-7 từ/dòng), phân bổ thời gian hợp lý theo tổng độ dài video (${durationSeconds}s).
BẮT BUỘC TRẢ VỀ JSON:
{
  "cues": [
    {
      "id": "1",
      "index": 1,
      "startTime": "00:00:00.500",
      "endTime": "00:00:02.800",
      "startSeconds": 0.5,
      "endSeconds": 2.8,
      "text": "Chào mừng các bạn đã quay trở lại"
    }
  ]
}`;

        const completion = await client.chat.completions.create({
          model: DEFAULT_MODEL,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: `Đoạn thoại: "${speechText}"` },
          ],
          temperature: 0.3,
          response_format: { type: 'json_object' },
        });

        const raw = completion.choices[0]?.message?.content?.trim();
        if (raw) {
          const parsed = JSON.parse(cleanJsonOutput(raw));
          if (Array.isArray(parsed.cues) && parsed.cues.length > 0) {
            const vtt = buildVttString(parsed.cues);
            const srt = buildSrtString(parsed.cues);
            return {
              vttContent: vtt,
              srtContent: srt,
              cues: parsed.cues,
              language: 'vi-VN',
              isAiGenerated: true,
              modelUsed: DEFAULT_MODEL,
            };
          }
        }
      }
    } catch (e) {
      console.warn('[9router] generateAutoSubtitles failed, using fallback:', e);
    }
  }

  // Heuristic Fallback Subtitle Generator
  const sampleSentences = [
    'Chào mừng các bạn đã quay trở lại với Topify!',
    'Hôm nay mình sẽ chia sẻ một bí quyết cực kỳ quan trọng,',
    'Giúp bạn tối ưu quy trình đăng bài và chăm sóc khách hàng tự động.',
    'Chỉ với 1-click chuột, toàn bộ đơn hàng đều được xử lý mượt mà.',
    'Hãy nhớ thả tim và lưu video này lại để áp dụng ngay nhé!',
  ];

  const total = sampleSentences.length;
  const slot = Math.max(2.5, durationSeconds / total);

  const fallbackCues: SubtitleCue[] = sampleSentences.map((text, idx) => {
    const start = Math.round(idx * slot * 10) / 10;
    const end = Math.round(Math.min((idx + 1) * slot - 0.2, durationSeconds) * 10) / 10;
    return {
      id: `cue_${idx + 1}`,
      index: idx + 1,
      startTime: formatTimeVtt(start),
      endTime: formatTimeVtt(end),
      startSeconds: start,
      endSeconds: end,
      text,
    };
  });

  return {
    vttContent: buildVttString(fallbackCues),
    srtContent: buildSrtString(fallbackCues),
    cues: fallbackCues,
    language: 'vi-VN',
    isAiGenerated: false,
  };
}

function formatTimeVtt(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  const ms = Math.floor((seconds % 1) * 1000);
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  const mmm = String(ms).padStart(3, '0');
  return `00:${mm}:${ss}.${mmm}`;
}

function formatTimeSrt(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  const ms = Math.floor((seconds % 1) * 1000);
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  const mmm = String(ms).padStart(3, '0');
  return `00:${mm}:${ss},${mmm}`;
}

function buildVttString(cues: SubtitleCue[]): string {
  let vtt = 'WEBVTT\n\n';
  cues.forEach((c) => {
    vtt += `${c.startTime} --> ${c.endTime}\n${c.text}\n\n`;
  });
  return vtt;
}

function buildSrtString(cues: SubtitleCue[]): string {
  let srt = '';
  cues.forEach((c, i) => {
    srt += `${i + 1}\n${formatTimeSrt(c.startSeconds)} --> ${formatTimeSrt(c.endSeconds)}\n${c.text}\n\n`;
  });
  return srt;
}

// =========================================================================
// SOCIAL FACEBOOK COMMENT GENERATOR (9ROUTER AI GATEWAY)
// =========================================================================

export interface SocialCommentResult {
  comment: string;
  isAiGenerated: boolean;
  modelUsed?: string;
}

interface CommentHistoryEntry {
  items: string[];
  lastAngles: number[];
  updatedAt: number;
}

const COMMENT_HISTORY_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_POSTS_IN_MEMORY = 300;
const MAX_COMMENTS_PER_POST = 30;

const COMMENT_ANGLES: string[] = [
  'Người đọc quan tâm thực tế: nêu ngắn gọn điểm đáng chú ý hoặc lợi ích cụ thể trong bài (8-14 chữ), KHÔNG dùng emoji.',
  'Bạn đọc trẻ thân thiện: chia sẻ cảm nhận tự nhiên, ngôn ngữ đời thường (6-11 chữ), tối đa 1 emoji phù hợp.',
  'Người đi làm điềm đạm: nhận xét súc tích, nghiêm túc về tác động tích cực của sự việc (8-14 chữ), KHÔNG mở đầu bằng "Chương trình" hay "Mong".',
  'Người lướt Facebook phản hồi nhanh: viết rất ngắn gọn (4-7 chữ) thật tự nhiên như người bình thường, không văn mẫu.',
  'Người đặt câu hỏi nhẹ nhàng hoặc bày tỏ sự tò mò tích cực bám sát thông tin có trong bài (7-14 chữ), không bịa thêm chi tiết.',
  'Người ủng hộ từ góc nhìn cộng đồng/người dân địa phương (7-13 chữ), diễn đạt hoàn toàn khác các câu đã bình luận.',
  'Người chú ý chi tiết cụ thể trong bài (tên địa danh, con số, hoạt động hoặc nhân vật được nhắc) để nhận xét ngắn (8-15 chữ).',
  'Người bình luận cởi mở, gần gũi, KHÔNG dùng các từ sáo rỗng như "thiết thực", "ý nghĩa", "tầm cỡ", "vươn tầm".',
  'Người ghi nhận nỗ lực hoặc tinh thần tích cực từ bài viết bằng cách nói mới mẻ (6-12 chữ), không kết thúc bằng chữ "ạ".',
  'Người chia sẻ cảm xúc lạc quan, hào hứng vừa phải (5-11 chữ), đổi cấu trúc câu hoàn toàn so với mẫu phổ biến.',
  'Người để lại lời chúc hoặc lời nhắn động viên gắn đúng với ngữ cảnh bài viết (6-13 chữ).',
  'Người nhận xét ngắn gọn kiểu tin tức/bàn luận nhẹ: nêu 1 ý đồng tình ngắn gọn, rõ ràng (6-12 chữ), không emoji.',
];

const COMMENT_ANGLES_EN: string[] = [
  'Practical reader: point out one specific positive takeaway or detail from the post (7-14 words), NO emojis.',
  'Friendly casual commenter: share a warm, natural everyday reaction (5-10 words), max 1 fitting emoji.',
  'Thoughtful reader: comment concisely on the broader impact or value of the topic (7-14 words), do NOT start with "Great" or "So".',
  'Quick scroller: keep it super short and natural like a real Facebook user (3-7 words), avoid cliché praise.',
  'Curious reader: ask a light, friendly question or express genuine curiosity grounded strictly in the post (6-13 words).',
  'Supportive community voice: leave an encouraging note from a local/community perspective (6-12 words).',
  'Detail-oriented reader: reference a specific place, number, event, or subject mentioned in the post (7-14 words).',
  'Down-to-earth commenter: conversational tone, avoid overused words like "amazing", "meaningful", "awesome", "wonderful".',
  'Appreciative reader: acknowledge the effort or positive update in fresh phrasing (5-11 words).',
  'Optimistic reader: express upbeat hope or excitement in a different sentence structure than prior comments (5-10 words).',
  'Warm well-wisher: leave a brief congratulatory or encouraging wish matching the post context (5-12 words).',
  'Crisp observer: state one clear, natural agreement in plain English (5-11 words), NO emojis.',
];

const GENERIC_FALLBACK_POOL_EN: string[] = [
  'This is really good to see.',
  'Appreciate the update, thanks for sharing!',
  'Definitely worth paying attention to.',
  'Hope everything goes smoothly moving forward.',
  'Really encouraging news to read today.',
  'Glad to see progress on this.',
  'Solid update, looking forward to more.',
  'Nice to see something positive like this.',
];

export function detectPostLanguage(postText: string): 'en' | 'vi' {
  const text = String(postText || '').trim();
  if (!text) return 'vi';

  // Any Vietnamese diacritic immediately confirms Vietnamese
  if (/[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i.test(text)) {
    return 'vi';
  }

  const viNoAccentMatches = text.match(
    /\b(khong|nhung|cung|duoc|chuc|mung|cam|on|nhieu|lam|qua|viet|nam|phu|quoc|tin|tuc|nguoi|minh|ban|cua|cho|voi|nay|ngay|thang|bai|viet|dang|xem|nha|nhe|oi|luon|that|su)\b/gi
  );
  const enMatches = text.match(
    /\b(the|and|for|that|this|with|you|your|from|have|has|had|are|was|were|will|what|when|where|which|who|how|not|but|they|their|about|just|all|can|more|new|our|one|out|like|time|good|great|day|today|best|why|very|into|over|after|before|here|there|thank|thanks|congratulations|awesome|amazing|love|check|watch|video|news|live|people|world|because|should|would|could)\b/gi
  );

  const viCount = viNoAccentMatches ? viNoAccentMatches.length : 0;
  const enCount = enMatches ? enMatches.length : 0;

  if (enCount >= 2 && enCount > viCount) {
    return 'en';
  }
  if (enCount >= 1 && viCount === 0) {
    return 'en';
  }

  return 'vi';
}

const GENERIC_FALLBACK_POOL: string[] = [
  'Thông tin rất đáng quan tâm.',
  'Mong mọi thứ triển khai thuận lợi.',
  'Cập nhật hay quá, cảm ơn page đã chia sẻ.',
  'Đáng chú ý thật sự luôn.',
  'Ủng hộ nhiệt tình những hoạt động như vậy.',
  'Quá tuyệt vời cho cộng đồng.',
  'Hy vọng sẽ ngày càng phát triển hơn nữa.',
  'Tin vui đáng mong đợi quá.',
];

function getCommentHistoryMap(): Map<string, CommentHistoryEntry> {
  const g = globalThis as typeof globalThis & {
    __topifyCommentHistory?: Map<string, CommentHistoryEntry>;
  };
  if (!g.__topifyCommentHistory) {
    g.__topifyCommentHistory = new Map<string, CommentHistoryEntry>();
  }
  return g.__topifyCommentHistory;
}

function hashText(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function normalizePostKey(postText: string, postUrl?: string): string {
  if (postUrl && typeof postUrl === 'string' && postUrl.trim().length > 0) {
    try {
      const parsed = new URL(postUrl.trim());
      const keepParams = ['fbid', 'story_fbid', 'id', 'v', 'set', 'pfbid']
        .map((k) => {
          const val = parsed.searchParams.get(k);
          return val ? `${k}=${val}` : '';
        })
        .filter(Boolean)
        .sort()
        .join('&');
      const cleanPath = parsed.pathname.replace(/\/+$/, '').toLowerCase();
      if (cleanPath && cleanPath !== '/' && cleanPath !== '/permalink.php') {
        return `url:${cleanPath}${keepParams ? '?' + keepParams : ''}`;
      }
      if (keepParams) {
        return `url:${cleanPath}?${keepParams}`;
      }
    } catch {
      const cleanRaw = postUrl.trim().split('#')[0].split('?')[0].replace(/\/+$/, '').toLowerCase();
      if (cleanRaw.length > 10) return `url:${cleanRaw}`;
    }
  }
  const normalizedText = postText.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 320);
  return `text:${hashText(normalizedText)}`;
}

export function normalizeCommentForSimilarity(text: string): string {
  return String(text || '')
    .toLowerCase()
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isCommentTooSimilar(candidate: string, avoidList: string[]): boolean {
  const candNorm = normalizeCommentForSimilarity(candidate);
  if (!candNorm || candNorm.length < 3) return true;

  const candTokens = candNorm.split(' ').filter(Boolean);
  const candSet = new Set(candTokens);
  const candPrefix3 = candTokens.length >= 4 ? candTokens.slice(0, 3).join(' ') : '';

  for (const existing of avoidList) {
    const prevNorm = normalizeCommentForSimilarity(existing);
    if (!prevNorm) continue;

    if (candNorm === prevNorm) return true;
    if (
      candNorm.length >= 12 &&
      prevNorm.length >= 12 &&
      (candNorm.includes(prevNorm) || prevNorm.includes(candNorm))
    ) {
      return true;
    }

    const prevTokens = prevNorm.split(' ').filter(Boolean);
    if (candTokens.length >= 4 && prevTokens.length >= 4) {
      const prevPrefix3 = prevTokens.slice(0, 3).join(' ');
      if (candPrefix3 && candPrefix3 === prevPrefix3) {
        return true;
      }

      const prevSet = new Set(prevTokens);
      let intersection = 0;
      candSet.forEach((tok) => {
        if (prevSet.has(tok)) intersection++;
      });
      const union = candSet.size + prevSet.size - intersection;
      const jaccard = union > 0 ? intersection / union : 0;
      const overlap = Math.min(candSet.size, prevSet.size) > 0
        ? intersection / Math.min(candSet.size, prevSet.size)
        : 0;

      if (jaccard >= 0.52 || overlap >= 0.70) {
        return true;
      }
    }
  }

  return false;
}

function getOrCreatePostHistory(key: string): CommentHistoryEntry {
  const map = getCommentHistoryMap();
  const now = Date.now();

  // Prune expired or oversized cache entries
  if (map.size > MAX_POSTS_IN_MEMORY) {
    for (const [k, v] of map.entries()) {
      if (now - v.updatedAt > COMMENT_HISTORY_TTL_MS) {
        map.delete(k);
      }
    }
    if (map.size > MAX_POSTS_IN_MEMORY) {
      const oldestKey = map.keys().next().value;
      if (oldestKey) map.delete(oldestKey);
    }
  }

  const existing = map.get(key);
  if (existing && now - existing.updatedAt <= COMMENT_HISTORY_TTL_MS) {
    existing.updatedAt = now;
    return existing;
  }

  const fresh: CommentHistoryEntry = { items: [], lastAngles: [], updatedAt: now };
  map.set(key, fresh);
  return fresh;
}

function recordPostComment(entry: CommentHistoryEntry, comment: string, angleIdx?: number): void {
  const trimmed = comment.trim();
  if (!trimmed) return;
  if (!entry.items.includes(trimmed)) {
    entry.items.push(trimmed);
    if (entry.items.length > MAX_COMMENTS_PER_POST) {
      entry.items.shift();
    }
  }
  if (typeof angleIdx === 'number') {
    entry.lastAngles.push(angleIdx);
    if (entry.lastAngles.length > 8) {
      entry.lastAngles.shift();
    }
  }
  entry.updatedAt = Date.now();
}

function pickDistinctAngleIndex(excludeIndices: number[], seedOffset = 0): number {
  const candidates: number[] = [];
  for (let i = 0; i < COMMENT_ANGLES.length; i++) {
    if (!excludeIndices.includes(i)) candidates.push(i);
  }
  const pool = candidates.length > 0 ? candidates : COMMENT_ANGLES.map((_, idx) => idx);
  const randIdx = (Math.floor(Math.random() * pool.length) + seedOffset) % pool.length;
  return pool[randIdx];
}

function pickFallbackComment(postText: string, avoidList: string[], lang: 'en' | 'vi' = 'vi'): string {
  const lower = postText.toLowerCase();
  let topicPool: string[] = [];

  if (lang === 'en') {
    if (lower.includes('congrat') || lower.includes('birthday') || lower.includes('anniversary')) {
      topicPool = [
        'Huge congratulations! 🎉',
        'Wishing you continued success ahead!',
        'So happy to see this milestone!',
        'Well deserved, congrats to everyone involved!',
      ];
    } else if (lower.includes('travel') || lower.includes('beach') || lower.includes('resort') || lower.includes('trip') || lower.includes('vacation')) {
      topicPool = [
        'Looks like such a relaxing spot to visit.',
        'Adding this place to my travel list!',
        'The scenery looks genuinely refreshing.',
        'Makes me want to plan a getaway soon.',
      ];
    } else if (lower.includes('health') || lower.includes('hospital') || lower.includes('medical') || lower.includes('doctor') || lower.includes('clinic')) {
      topicPool = [
        'Such a helpful healthcare initiative for local families.',
        'Glad more people can access checkups like this.',
        'Really valuable community health support here.',
        'Hopefully programs like this keep expanding.',
      ];
    } else if (lower.includes('sale') || lower.includes('discount') || lower.includes('deal') || lower.includes('offer') || lower.includes('promo')) {
      topicPool = [
        'That looks like a pretty solid deal.',
        'Thanks for sharing the offer details!',
        'Nice timing on this promotion.',
        'Worth checking out at that price.',
      ];
    } else if (lower.includes('funny') || lower.includes('haha') || lower.includes('lol') || lower.includes('laugh')) {
      topicPool = [
        'Needed a good laugh today 😂',
        'Okay that genuinely caught me off guard.',
        'Too funny, made my day!',
      ];
    } else if (lower.includes('photo') || lower.includes('beautiful') || lower.includes('view') || lower.includes('shot')) {
      topicPool = [
        'Really clean shot and natural colors ✨',
        'Love the atmosphere in this frame.',
        'Great composition on this photo.',
      ];
    }

    const combinedPoolEn = [...topicPool, ...GENERIC_FALLBACK_POOL_EN];
    const nonSimilarEn = combinedPoolEn.filter((c) => !isCommentTooSimilar(c, avoidList));
    const finalPoolEn = nonSimilarEn.length > 0 ? nonSimilarEn : combinedPoolEn;
    return finalPoolEn[Math.floor(Math.random() * finalPoolEn.length)];
  }

  if (lower.includes('chúc mừng') || lower.includes('sinh nhật') || lower.includes('kỷ niệm')) {
    topicPool = [
      'Chúc mừng nhé ạ! 🎉',
      'Thật sự chúc mừng luôn nha.',
      'Niềm vui lớn quá, chúc mừng mọi người!',
      'Chúc hành trình phía trước thật rực rỡ nhé.',
    ];
  } else if (lower.includes('phú quốc') || lower.includes('du lịch') || lower.includes('biển') || lower.includes('resort')) {
    topicPool = [
      'Phú Quốc ngày càng có nhiều tin tích cực.',
      'Đảo ngọc phát triển nhanh thật sự.',
      'Nghe thông tin ở Phú Quốc mà thấy phấn khởi ghê.',
      'Rất đáng để mong chờ tại Phú Quốc thời gian tới.',
    ];
  } else if (lower.includes('y tế') || lower.includes('bệnh viện') || lower.includes('khám') || lower.includes('sức khỏe') || lower.includes('bác sĩ')) {
    topicPool = [
      'Rất mừng cho bà con khi có thêm hoạt động hỗ trợ sức khỏe.',
      'Mong những đợt khám chữa bệnh thế này được duy trì đều đặn.',
      'Thông tin hữu ích cho nhiều gia đình đang cần.',
      'Chăm lo sức khỏe cộng đồng lúc nào cũng thiết thực nhất.',
    ];
  } else if (lower.includes('giảm giá') || lower.includes('khuyến mãi') || lower.includes('sale') || lower.includes('ưu đãi')) {
    topicPool = [
      'Ưu đãi hấp dẫn quá, để mình tham khảo thêm.',
      'Giá tốt quá, cảm ơn shop chia sẻ thông tin nhé.',
      'Đợt này nhiều lựa chọn ổn áp ghê.',
      'Quan tâm ạ, nhìn hợp lý quá.',
    ];
  } else if (lower.includes('cười') || lower.includes('=)))') || lower.includes('haha') || lower.includes('hài')) {
    topicPool = [
      'Đọc xong bật cười luôn 😂',
      'Duyên dáng thực sự luôn á.',
      'Quá hài hước luôn trời.',
      'Giải trí đầu ngày quá ổn áp.',
    ];
  } else if (lower.includes('đẹp') || lower.includes('xinh') || lower.includes('ảnh')) {
    topicPool = [
      'Góc chụp đẹp xuất sắc luôn nè ✨',
      'Khung hình nhìn cuốn hút thật sự.',
      'Màu ảnh dịu mắt và tự nhiên quá.',
      'Nhìn hình là thấy có không khí liền.',
    ];
  }

  const combinedPool = [...topicPool, ...GENERIC_FALLBACK_POOL];
  const nonSimilar = combinedPool.filter((c) => !isCommentTooSimilar(c, avoidList));
  const finalPool = nonSimilar.length > 0 ? nonSimilar : combinedPool;
  return finalPool[Math.floor(Math.random() * finalPool.length)];
}

export async function generateSocialComment(params: {
  postText: string;
  tone?: string;
  customPrompt?: string;
  postUrl?: string;
  profileId?: string;
  avoidComments?: string[];
}): Promise<SocialCommentResult> {
  const { postText, tone = 'natural', customPrompt, postUrl, profileId, avoidComments = [] } = params;

  if (!postText || postText.trim().length === 0) {
    const emptyFallbacks = [
      'Thả tim cho bài viết nhé ❤️',
      'Cập nhật hay quá ạ.',
      'Ủng hộ bài viết này nha.',
      'Nội dung rất đáng xem.',
    ];
    return {
      comment: emptyFallbacks[Math.floor(Math.random() * emptyFallbacks.length)],
      isAiGenerated: false,
    };
  }

  const postKey = normalizePostKey(postText, postUrl);
  const historyEntry = getOrCreatePostHistory(postKey);
  const cleanExternalAvoid = Array.isArray(avoidComments)
    ? avoidComments.filter((c): c is string => typeof c === 'string' && c.trim().length > 0).map((c) => c.trim())
    : [];

  const mergedAvoid = Array.from(new Set([...historyEntry.items, ...cleanExternalAvoid])).slice(-25);
  const attemptedAngles = [...historyEntry.lastAngles];
  const profileSeed = profileId ? Number.parseInt(hashText(profileId), 36) : Math.floor(Math.random() * 100);

  if (isNineRouterConfigured()) {
    try {
      const client = getNineRouterClient();
      if (client) {
        const candidateModels = Array.from(new Set([
          process.env.NINE_ROUTER_MODEL?.trim() || 'mainTop',
          'mainTop',
          'oc/deepseek-v4.1-flash-free',
          'ag/gemini-4-hydrogen-low',
          'oc/mimo-v2.6-flash-free',
          'oc/big-pickle',
        ].filter(Boolean)));

        const lang = detectPostLanguage(postText);
        const activeAngles = lang === 'en' ? COMMENT_ANGLES_EN : COMMENT_ANGLES;
        let bestCandidate: { comment: string; modelUsed: string; angleIdx: number } | null = null;
        const maxGenerationAttempts = Math.max(4, candidateModels.length);

        for (let attempt = 0; attempt < maxGenerationAttempts; attempt++) {
          const angleIdx = pickDistinctAngleIndex(attemptedAngles, profileSeed + attempt);
          attemptedAngles.push(angleIdx);
          const angleInstruction = activeAngles[angleIdx % activeAngles.length];

          const avoidSnippet = mergedAvoid.length > 0
            ? (lang === 'en'
              ? `\nEXISTING COMMENTS TO AVOID (DO NOT repeat ideas, opening words, or phrasing):\n${mergedAvoid
                  .slice(-15)
                  .map((c, idx) => `${idx + 1}. "${c.slice(0, 120)}"`)
                  .join('\n')}\n`
              : `\nDANH SÁCH BÌNH LUẬN ĐÃ CÓ (BẮT BUỘC NÉ TRÁNH - KHÔNG ĐƯỢC LẶP LẠI Ý, CỤM TỪ MỞ ĐẦU HOẶC CẤU TRÚC CÂU):\n${mergedAvoid
                  .slice(-15)
                  .map((c, idx) => `${idx + 1}. "${c.slice(0, 120)}"`)
                  .join('\n')}\n`)
            : '';

          const prompt = customPrompt
            ? `${customPrompt}\nLanguage requirement: ${lang === 'en' ? 'Write the comment strictly in natural English matching the English post.' : 'Viết bình luận bằng tiếng Việt tự nhiên đúng nội dung bài viết.'}\nAngle: ${angleInstruction}${avoidSnippet}\nPost content: "${postText.substring(0, 1000)}"`
            : lang === 'en'
              ? `You are an individual, natural Facebook user commenting on the English post below.
MANDATORY PERSONA / ANGLE THIS TIME: ${angleInstruction}

Strict rules:
- Reply STRICTLY IN ENGLISH (do NOT reply in Vietnamese). Match the natural tone of an English Facebook comment (${tone}).
- Write EXACTLY 1 concise, natural sentence (4-15 words) grounded directly in the post content.
- NEVER fabricate details not present in the post (do not invent pets, prices, games, or unrelated stories).
- Vary your opening words and phrasing completely from existing comments.
- No hashtags, no all-caps, no quotation marks, no explanations. Return ONLY the single comment sentence.
${avoidSnippet}
Post content: "${postText.substring(0, 1000)}"`
              : `Bạn đang đóng vai MỘT người dùng Facebook riêng biệt bình luận vào bài viết dưới đây.
GÓC NHÌN BẮT BUỘC LẦN NÀY: ${angleInstruction}

Quy tắc bắt buộc:
- Viết ĐÚNG 1 CÂU bình luận bằng TIẾNG VIỆT ngắn gọn (khoảng 4-15 chữ), tự nhiên như người Việt dùng Facebook thật và BÁM SÁT ĐÚNG NỘI DUNG bài viết.
- TUYỆT ĐỐI KHÔNG tự bịa chi tiết không có trong bài viết (không tự nhắc đến thú cưng/mèo, game, ảnh cũ, hay hỏi mua bán/xin giá nếu bài viết không bán hàng).
- Tùy ngữ cảnh bài viết mà dùng giọng điệu phù hợp (${tone}). Mỗi người có cách mở đầu câu và từ vựng riêng, tránh lặp mô-típ quen thuộc.
- Không dùng hashtag, không viết hoa toàn bộ, không mở ngoặc kép, không giải thích. Chỉ trả về duy nhất 1 câu bình luận.
${avoidSnippet}
Nội dung bài viết: "${postText.substring(0, 1000)}"`;

          const modelToTry = candidateModels[attempt % candidateModels.length];
          const temperature = attempt === 0 ? 0.95 : 1.05;

          try {
            const completion = await client.chat.completions.create({
              model: modelToTry,
              messages: [{ role: 'user', content: prompt }],
              temperature,
              max_tokens: 75,
              stream: false,
            });

            const rawReply = completion.choices[0]?.message?.content?.trim() || '';
            const firstLine = rawReply.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
            const cleaned = firstLine
              .replace(/^[\d]+[.)]\s*/, '')
              .replace(/^["'“”«»]+|["'“”«»]+$/g, '')
              .replace(/^\*\*|\*\*$/g, '')
              .trim();

            if (cleaned && cleaned.length > 1 && cleaned.length < 160 && !isInvalidModelSystemReply(cleaned)) {
              if (!isCommentTooSimilar(cleaned, mergedAvoid)) {
                recordPostComment(historyEntry, cleaned, angleIdx);
                return {
                  comment: cleaned,
                  isAiGenerated: true,
                  modelUsed: modelToTry,
                };
              }

              console.warn(`[9router] Rejected similar AI comment (attempt ${attempt + 1}): "${cleaned}"`);
              if (!bestCandidate) {
                bestCandidate = { comment: cleaned, modelUsed: modelToTry, angleIdx };
              }
              mergedAvoid.push(cleaned);
            }
          } catch (modelErr: any) {
            console.warn(`[9router] generateSocialComment failed with ${modelToTry}:`, modelErr?.message || modelErr);
          }
        }

        // If all AI retries produced slightly similar phrasings, pick a distinct fallback if avoid list isn't empty; otherwise keep AI
        if (bestCandidate && mergedAvoid.length === 0) {
          recordPostComment(historyEntry, bestCandidate.comment, bestCandidate.angleIdx);
          return {
            comment: bestCandidate.comment,
            isAiGenerated: true,
            modelUsed: bestCandidate.modelUsed,
          };
        }
      }
    } catch (e: any) {
      console.warn('[9router] generateSocialComment gateway error:', e?.message || e);
    }
  }

  const detectedLang = detectPostLanguage(postText);
  const fallbackComment = pickFallbackComment(postText, mergedAvoid, detectedLang);
  recordPostComment(historyEntry, fallbackComment);

  return {
    comment: fallbackComment,
    isAiGenerated: false,
  };
}


