const DEFAULT_MAX_TOKENS = 8192;
const MIB = 1024 * 1024;
const MAX_CHAT_BODY_BYTES = 32 * MIB;
const MAX_CONVERT_BODY_BYTES = 16 * MIB;
const MAX_CONVERT_FILE_BYTES = 15 * MIB;
const MAX_CONVERT_FILES = 5;
const MAX_MCP_BODY_BYTES = 256 * 1024;
const MAX_UPSTREAM_JSON_BYTES = 2 * MIB;
const MAX_UPSTREAM_ERROR_BYTES = 32 * 1024;

const routes = new Map([
  ['/api/config', { method: 'GET', handler: handleConfig, public: true }],
  ['/api/models', { method: 'GET', handler: handleModels }],
  ['/api/chat', { method: 'POST', handler: handleChat }],
  ['/api/convert', { method: 'POST', handler: handleConvert }],
  ['/api/mcp/tools', { method: 'GET', handler: handleMcpTools }],
  ['/api/mcp/call', { method: 'POST', handler: handleMcpCall }],
]);

class BodyTooLargeError extends Error {}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const headers = corsHeaders(request, env);

    if (request.headers.has('origin') && !headers['Access-Control-Allow-Origin']) {
      return json({ error: 'Origin not allowed' }, 403, headers);
    }
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...headers, 'Access-Control-Max-Age': '600' } });
    }

    const route = routes.get(pathname);
    if (!route) return json({ error: 'Not found' }, 404, headers);
    if (request.method !== route.method) {
      return json({ error: 'Method not allowed' }, 405, { ...headers, Allow: route.method });
    }
    try {
      if (!route.public) {
        if (!env.ACCESS_KEY) return json({ error: 'Server ACCESS_KEY is not configured' }, 500, headers);
        if (!await verifyAccessKey(request, env.ACCESS_KEY)) {
          return json({ error: 'Unauthorized' }, 401, { ...headers, 'WWW-Authenticate': 'Bearer' });
        }
      }
      return await route.handler(request, env, headers);
    } catch (error) {
      if (error instanceof BodyTooLargeError) return json({ error: '请求体过大，请减少附件或开一个新会话。' }, 413, headers);
      console.error(JSON.stringify({ event: 'api_request_failed', path: pathname, error: error?.name }));
      return json({ error: 'Internal server error' }, 500, headers);
    }
  },
};

function handleConfig(_request, env, headers) {
  return json(
    {
      maxTokens: getMaxTokens(env),
      documentConversion: {
        enabled: Boolean(env.AI && typeof env.AI.toMarkdown === 'function'),
      },
      mcp: {
        enabled: parseMcpServers(env).length > 0,
      },
    },
    200,
    headers,
  );
}

async function handleConvert(request, env, headers) {
  if (!env.AI || typeof env.AI.toMarkdown !== 'function') {
    return json({ error: 'Server AI binding is not configured' }, 500, headers);
  }

  let form;
  try {
    const contentType = request.headers.get('content-type') || '';
    if (!/^multipart\/form-data(?:\s*;|$)/i.test(contentType)) {
      return json({ error: 'Expected multipart/form-data' }, 400, headers);
    }
    form = await new Response(limitBody(request, MAX_CONVERT_BODY_BYTES), {
      headers: { 'Content-Type': contentType },
    }).formData();
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw error;
    return json({ error: 'Expected multipart/form-data' }, 400, headers);
  }

  const files = form.getAll('files').filter((entry) => entry instanceof File && entry.size > 0);
  if (!files.length) {
    return json({ error: 'files is required' }, 400, headers);
  }

  if (files.length > MAX_CONVERT_FILES || files.some((file) => file.size > MAX_CONVERT_FILE_BYTES)) {
    return json({ error: '每次最多转换 5 个文件，单个文件不得超过 15 MiB。' }, 413, headers);
  }
  const docs = files.map((file) => ({ name: file.name || 'file', blob: file }));

  let converted;
  try {
    converted = await env.AI.toMarkdown(docs);
  } catch {
    return json({ error: '云端文档转换失败，请重试或更换文件格式。' }, 502, headers);
  }

  const list = Array.isArray(converted) ? converted : [converted];
  const results = list.map((item) => ({
    name: item?.name || '',
    format: item?.format || 'error',
    mimetype: item?.mimetype || '',
    tokens: Number.isFinite(item?.tokens) ? item.tokens : null,
    data: typeof item?.data === 'string' ? item.data : '',
    error: typeof item?.error === 'string' ? item.error : '',
  }));

  return json({ results }, 200, headers);
}

