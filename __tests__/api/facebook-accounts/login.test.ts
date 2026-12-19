import { NextRequest } from 'next/server';
import { POST, PATCH } from '@/app/api/facebook-accounts/login/route';
import { prisma } from '@/lib/db';
import { auth } from '@/lib/auth';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({ prisma: { facebookAccount: { findUnique: vi.fn(), updateMany: vi.fn() } } }));
vi.mock('@/lib/auth', () => ({ auth: vi.fn() }));

describe('Facebook login state', () => {
  const account = { uid: '42', workspaceId: 'w', status: 'CHECKPOINT', updatedAt: new Date() };
  const verifiedAtVersion = account.updatedAt.toISOString();
  const cookie = 'c_user=42; xs=test';
  const url = 'http://localhost/api/facebook-accounts/login';
  const patch = (changes: object) => PATCH(new NextRequest(url, {
    method: 'PATCH', body: JSON.stringify({ id: 'a', ...changes }),
  }));
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(auth).mockResolvedValue({ user: { workspaceId: 'w' } } as any);
    vi.mocked(prisma.facebookAccount.findUnique).mockResolvedValue(account as any);
    vi.mocked(prisma.facebookAccount.updateMany).mockResolvedValue({ count: 1 });
  });
  it('disables server-side login and rejects malformed requests', async () => {
    expect((await POST(new NextRequest(url, { method: 'POST' }))).status).toBe(400);
    expect((await patch({})).status).toBe(400);
    expect((await patch({ status: 'INVALID' })).status).toBe(400);
  });
  it('requires an authenticated member of the workspace', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null).mockResolvedValueOnce({ user: { workspaceId: 'other' } } as any);
    expect((await patch({ status: 'CHECKPOINT' })).status).toBe(401);
    expect((await patch({ status: 'CHECKPOINT' })).status).toBe(404);
    expect(prisma.facebookAccount.updateMany).not.toHaveBeenCalled();
  });
  it.each([{}, { cookie }, { verifiedAtVersion }, { cookie, verifiedAtVersion: 'old' },
    { verifiedAtVersion, cookie: 'c_user=43;' }, { verifiedAtVersion, cookie: 'c_user=42; c_user=1' },
  ])('blocks stale, unverified, or mismatched releases %#', async input => {
    expect((await patch({ ...input, status: 'LIVE' })).status).toBe(409);
    expect(prisma.facebookAccount.updateMany).not.toHaveBeenCalled();
  });
  it('conditionally releases only the checked version', async () => {
    expect((await patch({ status: 'LIVE', cookie, verifiedAtVersion })).status).toBe(200);
    expect(prisma.facebookAccount.updateMany).toHaveBeenCalledWith({
      where: { id: 'a', workspaceId: 'w', updatedAt: account.updatedAt, status: 'CHECKPOINT' },
      data: { status: 'LIVE', cookie },
    });
    vi.mocked(prisma.facebookAccount.updateMany).mockResolvedValue({ count: 0 });
    expect((await patch({ status: 'LIVE', cookie, verifiedAtVersion })).status).toBe(409);
  });
  it('never downgrades an existing hold on logout, or a disabled account on challenge', async () => {
    for (const [status, prerequisite] of [['SESSION_EXPIRED', 'LIVE'], ['CHECKPOINT', { not: 'DEAD' }]]) {
      await patch({ status, cookie });
      expect(prisma.facebookAccount.updateMany).toHaveBeenLastCalledWith({
        where: { id: 'a', workspaceId: 'w', status: prerequisite }, data: { status },
      });
    }
  });
});
