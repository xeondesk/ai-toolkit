export interface GitRemoteIdentity {
  provider: string;
  owner: string;
  name: string;
  repositoryId: string;
}

export interface GitRepositoryLike {
  rootPath: string;
  commit?: string;
  branch?: string;
  remotes: Array<{ name?: string; fetchUrl?: string; pushUrl?: string }>;
}

export interface GitRepositorySuggestion {
  repositoryId?: string;
  provider: string;
  owner?: string;
  name?: string;
  baseSha?: string;
  targetBranch?: string;
}

/**
 * Parses common git remote URL forms into repository coordinates:
 * `git@host:owner/name.git`, `https://host/owner/name.git`,
 * `ssh://git@host/owner/name(.git)`, and local paths (provider `local`).
 */
export function parseGitRemote(url: string): GitRemoteIdentity | undefined {
  const trimmed = url.trim();
  if (!trimmed) return undefined;
  let host: string | undefined;
  let path: string | undefined;

  const scp = trimmed.match(/^(?:[^@/]+@)?([^:/]+):(.+)$/);
  const scheme = trimmed.match(/^[a-z][a-z0-9+.-]*:\/\/([^/]+)\/(.+)$/i);
  if (scheme) {
    host = scheme[1].replace(/^[^@]*@/, '').replace(/:\d+$/, '');
    path = scheme[2];
  } else if (scp && !/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    host = scp[1];
    path = scp[2];
  } else if (trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmed)) {
    const name = trimmed
      .replace(/[\\/]+$/, '')
      .split(/[\\/]/)
      .pop()
      ?.replace(/\.git$/i, '');
    return name
      ? {
          provider: 'local',
          owner: 'local',
          name,
          repositoryId: `local/${name}`,
        }
      : undefined;
  }
  if (!host || !path) return undefined;
  const segments = path
    .replace(/\.git$/i, '')
    .split('/')
    .filter(Boolean);
  if (segments.length < 2) return undefined;
  const name = segments[segments.length - 1];
  const owner = segments.slice(0, -1).join('/');
  const provider = /github/i.test(host)
    ? 'github'
    : host.toLowerCase() || 'git';
  return {
    provider,
    owner,
    name,
    repositoryId: `${provider}:${owner}/${name}`,
  };
}

function chooseRemote(
  remotes: GitRepositoryLike['remotes'],
): { name?: string; fetchUrl?: string; pushUrl?: string } | undefined {
  return (
    remotes.find(r => r.name === 'origin') ??
    remotes.find(r => Boolean(r.fetchUrl || r.pushUrl)) ??
    remotes[0]
  );
}

export function suggestRepositoryFromGit(
  repository: GitRepositoryLike | undefined,
): GitRepositorySuggestion {
  const fallback: GitRepositorySuggestion = { provider: 'github' };
  if (!repository) return fallback;
  const remote = chooseRemote(repository.remotes);
  const identity = remote
    ? parseGitRemote(remote.fetchUrl ?? remote.pushUrl ?? '')
    : undefined;
  return {
    repositoryId: identity?.repositoryId,
    provider: identity?.provider ?? fallback.provider,
    owner: identity?.owner,
    name: identity?.name,
    baseSha: repository.commit,
    targetBranch: repository.branch,
  };
}
