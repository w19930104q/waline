const BaseRest = require('../rest.js');

module.exports = class extends BaseRest {
  postAction() {
    return this.runCore((core, ctx) =>
      core.auth.resetPassword(
        {
          token: this.post('token'),
          password: this.post('password'),
        },
        ctx,
      ),
    );
  }

  putAction() {
    if (!process.env.SMTP_HOST && !process.env.SMTP_SERVICE) return this.fail();

    return this.runCore((core, ctx) =>
      core.auth.requestPasswordReset({ email: this.post('email') }, ctx),
    );
  }
};
