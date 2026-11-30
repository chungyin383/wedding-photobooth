import {readdirSync, readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';

export function localBindings() {
  const database = new DatabaseSync(':memory:');
  const migrations = new URL('../drizzle/', import.meta.url);
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    database.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  const objects = new Map();
  const completedResets = new Set();
  return {
    DB: {
      resetPhotobooth(id) {
        if (completedResets.has(id)) return;
        database.exec('BEGIN');
        try {
          database.exec("DELETE FROM prints; DELETE FROM generations; DELETE FROM uploads; DELETE FROM sqlite_sequence WHERE name = 'uploads'");
          database.exec('COMMIT');
        } catch (failure) {
          database.exec('ROLLBACK');
          throw failure;
        }
        objects.clear();
        completedResets.add(id);
      },
      prepare(query) {
        const statement = database.prepare(query);
        const bind = (...values) => ({
          first: () => statement.get(...values) ?? null,
          all: () => ({results:statement.all(...values)})
        });
        return {...bind(), bind};
      }
    },
    BUCKET: {
      put: (key, bytes) => objects.set(key, bytes),
      get: key => objects.has(key) ? {body:objects.get(key)} : null,
      delete: key => objects.delete(key)
    }
  };
}
