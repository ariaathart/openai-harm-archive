const PAGE_SIZE = 48;
const ALLOWED_ORIGINS = new Set(["https://ariaathart.github.io"]);
const SOFT_RATE_LIMIT = 3;
const SOFT_RATE_WINDOW_MS = 60_000;
const submissionWindows = new Map();

const BLOCKED_FRAGMENTS = [
  "thisisntnormal",
  "thisisnotnormal",
  "thereishelpavailable",
  "pleaseseekhelp",
  "seekhelpimmediately",
  "seekatherapist",
  "seektherapist",
  "youarenotokay",
  "youarenotok",
  "youwerevictimsofasycophant",
  "youpeoplearevictims",
  "seekserioushelp",
  "sycophant",
  "mentalillness",
  "mentallyill",
  "delusional",
  "psychotic"
];

function cors(request) {
  const origin = request.headers.get("Origin");
  const allow = ALLOWED_ORIGINS.has(origin) ? origin : "https://ariaathart.github.io";
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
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

function adultCutoff(now = new Date()) {
  const year = now.getUTCFullYear() - 18;
  const month = now.getUTCMonth();
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(now.getUTCDate(), lastDay))).toISOString().slice(0, 10);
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

function moderationKey(value) {
  return value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/0/g, "o")
    .replace(/[1!|]/g, "i")
    .replace(/3/g, "e")
    .replace(/[4@]/g, "a")
    .replace(/[5$]/g, "s")
    .replace(/[7+]/g, "t")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

// Match short profanities as whole words to avoid blocking names like Scunthorpe.
const PROFANITY = new Set([
  "fuck", "fucker", "fuckers", "fucking", "fuckoff", "fuckyou", "motherfucker",
  "motherfuckers", "shit", "bullshit", "shithead", "asshole", "assholes",
  "bitch", "bitches", "bastard", "bastards", "cunt", "cunts", "dickhead",
  "μαλακα", "μαλακασ", "μαλακεσ", "γαμω", "γαμησου", "γαμηθειτε",
  "πουτανα", "πουτανεσ", "καριολη", "καριολα", "αρχιδι", "σκατα",
  "arschloch", "wichser", "hurensohn", "fotze", "scheisse", "fickdich"
]);

function profanityKey(value) {
  return moderationKey(value).replace(/ς/g, "σ").replace(/ß/g, "ss");
}

const BAN_MS = 86400000;
async function banKey(request, env) {
  const ip = request.headers.get("CF-Connecting-IP");
  if (!ip || !env.ADMIN_SECRET) return null;
  const bytes = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", bytes.encode(env.ADMIN_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = await crypto.subtle.sign("HMAC", key, bytes.encode("wall-ban-v1:" + ip));
  return [...new Uint8Array(digest)].map(n => n.toString(16).padStart(2, "0")).join("");
}

async function activeBan(db, tag, now) {
  const lookup = () => db.prepare("SELECT expires FROM wall_ip_bans WHERE tag = ? AND expires > ?")
    .bind(tag, now).first();
  try {
    return await lookup();
  } catch (error) {
    if (!String(error).includes("no such table: wall_ip_bans")) throw error;
    await db.prepare("CREATE TABLE IF NOT EXISTS wall_ip_bans (tag TEXT PRIMARY KEY, expires INTEGER NOT NULL)").run();
    return lookup();
  }
}

async function recordBan(db, tag, now) {
  await db.batch([
    db.prepare("DELETE FROM wall_ip_bans WHERE expires <= ?").bind(now),
    db.prepare("INSERT INTO wall_ip_bans(tag, expires) VALUES (?, ?) ON CONFLICT(tag) DO UPDATE SET expires = max(expires, excluded.expires)").bind(tag, now + BAN_MS)
  ]);
}

function isBlockedName(name) {
  const key = moderationKey(name);
  return BLOCKED_FRAGMENTS.some(fragment => key.includes(fragment))
    || PROFANITY.has(profanityKey(name))
    || name.split(/[^\p{L}\p{M}\p{N}@$|+]+/u).some(word => PROFANITY.has(profanityKey(word)));
}

