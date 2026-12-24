import { AITOOLKITError } from '../errors/ai-toolkit-error';
import { APICallError } from '../errors/api-call-error';
import { EmptyResponseBodyError } from '../errors/empty-response-body-error';
import { getErrorMessage } from '../errors/get-error-message';
import { InvalidResponseDataError } from '../errors/invalid-response-data-error';
import { JSONParseError } from '../errors/json-parse-error';
import { LoadAPIKeyError } from '../errors/load-api-key-error';
import { LoadSettingError } from '../errors/load-setting-error';
import { NoContentGeneratedError } from '../errors/no-content-generated-error';
import { ProviderAuthenticationError } from '../errors/provider-authentication-error';

export type ProviderErrorCategory =
  | 'authentication'
  | 'configuration'
  | 'rate_limit'
  | 'invalid_request'
  | 'invalid_response'
  | 'timeout'
  | 'conflict'
  | 'server'
  | 'network'
  | 'aborted'
  | 'unknown';

export interface ProviderErrorClassification {
  category: ProviderErrorCategory;
  retryable: boolean;
  message: string;
  statusCode?: number;
  name?: string;
}

type ErrorShape = {
  name?: unknown;
  code?: unknown;
  statusCode?: unknown;
};

const TIMEOUT_CODES = new Set([
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

const NETWORK_CODES = new Set([
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'UND_ERR_SOCKET',
]);

function classifyStatusCode(statusCode: number): {
  category: ProviderErrorCategory;
  retryable: boolean;
} {
  if (statusCode === 401 || statusCode === 403) {
    return { category: 'authentication', retryable: false };
  }
  if (statusCode === 429) {
    return { category: 'rate_limit', retryable: true };
  }
  if (statusCode === 408) {
    return { category: 'timeout', retryable: true };
  }
  if (statusCode === 409) {
    return { category: 'conflict', retryable: true };
  }
  if (statusCode >= 500) {
    return { category: 'server', retryable: true };
  }
  if (statusCode >= 400) {
    return { category: 'invalid_request', retryable: false };
  }
  return { category: 'unknown', retryable: false };
}

function classifyAiToolkitError(error: AITOOLKITError): {
  category: ProviderErrorCategory;
  retryable: boolean;
} {
  if (ProviderAuthenticationError.isInstance(error)) {
    return { category: 'authentication', retryable: false };
  }
  if (
    LoadAPIKeyError.isInstance(error) ||
    LoadSettingError.isInstance(error)
  ) {
    return { category: 'configuration', retryable: false };
  }
  if (
    InvalidResponseDataError.isInstance(error) ||
    EmptyResponseBodyError.isInstance(error) ||
    NoContentGeneratedError.isInstance(error) ||
    JSONParseError.isInstance(error)
  ) {
    return { category: 'invalid_response', retryable: false };
  }
  return { category: 'invalid_request', retryable: false };
}

function result(
  category: ProviderErrorCategory,
  retryable: boolean,
  message: string,
  extra: { statusCode?: number; name?: string } = {},
): ProviderErrorClassification {
  const classification: ProviderErrorClassification = {
    category,
    retryable,
    message,
  };
  if (extra.statusCode !== undefined) {
    classification.statusCode = extra.statusCode;
  }
  if (extra.name !== undefined) {
    classification.name = extra.name;
  }
  return classification;
}

/**
 * Normalizes any provider failure into a stable category and retry signal.
 * Transport-level failures (status codes, aborts, network errors) and
 * AI TOOLKIT error types are classified; anything else is `unknown`.
 */
export function classifyProviderError(
  error: unknown,
): ProviderErrorClassification {
  const message = getErrorMessage(error);
  const name =
    error != null &&
    typeof error === 'object' &&
    typeof (error as ErrorShape).name === 'string'
      ? ((error as ErrorShape).name as string)
      : undefined;

  if (APICallError.isInstance(error)) {
    const byStatus =
      error.statusCode != null
        ? classifyStatusCode(error.statusCode)
        : ({ category: 'unknown', retryable: error.isRetryable } as const);

    return result(byStatus.category, error.isRetryable, message, {
      statusCode: error.statusCode,
      name,
    });
  }

  if (name === 'AbortError') {
    return result('aborted', false, message, { name });
  }
  if (name === 'TimeoutError') {
    return result('timeout', true, message, { name });
  }

  const code =
    error != null &&
    typeof error === 'object' &&
    typeof (error as ErrorShape).code === 'string'
      ? ((error as ErrorShape).code as string)
      : undefined;
  if (code !== undefined) {
    if (TIMEOUT_CODES.has(code)) {
      return result('timeout', true, message, { name });
    }
    if (NETWORK_CODES.has(code)) {
      return result('network', true, message, { name });
    }
  }

  if (AITOOLKITError.isInstance(error)) {
    const classified = classifyAiToolkitError(error);
    return result(classified.category, classified.retryable, message, { name });
  }

  if (name === 'TypeError' && /fetch|network|socket|connect/i.test(message)) {
    return result('network', true, message, { name });
  }

  return result('unknown', false, message, { name });
}
