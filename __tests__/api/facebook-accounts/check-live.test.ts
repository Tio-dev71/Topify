import { NextRequest } from 'next/server';
import { POST } from '@/app/api/facebook-accounts/check-live/route';
import { prisma } from '@/lib/db';
import { auth } from '@/lib/auth';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/db', () => ({ prisma: { facebookAccount: { findUnique: vi.fn(), update: vi.fn() } } }));
vi.mock('@/lib/auth', () => ({ auth: vi.fn() }));

describe('Read-only Facebook status', () => {
  const post = (id?: string) => POST(new NextRequest('http://localhost/api/facebook-accounts/check-live', {
    method: 'POST', body: JSON.stringify({ id }),
  }));
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('fetch', vi.fn());
    vi.mocked(auth).mockResolvedValue({ user: { workspaceId: 'w' } } as any);
  });
  afterEach(() => { vi.unstubAllGlobals(); });
  it('requires authentication and an id', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null);
    expect((await post('a')).status).toBe(401);
    expect((await post()).status).toBe(400);
  });
  it('hides profiles in other workspaces and missing accounts', async () => {
    vi.mocked(prisma.facebookAccount.findUnique).mockResolvedValueOnce({ workspaceId: 'another' } as any);
    expect((await post('a')).status).toBe(404);
    expect((await post('b')).status).toBe(404);
  });
  it.each(['LIVE', 'CHECKPOINT', 'DEAD', 'SESSION_EXPIRED'])('never changes %s or queries a public avatar', async status => {
    const account = { id: 'a', uid: '42', status, updatedAt: new Date().toISOString(), profileId: 'p' };
    vi.mocked(prisma.facebookAccount.findUnique).mockResolvedValue({ ...account, workspaceId: 'w', cookie: 'private' } as any);
    expect(await (await post('a')).json()).toEqual({ ...account, success: true, sessionVerified: false });
    expect(fetch).not.toHaveBeenCalled();
    expect(prisma.facebookAccount.update).not.toHaveBeenCalled();
  });
});
