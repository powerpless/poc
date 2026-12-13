// Token usage of one agent turn, taken from the CLI's own JSON event stream (no extra calls, no estimates).
// Anything the CLI does not report stays null ("not available"), never 0.
import type { Provider, RunUsage } from '@agent-hub/shared';

export interface UsageCollector {
  feed(line: string): void;
  result(): RunUsage | null;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const add = (a: number | null, b: number | null) => (b == null ? a : (a ?? 0) + b);

export function usageCollector(provider: Provider): UsageCollector {
  const u: RunUsage = { provider, inputTokens: null, outputTokens: null, cacheCreationTokens: null, cacheReadTokens: null, requests: null, durationMs: null, costUsd: null, model: null };
  const requests = new Set<string>();
  let seen = false;
  return {
    feed(line) {
      if (!line.startsWith('{')) return;
      let e: any;
      try {
        e = JSON.parse(line);
      } catch {
        return;
      }
      if (provider === 'claude') {
        // Each API response appears as "assistant" events sharing one message id.
        if (e.type === 'assistant' && e.message?.id) {
          requests.add(String(e.message.id));
          if (e.message.model && e.message.model !== '<synthetic>') u.model = String(e.message.model);
        }
        if (e.type === 'result') {
          seen = true;
          // modelUsage: cumulative per model for the whole turn (incl. sub-agents); usage: the same totals in older CLIs.
          const models = e.modelUsage && typeof e.modelUsage === 'object' ? Object.values(e.modelUsage as Record<string, any>) : [];
          if (models.length) {
            let input: number | null = null;
            let output: number | null = null;
            let cw: number | null = null;
            let cr: number | null = null;
            let cost: number | null = null;
            for (const m of models) {
              input = add(input, num(m.inputTokens));
              output = add(output, num(m.outputTokens));
              cw = add(cw, num(m.cacheCreationInputTokens));
              cr = add(cr, num(m.cacheReadInputTokens));
              cost = add(cost, num(m.costUSD));
            }
            Object.assign(u, { inputTokens: input, outputTokens: output, cacheCreationTokens: cw, cacheReadTokens: cr, costUsd: cost });
          } else if (e.usage) {
            Object.assign(u, {
              inputTokens: num(e.usage.input_tokens),
              outputTokens: num(e.usage.output_tokens),
              cacheCreationTokens: num(e.usage.cache_creation_input_tokens),
              cacheReadTokens: num(e.usage.cache_read_input_tokens),
            });
          }
          if (u.costUsd == null) u.costUsd = num(e.total_cost_usd);
          u.durationMs = num(e.duration_ms);
        }
      } else if (e.type === 'turn.completed' && e.usage) {
        // Codex: input_tokens includes the cached part; stored here as uncached input + cache read.
        seen = true;
        const input = num(e.usage.input_tokens);
        const cached = num(e.usage.cached_input_tokens);
        u.inputTokens = add(u.inputTokens, input == null ? null : input - (cached ?? 0));
        u.cacheReadTokens = add(u.cacheReadTokens, cached);
        u.outputTokens = add(u.outputTokens, num(e.usage.output_tokens));
      }
    },
    result() {
      if (!seen && !requests.size) return null;
      return { ...u, requests: provider === 'claude' && requests.size ? requests.size : null };
    },
  };
}
