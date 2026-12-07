const BaseRest = require('../rest.js');

module.exports = class AnonymizeJobsController extends BaseRest {
  getAction() {
    const input = this.get();

    return this.runCore((core, ctx) =>
      input.jobId
        ? core.anonymize.getJob({ jobId: input.jobId }, ctx)
        : core.anonymize.getJobByUser({ userId: input.userId }, ctx),
    );
  }

  postAction() {
    return this.runCore((core, ctx) => core.anonymize.createJob(this.post(), ctx));
  }
};
