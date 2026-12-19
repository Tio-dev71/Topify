import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { auth } from '@/lib/auth';

// A public profile photo says nothing about the session in the desktop browser.
// This endpoint is read-only, including for older clients.
export async function POST(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { id } = await req.json();
    if (!id || typeof id !== 'string') return NextResponse.json({ error: 'ID is required' }, { status: 400 });
    const account = await prisma.facebookAccount.findUnique({
      where: { id },
      select: { id: true, uid: true, profileId: true, workspaceId: true, status: true, updatedAt: true },
    });
    if (!account || (session.user.role !== 'SUPER_ADMIN' && (!session.user.workspaceId || account.workspaceId !== session.user.workspaceId))) {
      return NextResponse.json({ error: 'Account not found' }, { status: 404 });
    }
    return NextResponse.json({
      success: true, id, uid: account.uid, profileId: account.profileId, status: account.status,
      updatedAt: account.updatedAt, sessionVerified: false,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Không đọc được trạng thái tài khoản.' }, { status: 500 });
  }
}
