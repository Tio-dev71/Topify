import { DEFAULT_MODEL, getNineRouterClient } from '@/lib/ai/9router';
import { studioAccess, studioError } from '@/lib/ai/studio-auth';

export async function GET() {
  try {
    await studioAccess();
    const start = Date.now();
    const client = getNineRouterClient(10000);
    const list = client ? await client.models.list().catch(() => null) : null;
    const online = list?.data?.some(item => item.id === DEFAULT_MODEL) ?? false;
    const gateway = {
      activeModel: DEFAULT_MODEL, isConfigured: !!client, status: online ? 'ONLINE' : 'OFFLINE',
      latencyMs: list ? Date.now() - start : null,
    };
    return Response.json({ success: online, gateway, latencyMs: gateway.latencyMs,
      models: online ? [{ id: DEFAULT_MODEL, name: DEFAULT_MODEL, isDefault: true }] : [] });
  } catch (e) { return studioError(e); }
}

export async function POST(req: Request) {
  const body = await req.json().catch(() => null);
  if (body?.action !== 'ping_gateway') {
    return Response.json({ error: 'Model được quản lý tại máy chủ.' }, { status: 400 });
  }
  return GET();
}
