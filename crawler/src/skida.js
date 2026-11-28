import { optionalEnv, requireEnv } from '@alpica/db/env';
import { toMysqlDate, cleanDescription } from './runner.js';

/**
 * Adapters for the Skida Partner API `/v1/observations` endpoint. One adapter
 * per exportable source: `skida` (Skida community) and `regobs` (Regobs/Varsom,
 * NLOD 2.0).
 * Docs: https://partnerapi.mountainsnow.ski/docs
 *
 * Notes about the API (verified against the live endpoint):
 *  - Auth: `Authorization: Bearer <key>`. Rate limit: 120 requests / minute.
 *  - Response: { items: [...], nextCursor }. Follow nextCursor until null.
 *  - `changed_since` (inclusive, filters on updatedAt) is the incremental mode;
 *    it cannot be combined with from/to (observation time, used for backfills).
 *  - Observations have no title and no activity. We use the place name as title
 *    and a neutral "observation" activity (they are not tours).
 *  - `imageUrl` needs the Bearer key, so it can't be hotlinked. We deliberately
 *    do NOT store/serve images for now (thumbnail = null -> UI shows the
 *    category icon). The raw payload still keeps imageUrl.
 *  - Licence/attribution fields are stored per report (see migration 007).
 *    Road-authority (Statens vegvesen) observations are excluded by the API
 *    default (include_road_observations=false); we keep that default.
 */

/** Re-read this much before the watermark: `changed_since` is inclusive, but a
 * small overlap guards against clock skew / late commits. Upsert is idempotent. */
const OVERLAP_MS = 5 * 60 * 1000;

/** Minimum pause between requests: 120 req/min => 500 ms; keep headroom. */
const MIN_INTERVAL_MS = 600;

/**
 * Activity token assigned to all observations. These are condition
 * observations, not tours, so they get a neutral token (-> category `andere`,
 * shown as "Beobachtung"/"Observation", see web/src/app/activity-icons.ts).
 */
const ACTIVITY = 'observation';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function baseUrl() {
  return optionalEnv('SKIDA_BASE_URL', 'https://partnerapi.mountainsnow.ski').replace(/\/+$/, '');
}

let lastRequestAt = 0;

/** GET JSON with throttle, retry + backoff (honours Retry-After on 429). */
async function getJson(path, params = {}, { retries = 4 } = {}) {
  const url = new URL(baseUrl() + path);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, String(value));
    }
  }

  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (attempt > 0) await sleep(Math.min(1000 * 2 ** (attempt - 1), 8000));

    const wait = lastRequestAt + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();

    try {
      const res = await fetch(url, {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${requireEnv('SKIDA_API_KEY')}`,
          'User-Agent': 'Mountain-Radar/0.1 (+crawler)',
        },
      });

      if (!res.ok) {
        lastError = new Error(`Skida GET ${url.pathname} failed: ${res.status} ${res.statusText}`);
        if (res.status === 429) {
          const retryAfter = Number(res.headers.get('retry-after'));
          if (Number.isFinite(retryAfter) && retryAfter > 0) {
            await sleep(Math.min(retryAfter, 60) * 1000);
          }
          continue;
        }
        // Other 4xx (bad key, bad cursor, no access) won't improve on retry.
        if (res.status >= 400 && res.status < 500) throw lastError;
        continue;
      }

      try {
        return JSON.parse(await res.text());
      } catch {
        lastError = new Error(`Skida GET ${url.pathname} returned non-JSON`);
        continue;
      }
    } catch (err) {
      lastError = err;
      // Don't retry hard client errors thrown above.
      if (/failed: 4\d\d /.test(err.message) && !/ 429 /.test(err.message)) throw err;
    }
  }
  throw lastError ?? new Error(`Skida GET ${url.pathname} failed`);
}

/**
 * Async generator over all observations of one source.
 *  - Normal crawl (only `since`): changed_since mode (updatedAt based).
 *  - Backfill (`since` + `until`): from/to mode (observation time).
 */
export async function* iterateObservations(source, since, until) {
  const limit = Math.min(Number(optionalEnv('SKIDA_PAGE_SIZE', '500')), 500);
  const validSince = since instanceof Date && !Number.isNaN(since.valueOf());
  const validUntil = until instanceof Date && !Number.isNaN(until.valueOf());

  const params = { source, limit };
  if (validSince && validUntil) {
    params.from = since.toISOString();
    params.to = until.toISOString();
  } else if (validSince) {
    params.changed_since = new Date(since.getTime() - OVERLAP_MS).toISOString();
  }

  let cursor = null;
  do {
    const page = await getJson('/v1/observations', { ...params, cursor });
    for (const item of page?.items ?? []) yield item;
    cursor = page?.nextCursor ?? null;
  } while (cursor);
}

/** Maps a Skida observation into the normalized `reports` schema. */
export function normalize(obs) {
  const place = obs?.placeName ?? null;
  return {
    source: obs.source,
    source_id: String(obs.id),
    title: place,
    report_date: toMysqlDate(obs?.timestamp),
    latitude: obs?.latitude ?? null,
    longitude: obs?.longitude ?? null,
    place,
    description: cleanDescription(obs?.description),
    // Skida never passes on names (observer is always null); Regobs has one.
    author: obs?.observer ?? null,
    // Images need the Bearer key and may not be hotlinked; not hosted for now.
    thumbnail: null,
    activity: ACTIVITY,
    // Link to the observation in the Skida app (required on every item).
    url: obs?.url ?? null,
    // Original Regobs observation (required in addition to `url` for Regobs).
    source_url: obs?.sourceUrl && obs.sourceUrl !== obs.url ? obs.sourceUrl : null,
    license: obs?.license ?? null,
    license_url: obs?.licenseUrl ?? null,
    attribution: obs?.attribution ?? null,
  };
}

function makeAdapter(source) {
  return {
    source,
    iterate: (since, until) => iterateObservations(source, since, until),
    rawId: (obs) => String(obs.id),
    // Watermark follows updatedAt, matching the API's changed_since filter.
    itemDate: (obs) => obs?.updatedAt ?? obs?.timestamp ?? null,
    normalize: (obs) => normalize(obs),
  };
}

export const skidaAdapter = makeAdapter('skida');
export const regobsAdapter = makeAdapter('regobs');
