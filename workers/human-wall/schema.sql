CREATE TABLE IF NOT EXISTS wall_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  birth_date TEXT NOT NULL,
  edit_hash TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS wall_entry_edits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id INTEGER NOT NULL REFERENCES wall_entries(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  birth_date TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS wall_entry_edits_entry
  ON wall_entry_edits(entry_id, id);