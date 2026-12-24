/**
 * Project policies (blueprint `05` §8, `09`, roadmap Phase 6): tenant-scoped
 * guardrails enforced by the control plane. Policies are fail-closed where
 * they constrain execution — network policy allowlists, per-task budget caps,
 * required worker capabilities, publication approval, concurrency limits and
 * usage quotas.
 */

export const PROJECT_POLICY_SCHEMA_VERSION = '1.0' as const;

export type QuotaWindow = 'day' | 'month' | 'total';

export const QUOTA_WINDOWS: readonly QuotaWindow[] = ['day', 'month', 'total'];

export const NETWORK_POLICIES = [
  'deny_by_default',
  'allowlist',
  'unrestricted',
] as const;

export type NetworkPolicyName = (typeof NETWORK_POLICIES)[number];

export interface ProjectQuotaPolicy {
  /** Rollout window for quota usage: rolling 24h (`day`), rolling 30d
   *  (`month`, default) or all time (`total`). */
  window?: QuotaWindow;
  maxTasks?: number;
  maxComputeMinutes?: number;
  maxTokens?: number;
  maxModelSpendMicros?: number;
}

export interface ProjectPolicyInput {
  /** Model provider allowlist (privacy boundary). Empty = deny all providers. */
  allowedProviders?: string[];
  /** Network policies tasks may request (default task policy is deny_by_default). */
  allowedNetworkPolicies?: NetworkPolicyName[];
  /** Capabilities merged into every task's requiredCapabilities (e.g. `sandbox:container`). */
  requiredWorkerCapabilities?: string[];
  /** Force publication approval even when a task disables it. */
  requirePublicationApproval?: boolean;
  /** Ceiling for a task's maxCostMicros; also applied as the default. */
  maxTaskCostMicros?: number;
  /** Ceiling for a task's deadlineSeconds; also applied as the default. */
  maxTaskDeadlineSeconds?: number;
  /** Max non-terminal tasks allowed in the project at once. */
  maxConcurrentTasks?: number;
  quota?: ProjectQuotaPolicy;
  updatedBy?: string;
}

export interface ProjectPolicy extends ProjectPolicyInput {
  projectId: string;
  schemaVersion: typeof PROJECT_POLICY_SCHEMA_VERSION;
  updatedAt: string;
}

export interface ProjectPolicyStore {
  get(projectId: string): Promise<ProjectPolicy | undefined>;
  /** Upserts the full normalized policy for `policy.projectId`. */
  save(policy: ProjectPolicy): Promise<ProjectPolicy>;
  delete(projectId: string): Promise<boolean>;
  list(): Promise<ProjectPolicy[]>;
}

/** Policy input failed validation; nothing was persisted or executed. */
export class ProjectPolicyValidationError extends Error {
  readonly field?: string;

  constructor(message: string, field?: string) {
    super(message);
    this.name = 'ProjectPolicyValidationError';
    this.field = field;
  }
}

/** A task or request was refused because it violates the project policy. */
export class ProjectPolicyViolationError extends Error {
  readonly code: 'policy_violation' | 'quota_exceeded';
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    code: 'policy_violation' | 'quota_exceeded' = 'policy_violation',
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ProjectPolicyViolationError';
    this.code = code;
    this.details = details;
  }
}

