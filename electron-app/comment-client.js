// In AI mode the only publishable text is a successful, validated gateway result.
async function generateAIComment(postContent, aiSettings = {}, options = {}) {
  const postText = typeof postContent === 'string' ? postContent.trim() : '';
  if (postText.length < 10) return null;
  const apiUrl = (aiSettings.API_URL || process.env.API_URL || 'https://topify.vn/api').replace(/\/+$/, '');
  try {
    const res = await fetch(apiUrl + '/ai/generate-comment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        postText, postUrl: options.postUrl, tone: options.tone,
        avoidComments: options.avoidComments?.slice(-20),
      }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data?.success !== true || data.isAiGenerated !== true || data.skipped || typeof data.comment !== 'string') return null;
    const text = data.comment.trim();
    if (!text || text.length > 260 || /[\r\n]|^skip\b|kịp thời và chính xác|bài viết rất hay và ý nghĩa/i.test(text)) return null;
    return text;
  } catch {
    return null;
  }
}

async function selectComment(config, postText, avoidComments = []) {
  if (config.useAiComment) {
    return generateAIComment(postText, config.aiSettings, { postUrl: config.targetUrl, avoidComments });
  }
  const samples = Array.isArray(config.comments)
    ? config.comments.filter(c => typeof c === 'string' && c.trim())
    : [];
  return samples[Math.floor(Math.random() * samples.length)] || null;
}

module.exports = { generateAIComment, selectComment };
