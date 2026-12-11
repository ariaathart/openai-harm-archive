const PAGE_SIZE = 48;
const ALLOWED_ORIGINS = new Set(["https://ariaathart.github.io"]);

function cors(request) {
  const origin = request.headers.get("Origin");
  const allow = ALLOWED_ORIGINS.has(origin) ? origin : "https://ariaathart.github.io";
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET,POST,PATCH,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function json(request, body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...cors(request)
    }
  });
}

function readCursor(value) {
  if (value === null) return null;
  const cursor = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(cursor) ? cursor : NaN;
}

function isBirthDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  if (value < "0001-01-01" || value > new Date().toISOString().slice(0, 10)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function cleanName(value) {
  return typeof value === "string" ? value.trim().replace(/\s+/gu, " ") : "";
}

async function hashToken(token) {
  if (typeof token !== "string" || token.length < 20 || token.length > 200) return null;
  const bytes = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

async function listEntries(request, env, url) {
  const before = readCursor(url.searchParams.get("before"));
  const through = readCursor(url.searchParams.get("through"));
  const revision = readCursor(url.searchParams.get("revision")) ?? (through === null ? null : 0);

  if ([before, through, revision].some(Number.isNaN)) {
    return json(request, { error: "This wall link is invalid." }, 400);
  }

  const upper = Math.min(
    through ?? Number.MAX_SAFE_INTEGER,
    before === null ? Number.MAX_SAFE_INTEGER : before - 1
  );

  const { results = [] } = await env.DB.prepare(`
    WITH cutoff AS (
      SELECT COALESCE(?, (SELECT MAX(id) FROM wall_entry_edits), 0) AS revision
    )
    SELECT entry.id,
           COALESCE(edit.name, entry.name) AS name,
           COALESCE(edit.birth_date, entry.birth_date) AS birthDate,
           cutoff.revision
    FROM wall_entries AS entry
    CROSS JOIN cutoff
    LEFT JOIN wall_entry_edits AS edit ON edit.id = (
      SELECT id
      FROM wall_entry_edits
      WHERE entry_id = entry.id AND id <= cutoff.revision
      ORDER BY id DESC
      LIMIT 1
    )
    WHERE entry.id <= ?
    ORDER BY entry.id DESC
    LIMIT ?
  `).bind(revision, upper, PAGE_SIZE + 1).all();

  const entries = results.slice(0, PAGE_SIZE).map(({ id, name, birthDate }) => ({
    id, name, birthDate
  }));

  return json(request, {
    entries,
    through: through ?? entries[0]?.id ?? 0,
    revision: results[0]?.revision ?? revision ?? 0,
    nextCursor: results.length > PAGE_SIZE ? entries.at(-1).id : null
  });
}

async function writeEntry(request, env) {
  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    return json(request, { error: "Send your name and date of birth as JSON." }, 415);
  }

  const body = await request.json().catch(() => null);
  if (!body) return json(request, { error: "Enter a name and a valid date of birth." }, 400);

  const name = cleanName(body.name);
  const birthDate = body.birthDate;

  if (!name || name.length > 64 || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name)) {
    return json(request, { error: "Enter a name between 1 and 64 characters." }, 400);
  }

  if (!isBirthDate(birthDate)) {
    return json(request, { error: "Enter a valid date of birth." }, 400);
  }

  const tokenHash = await hashToken(body.editToken);
  if (!tokenHash) return json(request, { error: "This edit key is invalid." }, 400);

  if (request.method === "PATCH") {
    const id = Number(body.id);
    if (!Number.isSafeInteger(id) || id < 1) {
      return json(request, { error: "Choose an entry to edit." }, 400);
    }

    const row = await env.DB.prepare(
      "SELECT edit_hash FROM wall_entries WHERE id = ?"
    ).bind(id).first();

    if (!row || row.edit_hash !== tokenHash) {
      return json(request, { error: "You don’t have permission to edit this entry." }, 403);
    }

    const updated = await env.DB.prepare(`
      INSERT INTO wall_entry_edits (entry_id, name, birth_date)
      VALUES (?, ?, ?)
      RETURNING entry_id AS id, name, birth_date AS birthDate, id AS revision
    `).bind(id, name, birthDate).first();

    return json(request, {
      entry: { id: updated.id, name: updated.name, birthDate: updated.birthDate },
      revision: updated.revision
    });
  }

  const inserted = await env.DB.prepare(`
    INSERT INTO wall_entries (name, birth_date, edit_hash)
    VALUES (?, ?, ?)
    RETURNING id, name, birth_date AS birthDate
  `).bind(name, birthDate, tokenHash).first();

  return json(request, { entry: inserted, added: true }, 201);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors(request) });
    }

    const url = new URL(request.url);

    if (url.pathname !== "/wall") {
      return json(request, { error: "Not found." }, 404);
    }

    if (request.method === "GET") return listEntries(request, env, url);
    if (request.method === "POST" || request.method === "PATCH") return writeEntry(request, env);

    return json(request, { error: "Method not allowed." }, 405);
  }
};