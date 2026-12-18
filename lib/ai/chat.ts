import { DEFAULT_MODEL, getNineRouterClient, isInvalidModelSystemReply } from './9router';
import type { AiChatMessage, AiChatSession } from './topify-ai-engine';
import { StudioError } from './studio-auth';

export const unavailable = 'AI chưa phản hồi được. Vui lòng thử lại sau.';

export function chatContext(session: AiChatSession, question: string) {
  const instructions = [
    'Bạn là ' + session.personaName + ' trên Topify AI. Phiên làm việc: ' + session.title,
    session.systemPrompt,
    'Trả lời bằng tiếng Việt tự nhiên, cụ thể, đúng trọng tâm. Nếu thiếu dữ kiện, hãy hỏi lại. Không bịa thông tin.',
  ].join('\n');
  const history: AiChatMessage[] = [];
  let budget = 24000 - question.length - instructions.length;
  // Persisted conversations contain complete turns. Never start the window mid-turn.
  for (let i = session.messages.length - 2; i >= 0 && history.length < 20; i -= 2) {
    const u = session.messages[i], a = session.messages[i + 1];
    if (u.role !== 'user' || a.role !== 'assistant') break;
    budget -= u.content.length + a.content.length;
    if (budget < 0) break;
    history.unshift(u, a);
  }
  return [
    { role: 'system' as const, content: instructions },
    ...history.map(({ role, content }) => ({ role, content })),
    { role: 'user' as const, content: question },
  ];
}

export async function completeTurn(session: AiChatSession, question: string, signal: AbortSignal,
  onDelta?: (text: string) => void) {
  const started = Date.now();
  const client = getNineRouterClient(45000);
  if (!client) throw new StudioError(503, unavailable);
  const options = { signal: AbortSignal.any([signal, AbortSignal.timeout(50000)]) };
  const params = { model: DEFAULT_MODEL, messages: chatContext(session, question), temperature: 0.7 };
  let content = '', model = DEFAULT_MODEL, tokens: number | undefined, finished = false;
  try {
    if (onDelta) {
      const stream = await client.chat.completions.create({
        ...params, stream: true, stream_options: { include_usage: true },
      }, options);
      for await (const chunk of stream) {
        const first = chunk.choices?.[0];
        if (chunk.model) model = chunk.model;
        if (chunk.usage) tokens = chunk.usage.total_tokens;
        if (first?.finish_reason === 'stop') finished = true;
        const delta = first?.delta?.content;
        if (delta) {
          content += delta;
          if (content.length > 60000) throw new Error('Response too long');
          onDelta(delta);
        }
      }
    } else {
      const result = await client.chat.completions.create({ ...params, stream: false }, options);
      content = result.choices?.[0]?.message?.content || '';
      finished = result.choices?.[0]?.finish_reason === 'stop';
      model = result.model || model;
      tokens = result.usage?.total_tokens;
    }
    if (!finished || options.signal.aborted || isInvalidModelSystemReply(content) || content.length > 60000) {
      throw new Error('Invalid reply');
    }
  } catch {
    throw new StudioError(503, unavailable);
  }
  const now = new Date().toISOString();
  const reply: AiChatMessage = {
    id: crypto.randomUUID(), role: 'assistant', content: content.trim(), createdAt: now,
    modelUsed: model, latencyMs: Date.now() - started, ...(tokens != null ? { tokens } : {}),
  };
  const user: AiChatMessage = {
    id: crypto.randomUUID(), role: 'user', content: question, createdAt: new Date(started).toISOString(),
  };
  return { reply, session: { ...session, updatedAt: now, messages: [...session.messages, user, reply] } };
}