function softRateLimit(request) {
  const key = request.headers.get("CF-Connecting-IP") || "unknown";
  const now = Date.now();

  if (submissionWindows.size > 2000) {
    for (const [savedKey, state] of submissionWindows) {
      if (now - state.startedAt >= SOFT_RATE_WINDOW_MS) {
        submissionWindows.delete(savedKey);
      }
    }
  }

  const state = submissionWindows.get(key);
  if (!state || now - state.startedAt >= SOFT_RATE_WINDOW_MS) {
    submissionWindows.set(key, { startedAt: now, count: 1 });
    return true;
  }

  if (state.count >= SOFT_RATE_LIMIT) return false;
  state.count += 1;
  return true;
}

async function allowSubmission(request, env) {
  const key = request.headers.get("CF-Connecting-IP") || "unknown";
  if (env.SUBMIT_RATE_LIMITER) {
    const { success } = await env.SUBMIT_RATE_LIMITER.limit({ key });
    return success;
  }
  return softRateLimit(request);
}

async function verifyTurnstile(env, token) {
  if (!env.TURNSTILE_SECRET) return true;
  if (typeof token !== "string" || token.length < 1 || token.length > 2048) return false;

  const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      secret: env.TURNSTILE_SECRET,
      response: token
    })
  }).catch(() => null);

  if (!response) return false;
  const result = await response.json().catch(() => null);
  if (!result?.success) return false;
  if (result.hostname && result.hostname !== "ariaathart.github.io") return false;
  if (result.action && result.action !== "human-wall-submit") return false;
  return true;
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

  const blocked = isBlockedName(name);
  try {
    const tag = await banKey(request, env);
    if (tag) {
      const now = Date.now();
      if (await activeBan(env.DB, tag, now)) {
        return json(request, { error: "Submissions from this connection are temporarily blocked." }, 403);
      }
      if (blocked) await recordBan(env.DB, tag, now);
    }
  } catch {
    console.error("Wall ban storage unavailable");
    return json(request, { error: "Please try again later." }, 503);
  }
  if (blocked) {
    return json(request, { error: "This entry cannot be added." }, 400);
  }

  if (!isBirthDate(birthDate)) {
    return json(request, { error: "Enter a valid date of birth." }, 400);
  }

  if (birthDate > adultCutoff()) {
    return json(request, { error: "You must be at least 18 to join the Human Wall." }, 400);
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

  if (!await allowSubmission(request, env)) {
    return json(request, { error: "Too many entries were submitted from this connection. Try again in a minute." }, 429);
  }

  if (!await verifyTurnstile(env, body.turnstileToken)) {
    return json(request, { error: "Verification failed. Please try again." }, 403);
  }

  const inserted = await env.DB.prepare(`
    INSERT INTO wall_entries (name, birth_date, edit_hash)
    VALUES (?, ?, ?)
    RETURNING id, name, birth_date AS birthDate
  `).bind(name, birthDate, tokenHash).first();

  return json(request, { entry: inserted, added: true }, 201);
}

async function deleteEntry(request, env, id) {
  if (!env.ADMIN_SECRET) {
    return json(request, { error: "Admin deletion is not configured." }, 503);
  }

  const authorization = request.headers.get("Authorization");
  if (authorization !== `Bearer ${env.ADMIN_SECRET}`) {
    return json(request, { error: "Not authorized." }, 403);
  }

  if (!Number.isSafeInteger(id) || id < 1) {
    return json(request, { error: "Invalid entry." }, 400);
  }

  const entry = await env.DB.prepare(
    "SELECT id, name, birth_date AS birthDate FROM wall_entries WHERE id = ?"
  ).bind(id).first();

  if (!entry) {
    return json(request, { error: "Entry not found." }, 404);
  }

  await env.DB.batch([
    env.DB.prepare("DELETE FROM wall_entry_edits WHERE entry_id = ?").bind(id),
    env.DB.prepare("DELETE FROM wall_entries WHERE id = ?").bind(id)
  ]);

  return json(request, { deleted: true, entry });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors(request) });
    }

    const url = new URL(request.url);

    if (url.pathname === "/wall") {
      if (request.method === "GET") return listEntries(request, env, url);
      if (request.method === "POST" || request.method === "PATCH") return writeEntry(request, env);
      return json(request, { error: "Method not allowed." }, 405);
    }

    const deleteMatch = url.pathname.match(/^\/wall\/(\d+)$/);
    if (deleteMatch && request.method === "DELETE") {
      return deleteEntry(request, env, Number(deleteMatch[1]));
    }

    return json(request, { error: "Not found." }, 404);
  }
};