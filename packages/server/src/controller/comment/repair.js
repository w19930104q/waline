const BaseRest = require('../rest.js');

module.exports = class CommentRepairController extends BaseRest {
  postAction() {
    const { url, offset, limit } = this.post();

    return this.runCore((core, ctx) => core.comment.repair({ url, offset, limit }, ctx));
  }
};
