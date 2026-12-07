const meaningful = c => (['text', 'reasoning'].includes(c.type) && Boolean(c.text)) || (c.type === 'tool-calls' && c.calls?.some(t => t.id || t.function?.arguments || t.function?.name));

/** Request diagnostics never retain payloads, response text, credentials or account IDs. */
export function createTelemetry({ limit = 64, now = () => Date.now(), mono = () => performance.now() } = {}) {
  let requests = 0, completed = 0, failed = 0, cancelled = 0, active = 0, inputTokens = 0, outputTokens = 0, usageReported = 0;
  const recent = [];
  return {
    snapshot: () => ({ requests, completed, failed, cancelled, active, inputTokens, outputTokens, usageReported, recent: structuredClone(recent) }),
    async *track({ lane, signal }, run) {
      const at = mono(); requests++; active++;
      const row = { at: now(), model: lane?.model ?? lane?.id ?? 'unknown', status: 'interrupted', durationMs: 0, firstContentMs: null, usage: null };
      let finished = false;
      try {
        for await (const c of run()) {
          if (row.firstContentMs === null && meaningful(c)) row.firstContentMs = Math.max(0, Math.round(mono() - at));
          if (c.type === 'usage') row.usage = { input: Number(c.usage?.prompt_tokens ?? c.usage?.inputTokens ?? 0) || 0, output: Number(c.usage?.completion_tokens ?? c.usage?.outputTokens ?? 0) || 0 };
          if (c.type === 'finish') { row.status = 'completed'; finished = true; }
          if (c.type === 'error') { row.status = c.code === 'CANCELLED' ? 'cancelled' : 'failed'; row.code = c.code; finished = true; }
          yield c;
        }
      } catch (e) { row.status = signal?.aborted ? 'cancelled' : 'failed'; row.code = e.code ?? 'RUNTIME_FAILED'; finished = true; throw e; }
      finally {
        active--; row.durationMs = Math.max(0, Math.round(mono() - at));
        if (signal?.aborted && row.status !== 'completed') row.status = 'cancelled';
        if (!finished && row.status !== 'cancelled') row.code = 'INCOMPLETE';
        if (row.status === 'completed') completed++; else if (row.status === 'cancelled') cancelled++; else failed++;
        if (row.usage) { usageReported++; inputTokens += row.usage.input; outputTokens += row.usage.output; }
        recent.unshift(row); if (recent.length > limit) recent.length = limit;
      }
    },
  };
}
