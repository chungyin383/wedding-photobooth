ALTER TABLE uploads ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1));
--> statement-breakpoint
CREATE TABLE generations (
  upload_id INTEGER NOT NULL REFERENCES uploads(id),
  effect INTEGER NOT NULL CHECK (effect BETWEEN 1 AND 3),
  photo_key TEXT NOT NULL UNIQUE,
  ready_at INTEGER NOT NULL,
  PRIMARY KEY (upload_id, effect)
);