async function handleModels(request, env, headers) {
  if (!env.OPENAI_BASE_URL) {
    return json({ error: 'Server OPENAI_BASE_URL is not configured' }, 500, headers);
  }

  const modelsUrl = buildUpstreamUrl(env.OPENAI_BASE_URL, '/v1/models');

  let upstream;
  try {
    upstream = await fetch(modelsUrl, {
      method: 'GET',
      headers: upstreamHeaders(env),
      redirect: 'manual',
      signal: outboundSignal(request.signal, 15000),
    });
  } catch {
    return json({ error: '无法连接上游 /v1/models' }, 502, headers);
  }

  if (!upstream.ok) {
    return await upstreamError(upstream, '/v1/models', headers);
  }

  let data;
  try {
    data = await readJson(upstream, MAX_UPSTREAM_JSON_BYTES);
  } catch {
    return json({ error: 'Invalid or oversized upstream /v1/models response' }, 502, headers);
  }

  if (!Array.isArray(data?.data)) {
    return json({ error: 'Upstream /v1/models response is missing the "data" array' }, 502, headers);
  }

  const models = data.data
    .filter((item) => item && typeof item.id === 'string' && item.id.trim())
    .map((item) => ({ id: item.id, label: item.id }))
    .sort((a, b) => compareModelId(a.id, b.id));

  return json({ models }, 200, headers);
}

async function handleChat(request, env, headers) {
  if (!env.OPENAI_BASE_URL) {
    return json({ error: 'Server OPENAI_BASE_URL is not configured' }, 500, headers);
  }

  let payload;
  try {
    payload = await readJson(request, MAX_CHAT_BODY_BYTES);
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw error;
    return json({ error: 'Invalid JSON body' }, 400, headers);
  }

  if (!Array.isArray(payload?.messages) || !payload.messages.length) {
    return json({ error: 'messages is required' }, 400, headers);
  }

  if (typeof payload.model !== 'string' || !payload.model.trim()) {
    return json({ error: 'model is required' }, 400, headers);
  }

  const maxTokens = getMaxTokens(env);
  const limitField = payload.max_completion_tokens == null ? 'max_tokens' : 'max_completion_tokens';
  const requestedLimit = payload[limitField] ?? maxTokens;
  delete payload.max_tokens;
  delete payload.max_completion_tokens;
  payload[limitField] = clampNumber(requestedLimit, 1, maxTokens, maxTokens);
  // Each request returns one reply; don't allow the client to multiply the output budget.
  delete payload.n;
  payload.stream = true;

  let upstream;
  try {
    upstream = await fetch(buildUpstreamUrl(env.OPENAI_BASE_URL, '/v1/chat/completions'), {
      method: 'POST',
      headers: upstreamHeaders(env, true),
      body: JSON.stringify(payload),
      redirect: 'manual',
      signal: request.signal,
    });
  } catch {
    return json({ error: '无法连接上游 /v1/chat/completions' }, 502, headers);
  }

  if (!upstream.ok) {
    return await upstreamError(upstream, '/v1/chat/completions', headers);
  }

  const contentType = upstream.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (!upstream.body || (contentType !== 'text/event-stream' && contentType !== 'application/json' && !contentType?.endsWith('+json'))) {
    await upstream.body?.cancel().catch(() => {});
    return json({ error: 'Unexpected upstream chat response' }, 502, headers);
  }
  if (contentType !== 'text/event-stream') {
    try {
      return json(await readJson(upstream, MAX_UPSTREAM_JSON_BYTES), 200, headers);
    } catch {
      return json({ error: 'Invalid or oversized upstream chat response' }, 502, headers);
    }
  }

  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      ...headers,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

// Keep the default above xsearch-mcp's 90-second total budget.
const DEFAULT_MCP_TIMEOUT_MS = 100_000;
const DEFAULT_MCP_DISCOVERY_TIMEOUT_MS = 5_000;

// Values are milliseconds; invalid values fall back to the defaults.
function parseMcpTimeout(value, fallback, max) {
  const raw = String(value ?? '').trim();
  if (!/^\d+$/.test(raw)) return fallback;
  const ms = Number(raw);
  return Number.isSafeInteger(ms) && ms >= 1000 && ms <= max ? ms : fallback;
}

// 支持 JSON 数组、逗号/换行分隔，以及旧的单地址 MCP_SERVER_URL。
function parseMcpServers(env) {
  const entries = [];
  const rawValue = env.MCP_SERVERS;

  if (Array.isArray(rawValue)) {
    entries.push(...rawValue);
  } else {
    const raw = String(rawValue || '').trim();
    if (raw) {
      if (raw.startsWith('[')) {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) entries.push(...parsed);
        } catch {
          entries.push(...raw.split(/[\n,]+/));
        }
      } else {
        entries.push(...raw.split(/[\n,]+/));
      }
    }
  }

  const legacy = String(env.MCP_SERVER_URL || '').trim();
  if (legacy) entries.push(legacy);

  const seen = new Set();
  const usedIds = new Set();
  const servers = [];

  for (const entry of entries) {
    const url = String(entry || '').trim();
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);

    let base = 'mcp';
    try {
      base = new URL(url).hostname.replace(/^www\./i, '').split('.')[0] || 'mcp';
    } catch {
      // 保持默认 id
    }
    base = base.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '') || 'mcp';

    let id = base;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${base}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(id);
    servers.push({ id, url });
  }

  return servers;
}

