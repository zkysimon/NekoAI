const MAX_EVENT_CHARS = 4 * 1024 * 1024;

// Decode events across UTF-8 and line boundaries, including CRLF split across chunks.
async function* eventData(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let skipLeadingLF = false;
  let data = [];
  let dataLength = 0;
  let done = false;

  try {
    while (!done) {
      const next = await reader.read();
      done = next.done;
      let chunk = decoder.decode(next.value, { stream: !done });
      if (!chunk) continue;
      if (skipLeadingLF && chunk.startsWith('\n')) chunk = chunk.slice(1);
      skipLeadingLF = chunk.endsWith('\r');

      const lines = (pending + chunk).split(/\r\n|\r|\n/);
      pending = lines.pop();
      for (const line of lines) {
        if (!line && data.length) {
          const payload = data.join('\n');
          data = [];
          dataLength = 0;
          yield payload;
        } else if (line === 'data' || line.startsWith('data:')) {
          const value = line.slice(5).replace(/^ /, '');
          dataLength += value.length + 1;
          if (dataLength > MAX_EVENT_CHARS) throw new Error('上游事件过大，已停止读取');
          data.push(value);
        }
      }
      if (pending.length + dataLength > MAX_EVENT_CHARS) throw new Error('上游事件过大，已停止读取');
    }
  } finally {
    if (!done) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function readChatStream(body, { onText, onReasoning } = {}) {
  if (!body) throw new Error('上游未返回可读取的回复');
  let content = '';
  let finishReason = '';
  let completed = false;
  const toolCalls = new Map();
  const toolIndexes = new Map();
  let nextToolIndex = 0;
  let lastToolIndex = 0;

  for await (const data of eventData(body)) {
    if (data.trim() === '[DONE]') {
      completed = true;
      break;
    }

    let event;
    try {
      event = JSON.parse(data);
    } catch {
      continue;
    }
    if (event?.error) {
      const message = event.error?.message ?? event.error;
      throw new Error(typeof message === 'string' ? message : '上游回复中断');
    }

    const choice = event?.choices?.[0];
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    const delta = choice?.delta;
    if (!delta) continue;

    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (typeof reasoning === 'string' && reasoning) onReasoning?.(reasoning);

    const fragment = Array.isArray(delta.content)
      ? delta.content.map((item) => item?.text || '').join('')
      : delta.content;
    if (typeof fragment === 'string' && fragment) {
      content += fragment;
      onText?.(content);
    }

    if (Array.isArray(delta.tool_calls)) {
      delta.tool_calls.forEach((call, position) => {
        if (!call || typeof call !== 'object') return;
        let index;
        if (Number.isInteger(call.index) && call.index >= 0) {
          index = call.index;
        } else if (call.id) {
          const positional = toolCalls.get(position);
          index = toolIndexes.get(call.id) ?? (positional && !positional.id ? position : nextToolIndex);
        } else {
          index = delta.tool_calls.length === 1 ? lastToolIndex : position;
        }
        const entry = toolCalls.get(index) || { id: '', name: '', arguments: '' };
        if (call.id) {
          entry.id = call.id;
          toolIndexes.set(call.id, index);
        }
        if (call.function?.name) entry.name = call.function.name;
        if (typeof call.function?.arguments === 'string') entry.arguments += call.function.arguments;
        toolCalls.set(index, entry);
        nextToolIndex = Math.max(nextToolIndex, index + 1);
        lastToolIndex = index;
      });
    }
  }

  return {
    content,
    toolCalls: [...toolCalls].sort(([a], [b]) => a - b).map(([, call]) => call),
    finishReason,
    completed,
  };
}
