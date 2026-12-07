/* oxlint-disable typescript/explicit-module-boundary-types, typescript/explicit-function-return-type, typescript/strict-boolean-expressions, typescript/no-unnecessary-type-assertion */
import type { WalineContext, WalineCore } from '@waline/core';

type TwoFactorQuery = Record<string, string | string[]>;
type TwoFactorBody = Record<string, unknown>;

export const handleTwoFactorGet = (
  core: WalineCore,
  context: WalineContext,
  input: TwoFactorQuery,
) => {
  if (input.email) {
    return core.auth.getTwoFactorStatus(input as never, context);
  }

  if (input.action === 'challenge' || input.challengeId) {
    return core.auth.getTwoFactorChallenge(input as never, context);
  }

  const operation =
    typeof input.operation === 'string'
      ? input.operation
      : context.state.userInfo?.['2fa']
        ? 'replace'
        : 'enable';

  return core.auth.startTwoFactorChallenge({ operation }, context);
};

export const dispatchTwoFactorPost = (
  core: WalineCore,
  context: WalineContext,
  input: TwoFactorBody,
) => {
  switch (input.action) {
    case 'start': {
      return core.auth.startTwoFactorChallenge(input as never, context);
    }
    case 'confirm': {
      return core.auth.confirmTwoFactorChallenge(input as never, context);
    }
    case 'cancel': {
      return core.auth.cancelTwoFactorChallenge(input as never, context);
    }
    case 'recover': {
      return core.auth.recoverTwoFactorChallenge(input as never, context);
    }
    default: {
      if (input.challengeId) {
        return core.auth.confirmTwoFactorChallenge(input as never, context);
      }

      if (input.secret && input.code) {
        return core.auth.enableTwoFactor(input as never, context);
      }

      return core.auth.startTwoFactorChallenge(
        {
          operation:
            typeof input.operation === 'string'
              ? input.operation
              : context.state.userInfo?.['2fa']
                ? 'replace'
                : 'enable',
        },
        context,
      );
    }
  }
};
