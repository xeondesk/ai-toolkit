import { AITOOLKITError } from './ai-toolkit-error';

const name = 'AI_ProviderAuthenticationError';
const marker = `vercel.ai.error.${name}`;
const _symbol = Symbol.for(marker);

/**
 * Thrown when a provider has no usable credentials. Failures list only the
 * environment variable names that were checked, never credential values.
 */
export class ProviderAuthenticationError extends AITOOLKITError {
  readonly providerId: string;
  readonly envVarAlternatives: ReadonlyArray<ReadonlyArray<string>>;

  constructor({
    providerId,
    envVarAlternatives,
    message = `Provider "${providerId}" has no credentials. Set one of: ${envVarAlternatives
      .map(alternative => alternative.join(' + '))
      .join(' | ')}`,
  }: {
    providerId: string;
    envVarAlternatives: ReadonlyArray<ReadonlyArray<string>>;
    message?: string;
  }) {
    super({ name, message });

    this.providerId = providerId;
    this.envVarAlternatives = envVarAlternatives;
  }

  static isInstance(error: unknown): error is ProviderAuthenticationError {
    return AITOOLKITError.hasMarker(error, marker);
  }
}
