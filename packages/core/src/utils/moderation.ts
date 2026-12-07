import type { WalineComment, WalineCommentStatusReason } from '../types.js';
import type { ContentPolicy } from './content-policy.js';
import { createContentPolicy } from './content-policy.js';
import type { CoreRuntime } from './runtime.js';

export const normalizeStatusReason = (
  value: WalineComment['statusReason'],
): WalineCommentStatusReason | undefined => {
  if (!value) return undefined;
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);

      return normalizeStatusReason(parsed as WalineComment['statusReason']);
    } catch {
      return undefined;
    }
  }

  return typeof value.source === 'string' ? value : undefined;
};

export interface Moderation {
  policy: ContentPolicy;
  reason: (
    source: WalineCommentStatusReason['source'],
    extra?: Partial<WalineCommentStatusReason>,
  ) => WalineCommentStatusReason;
}

/**
 * Shared moderation context: the compiled local content policy plus a factory for explainable
 * status reasons. Invalid policy entries are logged once here instead of failing comment creation.
 *
 * @param runtime The core runtime providing config, logger and clock.
 * @returns The compiled policy and the status reason factory.
 */
export const createModeration = (runtime: CoreRuntime): Moderation => {
  const { config, logger, now } = runtime;
  const policy = createContentPolicy(config.forbiddenWords ?? []);

  if (policy.errors.length) {
    logger.warn('Ignored invalid forbidden word expressions', policy.errors);
  }

  return {
    policy,
    reason: (source, extra = {}) => ({
      source,
      policyVersion: policy.version,
      at: now().toISOString(),
      ...extra,
    }),
  };
};
