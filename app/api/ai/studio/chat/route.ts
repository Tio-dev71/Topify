import { NextRequest } from 'next/server';
import { z } from 'zod';
import prisma from '@/lib/db';
import { topifyAiStore, type AiChatSession, type AiPersonaItem } from '@/lib/ai/topify-ai-engine';
import { completeTurn, unavailable } from '@/lib/ai/chat';
import { studioAccess, studioError, StudioError } from '@/lib/ai/studio-auth';

type Scope = Awaited<ReturnType<typeof studioAccess>>['scope'];
const invalid = () => new StudioError(400, 'Dữ liệu không hợp lệ.');
const missing = () => new StudioError(404, 'Không tìm thấy phiên hoặc vai trò.');
const input = z.object({
  action: z.string().optional(), sessionId: z.string().uuid().optional(),
  title: z.string().trim().min(1).max(200).optional(), persona: z.string().max(100).optional(),
  message: z.string().trim().min(1).max(8000).optional(), systemPrompt: z.string().trim().max(8000).optional(),
  name: z.string().trim().min(1).max(100).optional(), emoji: z.string().max(32).optional(),
  description: z.string().max(1000).optional(), welcomeMessage: z.string().max(1000).optional(),
  personaId: z.string().uuid().optional(), id: z.string().uuid().optional(), stream: z.boolean().optional(),
});

async function personas(scope: Scope) {
  const rows = await prisma.aiStudioState.findMany({ where: { ...scope, kind: 'persona' } });
  return [...topifyAiStore.defaultPersonas, ...rows.map(r => r.data as unknown as AiPersonaItem)];
}

async function record(scope: Scope, kind: string, id?: string) {
  if (!id) throw invalid();
  const row = await prisma.aiStudioState.findFirst({ where: { ...scope, kind, id } });
  if (!row) throw missing();
  return row;
}

async function save(row: Awaited<ReturnType<typeof record>>, value: AiChatSession | AiPersonaItem) {
  const { id, userId, workspaceId, revision } = row;
  const updated = await prisma.aiStudioState.updateMany({
    where: { id, userId, workspaceId, revision },
    data: { data: JSON.parse(JSON.stringify(value)), revision: { increment: 1 } },
  });
  if (!updated.count) throw new StudioError(409, 'Phiên vừa thay đổi. Hãy tải lại rồi thử tiếp.');
}

export async function GET(req: NextRequest) {
  try {
    const { scope } = await studioAccess();
    const id = req.nextUrl.searchParams.get('sessionId');
    if (id) return Response.json({ session: (await record(scope, 'session', id)).data });
    const rows = await prisma.aiStudioState.findMany({
      where: { ...scope, kind: 'session' }, orderBy: { updatedAt: 'desc' }, select: { data: true },
    });
    return Response.json({ sessions: rows.map(r => r.data), personas: await personas(scope) });
  } catch (e) { return studioError(e); }
}

export async function POST(req: NextRequest) {
  try {
    const access = await studioAccess();
    const { scope } = access;
    const parsed = input.safeParse(await req.json().catch(() => null));
    if (!parsed.success) throw invalid();
    const body = parsed.data;
    const { action = 'send_message', sessionId, message, title, systemPrompt } = body;
    if (action === 'get_personas') return Response.json({ personas: await personas(scope) });
    if (['create_persona', 'update_persona', 'edit_persona', 'delete_persona'].includes(action)) {
      if (!access.admin) throw new StudioError(403, 'Cần quyền quản trị.');
      const row = action === 'create_persona' ? null : await record(scope, 'persona', body.personaId || body.id);
      if (action === 'delete_persona' && row) {
        await prisma.aiStudioState.deleteMany({ where: { ...scope, id: row.id, kind: 'persona' } });
        return Response.json({ success: true, personas: await personas(scope) });
      }
      const prev = row?.data as unknown as AiPersonaItem | undefined;
      const name = body.name ?? prev?.name;
      const prompt = systemPrompt ?? prev?.systemPrompt;
      if (!name || !prompt) throw invalid();
      const persona = {
        id: prev?.id ?? crypto.randomUUID(), name, systemPrompt: prompt, isCustom: true,
        emoji: body.emoji || prev?.emoji || '🤖', description: body.description ?? prev?.description ?? '',
        welcomeMessage: body.welcomeMessage ?? prev?.welcomeMessage ?? '',
        createdBy: access.name, createdAt: prev?.createdAt || new Date().toISOString(),
      };
      if (row) await save(row, persona);
      else await prisma.aiStudioState.create({ data: { ...scope, kind: 'persona', id: persona.id, data: persona } });
      return Response.json({ persona, personas: await personas(scope) });
    }
    if (action === 'create_session' || action === 'update_session') {
      const row = action === 'create_session' ? null : await record(scope, 'session', sessionId);
      const prev = row?.data as unknown as AiChatSession | undefined;
      const p = (await personas(scope)).find(item => item.id === (body.persona || prev?.persona || 'MARKETING_STRATEGIST'));
      if (!p) throw missing();
      const date = new Date().toISOString();
      const session = {
        id: prev?.id || crypto.randomUUID(), title: title || prev?.title || ('Phiên ' + p.name),
        persona: p.id, personaName: p.name,
        systemPrompt: systemPrompt || (!body.persona && prev?.systemPrompt) || p.systemPrompt,
        createdAt: prev?.createdAt || date, updatedAt: date,
        messages: prev?.messages.some(m => m.role === 'user') ? prev.messages : [{
          id: crypto.randomUUID(), role: 'assistant' as const, createdAt: date,
          content: p.welcomeMessage || ('Xin chào, mình là ' + p.name + '. Bạn cần hỗ trợ gì?'),
        }],
      };
      if (row) await save(row, session);
      else await prisma.aiStudioState.create({ data: {
        ...scope, kind: 'session', id: session.id, data: JSON.parse(JSON.stringify(session)),
      } });
      return Response.json({ session });
    }
    if (action !== 'send_message' || !message) throw invalid();
    const row = await record(scope, 'session', sessionId);
    const controller = new AbortController();
    const signal = AbortSignal.any([req.signal, controller.signal]);
    async function generate(onDelta?: (text: string) => void) {
      const result = await completeTurn(row.data as unknown as AiChatSession, message!, signal, onDelta);
      signal.throwIfAborted();
      await save(row, result.session);
      return result;
    }
    if (!body.stream) return Response.json(await generate());
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({
      async start(out) {
        function emit(event: object) {
          if (!signal.aborted) out.enqueue(encoder.encode(JSON.stringify(event) + '\n'));
        }
        try {
          const result = await generate(delta => emit({ delta }));
          emit({ done: true, ...result });
        } catch (e) {
          emit({ error: e instanceof StudioError ? e.message : unavailable });
        } finally {
          if (!controller.signal.aborted) out.close();
        }
      },
      cancel() { controller.abort(); },
    }), { headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' } });
  } catch (e) { return studioError(e); }
}

export async function DELETE(req: NextRequest) {
  try {
    const { scope } = await studioAccess();
    const id = req.nextUrl.searchParams.get('sessionId');
    if (!id) throw invalid();
    const result = await prisma.aiStudioState.deleteMany({ where: { ...scope, id, kind: 'session' } });
    if (!result.count) throw missing();
    return Response.json({ success: true });
  } catch (e) { return studioError(e); }
}
