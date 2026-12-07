const BaseRest = require('../rest.js');

module.exports = class AnonymizePreviewController extends BaseRest {
  getAction() {
    return this.runCore((core, ctx) => core.anonymize.preview(this.get(), ctx));
  }
};
