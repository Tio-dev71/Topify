export async function readChatStream(stream: ReadableStream<Uint8Array>, onDelta: (s: string) => void) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.error) throw new Error(event.error);
        if (event.delta) onDelta(event.delta);
        if (event.done && event.session) return event.session;
      }
      if (done) throw new Error('Phản hồi bị gián đoạn.');
    }
  } finally {
    reader.releaseLock();
  }
}
