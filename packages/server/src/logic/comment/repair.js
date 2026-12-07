const Base = require('../base.js');

module.exports = class CommentRepairLogic extends Base {
  postAction() {
    this.rules = {
      url: {
        string: true,
        required: true,
      },
      offset: {
        int: { min: 0 },
      },
      limit: {
        int: { min: 1, max: 500 },
      },
    };
  }
};
