import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { join, normalize, posix, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveShellCommand } from './shell';
import type {
  CandidateIdentity,
  CommandOptions,
  CommandResult,
  FileEntry,
  WorkspaceBackend,
  WorkspacePort,
  WorkspaceSpec,
} from './types';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_OUTPUT = 1024 * 1024;

function run(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{
  stdout: string;
  stderr: string;
  code: number;
  timedOut: boolean;
}> {
  return new Promise(resolvePromise => {
    execFile(
      cmd,
      args,
      { cwd, timeout: timeoutMs, maxBuffer: MAX_OUTPUT * 2 },
      (error, stdout, stderr) => {
        const timedOut =
          error !== null &&
          (error as NodeJS.ErrnoException & { killed?: boolean }).killed ===
            true;
        const code =
          typeof error?.code === 'number' ? error.code : error ? 1 : 0;
        resolvePromise({
          stdout: String(stdout).slice(0, MAX_OUTPUT),
          stderr: String(stderr).slice(0, MAX_OUTPUT),
          code,
          timedOut,
        });
      },
    );
  });
}

async function git(worktree: string, args: string[]): Promise<string> {
  const res = await run('git', args, worktree, 60_000);
  if (res.code !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed: ${res.stderr || res.stdout}`,
    );
  }
  return res.stdout.trim();
}

/** Like git() but preserves stdout exactly (needed for patch output). */
async function gitRaw(worktree: string, args: string[]): Promise<string> {
  const res = await run('git', args, worktree, 60_000);
  if (res.code !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed: ${res.stderr || res.stdout}`,
    );
  }
  return res.stdout;
}

function safeJoin(
  root: string,
  path: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const resolved = resolve(root, normalize(path));
  const prefix = root + sep;
  // Windows paths are case-insensitive (drive letters and directory casing).
  const within =
    platform === 'win32'
      ? resolved.toLowerCase().startsWith(prefix.toLowerCase())
      : resolved.startsWith(prefix);
  if (resolved !== root && !within) {
    throw new Error(`path escapes workspace root: ${path}`);
  }
  return resolved;
}

/**
 * Local git-worktree backend: materializes `baseSha` as a detached worktree
 * under the OS temp dir (or `workspacesDir`). Commands run directly on the
 * host — use the container backend for untrusted code (decision D3).
 */
export function createGitWorktreeBackend(
  options: {
    workspacesDir?: string;
    /** Override for tests; defaults to the host platform. */
    platform?: NodeJS.Platform;
  } = {},
): WorkspaceBackend {
  const baseDir = options.workspacesDir ?? join(tmpdir(), 'aitk-workspaces');
  const platform = options.platform ?? process.platform;
  const joinSafe = (root: string, path: string) =>
    safeJoin(root, path, platform);

  const workspacePort = (root: string, spec: WorkspaceSpec): WorkspacePort => ({
    backend: 'git-worktree',
    root,

    async exec(command, opts: CommandOptions = {}) {
      const started = Date.now();
      const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const shell = resolveShellCommand(command, platform);
      const res = await new Promise<CommandResult>(resolvePromise => {
        execFile(
          shell.file,
          shell.args,
          {
            cwd: opts.cwd ? joinSafe(root, opts.cwd) : root,
            timeout: timeoutMs,
            maxBuffer: MAX_OUTPUT * 2,
            env: { ...process.env, ...opts.env },
          },
          (error, stdout, stderr) => {
            const timedOut =
              error !== null &&
              (error as NodeJS.ErrnoException & { killed?: boolean }).killed ===
                true;
            resolvePromise({
              exitCode:
                typeof error?.code === 'number' ? error.code : error ? 1 : 0,
              stdout: String(stdout).slice(0, MAX_OUTPUT),
              stderr: String(stderr).slice(0, MAX_OUTPUT),
              durationMs: Date.now() - started,
              timedOut,
            });
          },
        );
      });
      return res;
    },

    async readFile(path) {
      return readFile(joinSafe(root, path), 'utf8');
    },

    async writeFile(path, content) {
      const target = joinSafe(root, path);
      await mkdir(join(target, '..'), { recursive: true });
      await writeFile(target, content);
    },

    async listDir(path = '.') {
      const dir = joinSafe(root, path);
      const entries = await readdir(dir, { withFileTypes: true });
      const out: FileEntry[] = [];
      for (const e of entries) {
        if (e.name === '.git') continue;
        const type = e.isDirectory()
          ? 'dir'
          : e.isSymbolicLink()
            ? 'symlink'
            : 'file';
        // Workspace paths are repo-relative POSIX paths on every platform so
        // candidate identities and policy path matching agree cross-platform.
        out.push({
          path: posix.join(
            path === '.' ? '' : path.replace(/\\/g, '/'),
            e.name,
          ),
          type,
        });
      }
      return out.sort((a, b) => a.path.localeCompare(b.path));
    },

    async applyPatch(patch) {
      // Write patch to a temp file inside the workspace and git-apply it.
      const patchPath = join(root, '.aitk-patch.diff');
      await writeFile(patchPath, patch);
      try {
        const res = await git(root, [
          'apply',
          '--whitespace=nowarn',
          patchPath,
        ]);
        void res;
      } finally {
        await rm(patchPath, { force: true });
      }
    },

    async candidateIdentity(): Promise<CandidateIdentity> {
      // Stage everything so write-tree captures the full candidate tree,
      // then unstage to leave the worktree in a normal dirty state.
      await git(root, ['add', '-A']);
      const treeSha = await git(root, ['write-tree']);
      const patch = await gitRaw(root, [
        'diff',
        '--cached',
        '--binary',
        'HEAD',
      ]);
      await git(root, ['reset', '-q']);
      const patchSha256 = createHash('sha256').update(patch).digest('hex');
      const nameOnly = await git(root, ['diff', '--name-only', 'HEAD']);
      const changedPaths = nameOnly ? nameOnly.split('\n').filter(Boolean) : [];
      // Include untracked files in changedPaths.
      const untracked = await git(root, [
        'ls-files',
        '--others',
        '--exclude-standard',
      ]);
      for (const p of untracked ? untracked.split('\n').filter(Boolean) : []) {
        if (!changedPaths.includes(p)) changedPaths.push(p);
      }
      return {
        baseSha: spec.baseSha,
        treeSha,
        patchSha256,
        changedPaths: changedPaths.sort(),
        patch,
      };
    },

    async destroy() {
      try {
        await git(spec.repositoryPath, ['worktree', 'remove', '--force', root]);
      } catch {
        await rm(root, { force: true, recursive: true });
      }
    },
  });

  /** True when `root` exists and is a live git worktree. */
  async function isGitWorktree(root: string): Promise<boolean> {
    try {
      await git(root, ['rev-parse', '--git-dir']);
      return true;
    } catch {
      return false;
    }
  }

  return {
    async create(spec: WorkspaceSpec): Promise<WorkspacePort> {
      const root = join(baseDir, spec.workspaceId);
      await mkdir(baseDir, { recursive: true });
      if (spec.reuseExisting && (await isGitWorktree(root))) {
        return workspacePort(root, spec);
      }
      await rm(root, { force: true, recursive: true });
      const ref = spec.baseRef ?? spec.baseSha;
      await git(spec.repositoryPath, [
        'worktree',
        'add',
        '--detach',
        root,
        ref,
      ]);
      return workspacePort(root, spec);
    },
  };
}
