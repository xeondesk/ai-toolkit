import {
  createHash,
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject,
} from 'node:crypto';
import {
  createId,
  ID_PREFIXES,
  MANIFEST_SCHEMA_VERSION,
  type CheckStatus,
  type TaskSpec,
  type VerificationCheck,
  type VerificationManifest,
} from '@ai-toolkit/platform-contracts';
import type { WorkspacePort } from '@ai-toolkit/platform-sandbox';

export interface CommandCheck {
  id: string;
  /** Shell command run inside the workspace; non-zero exit = failed. */
  command: string;
  tool?: string;
  toolVersion?: string;
  timeoutMs?: number;
  /**
   * Opt-in remote-cache eligibility (roadmap Phase 5). When true and a
   * `cacheForTenant` resolver is configured, the check result is memoized
   * keyed on the exact candidate tree sha + command + tool identity +
   * policy version — identical inputs always hit; any candidate change
   * misses. Only enable for deterministic checks (builds/tests); leave
   * unset for network- or time-dependent commands.
   */
  cacheable?: boolean;
}

/** Minimal remote-cache surface (structurally satisfied by
 *  `createRemoteCache` from `@ai-toolkit/platform-object-store`). */
export interface CheckResultCache {
  get(key: {
    namespace: string;
    toolchain?: Record<string, string>;
    inputs?: unknown;
  }): Promise<{ value?: unknown } | undefined>;
  set(
    key: {
      namespace: string;
      toolchain?: Record<string, string>;
      inputs?: unknown;
    },
    value: unknown,
    options?: { producer?: string },
  ): Promise<unknown>;
}

export interface VerificationPolicy {
  policyVersion: string;
  checks: CommandCheck[];
}

export interface CandidateRef {
  patchSha256: string;
  treeSha: string;
  changedPaths: string[];
  artifactId: string;
}

export interface VerificationServiceOptions {
  verifierIdentity?: string;
  policy?: VerificationPolicy;
  /** ed25519 private key; generated ephemerally if omitted. */
  signingKey?: KeyObject;
  keyId?: string;
  /**
   * Resolves a tenant-scoped check-result cache (e.g. per-project
   * `RemoteCache`). Called with `task.projectId`; return undefined to
   * bypass caching for that tenant.
   */
  cacheForTenant?: (tenantId: string) => CheckResultCache | undefined;
  /**
   * Extra toolchain identity merged into every cache key (e.g. isolation
   * backend, node version, pinned tool versions). OS and architecture are
   * always included so Linux/macOS/Windows workers never share results.
   */
  toolchainFingerprint?: Record<string, string>;
  now?: () => Date;
}

export interface VerificationService {
  verify(input: {
    task: TaskSpec;
    workspace: WorkspacePort;
    candidate: CandidateRef;
  }): Promise<VerificationManifest>;
  publicKeyPem(): string;
}

const DEFAULT_POLICY: VerificationPolicy = {
  policyVersion: 'verification-policy-1',
  checks: [],
};

const VALID_CHECK_STATUSES: ReadonlyArray<CheckStatus> = [
  'passed',
  'failed',
  'skipped',
  'error',
];

