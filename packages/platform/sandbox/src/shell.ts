/**
 * Cross-platform shell invocation for workspace command execution. Linux and
 * macOS use POSIX `sh -c`; Windows uses the system command interpreter
 * (`cmd.exe /d /s /c`) because `sh` is not guaranteed to exist there.
 */
export interface ShellInvocation {
  file: string;
  args: string[];
}

export function resolveShellCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): ShellInvocation {
  if (platform === 'win32') {
    return {
      file: env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', command],
    };
  }
  return { file: 'sh', args: ['-c', command] };
}
