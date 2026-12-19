import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import prisma from '@/lib/db';
import { v4 as uuidv4 } from 'uuid';
import { recordAuditLog } from '@/lib/audit-log';

export async function GET(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const workspaceId = session.user.role === 'SUPER_ADMIN' ? searchParams.get('workspaceId') : session.user.workspaceId;
    if (!workspaceId && session.user.role !== 'SUPER_ADMIN') return NextResponse.json({ error: 'Workspace required' }, { status: 403 });

    const accounts = await prisma.facebookAccount.findMany({
      where: workspaceId ? { workspaceId } : {},
      orderBy: { createdAt: 'desc' }
    });

    return NextResponse.json({ accounts });
  } catch (error) {
    console.error('[FB_ACCOUNTS_GET]', error);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json();
    const { name, uid, password, twoFactorCode, cookie, proxy, workspaceId } = body;

    if (!name) {
      return NextResponse.json({ error: 'Name is required' }, { status: 400 });
    }

    if (!session.user.workspaceId && session.user.role !== 'SUPER_ADMIN') return NextResponse.json({ error: 'Workspace required' }, { status: 403 });
    const account = await prisma.facebookAccount.create({
      data: {
        name,
        uid: uid || null,
        password: password || null,
        twoFactorCode: twoFactorCode || null,
        cookie: cookie || null,
        proxy: proxy || null,
        profileId: `profile_${uuidv4()}`,
        status: 'SESSION_EXPIRED',
        workspaceId: (session.user.role === 'SUPER_ADMIN' && workspaceId) || session.user.workspaceId || null,
      }
    });

    await recordAuditLog({
      action: 'PROFILE.CREATE',
      entityType: 'FacebookAccount',
      entityId: account.id,
      userId: session.user.id,
      workspaceId: account.workspaceId,
      req,
      metadata: { 
        message: `Thêm tài khoản Facebook: ${name}`,
        uid: uid || null,
        profileId: account.profileId
      },
    });

    return NextResponse.json(account);
  } catch (error) {
    console.error('[FB_ACCOUNTS_POST]', error);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json();
    const { id, name, uid, password, twoFactorCode, cookie, proxy, status } = body;

    if (!id) {
      return NextResponse.json({ error: 'Account ID is required' }, { status: 400 });
    }

    const updateData: Record<string, unknown> = {};
    if (name !== undefined) updateData.name = name.trim();
    if (uid !== undefined) updateData.uid = uid.trim() || null;
    if (password !== undefined) updateData.password = password || null;
    if (twoFactorCode !== undefined) updateData.twoFactorCode = twoFactorCode || null;
    if (cookie !== undefined) updateData.cookie = cookie || null;
    if (proxy !== undefined) updateData.proxy = proxy || null;
    if (status !== undefined) {
      if (status !== 'CHECKPOINT' && status !== 'DEAD') {
        return NextResponse.json({ error: 'Hãy xác minh phiên đăng nhập trên Desktop.' }, { status: 409 });
      }
      updateData.status = status;
    }
    if (session.user.role !== 'SUPER_ADMIN' && !session.user.workspaceId) {
      return NextResponse.json({ error: 'Workspace required' }, { status: 403 });
    }

    const account = await prisma.facebookAccount.update({
      where: { id, ...(session.user.role === 'SUPER_ADMIN' ? {} : { workspaceId: session.user.workspaceId }) },
      data: updateData
    });

    await recordAuditLog({
      action: 'PROFILE.UPDATE',
      entityType: 'FacebookAccount',
      entityId: id,
      userId: session.user.id,
      workspaceId: account.workspaceId || (session.user as any).workspaceId,
      req,
      metadata: { 
        message: `Cập nhật tài khoản Facebook: ${account.name}`,
        status: account.status
      },
    });

    return NextResponse.json(account);
  } catch (error) {
    console.error('[FB_ACCOUNTS_PATCH]', error);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const id = searchParams.get('id');

    if (!id) {
      return NextResponse.json({ error: 'Account ID is required' }, { status: 400 });
    }

    const existing = await prisma.facebookAccount.findUnique({
      where: { id },
      select: { name: true, workspaceId: true },
    });

    if (!existing || (session.user.role !== 'SUPER_ADMIN' && (!session.user.workspaceId || existing.workspaceId !== session.user.workspaceId))) {
      return NextResponse.json({ error: 'Account not found' }, { status: 404 });
    }
    await prisma.facebookAccount.delete({
      where: { id, workspaceId: existing.workspaceId }
    });

    await recordAuditLog({
      action: 'PROFILE.DELETE',
      entityType: 'FacebookAccount',
      entityId: id,
      userId: session.user.id,
      workspaceId: existing?.workspaceId || (session.user as any).workspaceId,
      req,
      metadata: { 
        message: `Xóa tài khoản Facebook: ${existing?.name || id}` 
      },
    });

    return NextResponse.json({ message: 'Account deleted' });
  } catch (error) {
    console.error('[FB_ACCOUNTS_DELETE]', error);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
