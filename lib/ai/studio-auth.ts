import { auth } from '@/lib/auth';
import prisma from '@/lib/db';
import { securityEngineStore } from '@/lib/security/security-engine';

export class StudioError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function studioError(e: unknown) {
  const error = e instanceof StudioError ? e : new StudioError(500, 'Không thể xử lý yêu cầu AI.');
  return Response.json({ error: error.message }, { status: error.status });
}

export async function studioAccess() {
  const session = await auth();
  if (!session?.user?.id) throw new StudioError(401, 'Vui lòng đăng nhập.');
  // Resolve membership from the database, never from a client-selected workspace or role.
  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { id: true, name: true, role: true, workspaceId: true, workspace: { select: { isActive: true } } },
  });
  if (!user?.workspaceId || !user.workspace?.isActive ||
      !securityEngineStore.hasPermission(user.role, 'automation.manage')) {
    throw new StudioError(403, 'Tài khoản chưa có quyền dùng AI Studio.');
  }
  return {
    scope: { userId: user.id, workspaceId: user.workspaceId },
    name: user.name || 'Admin',
    admin: ['SUPER_ADMIN', 'ADMIN', 'OWNER'].includes(user.role),
  };
}
