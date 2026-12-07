const BaseRest = require('../rest.js');

module.exports = class extends BaseRest {
  getAction() {
    const input = this.get();

    return this.runCore((core, ctx) =>
      input.email
        ? core.auth.getTwoFactorStatus(input, ctx)
        : input.action === 'challenge' || input.challengeId
          ? core.auth.getTwoFactorChallenge(input, ctx)
          : core.auth.startTwoFactorChallenge(
              {
                operation: input.operation || (ctx.state.userInfo?.['2fa'] ? 'replace' : 'enable'),
              },
              ctx,
            ),
    );
  }

  postAction() {
    const input = this.post() ?? {};

    return this.runCore((core, ctx) => {
      switch (input.action) {
        case 'start': {
          return core.auth.startTwoFactorChallenge(input, ctx);
        }
        case 'confirm': {
          return core.auth.confirmTwoFactorChallenge(input, ctx);
        }
        case 'cancel': {
          return core.auth.cancelTwoFactorChallenge(input, ctx);
        }
        case 'recover': {
          return core.auth.recoverTwoFactorChallenge(input, ctx);
        }
        default: {
          if (input.challengeId) {
            return core.auth.confirmTwoFactorChallenge(input, ctx);
          }

          if (input.secret && input.code) {
            return core.auth.enableTwoFactor(input, ctx);
          }

          return core.auth.startTwoFactorChallenge(
            { operation: input.operation || (ctx.state.userInfo?.['2fa'] ? 'replace' : 'enable') },
            ctx,
          );
        }
      }
    });
  }
};