// 以最小 MCP 客户端身份转发 JSON-RPC。两个服务都是无状态（不返回 session id），
// 所以每次调用直接发请求；同时兼容 application/json 与 text/event-stream 两种响应。
async function mcpRpc(url, method, params, signal, timeout) {
  if (!/^https?:\/\//i.test(url)) throw new Error('MCP 地址必须是 http(s) URL');

  let upstream;
  try {
    upstream = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: crypto.randomUUID(),
        method,
        params,
      }),
      redirect: 'manual',
      signal: outboundSignal(signal, timeout),
    });
  } catch {
    throw new Error('无法连接 MCP 服务或请求超时');
  }

  if (!upstream.ok) {
    await upstream.body?.cancel().catch(() => {});
    throw new Error(`MCP 服务返回 HTTP ${upstream.status}`);
  }
  const contentType = upstream.headers.get('content-type') || '';
  let text;
  try {
    text = await new Response(limitBody(upstream, MAX_UPSTREAM_JSON_BYTES)).text();
  } catch (error) {
    throw new Error(error instanceof BodyTooLargeError ? 'MCP 响应过大' : '读取 MCP 响应失败或超时');
  }
  let data;

  if (contentType.includes('text/event-stream')) {
    const payload = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean)
      .pop();
    try {
      data = payload ? JSON.parse(payload) : null;
    } catch {
      data = null;
    }
  } else {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (!data || typeof data !== 'object') {
    throw new Error('MCP 响应无法解析');
  }
  if (data.error) {
    throw new Error(`MCP 服务返回协议错误${Number.isInteger(data.error.code) ? ` (${data.error.code})` : ''}`);
  }

  return data.result;
}

async function handleMcpTools(request, env, headers) {
  const servers = parseMcpServers(env);
  if (!servers.length) {
    return json({ enabled: false, tools: [] }, 200, headers);
  }

  const settled = await Promise.allSettled(
    servers.map((server) => mcpRpc(server.url, 'tools/list', {}, request.signal, parseMcpTimeout(env.MCP_DISCOVERY_TIMEOUT_MS, DEFAULT_MCP_DISCOVERY_TIMEOUT_MS, 30_000))),
  );

  const tools = [];
  const errors = [];

  settled.forEach((entry, index) => {
    const server = servers[index];
    if (entry.status === 'fulfilled') {
      const list = Array.isArray(entry.value?.tools) ? entry.value.tools : [];
      list
        .filter((tool) => tool && typeof tool.name === 'string' && tool.name.trim())
        .forEach((tool) => {
          tools.push({
            server: server.id,
            name: tool.name.trim(),
            description: typeof tool.description === 'string' ? tool.description : '',
            inputSchema:
              tool.inputSchema && typeof tool.inputSchema === 'object'
                ? tool.inputSchema
                : { type: 'object', properties: {} },
          });
        });
    } else {
      errors.push({
        server: server.id,
        error: entry.reason?.message || String(entry.reason || 'tools/list 失败'),
      });
    }
  });

  return json(
    {
      enabled: true,
      tools,
      ...(errors.length ? { errors } : {}),
    },
    200,
    headers,
  );
}