const MAX_LIST_ITEMS = 64;
const MAX_ITEM_LENGTH = 128;
const ALLOWED_KEYS = new Set([
  'allowedProviders',
  'allowedNetworkPolicies',
  'requiredWorkerCapabilities',
  'requirePublicationApproval',
  'maxTaskCostMicros',
  'maxTaskDeadlineSeconds',
  'maxConcurrentTasks',
  'quota',
  'updatedBy',
  'projectId',
  'updatedAt',
  'schemaVersion',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeStringList(
  value: unknown,
  field: string,
  options: { lowercase?: boolean } = {},
): string[] {
  if (!Array.isArray(value)) {
    throw new ProjectPolicyValidationError(
      `${field} must be an array of strings`,
      field,
    );
  }
  if (value.length > MAX_LIST_ITEMS) {
    throw new ProjectPolicyValidationError(
      `${field} allows at most ${MAX_LIST_ITEMS} entries`,
      field,
    );
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new ProjectPolicyValidationError(
        `${field} must contain strings`,
        field,
      );
    }
    let trimmed = item.trim();
    if (options.lowercase) trimmed = trimmed.toLowerCase();
    if (!trimmed) {
      throw new ProjectPolicyValidationError(
        `${field} entries must not be empty`,
        field,
      );
    }
    if (trimmed.length > MAX_ITEM_LENGTH) {
      throw new ProjectPolicyValidationError(
        `${field} entries exceed ${MAX_ITEM_LENGTH} characters`,
        field,
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function normalizePositiveInteger(value: unknown, field: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value <= 0
  ) {
    throw new ProjectPolicyValidationError(
      `${field} must be a positive integer`,
      field,
    );
  }
  return value;
}

function normalizeQuota(value: unknown): ProjectQuotaPolicy {
  if (!isPlainObject(value)) {
    throw new ProjectPolicyValidationError('quota must be an object', 'quota');
  }
  const allowed = new Set([
    'window',
    'maxTasks',
    'maxComputeMinutes',
    'maxTokens',
    'maxModelSpendMicros',
  ]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new ProjectPolicyValidationError(
        `unknown quota field "${key}"`,
        'quota',
      );
    }
  }
  const out: ProjectQuotaPolicy = {};
  if (value.window !== undefined) {
    if (
      typeof value.window !== 'string' ||
      !(QUOTA_WINDOWS as readonly string[]).includes(value.window)
    ) {
      throw new ProjectPolicyValidationError(
        `quota.window must be one of ${QUOTA_WINDOWS.join(', ')}`,
        'quota.window',
      );
    }
    out.window = value.window as QuotaWindow;
  }
  for (const key of [
    'maxTasks',
    'maxComputeMinutes',
    'maxTokens',
    'maxModelSpendMicros',
  ] as const) {
    if (value[key] !== undefined) {
      out[key] = normalizePositiveInteger(value[key], `quota.${key}`);
    }
  }
  if (
    out.maxTasks === undefined &&
    out.maxComputeMinutes === undefined &&
    out.maxTokens === undefined &&
    out.maxModelSpendMicros === undefined
  ) {
    throw new ProjectPolicyValidationError(
      'quota must set at least one limit',
      'quota',
    );
  }
  return out;
}

/** Validates + normalizes API/CLI policy input. Rejects unknown fields. */
export function normalizeProjectPolicyInput(
  input: unknown,
): ProjectPolicyInput {
  if (!isPlainObject(input)) {
    throw new ProjectPolicyValidationError('policy must be an object');
  }
  for (const key of Object.keys(input)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new ProjectPolicyValidationError(`unknown policy field "${key}"`);
    }
  }
  if (
    input.schemaVersion !== undefined &&
    input.schemaVersion !== PROJECT_POLICY_SCHEMA_VERSION
  ) {
    throw new ProjectPolicyValidationError(
      `schemaVersion must be "${PROJECT_POLICY_SCHEMA_VERSION}"`,
      'schemaVersion',
    );
  }
  const out: ProjectPolicyInput = {};

  if (input.allowedProviders !== undefined) {
    out.allowedProviders = normalizeStringList(
      input.allowedProviders,
      'allowedProviders',
      { lowercase: true },
    );
  }
  if (input.allowedNetworkPolicies !== undefined) {
    const list = normalizeStringList(
      input.allowedNetworkPolicies,
      'allowedNetworkPolicies',
    );
    if (list.length === 0) {
      throw new ProjectPolicyValidationError(
        'allowedNetworkPolicies must list at least one policy',
        'allowedNetworkPolicies',
      );
    }
    for (const name of list) {
      if (!(NETWORK_POLICIES as readonly string[]).includes(name)) {
        throw new ProjectPolicyValidationError(
          `allowedNetworkPolicies entry "${name}" must be one of ${NETWORK_POLICIES.join(', ')}`,
          'allowedNetworkPolicies',
        );
      }
    }
    out.allowedNetworkPolicies = list as NetworkPolicyName[];
  }
  if (input.requiredWorkerCapabilities !== undefined) {
    out.requiredWorkerCapabilities = normalizeStringList(
      input.requiredWorkerCapabilities,
      'requiredWorkerCapabilities',
    );
  }
  if (input.requirePublicationApproval !== undefined) {
    if (typeof input.requirePublicationApproval !== 'boolean') {
      throw new ProjectPolicyValidationError(
        'requirePublicationApproval must be a boolean',
        'requirePublicationApproval',
      );
    }
    out.requirePublicationApproval = input.requirePublicationApproval;
  }
  if (input.maxTaskCostMicros !== undefined) {
    out.maxTaskCostMicros = normalizePositiveInteger(
      input.maxTaskCostMicros,
      'maxTaskCostMicros',
    );
  }
  if (input.maxTaskDeadlineSeconds !== undefined) {
    out.maxTaskDeadlineSeconds = normalizePositiveInteger(
      input.maxTaskDeadlineSeconds,
      'maxTaskDeadlineSeconds',
    );
  }
  if (input.maxConcurrentTasks !== undefined) {
    out.maxConcurrentTasks = normalizePositiveInteger(
      input.maxConcurrentTasks,
      'maxConcurrentTasks',
    );
  }
  if (input.quota !== undefined) {
    out.quota = normalizeQuota(input.quota);
  }
  if (input.updatedBy !== undefined) {
    if (typeof input.updatedBy !== 'string') {
      throw new ProjectPolicyValidationError(
        'updatedBy must be a string',
        'updatedBy',
      );
    }
    const trimmed = input.updatedBy.trim();
    if (!trimmed) {
      throw new ProjectPolicyValidationError(
        'updatedBy must not be empty',
        'updatedBy',
      );
    }
    if (trimmed.length > MAX_ITEM_LENGTH) {
      throw new ProjectPolicyValidationError(
        `updatedBy exceeds ${MAX_ITEM_LENGTH} characters`,
        'updatedBy',
      );
    }
    out.updatedBy = trimmed;
  }
  return out;
}

export function normalizeProjectId(projectId: string): string {
  if (typeof projectId !== 'string' || !projectId.trim()) {
    throw new ProjectPolicyValidationError(
      'projectId is required',
      'projectId',
    );
  }
  const trimmed = projectId.trim();
  if (trimmed.length > 128 || /[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new ProjectPolicyValidationError(
      'projectId must be at most 128 characters without whitespace or control characters',
      'projectId',
    );
  }
  return trimmed;
}

export interface InMemoryProjectPolicyStoreOptions {
  now?: () => Date;
}

export function createInMemoryProjectPolicyStore(
  _options: InMemoryProjectPolicyStoreOptions = {},
): ProjectPolicyStore {
  const rows = new Map<string, ProjectPolicy>();
  const clone = (policy: ProjectPolicy): ProjectPolicy => ({
    ...policy,
    ...(policy.allowedProviders
      ? { allowedProviders: [...policy.allowedProviders] }
      : {}),
    ...(policy.allowedNetworkPolicies
      ? { allowedNetworkPolicies: [...policy.allowedNetworkPolicies] }
      : {}),
    ...(policy.requiredWorkerCapabilities
      ? { requiredWorkerCapabilities: [...policy.requiredWorkerCapabilities] }
      : {}),
    ...(policy.quota ? { quota: { ...policy.quota } } : {}),
  });

  return {
    async get(projectId) {
      const row = rows.get(projectId);
      return row ? clone(row) : undefined;
    },
    async save(policy) {
      const stored = clone(policy);
      rows.set(stored.projectId, stored);
      return clone(stored);
    },
    async delete(projectId) {
      return rows.delete(projectId);
    },
    async list() {
      return [...rows.values()]
        .map(clone)
        .sort((a, b) => a.projectId.localeCompare(b.projectId));
    },
  };
}
