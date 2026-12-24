import { describe, expect, it } from 'vitest';
import type {
  SubmitTaskRequest,
  VerificationManifest,
} from '@ai-toolkit/platform-contracts';
import {
  ApprovalRequiredError,
  ProjectPolicyValidationError,
  ProjectPolicyViolationError,
  createControlPlane,
  createInMemoryProjectPolicyStore,
  createInMemoryTaskStore,
  normalizeProjectPolicyInput,
  type PublishPort,
} from './index';

const TREE_SHA = 'b'.repeat(40);
const PATCH_ARTIFACT_ID = 'art_patch1';

function request(
  projectId: string,
  overrides: Partial<SubmitTaskRequest> = {},
): SubmitTaskRequest {
  return {
    schemaVersion: '1.0',
    projectId,
    repository: {
      repositoryId: 'repo_1',
      provider: 'github',
      owner: 'acme',
      name: 'service',
      baseSha: 'a'.repeat(40),
      targetBranch: 'main',
    },
    objective: 'add policy enforcement',
    acceptanceCriteria: [
      { id: 'AC-1', description: 'enforced', verification: 'unit_test' },
    ],
    ...overrides,
  };
}

const publisher: PublishPort & { calls: number } = {
  calls: 0,
  async publish() {
    this.calls += 1;
    return {
      ok: true,
      pr: {
        prId: 'pr_1',
        headBranch: 'aitk/task_x',
        baseBranch: 'main',
        title: 'draft',
        draft: true,
        createdAt: '2026-06-01T00:00:00.000Z',
      },
      auditEventId: 'audit_1',
    };
  },
};

function verifiedManifest(taskId: string): VerificationManifest {
  return {
    schemaVersion: '1.0',
    manifestId: 'ver_1',
    taskId,
    repository: {
      provider: 'github',
      repositoryId: 'repo_1',
      baseSha: 'a'.repeat(40),
      candidateCommitSha: '',
      candidateTreeSha: TREE_SHA,
    },
    candidate: {
      patchSha256: 'c'.repeat(64),
      changedPaths: ['src/x.ts'],
      artifactId: PATCH_ARTIFACT_ID,
    },
    checks: [],
    verification: {
      status: 'verified',
      verifiedAt: '2026-06-01T00:00:00.000Z',
      verifierIdentity: 'verification-service',
      policyVersion: 'p1',
    },
    signature: { algorithm: 'ed25519', keyId: 'k1', value: 'sig' },
    publication: {
      authorized: false,
      targetBranch: 'main',
      action: 'create_draft_pull_request',
    },
  };
}

async function seedVerified(
  controlPlane: ReturnType<typeof createControlPlane>,
  taskId: string,
) {
  for (const status of [
    'validating',
    'queued',
    'planning',
    'running',
    'verifying',
    'verified',
  ] as const) {
    await controlPlane.transition(taskId, status);
  }
  await controlPlane.recordArtifact(taskId, {
    artifactId: PATCH_ARTIFACT_ID,
    kind: 'candidate-patch',
    content: 'diff --git a/src/x.ts b/src/x.ts',
  });
  await controlPlane.recordArtifact(taskId, {
    kind: 'verification-manifest',
    content: JSON.stringify(verifiedManifest(taskId)),
  });
}