async function handleMcpCall(request, env, headers) {
  const servers = parseMcpServers(env);
  if (!servers.length) {
    return json({ error: 'Server MCP_SERVERS is not configured' }, 500, headers);
  }

  let body;
  try {
    body = await readJson(request, MAX_MCP_BODY_BYTES);
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw error;
    return json({ error: 'Invalid JSON body' }, 400, headers);
  }

  const serverId = String(body?.server || '').trim();
  const server = serverId
    ? servers.find((item) => item.id === serverId)
    : servers.length === 1
      ? servers[0]
      : null;

  if (!server) {
    return json({ error: `未知的 MCP 服务：${serverId || '(未指定)'}` }, 400, headers);
  }

  const name = String(body?.name || '').trim();
  if (!name) {
    return json({ error: 'name is required' }, 400, headers);
  }
  const args = body?.arguments ?? {};
  if (typeof args !== 'object' || Array.isArray(args)) {
    return json({ error: 'arguments must be an object' }, 400, headers);
  }

  try {
    const result = await mcpRpc(server.url, 'tools/call', { name, arguments: args }, request.signal, parseMcpTimeout(env.MCP_TIMEOUT_MS, DEFAULT_MCP_TIMEOUT_MS, 300_000));
    const content = Array.isArray(result?.content) ? result.content : [];
    const text = content
      .map((item) => {
        if (item?.type === 'text') return String(item.text || '');
        try {
          return JSON.stringify(item);
        } catch {
          return '';
        }
      })
      .filter(Boolean)
      .join('\n');

    return json(
      {
        server: server.id,
        name,
        isError: Boolean(result?.isError),
        text: truncateText(text, 20000),
      },
      200,
      headers,
    );
  } catch (error) {
    return json({ error: error?.message || 'MCP tools/call 失败' }, 502, headers);
  }
}

async function verifyAccessKey(request, expected) {
  const auth = request.headers.get('authorization') || '';
  const match = /^Bearer[ \t]+([^\s]+)$/i.exec(auth);
  if (!match) return false;
  const encoder = new TextEncoder();
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(match[1])),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}

function getMaxTokens(env) {
  return clampNumber(env.MAX_TOKENS || DEFAULT_MAX_TOKENS, 1, 128000, DEFAULT_MAX_TOKENS);
}

function compareModelId(a, b) {
  return String(a).localeCompare(String(b), 'en', { numeric: true, sensitivity: 'base' });
}

function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(Math.floor(num), min), max);
}

function truncateText(text, max) {
  const value = String(text || '').trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

// OPENAI_BASE_URL 常见写法有两种：https://host 和 https://host/v1。
// 后者直接拼 /v1/models 会变成 /v1/v1/models（404 或 HTML 错误页），这里统一处理。
function buildUpstreamUrl(base, path) {
  const normalized = String(base || '').trim().replace(/\/+$/, '');
  if (/\/v1$/i.test(normalized) && path.toLowerCase().startsWith('/v1/')) {
    return `${normalized}${path.slice(3)}`;
  }
  return `${normalized}${path}`;
}

function upstreamHeaders(env, withJsonBody = false) {
  const headers = {
    Authorization: `Bearer ${env.OPENAI_API_KEY}`,
    Accept: withJsonBody ? 'text/event-stream, application/json' : 'application/json',
    'User-Agent': 'nekoai/0.1',
  };
  if (withJsonBody) headers['Content-Type'] = 'application/json';
  return headers;
}

function corsHeaders(request, env) {
  const origin = request.headers.get('origin');
  const allowedOrigin = String(env.ALLOWED_ORIGIN || '').trim() || '*';
  const headers = {
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    Vary: 'Origin',
  };
  if (allowedOrigin === '*') headers['Access-Control-Allow-Origin'] = '*';
  else if (origin === allowedOrigin) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    },
  });
}

function outboundSignal(signal, timeout) {
  const deadline = AbortSignal.timeout(timeout);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

// Also measure streamed/chunked bodies: Content-Length alone isn't sufficient.
function limitBody(source, maxBytes) {
  if (!source.body) return null;
  const declaredLength = Number(source.headers.get('content-length'));
  if (declaredLength > maxBytes) {
    void source.body.cancel().catch(() => {});
    throw new BodyTooLargeError();
  }

  let bytes = 0;
  return source.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) controller.error(new BodyTooLargeError());
      else controller.enqueue(chunk);
    },
  }));
}

function readJson(source, maxBytes) {
  return new Response(limitBody(source, maxBytes)).json();
}

async function upstreamError(upstream, endpoint, headers) {
  const status = upstream.status;
  const contentType = upstream.headers.get('content-type') || '';
  let message = `Upstream ${endpoint} failed with HTTP ${status}`;
  if (/application\/(?:json|[^;]+\+json)\b/i.test(contentType)) {
    try {
      const data = await readJson(upstream, MAX_UPSTREAM_ERROR_BYTES);
      const detail = data?.error?.message ?? data?.error ?? data?.message;
      if (typeof detail === 'string' && detail.trim()) message = detail.trim().slice(0, 500);
    } catch {
      // Keep the actual upstream status even if its error body can't be parsed.
    }
  } else {
    await upstream.body?.cancel().catch(() => {});
  }
  const retryAfter = upstream.headers.get('retry-after');
  return json({ error: message, upstreamStatus: status }, status >= 400 ? status : 502,
    retryAfter ? { ...headers, 'Retry-After': retryAfter } : headers);
}
