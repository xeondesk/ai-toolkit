import { InvalidArgumentError } from '../errors/invalid-argument-error';
import { NoSuchModelError } from '../errors/no-such-model-error';
import { createProviderLifecycle } from './lifecycle';
import type {
  ProviderLifecycle,
  ProviderLifecycleDescriptor,
  ProviderModelCapability,
  ProviderModelDescriptor,
  ProviderModelEntry,
  ProviderRegistry,
} from './types';

type NoSuchModelType = ConstructorParameters<typeof NoSuchModelError>[0]['modelType'];

const CAPABILITY_TO_MODEL_TYPE: Record<
  ProviderModelCapability,
  NoSuchModelType
> = {
  language: 'languageModel',
  embedding: 'embeddingModel',
  image: 'imageModel',
  speech: 'speechModel',
  transcription: 'transcriptionModel',
  reranking: 'rerankingModel',
  video: 'videoModel',
};

/**
 * Discovery registry over provider lifecycle descriptors. Provider and model
 * lookups fail closed: unknown providers return `undefined` from `get`, and
 * `getModel` throws `NoSuchModelError` for unknown models.
 */
export function createProviderRegistry(
  descriptors: Iterable<ProviderLifecycleDescriptor> = [],
): ProviderRegistry {
  const lifecycles = new Map<string, ProviderLifecycle>();

  const registry: ProviderRegistry = {
    register(descriptor) {
      if (descriptor.id.length === 0) {
        throw new InvalidArgumentError({
          argument: 'descriptor.id',
          message: 'Provider descriptor id must be a non-empty string.',
        });
      }
      if (lifecycles.has(descriptor.id)) {
        throw new InvalidArgumentError({
          argument: 'descriptor.id',
          message: `Provider "${descriptor.id}" is already registered.`,
        });
      }
      const seen = new Set<string>();
      for (const model of descriptor.models) {
        const key = `${model.capability}:${model.id}`;
        if (seen.has(key)) {
          throw new InvalidArgumentError({
            argument: 'descriptor.models',
            message: `Provider "${descriptor.id}" declares duplicate model "${model.id}" for capability "${model.capability}".`,
          });
        }
        seen.add(key);
      }

      lifecycles.set(descriptor.id, createProviderLifecycle(descriptor));
    },

    get(providerId) {
      return lifecycles.get(providerId);
    },

    list() {
      return Array.from(lifecycles.values(), lifecycle => lifecycle.descriptor);
    },

    models(capability) {
      const entries: Array<ProviderModelEntry> = [];
      for (const lifecycle of lifecycles.values()) {
        for (const model of lifecycle.descriptor.models) {
          if (capability === undefined || model.capability === capability) {
            entries.push({ providerId: lifecycle.descriptor.id, model });
          }
        }
      }
      return entries;
    },

    getModel(providerId, modelId, capability) {
      const lifecycle = lifecycles.get(providerId);
      if (lifecycle === undefined) {
        throw new NoSuchModelError({
          modelId,
          modelType:
            capability !== undefined
              ? CAPABILITY_TO_MODEL_TYPE[capability]
              : 'languageModel',
          message: `No such provider: ${providerId}`,
        });
      }

      const matches = lifecycle.descriptor.models.filter(
        model =>
          model.id === modelId &&
          (capability === undefined || model.capability === capability),
      );
      if (matches.length === 0) {
        throw new NoSuchModelError({
          modelId,
          modelType:
            capability !== undefined
              ? CAPABILITY_TO_MODEL_TYPE[capability]
              : 'languageModel',
          message: `No such model "${modelId}" on provider "${providerId}"${
            capability !== undefined ? ` for capability "${capability}"` : ''
          }.`,
        });
      }
      if (matches.length > 1) {
        throw new InvalidArgumentError({
          argument: 'capability',
          message: `Model "${modelId}" on provider "${providerId}" is exposed for multiple capabilities; specify a capability.`,
        });
      }

      return matches[0] as ProviderModelDescriptor;
    },
  };

  for (const descriptor of descriptors) {
    registry.register(descriptor);
  }

  return registry;
}
