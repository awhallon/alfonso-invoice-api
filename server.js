const http = require('http');
const https = require('https');

const PORT = process.env.PORT || 3000;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;

// Models to try, in order. If one has been retired, the next is used automatically.
// Override in Render with CLAUDE_MODELS (comma-separated).
const MODELS = (process.env.CLAUDE_MODELS || 'claude-sonnet-5-5,claude-sonnet-5-6')
  .split(',').map(s => s.trim()).filter(Boolean);

// Longer than this and the app has already given up (it waits 45 seconds).
const TIMEOUT_MS = 44000;

function askAnthropic(payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const apiReq = https.request({
      hostname: 'api.anthropic.com',
      path: '/v1/messages',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      }
    }, (apiRes) => {
      const chunks = [];
      apiRes.on('data', c => chunks.push(c));
      apiRes.on('error', reject);
      apiRes.on('end', () => resolve({ status: apiRes.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    const timer = setTimeout(() => apiReq.destroy(new Error('Request timeout')), timeoutMs);
    apiReq.on('close', () => clearTimeout(timer));
    apiReq.on('error', reject);
    apiReq.end(JSON.stringify(payload));
  });
}

async function chat(payload) {
  const deadline = Date.now() + TIMEOUT_MS;
  // Leave room for models that think before they answer.
  payload.max_tokens = Math.max(payload.max_tokens || 0, 4096);
  let result;
  for (const model of MODELS) {
    payload.model = model;
    payload.thinking = { type: 'between_tools' }; // answer directly, no up-front thinking
    result = await askAnthropic(payload, deadline - Date.now());
    if (result.status === 400 && /thinking/i.test(result.text)) {
      delete payload.thinking; // this model does not accept that setting
      result = await askAnthropic(payload, deadline - Date.now());
    }
    if (result.status !== 200) {
      console.log('Anthropic error', model, result.status, result.text.slice(0, 500));
    }
    if (result.status !== 404) break; // 404 = model retired: try the next one
  }
  if (result.status === 200) {
    // The app reads only the first block, so send it nothing but text blocks.
    const data = JSON.parse(result.text);
    data.content = (data.content || []).filter(b => b.type === 'text');
    if (!data.content.length) {
      console.log('No text in reply', data.model, data.stop_reason);
      return { status: 502, text: JSON.stringify({ error: { message: 'Empty reply from AI' } }) };
    }
    result.text = JSON.stringify(data);
  }
  return result;
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(200);
    res.end();
    return;
  }

  if (req.method === 'POST' && req.url === '/api/chat') {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', async () => {
      const send = (status, text) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(text);
      };
      let payload;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!payload || typeof payload !== 'object') throw new Error('not an object');
      } catch (e) {
        send(400, JSON.stringify({ error: { message: 'Invalid request' } }));
        return;
      }
      try {
        const result = await chat(payload);
        send(result.status, result.text);
      } catch (e) {
        console.log('Request failed:', e.message);
        send(e.message === 'Request timeout' ? 504 : 500, JSON.stringify({ error: { message: e.message } }));
      }
    });
  } else {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Alfonso Invoice API running');
  }
});

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  console.log('Models:', MODELS.join(', '));
});

// Keep-alive ping every 14 minutes to prevent Render free tier spindown
setInterval(() => {
  http.get(`http://localhost:${PORT}/`, (r) => r.resume()).on('error', () => {});
}, 14 * 60 * 1000);
