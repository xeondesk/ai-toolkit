import { describe, expect, it } from 'vitest';
import { parseGitRemote, suggestRepositoryFromGit } from './git';

describe('parseGitRemote', () => {
  it('parses https, ssh, and scp-style remotes', () => {
    expect(parseGitRemote('https://github.com/acme/service.git')).toEqual({
      provider: 'github',
      owner: 'acme',
      name: 'service',
      repositoryId: 'github:acme/service',
    });
    expect(parseGitRemote('git@github.com:acme/service.git')).toEqual({
      provider: 'github',
      owner: 'acme',
      name: 'service',
      repositoryId: 'github:acme/service',
    });
    expect(parseGitRemote('ssh://git@github.com/acme/service')).toEqual({
      provider: 'github',
      owner: 'acme',
      name: 'service',
      repositoryId: 'github:acme/service',
    });
  });

  it('supports nested owners and self-hosted hosts', () => {
    expect(
      parseGitRemote('https://git.example.com/platform/infra/service.git'),
    ).toEqual({
      provider: 'git.example.com',
      owner: 'platform/infra',
      name: 'service',
      repositoryId: 'git.example.com:platform/infra/service',
    });
  });

  it('treats local paths as local repositories', () => {
    expect(parseGitRemote('/srv/git/service.git')).toEqual({
      provider: 'local',
      owner: 'local',
      name: 'service',
      repositoryId: 'local/service',
    });
  });

  it('returns undefined for unusable remotes', () => {
    expect(parseGitRemote('')).toBeUndefined();
    expect(parseGitRemote('https://github.com/onlyowner')).toBeUndefined();
    expect(parseGitRemote('not a remote')).toBeUndefined();
  });
});

describe('suggestRepositoryFromGit', () => {
  it('prefers origin and carries commit and branch', () => {
    const suggestion = suggestRepositoryFromGit({
      rootPath: '/repo',
      commit: 'a'.repeat(40),
      branch: 'feature/x',
      remotes: [
        { name: 'upstream', fetchUrl: 'https://github.com/upstream/app.git' },
        { name: 'origin', fetchUrl: 'git@github.com:acme/app.git' },
      ],
    });
    expect(suggestion).toEqual({
      repositoryId: 'github:acme/app',
      provider: 'github',
      owner: 'acme',
      name: 'app',
      baseSha: 'a'.repeat(40),
      targetBranch: 'feature/x',
    });
  });

  it('falls back gracefully without a repository or remote', () => {
    expect(suggestRepositoryFromGit(undefined)).toEqual({
      provider: 'github',
    });
    expect(
      suggestRepositoryFromGit({ rootPath: '/repo', remotes: [] }),
    ).toEqual({ provider: 'github' });
  });
});