describe('project policy validation', () => {
  it('normalizes providers/capabilities and rejects invalid input', () => {
    expect(
      normalizeProjectPolicyInput({
        allowedProviders: [' OpenAI ', 'openai', 'Local'],
        requiredWorkerCapabilities: ['os:linux', 'os:linux', 'gpu'],
        requirePublicationApproval: true,
        maxTaskCostMicros: 5000,
        maxConcurrentTasks: 2,
        quota: { window: 'day', maxTasks: 10, maxTokens: 100_000 },
        updatedBy: ' alice ',
      }),
    ).toEqual({
      allowedProviders: ['openai', 'local'],
      requiredWorkerCapabilities: ['os:linux', 'gpu'],
      requirePublicationApproval: true,
      maxTaskCostMicros: 5000,
      maxConcurrentTasks: 2,
      quota: { window: 'day', maxTasks: 10, maxTokens: 100_000 },
      updatedBy: 'alice',
    });
  });

  it('fails closed on unknown fields, bad numbers and empty quotas', () => {
    expect(() => normalizeProjectPolicyInput(null)).toThrow(
      ProjectPolicyValidationError,
    );
    expect(() => normalizeProjectPolicyInput({ nope: true })).toThrow(
      /unknown policy field/,
    );
    expect(() => normalizeProjectPolicyInput({ maxTaskCostMicros: 0 })).toThrow(
      /positive integer/,
    );
    expect(() =>
      normalizeProjectPolicyInput({ maxConcurrentTasks: 1.5 }),
    ).toThrow(/positive integer/);
    expect(() =>
      normalizeProjectPolicyInput({ allowedNetworkPolicies: [] }),
    ).toThrow(/at least one/);
    expect(() =>
      normalizeProjectPolicyInput({ allowedNetworkPolicies: ['open'] }),
    ).toThrow(/must be one of/);
    expect(() =>
      normalizeProjectPolicyInput({ quota: { window: 'week' } }),
    ).toThrow(/quota.window/);
    expect(() => normalizeProjectPolicyInput({ quota: {} })).toThrow(
      /at least one limit/,
    );
    expect(() =>
      normalizeProjectPolicyInput({ requirePublicationApproval: 'yes' }),
    ).toThrow(/boolean/);
    expect(() => normalizeProjectPolicyInput({ schemaVersion: '2.0' })).toThrow(
      /schemaVersion/,
    );
  });

  it('stores policies per project in memory', async () => {
    const store = createInMemoryProjectPolicyStore();
    await store.save({
      projectId: 'proj_a',
      schemaVersion: '1.0',
      allowedProviders: ['local'],
      updatedAt: '2026-06-01T00:00:00.000Z',
    });
    expect(await store.get('proj_missing')).toBeUndefined();
    expect((await store.get('proj_a'))?.allowedProviders).toEqual(['local']);
    expect(await store.delete('proj_a')).toBe(true);
    expect(await store.delete('proj_a')).toBe(false);
    expect(await store.list()).toEqual([]);
  });
});

