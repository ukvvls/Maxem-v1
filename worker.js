const MODEL = 'gemini-2.5-flash';

function corsHeaders(origin, env) {
  const allowed = (env.ALLOWED_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!origin || !allowed.includes(origin)) return null;
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin'
  };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const headers = corsHeaders(origin, env);
    if (!headers) return new Response('Forbidden Origin', { status: 403 });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });

    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return new Response(JSON.stringify({ ok: true, model: MODEL }), {
        headers: { ...headers, 'Content-Type': 'application/json' }
      });
    }

    if (request.method === 'POST' && url.pathname === '/api/lesson') {
      if (!env.GEMINI_API_KEY) {
        return new Response(JSON.stringify({ error: 'GEMINI_API_KEY is not configured' }), {
          status: 503,
          headers: { ...headers, 'Content-Type': 'application/json' }
        });
      }

      const body = await request.json();
      const prompt = body.prompt || `حلل الدرس التالي وأرجع JSON فقط:
${body.text || ''}`;

      const apiRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: 'application/json' }
          })
        }
      );

      const data = await apiRes.json();
      const textOut = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      return new Response(JSON.stringify({ result: textOut }), {
        headers: { ...headers, 'Content-Type': 'application/json' }
      });
    }

    return new Response('Not Found', { status: 404, headers });
  }
};
