CREATE TABLE login_attempts (
  scope TEXT PRIMARY KEY,
  period INTEGER NOT NULL,
  attempts INTEGER NOT NULL
);
