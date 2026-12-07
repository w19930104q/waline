CREATE TABLE IF NOT EXISTS "wl_TwoFactorChallenge" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "challengeId" TEXT NOT NULL UNIQUE,
  "userId" TEXT NOT NULL,
  "sessionHash" TEXT NOT NULL,
  "operation" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "secret" TEXT,
  "otpauthUrl" TEXT,
  "previousSecret" TEXT,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "expiresAt" TEXT NOT NULL,
  "createdAt" TEXT DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TEXT DEFAULT CURRENT_TIMESTAMP,
  "claimedAt" TEXT,
  "committedAt" TEXT,
  "canceledAt" TEXT,
  "lastFailureAt" TEXT,
  "error" TEXT
);

CREATE INDEX IF NOT EXISTS "idx_two_factor_challenge_session"
  ON "wl_TwoFactorChallenge" ("userId", "sessionHash", "status");