describe('project policy enforcement', () => {
  it('upserts, reads, lists and deletes policies through the control plane', async () => {
    const controlPlane = createControlPlane({
      store: createInMemoryTaskStore(),
      now: () => new Date('2026-06-01T00:00:00.000Z'),
    });
    const policy = await controlPlane.putProjectPolicy('proj_policy', {
      requirePublicationApproval: true,
      updatedBy: 'alice',
    });
    expect(policy).toMatchObject({
      projectId: 'proj_policy',
      schemaVersion: '1.0',
      requirePublicationApproval: true,
      updatedBy: 'alice',
      updatedAt: '2026-06-01T00:00:00.000Z',
    });
    expect(await controlPlane.getProjectPolicy('proj_policy')).toEqual(policy);
    expect(await controlPlane.listProjectPolicies()).toHaveLength(1);
    expect(await controlPlane.deleteProjectPolicy('proj_policy')).toBe(true);
    expect(await controlPlane.getProjectPolicy('proj_policy')).toBeUndefined();
    await expect(
      controlPlane.putProjectPolicy('proj_policy', { unknown: 1 }),
    ).rejects.toThrow(ProjectPolicyValidationError);
  });

  it('caps task budgets, merges worker capabilities and forces approval', async () => {
    const controlPlane = createControlPlane({
      store: createInMemoryTaskStore(),
      now: () => new Date('2026-06-01T00:00:00.000Z'),
    });
    await controlPlane.putProjectPolicy('proj_caps', {
      maxTaskCostMicros: 5000,
      maxTaskDeadlineSeconds: 120,
      requiredWorkerCapabilities: ['os:linux', 'sandbox:container'],
      requirePublicationApproval: true,
      allowedNetworkPolicies: ['deny_by_default'],
      allowedProviders: ['local'],
    });

    const cheap = await controlPlane.submitTask(
      request('proj_caps', {
        constraints: { maxCostMicros: 100, networkPolicy: 'deny_by_default' },
        requiredCapabilities: ['repo.read'],
        approvalPolicy: { mode: 'auto', publicationRequiresApproval: false },
      }),
    );
    expect(cheap.task.constraints).toEqual({
      maxCostMicros: 100,
      deadlineSeconds: 120,
      networkPolicy: 'deny_by_default',
    });
    expect(cheap.task.requiredCapabilities).toEqual([
      'repo.read',
      'os:linux',
      'sandbox:container',
    ]);
    expect(cheap.task.approvalPolicy).toEqual({
      mode: 'auto',
      publicationRequiresApproval: true,
    });

    // Omitted budget fields inherit the policy cap.
    const defaults = await controlPlane.submitTask(request('proj_caps'));
    expect(defaults.task.constraints).toEqual({
      maxCostMicros: 5000,
      deadlineSeconds: 120,
    });

    // Requesting above the cap or a disallowed network policy fails closed.
    await expect(
      controlPlane.submitTask(
        request('proj_caps', { constraints: { maxCostMicros: 5001 } }),
      ),
    ).rejects.toThrow(ProjectPolicyViolationError);
    await expect(
      controlPlane.submitTask(
        request('proj_caps', {
          constraints: { networkPolicy: 'unrestricted' },
        }),
      ),
    ).rejects.toThrow(/network policy "unrestricted" is not allowed/);
  });

  it('enforces the concurrency limit against active tasks', async () => {
    const controlPlane = createControlPlane({
      store: createInMemoryTaskStore(),
    });
    await controlPlane.putProjectPolicy('proj_conc', {
      maxConcurrentTasks: 1,
    });
    const first = await controlPlane.submitTask(request('proj_conc'));
    await expect(controlPlane.submitTask(request('proj_conc'))).rejects.toThrow(
      /concurrency limit reached \(1\/1 active tasks\)/,
    );

    await controlPlane.cancelTask(first.task.taskId);
    const next = await controlPlane.submitTask(request('proj_conc'));
    expect(next.task.status).toBe('submitted');
  });

  it('rejects submissions once a usage quota is exhausted', async () => {
    const controlPlane = createControlPlane({
      store: createInMemoryTaskStore(),
    });
    await controlPlane.putProjectPolicy('proj_quota', {
      quota: { window: 'total', maxTasks: 1 },
    });
    await controlPlane.submitTask(request('proj_quota'));
    await expect(
      controlPlane.submitTask(request('proj_quota')),
    ).rejects.toMatchObject({
      name: 'ProjectPolicyViolationError',
      code: 'quota_exceeded',
    });

    const usage = await controlPlane.getProjectUsage('proj_quota');
    expect(usage.tasks.total).toBe(1);
    expect(usage.quota?.exceeded).toEqual(['maxTasks']);
  });

  it('forces publication approval even when the task opted out', async () => {
    const controlPlane = createControlPlane({
      store: createInMemoryTaskStore(),
      publisher,
      repositoryPathFor: () => '/tmp/repo',
    });
    await controlPlane.putProjectPolicy('proj_pub', {
      requirePublicationApproval: true,
    });
    const { task } = await controlPlane.submitTask(
      request('proj_pub', {
        approvalPolicy: { mode: 'auto', publicationRequiresApproval: false },
      }),
    );
    expect(task.approvalPolicy?.publicationRequiresApproval).toBe(true);
    await seedVerified(controlPlane, task.taskId);
    await expect(controlPlane.publish(task.taskId)).rejects.toThrow(
      ApprovalRequiredError,
    );
    expect(publisher.calls).toBe(0);

    // Without a policy forcing approval the opt-out is honored.
    const auto = createControlPlane({
      store: createInMemoryTaskStore(),
      publisher,
      repositoryPathFor: () => '/tmp/repo',
    });
    const submitted = await auto.submitTask(
      request('proj_auto', {
        approvalPolicy: { mode: 'auto', publicationRequiresApproval: false },
      }),
    );
    await seedVerified(auto, submitted.task.taskId);
    const result = await auto.publish(submitted.task.taskId);
    expect(result.ok).toBe(true);
    expect(publisher.calls).toBe(1);
  });
});
