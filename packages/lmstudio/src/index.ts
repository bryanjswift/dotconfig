/**
 * LM Studio on `ncase` as the `lmstudio` provider.
 *
 * Models come from LM Studio's native `GET /api/v1/models`, which reports
 * what the OpenAI-compatible `/v1/models` doesn't: each loaded instance's
 * context length, image input, and allowed reasoning settings. Only loaded
 * instances are listed, because an unloaded model's context length isn't
 * known until LM Studio loads it. Embedding and decision models are skipped.
 *
 * The list is fetched once while pi starts, so `pi --list-models` and
 * `pi -p` see it, and again whenever pi refreshes model catalogs. If the
 * server can't be reached the provider lists no models.
 *
 * The host is `ncase.home.arpa` rather than `ncase.local`: macOS sends
 * Bonjour queries for `.local` names, and the unanswered IPv6 query delays
 * every lookup by 5 seconds.
 *
 * LM Studio validates `reasoning_effort` against `none`, `minimal`, `low`,
 * `medium`, `high` and `xhigh`, and returns reasoning as
 * `reasoning_content`. pi's defaults for an unrecognised host (`store`,
 * `max_completion_tokens`, streamed usage) all work, so no `compat`
 * overrides are set.
 */

import {isRecord} from '@dotconfig/shared/is-record';
import type {ThinkingLevelMap} from '@earendil-works/pi-ai';
import type {
  ExtensionAPI,
  ProviderModelConfig,
} from '@earendil-works/pi-coding-agent';

const PROVIDER_ID = 'lmstudio';
const SERVER_URL = 'http://ncase.home.arpa:1234';
/** The server answers in tens of milliseconds; this bounds startup when it's off. */
const STARTUP_TIMEOUT_MS = 1_000;

const REASONING_OPTIONS = [
  'off',
  'on',
  'low',
  'medium',
  'high',
  'xhigh',
] as const;
type ReasoningOption = (typeof REASONING_OPTIONS)[number];
const isReasoningOption = (value: unknown): value is ReasoningOption =>
  REASONING_OPTIONS.some((option) => option === value);

const MODEL_TYPES = ['llm', 'embedding', 'decision'] as const;
type ModelType = (typeof MODEL_TYPES)[number];
const isModelType = (value: unknown): value is ModelType =>
  MODEL_TYPES.some((type) => type === value);

interface LmStudioModel {
  type: ModelType;
  key: string;
  display_name: string;
  loaded_instances: Array<{
    id: string;
    config: {context_length: number};
  }>;
  capabilities?: {
    vision?: boolean;
    reasoning?: {allowed_options: ReasoningOption[]};
  };
}

type LoadedInstance = LmStudioModel['loaded_instances'][number];

/** The loaded instance `value` describes, as a list of none or one. */
function toLoadedInstances(value: unknown): LoadedInstance[] {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    !isRecord(value.config) ||
    typeof value.config.context_length !== 'number'
  ) {
    return [];
  }
  return [
    {id: value.id, config: {context_length: value.config.context_length}},
  ];
}

/** The capabilities `value` describes; reasoning options LM Studio adds later are left out. */
function toCapabilities(value: unknown): LmStudioModel['capabilities'] {
  if (!isRecord(value)) return undefined;
  const reasoning = value.reasoning;
  return {
    ...(typeof value.vision === 'boolean' ? {vision: value.vision} : {}),
    ...(isRecord(reasoning) && Array.isArray(reasoning.allowed_options)
      ? {
          reasoning: {
            allowed_options:
              reasoning.allowed_options.filter(isReasoningOption),
          },
        }
      : {}),
  };
}

/**
 * The model `value` describes, as a list of none or one: a model missing a
 * field this extension reads is left out.
 */
function toLmStudioModels(value: unknown): LmStudioModel[] {
  if (
    !isRecord(value) ||
    !isModelType(value.type) ||
    typeof value.key !== 'string' ||
    typeof value.display_name !== 'string' ||
    !Array.isArray(value.loaded_instances)
  ) {
    return [];
  }
  const capabilities = toCapabilities(value.capabilities);
  return [
    {
      type: value.type,
      key: value.key,
      display_name: value.display_name,
      loaded_instances: value.loaded_instances.flatMap(toLoadedInstances),
      ...(capabilities ? {capabilities} : {}),
    },
  ];
}

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh'] as const;

/**
 * Offers only the levels LM Studio lists for the model. A model without
 * `"off"` can't stop reasoning (LM Studio accepts `none` and ignores it),
 * so pi's `off` is hidden for it.
 */
function thinkingLevelMap(allowed: ReasoningOption[]): ThinkingLevelMap {
  const map: ThinkingLevelMap = {
    off: allowed.includes('off') ? 'none' : null,
    minimal: null,
  };
  for (const level of EFFORT_LEVELS) {
    map[level] = allowed.includes(level) ? level : null;
  }
  // Untested: no model on the server reports on/off reasoning only.
  if (
    allowed.includes('on') &&
    !EFFORT_LEVELS.some((l) => allowed.includes(l))
  ) {
    map.medium = 'medium';
  }
  return map;
}

function toPiModels(models: LmStudioModel[]): ProviderModelConfig[] {
  return models
    .filter((model) => model.type === 'llm')
    .flatMap((model) =>
      model.loaded_instances.map((instance): ProviderModelConfig => {
        const allowed = model.capabilities?.reasoning?.allowed_options ?? [];
        const contextWindow = instance.config.context_length;
        const name =
          model.loaded_instances.length > 1
            ? `${model.display_name} (${instance.id})`
            : model.display_name;
        return {
          id: instance.id,
          name,
          reasoning: allowed.length > 0,
          ...(allowed.length > 0 && {
            thinkingLevelMap: thinkingLevelMap(allowed),
          }),
          input: model.capabilities?.vision ? ['text', 'image'] : ['text'],
          cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0},
          contextWindow,
          // Reasoning and the answer share the output budget, and the
          // server stops when the context is full anyway.
          maxTokens: contextWindow,
        };
      }),
    );
}

async function fetchModels(
  signal: AbortSignal,
): Promise<ProviderModelConfig[]> {
  const response = await fetch(`${SERVER_URL}/api/v1/models`, {signal});
  if (!response.ok) {
    throw new Error(`LM Studio returned HTTP ${response.status}`);
  }
  const payload: unknown = await response.json();
  if (!isRecord(payload) || !Array.isArray(payload.models)) {
    throw new Error('LM Studio returned no list of models');
  }
  return toPiModels(payload.models.flatMap(toLmStudioModels));
}

export default async function (pi: ExtensionAPI): Promise<void> {
  let latest: ProviderModelConfig[] = [];
  try {
    latest = await fetchModels(AbortSignal.timeout(STARTUP_TIMEOUT_MS));
  } catch {
    // Server off or unreachable: start with no models.
  }

  pi.registerProvider(PROVIDER_ID, {
    name: 'LM Studio (ncase)',
    baseUrl: `${SERVER_URL}/v1`,
    // No token is configured on the server; pi needs a value to treat
    // the provider as authenticated.
    apiKey: 'lm-studio',
    api: 'openai-completions',
    models: latest,
    async refreshModels({allowNetwork, signal}) {
      if (!allowNetwork) {
        return latest;
      }
      try {
        latest = await fetchModels(signal);
      } catch {
        if (signal.aborted) {
          return latest;
        }
        latest = [];
      }
      return latest;
    },
  });
}
