// REST for production tools. Everything under /api requires the admin token (the runner uses it too).
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ARTIFACT_TYPES, HUMAN, TOOL_EXECUTION_STATUSES, TOOL_PARAM_TYPES } from '@agent-hub/shared';
import type { Store } from './store.ts';

const param = z.object({
  name: z.string(),
  type: z.enum(TOOL_PARAM_TYPES),
  description: z.string().max(2000).default(''),
  required: z.boolean().default(false),
  default: z.union([z.string(), z.number(), z.boolean()]).optional(),
  enum: z.array(z.string().max(200)).max(100).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  pattern: z.string().max(500).optional(),
});
const output = z.object({
  path: z.string().min(1).max(500),
  type: z.enum(ARTIFACT_TYPES),
  register: z.boolean().default(true),
  required: z.boolean().default(true),
  description: z.string().max(1000).optional(),
});
const arg = z.union([z.string().max(2000), z.object({ if: z.string(), args: z.array(z.string().max(2000)).max(50) })]);
const toolBody = z.object({
  id: z.string(),
  name: z.string().trim().min(1).max(200),
  description: z.string().max(5000).default(''),
  adapter: z.literal('process').default('process'),
  command: z.string().trim().min(1).max(1000),
  args: z.array(arg).max(200).default([]),
  params: z.array(param).max(50).default([]),
  outputs: z.array(output).max(50).default([]),
  cwd: z.string().max(500).default(''),
  timeoutSec: z.number().int().min(1).max(86_400).default(600),
  resources: z.object({ gpu: z.boolean().default(false), heavy: z.boolean().default(false) }).default({ gpu: false, heavy: false }),
  roles: z.array(z.enum(['architect', 'executor'])).min(1).default(['executor']),
  enabled: z.boolean().default(true),
  paid: z.boolean().default(false),
  // Owner-set (admin API): may run before the workflow starts; validated: never together with paid.
  diagnostic: z.boolean().default(false),
  progress: z.enum(['none', 'ffmpeg', 'lines']).default('none'),
  stdoutTo: z.string().nullable().default(null),
});
const toolPatch = toolBody.omit({ id: true, adapter: true }).partial();

export function registerToolRoutes(api: FastifyInstance, store: Store) {
  const tools = store.tools;
  // ---- registry (admin)
  api.get('/production-tools', async () => tools.listTools());
  api.get('/production-tools/:id', async (req) => tools.getTool((req.params as any).id));
  api.post('/production-tools', async (req) => tools.createTool(toolBody.parse(req.body) as any));
  api.put('/production-tools/:id', async (req) => {
    // Partial update without zod defaults leaking into omitted fields.
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const parsed = toolPatch.parse(raw) as Record<string, unknown>;
    const patch = Object.fromEntries(Object.entries(parsed).filter(([k]) => k in raw));
    return tools.updateTool((req.params as any).id, patch as any);
  });
  api.delete('/production-tools/:id', async (req) => {
    tools.deleteTool((req.params as any).id);
    return { ok: true };
  });
  api.post('/production-tools/check', async () => {
    store.notify({ type: 'tools.check' });
    return { ok: true };
  });
  api.put('/settings/tools', async (req) => {
    const b = z.object({ maxParallel: z.number().int().min(1).max(32), maxHeavy: z.number().int().min(1).max(32), maxGpu: z.number().int().min(1).max(32) }).partial().parse(req.body);
    return store.updateToolLimits(b);
  });

  // ---- executions (user)
  api.get('/tool-executions', async (req) => {
    const q = z
      .object({ projectId: z.string().optional(), status: z.string().optional(), limit: z.coerce.number().int().min(1).max(1000).optional() })
      .parse(req.query ?? {});
    const status = q.status?.split(',').filter((s) => (TOOL_EXECUTION_STATUSES as readonly string[]).includes(s)) as any;
    return tools.listExecutions({ projectId: q.projectId, status, limit: q.limit });
  });
  api.get('/tool-executions/:id', async (req) => {
    const id = (req.params as any).id;
    return { ...tools.getExecution(id), log: tools.getLog(id) };
  });
  api.post('/tool-executions/:id/cancel', async (req) => tools.cancel((req.params as any).id, HUMAN));
  /** Run a FAILED / INTERRUPTED / CANCELLED execution again (e.g. after an interrupted render). */
  api.post('/tool-executions/:id/retry', async (req) => tools.retry((req.params as any).id));
  api.post('/projects/:id/tool-executions', async (req) => {
    const b = z
      .object({ toolId: z.string(), params: z.record(z.string(), z.unknown()).default({}), taskId: z.string().nullish(), registerOutputs: z.boolean().optional(), rerun: z.boolean().optional() })
      .parse(req.body);
    return tools.run((req.params as any).id, HUMAN, b);
  });

  // ---- runner
  api.get('/runner/tool-executions/active', async () => tools.activeForRunner());
  api.get('/runner/tool-executions/:id', async (req) => tools.getExecution((req.params as any).id));
  api.post('/runner/tool-executions/:id/start', async (req) => tools.claim((req.params as any).id));
  api.post('/runner/tool-executions/:id/log', async (req) => {
    const b = z.object({ chunk: z.string().max(1_000_000), progress: z.number().min(0).max(1).nullish() }).parse(req.body);
    tools.appendLog((req.params as any).id, b.chunk, b.progress);
    return { ok: true };
  });
  api.post('/runner/tool-executions/:id/finish', async (req) => {
    const b = z
      .object({
        status: z.enum(['COMPLETED', 'FAILED', 'CANCELLED', 'INTERRUPTED']),
        exitCode: z.number().int().nullish(),
        error: z.string().max(10_000).default(''),
        result: z.string().max(200_000).default(''),
        outputs: z.array(z.object({ path: z.string().max(1000), size: z.number().int().min(0) })).max(5000).default([]),
      })
      .parse(req.body);
    const id = (req.params as any).id;
    // Reply right away; artifact registration (which calls back into the runner) runs afterwards.
    void tools.finish(id, b).catch(() => {});
    return { ok: true };
  });
  api.post('/runner/tools/status', async (req) => {
    const b = z.array(z.object({ id: z.string(), status: z.enum(['available', 'unavailable']), detail: z.string().max(2000).default('') })).max(500).parse(req.body);
    tools.setAvailability(b);
    return { ok: true };
  });
}
