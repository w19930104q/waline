const Base = require('../base.js');

module.exports = class extends Base {
  postAction() {
    this.rules = {
      token: {
        required: true,
      },
      password: {
        required: true,
      },
    };
  }

  async putAction() {
    this.rules = {
      email: {
        required: true,
      },
    };
  }
};
