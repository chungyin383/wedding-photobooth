CREATE TABLE uploads (
  id INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id BETWEEN 1 AND 999),
  photo_key TEXT NOT NULL,
  uploaded_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE prints (
  upload_id INTEGER NOT NULL REFERENCES uploads(id),
  effect INTEGER NOT NULL CHECK (effect BETWEEN 1 AND 3),
  photo_key TEXT NOT NULL,
  printed INTEGER NOT NULL DEFAULT 0 CHECK (printed IN (0, 1)),
  PRIMARY KEY (upload_id, effect)
);
