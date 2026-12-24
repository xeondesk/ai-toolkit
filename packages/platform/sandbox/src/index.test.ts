import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createGitWorktreeBackend, resolveShellCommand } from './index';

const dirs: string[] = [];
function tmpdir_(): string {
  const d = mkdtempSync(join(tmpdir(), 'aitk-sandbox-test-'));
  dirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of dirs) rmSync(d, { force: true, recursive: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeRepo(): { repo: string; sha: string } {
  const repo = tmpdir_();
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 't@t']);
  git(repo, ['config', 'user.name', 't']);
  writeFileSync(join(repo, 'hello.txt'), 'hello\n');
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'app.ts'), 'export const x = 1;\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'init']);
  return { repo, sha: git(repo, ['rev-parse', 'HEAD']) };
}

describe('git worktree backend', () => {
  it('creates a workspace at baseSha, executes, and computes candidate identity', async () => {
    const { repo, sha } = makeRepo();
    const wsDir = tmpdir_();
    const backend = createGitWorktreeBackend({ workspacesDir: wsDir });
    const ws = await backend.create({
      workspaceId: 'task_1',
      repositoryPath: repo,
      baseSha: sha,
    });
    try {
      expect(ws.backend).toBe('git-worktree');
      expect(await ws.readFile('hello.txt')).toBe('hello\n');

      const res = await ws.exec('echo hi > new.txt && cat new.txt');
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain('hi');

      const entries = await ws.listDir('.');
      expect(entries.map(e => e.path)).toContain('new.txt');

      const id = await ws.candidateIdentity();
      expect(id.baseSha).toBe(sha);
      expect(id.treeSha).toMatch(/^[0-9a-f]{40}$/);
      expect(id.patchSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(id.changedPaths).toContain('new.txt');
      expect(id.patch).toContain('new.txt');
    } finally {
      await ws.destroy();
    }
    // Workspace dir removed.
    expect(existsSync(join(wsDir, 'task_1'))).toBe(false);
  });

  it('lists workspace paths as POSIX-relative paths', async () => {
    const { repo, sha } = makeRepo();
    const backend = createGitWorktreeBackend({ workspacesDir: tmpdir_() });
    const ws = await backend.create({
      workspaceId: 'task_posix',
      repositoryPath: repo,
      baseSha: sha,
    });
    try {
      const entries = await ws.listDir('src');
      expect(entries.map(e => e.path)).toEqual(['src/app.ts']);
      expect(entries.every(e => !e.path.includes('\\'))).toBe(true);
    } finally {
      await ws.destroy();
    }
  });

  it('rejects path escapes', async () => {
    const { repo, sha } = makeRepo();
    const backend = createGitWorktreeBackend({ workspacesDir: tmpdir_() });
    const ws = await backend.create({
      workspaceId: 'task_2',
      repositoryPath: repo,
      baseSha: sha,
    });
    try {
      await expect(ws.readFile('../outside.txt')).rejects.toThrow();
      await expect(ws.writeFile('/etc/evil', 'x')).rejects.toThrow();
    } finally {
      await ws.destroy();
    }
  });
});

describe('resolveShellCommand', () => {
  it('uses POSIX sh on Linux and macOS', () => {
    expect(resolveShellCommand('npm test', 'linux')).toEqual({
      file: 'sh',
      args: ['-c', 'npm test'],
    });
    expect(resolveShellCommand('npm test', 'darwin')).toEqual({
      file: 'sh',
      args: ['-c', 'npm test'],
    });
  });

  it('uses the Windows command interpreter on win32', () => {
    expect(
      resolveShellCommand('npm test', 'win32', { ComSpec: 'C:\\cmd.exe' }),
    ).toEqual({
      file: 'C:\\cmd.exe',
      args: ['/d', '/s', '/c', 'npm test'],
    });
    expect(resolveShellCommand('npm test', 'win32', {})).toEqual({
      file: 'cmd.exe',
      args: ['/d', '/s', '/c', 'npm test'],
    });
  });
});
