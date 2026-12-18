// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET, POST, DELETE } from '@/app/api/ai/studio/chat/route';
import { chatContext } from '@/lib/ai/chat';
import { readChatStream } from '@/electron-app/frontend/src/lib/chat-stream';

const { auth, user, create, rows } = vi.hoisted(() => ({
  auth: vi.fn(), user: vi.fn(), create: vi.fn(), rows: [] as any[],
}));
vi.mock('@/lib/auth', () => ({ auth }));
vi.mock('@/lib/ai/9router', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/ai/9router')>(),
  CHAT_MODEL: 'dedicated-chat',
  getNineRouterClient: () => ({ chat: { completions: { create } } }),
}));
vi.mock('@/lib/db', () => {
  const matches = (where: any) => (r: any) => Object.keys(where).every(k => r[k] === where[k]);
  return { default: { user: { findUnique: user }, aiStudioState: {
    findMany: async ({ where }: any) => rows.filter(matches(where)),
    findFirst: async ({ where }: any) => structuredClone(rows.find(matches(where))),
    create: async ({ data }: any) => rows.push({ ...data, revision: 0 }),
    deleteMany: async ({ where }: any) => {
      const idx = rows.findIndex(matches(where));
      if (idx < 0) return { count: 0 };
      rows.splice(idx, 1);
      return { count: 1 };
    },
    updateMany: async ({ where, data }: any) => {
      const item = rows.find(matches(where));
      if (!item) return { count: 0 };
      item.data = data.data;
      item.revision++;
      return { count: 1 };
    },
  } } };
});

const url = 'http://localhost/api/ai/studio/chat';
const post = (data: object) => POST(new NextRequest(url, { method: 'POST', body: JSON.stringify(data) }));
const read = (id = '') => GET(new NextRequest(url + (id ? '?sessionId=' + id : '')));
const start = async () => (await (await post({ action: 'create_session', persona: 'AUTO_TECH' })).json()).session;
const identity = { id: 'alice', role: 'ADMIN', workspaceId: 'w', workspace: { isActive: true } };

describe('AI Studio per-user conversations', () => {
  beforeEach(() => {
    rows.length = 0;
    auth.mockResolvedValue({ user: { id: identity.id } });
    user.mockResolvedValue(identity);
    create.mockReset();
  });

  it('requires login for every operation and checks current permissions', async () => {
    auth.mockResolvedValue(null);
    expect((await read()).status).toBe(401);
    expect((await post({ action: 'create_session' })).status).toBe(401);
    expect((await DELETE(new NextRequest(url))).status).toBe(401);
    auth.mockResolvedValue({ user: { id: 'alice', role: 'ADMIN' } });
    user.mockResolvedValue({ ...identity, role: 'STAFF' });
    expect((await read()).status).toBe(403);
  });

  it('starts empty, creates, updates the persona and deletes a session', async () => {
    const first = await (await read()).json();
    expect(first.sessions).toEqual([]);
    expect(first.personas).toHaveLength(4);
    const { id, personaName } = await start();
    expect(personaName).toContain('Kỹ Thuật');
    const updated = await post({ action: 'update_session', sessionId: id, persona: 'SALES_CLOSER' });
    expect((await updated.json()).session.persona).toBe('SALES_CLOSER');
    expect((await DELETE(new NextRequest(url + '?sessionId=' + id))).status).toBe(200);
    expect((await read(id)).status).toBe(404);
  });

  it.each([{ id: 'bob' }, { workspaceId: 'other' }])('isolates history and personas across %o', async diff => {
    const { id } = await start();
    await post({ action: 'create_persona', name: 'private', systemPrompt: 'test prompt' });
    expect((await (await read()).json()).personas).toHaveLength(5);
    user.mockResolvedValue({ ...identity, ...diff });
    const list = await (await read()).json();
    expect(list.sessions).toHaveLength(0);
    expect(list.personas).toHaveLength(4);
    expect((await read(id)).status).toBe(404);
    expect((await post({ sessionId: id, message: 'Hi' })).status).toBe(404);
    expect((await DELETE(new NextRequest(url + '?sessionId=' + id))).status).toBe(404);
    expect(create).not.toHaveBeenCalled();
  });

  it('returns measured metadata and persists both messages only on success', async () => {
    const { id } = await start();
    create.mockResolvedValue({ choices: [{ message: { content: 'Chào bạn' }, finish_reason: 'stop' }],
      model: 'real-model', usage: { total_tokens: 42 } });
    const reply = await post({ sessionId: id, message: 'Hello' });
    expect((await reply.json()).reply).toMatchObject({ modelUsed: 'real-model', tokens: 42 });
    expect((await (await read(id)).json()).session.messages).toHaveLength(3);
    expect(create.mock.calls[0][0].model).toBe('dedicated-chat');
    expect(create.mock.calls[0][0].messages[0].content).toContain('Kỹ Thuật');
  });

  it('has no canned answers on timeouts, invalid replies, or broken streams', async () => {
    const { id } = await start();
    create.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({
      choices: [{ message: { content: 'quota exceeded' }, finish_reason: 'stop' }],
    }).mockResolvedValueOnce([{ choices: [{ delta: { content: 'partial' } }] }]);
    for (let i = 0; i < 2; i++) {
      const res = await post({ sessionId: id, message: 'Bạn ơi' });
      expect(res.status).toBe(503);
      expect(await res.json()).not.toHaveProperty('reply');
    }
    const stream = await post({ sessionId: id, message: 'Bạn ơi', stream: true });
    await expect(readChatStream(stream.body!, () => {})).rejects.toThrow();
    expect(rows[0].data.messages).toHaveLength(1);
  });

  it('streams Vietnamese text and persists one final turn', async () => {
    const { id } = await start();
    create.mockResolvedValue([
      { choices: [{ delta: { content: 'Chào ' } }] },
      { choices: [{ delta: { content: 'bạn!' }, finish_reason: 'stop' }], model: 'model-A' },
      { choices: [], usage: { total_tokens: 15 } },
    ]);
    const res = await post({ action: 'send_message', stream: true, sessionId: id, message: 'Chào' });
    let output = '';
    const session = await readChatStream(res.body!, d => output += d);
    expect(output).toBe('Chào bạn!');
    expect(session.messages.at(-1)).toMatchObject({ tokens: 15, content: output, modelUsed: 'model-A' });
    expect(rows[0].revision).toBe(1);
  });

  it('rejects racing writes and caps context at complete recent turns', async () => {
    const session = await start();
    create.mockImplementation(async () => {
      rows[0].revision++;
      return { choices: [{ message: { content: 'Answer' }, finish_reason: 'stop' }] };
    });
    expect((await post({ sessionId: session.id, message: 'Hi' })).status).toBe(409);
    expect(rows[0].data.messages).toHaveLength(1);
    session.messages = Array.from({ length: 60 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'x'.repeat(1600) }));
    const messages = chatContext(session, 'Latest');
    expect(messages.length).toBeLessThanOrEqual(22);
    expect(messages[1].role).toBe('user');
    expect(messages.map(m => m.content).join('').length).toBeLessThanOrEqual(24000);
    expect(messages.at(-1)?.content).toBe('Latest');
  });
});
