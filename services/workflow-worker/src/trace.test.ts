import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  deriveSpanId,
  parseTraceparent,
  type SubmitTaskRequest,
  type TraceSpan,
} from '@ai-toolkit/platform-contracts';
import {
  createControlPlane,
  createInMemoryTaskStore,
} from '@ai-toolkit/control-plane';
import { createFakeModelPort } from '@ai-toolkit/platform-model-adapters';
import {
  createModelRouter,
  type ModelDescriptor,
} from '@ai-toolkit/platform-model-router';
import { createToolRegistry } from '@ai-toolkit/platform-tool-registry';
import { createGitWorktreeBackend } from '@ai-toolkit/platform-sandbox';
import { createInMemoryWorkflowEngine } from '@ai-toolkit/platform-workflow';
import { createVerificationService } from '@ai-toolkit/verification-service';
import { createWorkflowWorker } from './index';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { force: true, recursive: true });
});

const descriptor: ModelDescriptor = {
  modelRef: 'fake:test-model',
  provider: 'fake',
  capabilities: {
    text: true,
    tools: true,
    vision: false,
    structuredOutput: false,
    streaming: false,
  },
  limits: { contextWindowTokens: 8000 },
  cost: {},
  qualityTier: 1,
  healthy: true,
};

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeRepo(): { repo: string; sha: string } {
  const repo = mkdtempSync(join(tmpdir(), 'aitk-trace-repo-'));
  dirs.push(repo);
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 't@t']);
  git(repo, ['config', 'user.name', 't']);
  writeFileSync(join(repo, 'hello.txt'), 'hello\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'init']);
  return { repo, sha: git(repo, ['rev-parse', 'HEAD']) };
}

function flatten(span: TraceSpan): TraceSpan[] {
  return [span, ...span.children.flatMap(child => flatten(child))];
}

describe('worker trace propagation', () => {
  it('propagates traceparent and records model/tool call spans in the task trace', async () => {
    const controlPlane = createControlPlane({
      store: createInMemoryTaskStore(),
    });
    const { repo, sha } = makeRepo();
    const model = createFakeModelPort({
      modelRef: 'fake:test-model',
      turns: [
        {
          response: request =>
            request.messages.some(message => message.role === 'tool')
              ? { text: 'step complete', finishReason: 'stop' }
              : {
                  text: '',
                  finishReason: 'tool_calls',
                  toolCalls: [
                    {
                      id: 'tc1',
                      capabilityId: 'filesystem.read_file',
                      input: { path: 'hello.txt' },
                    },
                  ],
                },
        },
      ],
    });
    const worker = createWorkflowWorker({
      controlPlane,
      engine: createInMemoryWorkflowEngine(),
      models: { 'fake:test-model': model },
      router: createModelRouter([descriptor]),
      tools: createToolRegistry(),
      workspaceBackend: createGitWorktreeBackend({
        workspacesDir: mkdtempSync(join(tmpdir(), 'aitk-trace-ws-')),
      }),
      repositoryPathFor: () => repo,
      verification: createVerificationService(),
    });
    const request: SubmitTaskRequest = {
      schemaVersion: '1.0',
      projectId: 'proj_1',
      repository: {
        repositoryId: 'repo_1',
        provider: 'github',
        owner: 'o',
        name: 'r',
        baseSha: sha,
      },
      objective: 'trace a task end to end',
      acceptanceCriteria: [
        { id: 'ac1', description: 'trace exists', verification: 'unit_test' },
      ],
    };
    const { task } = await controlPlane.submitTask(request);
    const plan = await controlPlane.createPlan(task.taskId);
    const result = await worker.runTask(
      task.taskId,
      new AbortController().signal,
    );
    expect(result.status).toBe('verified');

    const trace = await controlPlane.getTaskTrace('proj_1', task.taskId);
    expect(trace).toBeDefined();
    const stored = await controlPlane.getTask(task.taskId);
    const submittedEvent = stored!.events[0]!;
    expect(trace!.traceId).toBe(submittedEvent.traceId);
    expect(trace!.root.spanId).toBe(submittedEvent.spanId);
    expect(trace!.root.status).toBe('verified');
    expect(trace!.summary.verificationStatus).toBe('verified');

    const planSpan = flatten(trace!.root).find(s => s.kind === 'plan');
    expect(planSpan?.attributes.planId).toBe(plan.planId);
    const runs = flatten(trace!.root).filter(s => s.kind === 'agent-run');
    expect(runs).toHaveLength(plan.steps.length);

    for (const run of runs) {
      const stepId = String(run.attributes.stepId);
      const expectedSpanId = deriveSpanId('agent-run', plan.planId, 0, stepId);
      expect(run.spanId).toBe(expectedSpanId);
      expect(run.parentSpanId).toBe(
        deriveSpanId('step', plan.planId, 0, stepId),
      );
      const recorded = parseTraceparent(String(run.attributes.traceparent));
      expect(recorded).toEqual({
        traceId: trace!.traceId,
        spanId: expectedSpanId,
        traceFlags: '01',
      });
      expect(typeof run.startedAt).toBe('string');
      expect(typeof run.endedAt).toBe('string');
      expect(run.durationMs).toBeGreaterThanOrEqual(0);

      const modelCalls = run.children.filter(s => s.kind === 'model-call');
      const toolCalls = run.children.filter(s => s.kind === 'tool-call');
      expect(modelCalls).toHaveLength(2);
      for (const call of modelCalls) {
        expect(call.status).toBe('ok');
        expect(call.parentSpanId).toBe(run.spanId);
        expect(call.traceId).toBe(trace!.traceId);
        expect(call.attributes.modelRef).toBe('fake:test-model');
        expect(typeof call.durationMs).toBe('number');
      }
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0]).toMatchObject({
        status: 'ok',
        parentSpanId: run.spanId,
        name: 'filesystem.read_file',
      });
      expect(toolCalls[0]!.attributes).toMatchObject({
        decision: 'allow',
        capabilityId: 'filesystem.read_file',
      });
    }

    // Request traceparents stay in the task trace (child spans of each run).
    expect(model.calls.length).toBeGreaterThan(0);
    for (const call of model.calls) {
      const parsed = parseTraceparent(call.traceparent);
      expect(parsed?.traceId).toBe(trace!.traceId);
    }
    expect(trace!.summary.usage.modelCalls).toBe(model.calls.length);
    expect(trace!.summary.usage.toolCalls).toBe(plan.steps.length);
  });
});
