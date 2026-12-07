// SSE 帧解析：把上游的 text/event-stream 拆成一条条 `data:` 载荷。
//
// 为什么不直接按 `\n\n` 切：上游会在帧中间断包（一个 data 行跨两个 chunk），
// 也会插注释心跳（`:` 开头）。按字节流累加缓冲、只吐完整帧，才能既不丢帧
// 也不把心跳当成内容。

/** 逐帧读取 `data:` 载荷。注释行与其它字段被跳过。 */
export async function* parseSseFrames(response) {
  const body = response?.body;
  if (body === null || body === undefined || typeof body[Symbol.asyncIterator] !== 'function') {
    throw new Error('响应没有可读的流');
  }
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let boundary = buffer.indexOf('\n\n');
    while (boundary >= 0) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = extractData(frame);
      if (data !== undefined) yield data;
      boundary = buffer.indexOf('\n\n');
    }
  }
  // 收尾：上游可能不发最后那个空行
  buffer += decoder.decode();
  const tail = extractData(buffer);
  if (tail !== undefined) yield tail;
}

/** 从一帧里取 `data:` 内容；注释帧与无 data 帧返回 undefined。 */
export function extractData(frame) {
  const lines = frame.split('\n');
  const parts = [];
  for (const line of lines) {
    if (line.startsWith(':')) continue;          // 注释/心跳
    if (!line.startsWith('data:')) continue;     // event:/id:/retry: 等
    parts.push(line.slice(5).replace(/^ /, ''));
  }
  if (parts.length === 0) return undefined;
  const data = parts.join('\n');
  return data === '' ? undefined : data;
}
