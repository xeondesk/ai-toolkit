import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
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
import type { AgentRuntime } from '@ai-toolkit/platform-agent-runtime';
import type { AgentAssignment } from '@ai-toolkit/platform-contracts';
import type { RoutedAssignment } from '@ai-toolkit/platform-agent-runtime';
import type { PlanGraph } from '@ai-toolkit/platform-agent-planner';
import type {
  SubmitTaskRequest,
  TaskSpec,
} from '@ai-toolkit/platform-contracts';
import { createWorkflowWorker } from './index';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { force: true, recursive: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeRepo(): { repo: string; sha: string } {
  const repo = mkdtempSync(join(tmpdir(), 'aitk-route-repo-'));
  dirs.push(repo);
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 't@t']);
  git(repo, ['config', 'user.name', 't']);
  writeFileSync(join(repo, 'hello.txt'), 'hello\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'init']);
  return { repo, sha: git(repo, ['rev-parse', 'HEAD']) };
}

const cheap: ModelDescriptor = {
  modelRef: 'fake:cheap',
  provider: 'fake',
  capabilities: {
    text: true,
    tools: true,
    vision: false,
    structuredOutput: false,
    streaming: false,
  },
  limits: { contextWindowTokens: 8000 },
  cost: { inputMicrosPerMToken: 100 },
  qualityTier: 1,
  healthy: true,
};

const strong: ModelDescriptor = {
  ...cheap,
  modelRef: 'fake:strong',
  cost: { inputMicrosPerMToken: 5000 },
  qualityTier: 3,
};

/** Two-step plan: implementer then independent-reviewer with a pinned
 *  model and tight budget overrides. */
function testPlan(task: TaskSpec): PlanGraph {
  return {
    schemaVersion: '1.0',
    planId: 'plan_route',
    taskId: task.taskId,
    baseSha: task.repository.baseSha,
    createdAt: new Date().toISOString(),
    steps: [
      {
        stepId: 's_impl',
        kind: 'implement',
        role: 'implementer',
        title: 'implement',
        instructions: 'do the thing',
        allowedCapabilities: [],
        dependsOn: [],
      },
      {
        stepId: 's_rev',
        kind: 'review',
        role: 'independent-reviewer',
        title: 'review',
        instructions: 'review it',
        allowedCapabilities: [],
        dependsOn: ['s_impl'],
        modelRef: 'fake:strong',
        budget: { maxModelCalls: 3, maxToolCalls: 7, maxTokens: 50_000 },
      },
    ],
  };
}

