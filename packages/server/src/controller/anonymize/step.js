const BaseRest = require('../rest.js');

module.exports = class AnonymizeStepController extends BaseRest {
  postAction() {
    return this.runCore((core, ctx) => core.anonymize.stepJob(this.post(), ctx));
  }
};
