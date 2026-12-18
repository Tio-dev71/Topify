import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { generateSocialComment } from '@/lib/ai/9router';

const input = z.object({
  postText: z.string().trim().min(10).max(50000),
  postUrl: z.string().max(4096).optional(),
  tone: z.string().max(100).optional(),
  customPrompt: z.string().max(2000).optional(),
  avoidComments: z.array(z.string().max(500)).max(30).optional(),
});

export async function POST(req: NextRequest) {
  const body = input.safeParse(await req.json().catch(() => null));
  const skip = (reason: string, status: number) => NextResponse.json({
    success: false, skipped: true, isAiGenerated: false, reason,
  }, { status });
  if (!body.success) return skip('invalid_post', 400);
  try {
    const result = await generateSocialComment(body.data, req.signal);
    if (!result?.isAiGenerated || !result.comment) return skip('no_suitable_comment', 422);
    return NextResponse.json({ success: true, ...result });
  } catch {
    return skip('gateway_unavailable', 503);
  }
}
