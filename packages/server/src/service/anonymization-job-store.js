const JOB_TABLE = 'AnonymizationJob';

const parseJobRow = (row) => {
  if (!row?.payload) {
    return;
  }

  try {
    return JSON.parse(row.payload);
  } catch {
    return;
  }
};

/**
 * Durable checkpoint store for administrator-led anonymization jobs.
 *
 * The complete job state (candidate snapshot, cursor, counts and preview) is kept as JSON in one
 * row. Top-level columns make the latest job for a user easy to query; the payload is the source of
 * truth for resuming a batch.
 */
module.exports = class DbAnonymizationJobStore {
  constructor(controller) {
    this.controller = controller;
    this.storage = null;
    this.model = null;
    this.ready = null;
  }

  async init() {
    if (!this.ready) {
      this.storage = this.controller.getModel(JOB_TABLE);
      this.model = this.storage.model(JOB_TABLE);
      this.ready = this.ensureTable();
    }

    return this.ready;
  }

  async ensureTable() {
    const storageType = this.controller.config('storage');
    const prefix = this.model.tablePrefix || 'wl_';
    const table = `${prefix}${JOB_TABLE}`;

    if (storageType === 'sqlite') {
      await this.model.db().execute(`
        CREATE TABLE IF NOT EXISTS "${table}" (
          "id" INTEGER PRIMARY KEY AUTOINCREMENT,
          "jobId" TEXT NOT NULL UNIQUE,
          "userId" TEXT,
          "status" TEXT NOT NULL,
          "payload" TEXT NOT NULL,
          "createdAt" DATETIME DEFAULT (datetime('now', 'localtime')),
          "updatedAt" DATETIME DEFAULT (datetime('now', 'localtime'))
        )
      `);
      await this.model
        .db()
        .execute(
          `CREATE INDEX IF NOT EXISTS "idx_anonymization_job_user" ON "${table}" ("userId")`,
        );
      return;
    }

    if (storageType === 'mysql' || storageType === 'tidb') {
      await this.model.db().execute(`
        CREATE TABLE IF NOT EXISTS \`${table}\` (
          \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
          \`jobId\` VARCHAR(64) NOT NULL UNIQUE,
          \`userId\` VARCHAR(64) NULL,
          \`status\` VARCHAR(32) NOT NULL,
          \`payload\` MEDIUMTEXT NOT NULL,
          \`createdAt\` DATETIME DEFAULT CURRENT_TIMESTAMP,
          \`updatedAt\` DATETIME DEFAULT CURRENT_TIMESTAMP,
          INDEX \`idx_anonymization_job_user\` (\`userId\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
      return;
    }

    if (storageType === 'postgresql') {
      await this.model.db().execute(`
        CREATE TABLE IF NOT EXISTS "${table}" (
          "id" SERIAL PRIMARY KEY,
          "jobId" VARCHAR(64) NOT NULL UNIQUE,
          "userId" VARCHAR(64),
          "status" VARCHAR(32) NOT NULL,
          "payload" JSONB NOT NULL,
          "createdAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);
      await this.model
        .db()
        .execute(
          `CREATE INDEX IF NOT EXISTS "idx_anonymization_job_user" ON "${table}" ("userId")`,
        );
    }
  }

  async create(job) {
    await this.init();
    const now = new Date();
    await this.storage.add({
      jobId: job.id,
      userId: String(job.userId),
      status: job.status,
      payload: JSON.stringify(job),
      createdAt: now,
      updatedAt: now,
    });

    return job;
  }

  async get(id) {
    await this.init();
    const rows = await this.storage.select({ jobId: id }, { limit: 1 });

    return parseJobRow(rows[0]);
  }

  async update(id, patch) {
    await this.init();
    const current = await this.get(id);

    if (!current) {
      const error = new Error(`Anonymization job ${id} not found`);
      error.code = 'ANONYMIZATION_JOB_NOT_FOUND';
      throw error;
    }

    const next = { ...current, ...patch, id };
    await this.storage.update(
      {
        jobId: id,
        userId: String(next.userId),
        status: next.status,
        payload: JSON.stringify(next),
        updatedAt: new Date(next.updatedAt),
      },
      { jobId: id },
    );

    return next;
  }

  async findLatestByUser(userId) {
    await this.init();
    const rows = await this.storage.select(
      { userId: String(userId) },
      { desc: 'createdAt', limit: 1 },
    );

    return parseJobRow(rows[0]);
  }
};
