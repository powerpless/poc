// REST API: workflow templates and per-project workflow control (inside the authenticated /api scope).
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Store } from './store.ts';

const stageDef = z.object({
  key: z.string().trim().max(60).default(''),
  name: z.string().trim().min(1).max(200),
  description: z.string().max(5000).default(''),
  role: z.enum(['architect', 'executor']).default('executor'),
  instructions: z.string().max(20_000).default(''),
  inputStages: z.array(z.string().max(60)).max(50).default([]),
  outputs: z.array(z.string().max(500)).max(50).default([]),
  acceptanceCriteria: z.string().max(10_000).default(''),
  requiresReview: z.boolean().default(true),
  requiresApproval: z.boolean().default(false),
});
const templateBody = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(5000).default(''),
  stages: z.array(stageDef).min(1).max(100),
  autoRecoverStale: z.boolean().optional(),
});

export function registerWorkflowRoutes(api: FastifyInstance, store: Store) {
  const wf = store.workflow;

  api.get('/workflow-templates', async () => wf.listTemplates());
  api.get('/workflow-templates/:id', async (req) => wf.getTemplate((req.params as any).id));
  api.post('/workflow-templates', async (req) => wf.createTemplate(templateBody.parse(req.body) as any));
  api.put('/workflow-templates/:id', async (req) => wf.updateTemplate((req.params as any).id, templateBody.partial().parse(req.body) as any));
  api.delete('/workflow-templates/:id', async (req) => {
    wf.deleteTemplate((req.params as any).id);
    return { ok: true };
  });
  api.post('/workflow-templates/:id/duplicate', async (req) => {
    const t = wf.getTemplate((req.params as any).id);
    return wf.createTemplate({ name: `${t.name} (копия)`, description: t.description, stages: t.stages, autoRecoverStale: t.autoRecoverStale });
  });

  // ---- project workflow
  api.post('/projects/:id/workflow', async (req) => {
    const { templateId } = z.object({ templateId: z.string() }).parse(req.body);
    return wf.createRun((req.params as any).id, templateId);
  });
  // Owner only (admin API; agent tokens work only for /mcp, which has no such tool).
  api.post('/projects/:id/workflow/upgrade', async (req) => wf.upgrade((req.params as any).id));
  api.post('/projects/:id/workflow/auto-recover', async (req) => {
    const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
    return wf.setAutoRecover((req.params as any).id, enabled);
  });
  api.post('/projects/:id/workflow/:action', async (req) => {
    const p = req.params as any;
    const action = z.enum(['start', 'pause', 'resume', 'cancel']).parse(p.action);
    return action === 'start' ? wf.start(p.id) : action === 'pause' ? wf.pause(p.id) : action === 'resume' ? wf.resume(p.id) : wf.cancel(p.id);
  });

  // Owner only (admin API): return the running workflow to an earlier completed stage.
  api.get('/projects/:id/workflow/return-preview', async (req) => {
    const { stageId } = z.object({ stageId: z.string() }).parse(req.query);
    return wf.returnPreview((req.params as any).id, stageId);
  });
  api.post('/projects/:id/workflow/return', async (req) => {
    const b = z.object({ stageId: z.string(), reason: z.string().trim().min(3).max(2000) }).parse(req.body);
    return wf.returnToStage((req.params as any).id, b.stageId, b.reason, 'владелец');
  });

  // Owner only (admin API; no MCP tool): expected outputs of an unfinished stage of the running workflow.
  api.put('/workflow/stages/:id/outputs', async (req) => {
    const { outputs } = z.object({ outputs: z.array(z.string().max(500)).max(50) }).parse(req.body);
    return wf.editStageOutputs((req.params as any).id, outputs);
  });

  /** Approval gate decision: approve / request changes / reject, with comment and optional chosen variant. */
  api.post('/workflow/stages/:id/decision', async (req) => {
    const b = z
      .object({ decision: z.enum(['approve', 'changes', 'reject']), comment: z.string().max(5000).default(''), option: z.string().optional() })
      .parse(req.body);
    return wf.decide((req.params as any).id, b.decision, b.comment, b.option);
  });
  api.post('/workflow/stages/:id/restart', async (req) => {
    const b = z.object({ comment: z.string().max(5000).default('') }).parse(req.body ?? {});
    return wf.restartStage((req.params as any).id, b.comment);
  });
}
