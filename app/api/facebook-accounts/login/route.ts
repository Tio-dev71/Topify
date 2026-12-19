import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { auth } from '@/lib/auth';

export async function POST(req: NextRequest) {
  // Web (VPS) no longer handles Playwright automation.
  // This route is deprecated for POST requests.
  return NextResponse.json({ 
    error: 'Tính năng tự động hoá đã được chuyển sang Desktop App để đảm bảo an toàn cho tài khoản của bạn. Vui lòng tải Desktop App để tiếp tục.' 
  }, { status: 400 });
}

export async function PATCH(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { id, status, cookie, verifiedAtVersion } = await req.json();
    if (typeof id !== 'string' || !id || !['LIVE', 'CHECKPOINT', 'SESSION_EXPIRED', 'DEAD'].includes(status)) {
      return NextResponse.json({ error: 'Thiếu tài khoản hoặc trạng thái không hợp lệ.' }, { status: 400 });
    }
    const account = await prisma.facebookAccount.findUnique({
      where: { id },
      select: { workspaceId: true, status: true, uid: true, updatedAt: true },
    });
    if (!account || (session.user.role !== 'SUPER_ADMIN' && (!session.user.workspaceId || account.workspaceId !== session.user.workspaceId))) {
      return NextResponse.json({ error: 'Account not found' }, { status: 404 });
    }
    const conflict = () => NextResponse.json({
      error: 'Tài khoản đang tạm dừng hoặc vừa thay đổi. Hãy kiểm tra lại phiên trong Topify Desktop.',
    }, { status: 409 });

    // Background cookie sync (including legacy clients) cannot release a hold.
    if (status === 'LIVE') {
      if ((account.status !== 'LIVE' || verifiedAtVersion !== undefined) && verifiedAtVersion !== account.updatedAt.toISOString()) return conflict();
      if (typeof cookie !== 'string' || !cookie) return conflict();
      const users = cookie.split(';').map((part: string) => part.trim()).filter((part: string) => part.startsWith('c_user='));
      if (!account.uid || !/^\d+$/.test(account.uid) || users.length !== 1 || users[0] !== 'c_user=' + account.uid) return conflict();
    }

    // A stale success or a login redirect must never override a newer checkpoint.
    const updated = await prisma.facebookAccount.updateMany({
      where: {
        id, workspaceId: account.workspaceId,
        ...(status === 'LIVE' ? { updatedAt: account.updatedAt, status: account.status }
          : status === 'SESSION_EXPIRED' ? { status: 'LIVE' as const }
          : status === 'CHECKPOINT' ? { status: { not: 'DEAD' as const } } : {}),
      },
      data: { status, ...(status === 'LIVE' ? { cookie } : {}) },
    });
    if (!updated.count) return conflict();
    return NextResponse.json({ success: true, status });
  } catch {
    return NextResponse.json({ error: 'Không cập nhật được trạng thái tài khoản.' }, { status: 500 });
  }
}
