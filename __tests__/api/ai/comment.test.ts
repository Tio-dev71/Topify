// @vitest-environment node
import { afterEach, describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/ai/generate-comment/route';
import { generateSuggestedReplies, usableComment } from '@/lib/ai/9router';
import { selectComment } from '@/electron-app/comment-client';

const postText = 'Mình muốn đi đánh bắt cá với người dân An Thới rồi nấu ăn trên đảo, nên bắt đầu từ đâu?';
const samples = ['Thông tin cực kỳ kịp thời và chính xác', 'Bài viết rất hay và ý nghĩa!'];
const good = 'Bạn thử hỏi chỗ lưu trú ở An Thới xem có thể giới thiệu chủ ghe nào cho đi cùng không nhé.';
const request = (body: object) => POST(new NextRequest('http://localhost/api/ai/generate-comment',
  { method: 'POST', body: JSON.stringify(body) }));
const ai = { useAiComment: true, comments: samples };
const complete = vi.hoisted(() => vi.fn());
vi.mock('openai', () => ({ default: class { chat = { completions: { create: complete } }; } }));

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); complete.mockReset(); });
function configured() {
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('NINE_ROUTER_API_KEY', 'local-dummy');
}
describe('Comments', () => {
  it.each([...samples, 'Cảm ơn bạn đã chia sẻ về An Thới!', 'SKIP', 'Trời đẹp quá đi chơi thôi',
    'Mình từng đi câu cá ở An Thới rồi', 'An Thới có tour câu cá 500k nha', 'Quota exceeded', 'An Thới\nHai câu khác nhau',
  ])('rejects %s', text => expect(usableComment(postText, text, [])).toBe(false));
  it('allows relevant humor but avoids it for grief', () => {
    expect(usableComment('Ổ bánh mì nở lệch một bên 😂', 'Bánh đang nghiêng về phía người đói đó 😄', [])).toBe(true);
    expect(usableComment('Cún nhà mình vừa qua đời', 'Cún cũng biết trêu bạn ha 😂', [])).toBe(false);
  });
  it('skips missing text, absent keys, timeouts and truncation', async () => {
    expect((await request({ postText: '' })).status).toBe(400);
    expect((await request({ postText })).ok).toBe(false);
    configured();
    complete.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({
      choices: [{ message: { content: good }, finish_reason: 'length' }],
    });
    for (const status of [503, 422]) {
      const response = await request({ postText });
      expect(response.status).toBe(status);
      expect(await response.json()).not.toHaveProperty('comment');
    }
  });
  it('deduplicates concurrent results and existing comments', async () => {
    configured();
    complete.mockResolvedValue({ choices: [{ message: { content: good }, finish_reason: 'stop' }] });
    expect((await request({ postText, avoidComments: [good] })).status).toBe(422);
    const results = await Promise.all([request({ postText }), request({ postText })]);
    expect(results.map(r => r.status).sort()).toEqual([200, 422]);
    expect(complete.mock.calls[0][0].messages[0].content).toContain('hỏi kinh nghiệm');
  });
  it('does not invent inbox replies when 9router is unavailable', async () => {
    configured();
    complete.mockRejectedValueOnce(new Error('timeout'));
    const result = await generateSuggestedReplies({ conversationHistory: [{ role: 'customer', content: 'Còn hàng không?' }] });
    expect(result.replies).toEqual([]);
    expect(result.isAiGenerated).toBe(false);
  });
  it('ignores legacy templates and personal keys in AI mode, preserves manual mode', async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(Response.json({ success: true, comment: samples[0], isAiGenerated: false }))
      .mockResolvedValueOnce(Response.json({ success: false }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ success: true, isAiGenerated: true, comment: good }));
    vi.stubGlobal('fetch', fetch);
    expect(await selectComment(ai, '')).toBeNull();
    for (let i = 0; i < 3; i++) expect(await selectComment({ ...ai, aiSettings: { GEMINI_API_KEY: 'dummy' } }, postText)).toBeNull();
    expect(await selectComment(ai, postText)).toBe(good);
    expect(await selectComment({ useAiComment: false, comments: ['Mẫu riêng'] }, postText)).toBe('Mẫu riêng');
    expect(fetch).toHaveBeenCalledTimes(4);
  });
});

it('skips a legacy scheduled post without typing, submitting, or logging a successful comment', async () => {
  const { taskFbBuffPost } = await import('@/electron-app/automation-actions.js');
  const fetch = vi.fn().mockResolvedValue(Response.json({ success: false }, { status: 503 }));
  vi.stubGlobal('fetch', fetch);
  const url = 'https://www.facebook.com/fixture/posts/test';
  const page = {
    locator: () => ({ count: async () => 0 }),
    goto: vi.fn(), isClosed: () => false, url: () => url, waitForTimeout: vi.fn(),
    waitForFunction: vi.fn().mockResolvedValue(true), keyboard: { press: vi.fn(), insertText: vi.fn(), type: vi.fn() },
    evaluate: vi.fn()
      .mockResolvedValueOnce({ unavailable: false })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce({ text: postText, comments: samples }),
  };
  const result = await taskFbBuffPost(page, { ...ai, targetUrl: url, buffActionType: 'COMMENT' }, 'test-only');
  expect(result).toMatchObject({ commentSkipped: true, success: false, commented: false });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(page.keyboard.press).not.toHaveBeenCalled();
  expect(page.keyboard.insertText).not.toHaveBeenCalled();
  expect(page.keyboard.type).not.toHaveBeenCalled();
});
