import { NextRequest, NextResponse } from 'next/server';
import { generateSocialComment } from '@/lib/ai/9router';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const {
      postText,
      tone = 'natural',
      customPrompt,
      postUrl,
      profileId,
      avoidComments,
    } = body;

    if (!postText || typeof postText !== 'string' || postText.trim().length === 0) {
      const emptyFallbacks = [
        'Thả tim cho bài viết nhé ❤️',
        'Cập nhật hay quá ạ.',
        'Ủng hộ bài viết này nha.',
        'Nội dung rất đáng xem.',
      ];
      return NextResponse.json({
        success: true,
        comment: emptyFallbacks[Math.floor(Math.random() * emptyFallbacks.length)],
        isAiGenerated: false,
      });
    }

    const result = await generateSocialComment({
      postText,
      tone,
      customPrompt,
      postUrl: typeof postUrl === 'string' ? postUrl : undefined,
      profileId: typeof profileId === 'string' ? profileId : undefined,
      avoidComments: Array.isArray(avoidComments) ? avoidComments : undefined,
    });

    return NextResponse.json({
      success: true,
      comment: result.comment,
      isAiGenerated: result.isAiGenerated,
      modelUsed: result.modelUsed,
    });
  } catch (error: any) {
    console.error('[API /api/ai/generate-comment] Error:', error);
    return NextResponse.json(
      {
        success: false,
        error: error?.message || 'Failed to generate comment',
        comment: 'Thông tin rất đáng quan tâm.',
      },
      { status: 500 }
    );
  }
}
