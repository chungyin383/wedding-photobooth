import {readdirSync, readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';

export function localBindings() {
  const database = new DatabaseSync(':memory:');
  const migrations = new URL('../drizzle/', import.meta.url);
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    database.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  const objects = new Map();
  return {
    DB: {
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