describe('worker role-aware routing and step budgets', () => {
  it('routes steps per role hints/pins and applies budget overrides', async () => {
    const { repo, sha } = makeRepo();
    const workspacesDir = mkdtempSync(join(tmpdir(), 'aitk-route-ws-'));
    dirs.push(workspacesDir);
    const controlPlane = createControlPlane({
      store: createInMemoryTaskStore(),
    });
    const captured: RoutedAssignment<unknown>[] = [];
    const agentRuntime: AgentRuntime = {
      run: (async (assignment: AgentAssignment<unknown>) => {
        captured.push(assignment as RoutedAssignment<unknown>);
        return {
          status: 'completed',
          output: 'done',
          artifactIds: [],
          evidenceIds: [],
        };
      }) as AgentRuntime['run'],
    };
    const worker = createWorkflowWorker({
      controlPlane,
      engine: createInMemoryWorkflowEngine(),
      models: {
        'fake:cheap': createFakeModelPort({ modelRef: 'fake:cheap' }),
        'fake:strong': createFakeModelPort({ modelRef: 'fake:strong' }),
      },
      router: createModelRouter([cheap, strong]),
      // Cost cap excludes the expensive model for the implementer role;
      // the reviewer is pinned explicitly via PlanStep.modelRef.
      roleRouteHints: {
        implementer: { maxCostMicros: 1000 },
      },
      tools: createToolRegistry(),
      agentRuntime,
      planner: { plan: testPlan },
      workspaceBackend: createGitWorktreeBackend({ workspacesDir }),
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
      objective: 'route me',
      acceptanceCriteria: [
        { id: 'ac1', description: 'works', verification: 'unit_test' },
      ],
    };
    const { task } = await controlPlane.submitTask(request);
    const result = await worker.runTask(
      task.taskId,
      new AbortController().signal,
    );
    expect(result.status).toBe('verified');
    expect(captured).toHaveLength(2);

    const impl = captured.find(a => a.stepId === 's_impl')!;
    const rev = captured.find(a => a.stepId === 's_rev')!;

    // Implementer: role hint (cost cap) excluded the strong model.
    expect(impl.modelRef).toBe('fake:cheap');
    expect(impl.budget.maxModelCalls).toBe(10);
    expect(impl.budget.maxToolCalls).toBe(20);

    // Reviewer: explicit modelRef pin wins over routing.
    expect(rev.modelRef).toBe('fake:strong');
    // Budget overrides applied.
    expect(rev.budget.maxModelCalls).toBe(3);
    expect(rev.budget.maxToolCalls).toBe(7);
    expect(rev.budget.maxTokens).toBe(50_000);

    // agent-runs evidence records the resolved model per step.
    const artifacts = await controlPlane.listArtifacts(task.taskId);
    const runsArtifact = artifacts.find(a => a.kind === 'agent-runs');
    const runs = JSON.parse(runsArtifact!.content!) as {
      runs: Array<{ stepId: string; modelRef?: string }>;
    };
    expect(runs.runs.find(r => r.stepId === 's_impl')?.modelRef).toBe(
      'fake:cheap',
    );
    expect(runs.runs.find(r => r.stepId === 's_rev')?.modelRef).toBe(
      'fake:strong',
    );
  });

  it('enforces the project policy provider allowlist as a hard routing constraint', async () => {
    const { repo, sha } = makeRepo();
    const workspacesDir = mkdtempSync(join(tmpdir(), 'aitk-route-policy-ws-'));
    dirs.push(workspacesDir);
    const controlPlane = createControlPlane({
      store: createInMemoryTaskStore(),
    });
    await controlPlane.putProjectPolicy('proj_route_policy', {
      allowedProviders: ['local'],
    });

    const openaiModel: ModelDescriptor = {
      ...cheap,
      modelRef: 'openai:gpt',
      provider: 'openai',
      qualityTier: 3,
    };
    const localModel: ModelDescriptor = {
      ...cheap,
      modelRef: 'local:qwen',
      provider: 'local',
      qualityTier: 1,
    };
    const captured: RoutedAssignment<unknown>[] = [];
    const agentRuntime: AgentRuntime = {
      run: (async (assignment: AgentAssignment<unknown>) => {
        captured.push(assignment as RoutedAssignment<unknown>);
        return {
          status: 'completed',
          output: 'done',
          artifactIds: [],
          evidenceIds: [],
          usage: {
            modelCalls: 1,
            toolCalls: 0,
            inputTokens: 10,
            outputTokens: 5,
            costMicros: 100,
          },
        };
      }) as AgentRuntime['run'],
    };
    const baseRequest: SubmitTaskRequest = {
      schemaVersion: '1.0',
      projectId: 'proj_route_policy',
      repository: {
        repositoryId: 'repo_1',
        provider: 'github',
        owner: 'o',
        name: 'r',
        baseSha: sha,
      },
      objective: 'respect provider allowlist',
      acceptanceCriteria: [
        { id: 'ac1', description: 'works', verification: 'unit_test' },
      ],
    };

    // Without policy, higher-tier openai would win; policy forces local.
    const singleStep = (taskId: string, modelRef?: string): PlanGraph => ({
      schemaVersion: '1.0',
      planId: 'plan_policy',
      taskId,
      baseSha: sha,
      createdAt: new Date().toISOString(),
      steps: [
        {
          stepId: 's_impl',
          kind: 'implement',
          role: 'implementer',
          title: 'implement',
          instructions: 'do the thing',
          allowedCapabilities: [],
          dependsOn: [],
          ...(modelRef ? { modelRef } : {}),
        },
      ],
    });
    const workerWithPlan = createWorkflowWorker({
      controlPlane,
      engine: createInMemoryWorkflowEngine(),
      models: {
        'openai:gpt': createFakeModelPort({ modelRef: 'openai:gpt' }),
        'local:qwen': createFakeModelPort({ modelRef: 'local:qwen' }),
      },
      router: createModelRouter([openaiModel, localModel]),
      tools: createToolRegistry(),
      agentRuntime,
      planner: { plan: task => singleStep(task.taskId) },
      workspaceBackend: createGitWorktreeBackend({ workspacesDir }),
      repositoryPathFor: () => repo,
      verification: createVerificationService(),
    });
    const routed = await controlPlane.submitTask(baseRequest);
    const routedResult = await workerWithPlan.runTask(
      routed.task.taskId,
      new AbortController().signal,
    );
    expect(routedResult.status).toBe('verified');
    expect(captured[0]?.modelRef).toBe('local:qwen');

    // Usage returned by the runtime is recorded in agent-runs evidence.
    const runsArtifact = (
      await controlPlane.listArtifacts(routed.task.taskId)
    ).find(a => a.kind === 'agent-runs');
    const runs = JSON.parse(runsArtifact!.content!) as {
      runs: Array<{ usage?: { inputTokens: number; outputTokens: number } }>;
    };
    expect(runs.runs[0]?.usage).toMatchObject({
      modelCalls: 1,
      inputTokens: 10,
      outputTokens: 5,
      costMicros: 100,
    });

    // Explicitly pinned model outside the allowlist fails closed.
    const pinnedWorker = createWorkflowWorker({
      controlPlane,
      engine: createInMemoryWorkflowEngine(),
      models: {
        'openai:gpt': createFakeModelPort({ modelRef: 'openai:gpt' }),
        'local:qwen': createFakeModelPort({ modelRef: 'local:qwen' }),
      },
      router: createModelRouter([openaiModel, localModel]),
      tools: createToolRegistry(),
      agentRuntime,
      planner: { plan: task => singleStep(task.taskId, 'openai:gpt') },
      workspaceBackend: createGitWorktreeBackend({ workspacesDir }),
      repositoryPathFor: () => repo,
      verification: createVerificationService(),
    });
    const before = captured.length;
    const pinned = await controlPlane.submitTask(baseRequest);
    const pinnedResult = await pinnedWorker.runTask(
      pinned.task.taskId,
      new AbortController().signal,
    );
    expect(pinnedResult.status).toBe('failed');
    expect(captured.length).toBe(before);
    const failed = await controlPlane.getTask(pinned.task.taskId);
    expect(
      failed?.events.some(
        e =>
          e.eventType === 'task.failed' &&
          String(
            (e.payload as { reason?: unknown } | undefined)?.reason ?? '',
          ).includes('not allowed by project policy'),
      ),
    ).toBe(true);
  });
});
