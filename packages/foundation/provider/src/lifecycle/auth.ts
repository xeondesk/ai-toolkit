import { ProviderAuthenticationError } from '../errors/provider-authentication-error';
import type {
  ProviderAuthResult,
  ProviderLifecycleDescriptor,
  ProviderRequestHeaderOptions,
  ResolveProviderAuthOptions,
} from './types';

type AuthDescriptor = Pick<
  ProviderLifecycleDescriptor,
  'id' | 'auth' | 'userAgentSuffix'
>;

function readProcessEnv(): Record<string, string | undefined> {
  if (typeof process === 'undefined' || process?.env == null) {
    return {};
  }
  return process.env;
}

function isPresent(value: string | undefined): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Resolves provider credentials from explicit values or the environment.
 * Fails closed: when no alternative is satisfied a
 * `ProviderAuthenticationError` is thrown instead of sending unauthenticated
 * requests.
 */
export function resolveProviderAuth(
  descriptor: Pick<ProviderLifecycleDescriptor, 'id' | 'auth'>,
  options: ResolveProviderAuthOptions = {},
): ProviderAuthResult {
  const env = options.env ?? readProcessEnv();
  const merged: Record<string, string | undefined> = {
    ...env,
    ...options.credentials,
  };

  for (const alternative of descriptor.auth.alternatives) {
    if (alternative.length === 0) {
      continue;
    }
    if (!alternative.every(name => isPresent(merged[name]))) {
      continue;
    }

    const credentials: Record<string, string> = {};
    for (const name of alternative) {
      credentials[name] = merged[name] as string;
    }

    return {
      envVars: [...alternative],
      headers: {
        ...descriptor.auth.staticHeaders,
        ...descriptor.auth.headers(credentials),
      },
    };
  }

  throw new ProviderAuthenticationError({
    providerId: descriptor.id,
    envVarAlternatives: descriptor.auth.alternatives,
  });
}

/**
 * Builds the standard request headers: caller headers, then auth headers,
 * trace context, and the user-agent suffix. Auth and trace headers are
 * lifecycle-owned and cannot be overridden by caller headers.
 */
export function createProviderRequestHeaders(
  descriptor: AuthDescriptor,
  options: ProviderRequestHeaderOptions = {},
): Record<string, string> {
  const auth = resolveProviderAuth(descriptor, options);

  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    if (value !== undefined) {
      headers[name] = value;
    }
  }

  Object.assign(headers, auth.headers);

  if (options.traceparent !== undefined) {
    headers.traceparent = options.traceparent;
  }

  const userAgentParts = [
    headers['user-agent'],
    options.userAgent,
    descriptor.userAgentSuffix,
  ].filter(isPresent);
  if (userAgentParts.length > 0) {
    headers['user-agent'] = userAgentParts.join(' ');
  }

  return headers;
}
