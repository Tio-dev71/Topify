import { NextRequest, NextResponse } from 'next/server';
import { topifyAiStore } from '@/lib/ai/topify-ai-engine';

import { studioAccess, studioError } from '@/lib/ai/studio-auth';

export async function GET() {
  try {
    await studioAccess();
    const settings = topifyAiStore.getAdminSettings();
    return NextResponse.json({ settings });
  } catch (e) { return studioError(e); }
}

export async function POST(req: NextRequest) {
  try {
    const { admin } = await studioAccess();
    if (!admin) return NextResponse.json({ error: 'Cần quyền quản trị.' }, { status: 403 });
    const { settings } = await req.json();

    if (!settings || typeof settings !== 'object') {
      return NextResponse.json({ error: 'Settings object is required' }, { status: 400 });
    }

    const updated = topifyAiStore.updateAdminSettings(settings);
    return NextResponse.json({ success: true, settings: updated });
  } catch (e) { return studioError(e); }
}