/** Deterministic serialization shared with the publisher for signature checks. */
export function canonicalJson(value: unknown): string {
  // Deterministic serialization for signing: sort object keys recursively.
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Independent verification service (blueprint `07` §4–6): recomputes the
 * candidate identity from the workspace itself — never trusting values the
 * coding agent supplied — runs configured checks bound to that exact tree,
 * and emits an ed25519-signed evidence manifest.
 */
export function createVerificationService(
  options: VerificationServiceOptions = {},
): VerificationService {
  const now = options.now ?? (() => new Date());
  const policy = options.policy ?? DEFAULT_POLICY;
  const identity = options.verifierIdentity ?? 'verification-service';
  const { privateKey, publicKey } = options.signingKey
    ? { privateKey: options.signingKey, publicKey: options.signingKey }
    : generateKeyPairSync('ed25519');
  const keyId =
    options.keyId ??
    `verifier-key-${createHash('sha256')
      .update(publicKey.export({ type: 'spki', format: 'pem' }) as string)
      .digest('hex')
      .slice(0, 16)}`;

  async function verify({
    task,
    workspace,
    candidate,
  }: Parameters<
    VerificationService['verify']
  >[0]): Promise<VerificationManifest> {
    const checks: VerificationCheck[] = [];

    // 1. Candidate integrity: independently recompute identity.
    const recomputed = await workspace.candidateIdentity();
    const integrityProblems: string[] = [];
    if (recomputed.patchSha256 !== candidate.patchSha256)
      integrityProblems.push('patchSha256 mismatch');
    if (recomputed.treeSha !== candidate.treeSha)
      integrityProblems.push('treeSha mismatch');
    const claimed = [...candidate.changedPaths].sort();
    if (JSON.stringify(claimed) !== JSON.stringify(recomputed.changedPaths)) {
      integrityProblems.push('changedPaths mismatch');
    }
    checks.push({
      id: 'candidate-integrity',
      status: integrityProblems.length ? 'failed' : 'passed',
      tool: 'workspace.candidateIdentity',
      toolVersion: '1.0',
      exitCode: integrityProblems.length ? 1 : 0,
    });

    // 2. Allowed/forbidden path policy.
    const constraints = task.constraints ?? {};
    const pathViolations = recomputed.changedPaths.filter(p => {
      if (
        constraints.forbiddenPaths?.some(
          f => p === f || p.startsWith(f.replace(/\/$/, '') + '/'),
        )
      )
        return true;
      if (
        constraints.allowedPaths?.length &&
        !constraints.allowedPaths.some(
          a => p === a || p.startsWith(a.replace(/\/$/, '') + '/'),
        )
      )
        return true;
      return false;
    });
    checks.push({
      id: 'allowed-paths',
      status: pathViolations.length ? 'failed' : 'passed',
      tool: 'policy.path-scope',
      toolVersion: '1.0',
      exitCode: pathViolations.length ? 1 : 0,
    });

    // 3. Configured command checks, bound to this exact tree.
    const cache = options.cacheForTenant?.(task.projectId);
    // Toolchain fingerprint: cache keys include the OS/arch executing the
    // check plus any caller-supplied toolchain identity so cross-platform
    // workers (Linux/macOS/Windows/GPU) never reuse each other's results.
    const toolchainFingerprint: Record<string, string> = {
      policyVersion: policy.policyVersion,
      os: process.platform,
      arch: process.arch,
      ...(options.toolchainFingerprint ?? {}),
    };
    for (const check of policy.checks) {
      const tool = check.tool ?? 'shell';
      const toolVersion = check.toolVersion ?? '1.0';
      const cacheKey =
        check.cacheable && cache
          ? {
              namespace: 'verification-check',
              toolchain: toolchainFingerprint,
              inputs: {
                treeSha: recomputed.treeSha,
                command: check.command,
                tool,
                toolVersion,
                timeoutMs: check.timeoutMs ?? null,
              },
            }
          : undefined;
      const cached = cacheKey ? await cache!.get(cacheKey) : undefined;
      const hit = cached?.value as
        | { status?: VerificationCheck['status']; exitCode?: number }
        | undefined;
      if (
        cacheKey &&
        hit &&
        typeof hit.status === 'string' &&
        (VALID_CHECK_STATUSES as readonly string[]).includes(hit.status)
      ) {
        checks.push({
          id: check.id,
          status: hit.status,
          tool,
          toolVersion,
          exitCode: hit.exitCode,
        });
        continue;
      }
      const started = Date.now();
      const res = await workspace.exec(check.command, {
        timeoutMs: check.timeoutMs,
      });
      const result: VerificationCheck = {
        id: check.id,
        status: res.timedOut
          ? 'error'
          : res.exitCode === 0
            ? 'passed'
            : 'failed',
        tool,
        toolVersion,
        exitCode: res.exitCode,
        durationMs: Date.now() - started,
      };
      checks.push(result);
      if (cacheKey && cache) {
        await cache.set(cacheKey, {
          status: result.status,
          exitCode: result.exitCode,
        });
      }
    }

    const allPassed = checks.every(c => c.status === 'passed');
    const manifestBase = {
      schemaVersion: MANIFEST_SCHEMA_VERSION,
      manifestId: createId(ID_PREFIXES.verification),
      taskId: task.taskId,
      repository: {
        provider: task.repository.provider,
        repositoryId: task.repository.repositoryId,
        baseSha: task.repository.baseSha,
        candidateCommitSha: recomputed.treeSha, // tree sha stands in until a commit is created
        candidateTreeSha: recomputed.treeSha,
      },
      candidate: {
        patchSha256: recomputed.patchSha256,
        changedPaths: recomputed.changedPaths,
        artifactId: candidate.artifactId,
      },
      checks,
      verification: {
        status: (allPassed ? 'verified' : 'failed') as
          | 'verified'
          | 'failed'
          | 'inconclusive',
        verifiedAt: now().toISOString(),
        verifierIdentity: identity,
        policyVersion: policy.policyVersion,
      },
      publication: {
        authorized: false,
        targetBranch: task.repository.targetBranch ?? 'main',
        action: 'create_draft_pull_request' as const,
      },
    };

    const signatureValue = cryptoSign(
      null,
      Buffer.from(canonicalJson(manifestBase), 'utf8'),
      privateKey,
    ).toString('base64');

    return {
      ...manifestBase,
      signature: { algorithm: 'ed25519', keyId, value: signatureValue },
    };
  }

  return {
    verify,
    publicKeyPem: () =>
      publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}
