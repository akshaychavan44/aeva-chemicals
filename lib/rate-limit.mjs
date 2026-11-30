import { createHash } from "node:crypto";

// Attempts allowed per client IP within each window, per feature.
export const limits = {
  login: { attempts: 5, windowSeconds: 15 * 60 },
  inquiry: { attempts: 5, windowSeconds: 60 * 60 },
};

/* Vercel sets x-real-ip to the connecting client and overwrites any value the client sent.
   The IP is stored only as a hash (mixed with the feature name) so the table holds no addresses. */
function clientKey(req, scope) {
  const ip = req.headers["x-real-ip"] ||
    String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
    req.socket?.remoteAddress || "unknown";
  return createHash("sha256").update(`aeva-${scope}\n${ip}`).digest("base64url");
}

async function withLimitTable(sql, operation) {
  try {
    return await operation();
  } catch (error) {
    if (error.code !== "42P01") throw error;
  }
  await sql.transaction([
    sql`select pg_advisory_xact_lock(7285610)`,
    sql`create table if not exists aeva_rate_limits (
      client text primary key, attempts integer not null, window_start timestamptz not null default now()
    )`,
  ]);
  return operation();
}

/* Counts this attempt in one atomic statement, before any other work, so parallel requests
   cannot slip past the limit. Returns the seconds to wait when the client is over the limit,
   otherwise 0. */
export async function takeAttempt(sql, req, scope) {
  const { attempts, windowSeconds } = limits[scope];
  const client = clientKey(req, scope);
  const [row] = await withLimitTable(sql, () => sql`
    insert into aeva_rate_limits (client, attempts, window_start) values (${client}, 1, now())
    on conflict (client) do update set
      attempts = case when aeva_rate_limits.window_start < now() - make_interval(secs => ${windowSeconds})
        then 1 else aeva_rate_limits.attempts + 1 end,
      window_start = case when aeva_rate_limits.window_start < now() - make_interval(secs => ${windowSeconds})
        then now() else aeva_rate_limits.window_start end
    returning attempts,
      ceil(extract(epoch from window_start + make_interval(secs => ${windowSeconds}) - now()))::int as wait`);
  return row.attempts > attempts ? Math.max(1, row.wait) : 0;
}

export async function clearAttempts(sql, req, scope) {
  const client = clientKey(req, scope);
  await withLimitTable(sql, () => sql`delete from aeva_rate_limits where client = ${client}`);
}
