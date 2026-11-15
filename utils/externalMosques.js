// Nearby-mosque lookups from outside our own DB.
//
// Google Places is the primary source. When it can't answer (no key, billing
// disabled, quota exceeded, network error) we fall back to OpenStreetMap via
// the Overpass API, so the app still shows real nearby masjids instead of an
// empty list. Both sources are cached in Redis by a ~1.1 km grid cell.
//
// Every external mosque carries `isGoogle: true` — older app builds use that
// flag to mean "not in our DB yet, send mosqueData when editing it" — plus a
// `source` of 'google' or 'osm'.
const axios = require('axios');
const { cacheGet, cacheSet } = require('../config/redis');

const GOOGLE_CACHE_TTL_SECONDS = 60 * 60;          // 1 hour
const OSM_CACHE_TTL_SECONDS = 24 * 60 * 60;        // OSM data changes slowly
const SOURCE_DOWN_COOLDOWN_MS = 10 * 60 * 1000;    // skip a failing source for 10 min
const GOOGLE_TEXT_SEARCH_RADIUS_M = 30000;
const OSM_RADIUS_M = 8000;
const OSM_MAX_ELEMENTS = 300;
const OSM_TIMEOUT_MS = 7000;

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];
// Overpass rejects requests from generic HTTP-library user agents.
const OSM_HEADERS = { 'User-Agent': 'NearbyMosque/1.0 (+https://nearbymosque.in)', Accept: 'application/json' };

// Google statuses that mean "this key can't be used right now" (as opposed to
// a one-off bad request) — retrying on every request would only add latency.
const GOOGLE_HARD_FAILURES = new Set(['REQUEST_DENIED', 'OVER_QUERY_LIMIT', 'OVER_DAILY_LIMIT']);

// Per-process cooldowns. Deliberately not in Redis: they must work even when
// Redis is down, and a 10-minute per-instance skip is cheap to get wrong.
const sourceDownUntil = { google: 0, osm: 0 };
const isSourceDown = (name) => Date.now() < sourceDownUntil[name];
const markSourceDown = (name) => { sourceDownUntil[name] = Date.now() + SOURCE_DOWN_COOLDOWN_MS; };

// ── Geometry helpers ─────────────────────────────────────────────────────────
function distanceMeters(lat1, lng1, lat2, lng2) {
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLng = (lng2 - lng1) * toRad;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(a)));
}

// ~1.1 km grid cell — the cache bucket, and the point we query external APIs
// from, so every user inside one cell shares one cached answer.
function gridCell(lat, lng) {
  const latStr = Number(lat).toFixed(2);
  const lngStr = Number(lng).toFixed(2);
  return { lat: Number(latStr), lng: Number(lngStr), key: `${latStr},${lngStr}` };
}

// ── Keyword helpers ──────────────────────────────────────────────────────────
// Words nearly every masjid name contains. Matching on them alone would turn
// "Noor Masjid" into "every masjid", so they're dropped whenever the query has
// at least one more specific word.
const GENERIC_NAME_WORDS = new Set([
  'masjid', 'masjide', 'masjed', 'mosque', 'jama', 'jamia', 'jame', 'jami', 'jamah',
  'e', 'al', 'el', 'the', 'of', 'near', 'in', 'مسجد',
]);

function keywordTokens(keyword) {
  const all = String(keyword || '')
    .toLowerCase()
    .split(/[\s,.\-_/()'"]+/)
    .filter(Boolean);
  const specific = all.filter((t) => !GENERIC_NAME_WORDS.has(t));
  return (specific.length ? specific : all).slice(0, 5);
}

function matchesKeyword(mosque, tokens) {
  if (!tokens.length) return true;
  const haystack = `${mosque.name || ''} ${mosque.address || ''}`.toLowerCase();
  return tokens.every((t) => haystack.includes(t));
}

// ── Google Places ────────────────────────────────────────────────────────────
// Two flavours exist and a key may have either one:
//  • Places API (New) — places.googleapis.com. The only one Google enables for
//    Cloud projects created after March 2025.
//  • Places API (legacy) — maps.googleapis.com/maps/api/place. Older projects.
// We try New first, fall back to legacy, and remember whichever answered.
const PLACES_NEW_URL = 'https://places.googleapis.com/v1';
// Only "Pro" fields: asking for rating etc. bills the pricier Enterprise SKU,
// and the app doesn't show a masjid's rating anyway.
const PLACES_NEW_FIELD_MASK = ['id', 'displayName', 'shortFormattedAddress', 'formattedAddress', 'location', 'photos']
  .map((f) => `places.${f}`).join(',');
// searchNearby needs a circle; with rankPreference=DISTANCE it returns the
// nearest 20 mosques inside it.
const PLACES_NEW_NEARBY_RADIUS_M = 20000;
const GOOGLE_TIMEOUT_MS = 5000;

let googleApiFlavour = null; // 'new' | 'legacy' | null (not known yet)

const textQueryFor = (keyword) => (/masjid|mosque|مسجد/i.test(keyword) ? keyword : `${keyword} masjid`);

// SECURITY: photos are proxied through our own endpoint — the Google API key
// is NEVER sent to the client.
function legacyPlaceToMosque(place) {
  return {
    id: place.place_id,
    name: place.name,
    address: place.vicinity || place.formatted_address || '',
    lat: place.geometry.location.lat,
    lng: place.geometry.location.lng,
    rating: place.rating || 0,
    photoUrl: place.photos?.length
      ? `/api/mosques/proxy-photo?ref=${encodeURIComponent(place.photos[0].photo_reference)}`
      : null,
    isGoogle: true,
    source: 'google',
  };
}

function newPlaceToMosque(place) {
  return {
    id: place.id, // same ids as the legacy API's place_id
    name: place.displayName?.text || 'Masjid',
    address: place.shortFormattedAddress || place.formattedAddress || '',
    lat: place.location.latitude,
    lng: place.location.longitude,
    rating: 0,
    photoUrl: place.photos?.length
      ? `/api/mosques/proxy-photo?name=${encodeURIComponent(place.photos[0].name)}`
      : null,
    isGoogle: true,
    source: 'google',
  };
}

// Each returns { ok: true, mosques } or { ok: false, hard, reason }. `hard`
// means the key can't use this API right now (not enabled, billing off,
// quota) as opposed to a network blip.
async function searchPlacesNew(cell, keyword, key) {
  const headers = { 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': PLACES_NEW_FIELD_MASK, 'Content-Type': 'application/json' };
  const center = { latitude: cell.lat, longitude: cell.lng };
  const request = keyword
    ? axios.post(`${PLACES_NEW_URL}/places:searchText`, {
      textQuery: textQueryFor(keyword),
      includedType: 'mosque',
      strictTypeFiltering: true,
      pageSize: 20,
      locationBias: { circle: { center, radius: GOOGLE_TEXT_SEARCH_RADIUS_M } },
    }, { headers, timeout: GOOGLE_TIMEOUT_MS, validateStatus: () => true })
    : axios.post(`${PLACES_NEW_URL}/places:searchNearby`, {
      includedTypes: ['mosque'],
      maxResultCount: 20,
      rankPreference: 'DISTANCE',
      locationRestriction: { circle: { center, radius: PLACES_NEW_NEARBY_RADIUS_M } },
    }, { headers, timeout: GOOGLE_TIMEOUT_MS, validateStatus: () => true });

  const { status, data } = await request;
  if (status === 200) {
    return { ok: true, mosques: (data?.places || []).filter((p) => p.location).map(newPlaceToMosque) };
  }
  const err = data?.error || {};
  return { ok: false, hard: [400, 401, 403, 429].includes(status), reason: `${status} ${err.status || ''} ${err.message || ''}`.trim() };
}

async function searchPlacesLegacy(cell, keyword, key) {
  const { data } = keyword
    // Text Search matches names far better than Nearby Search's keyword
    // filter, and also understands "<name> <area>" queries.
    ? await axios.get('https://maps.googleapis.com/maps/api/place/textsearch/json', {
      params: { query: textQueryFor(keyword), location: `${cell.lat},${cell.lng}`, radius: GOOGLE_TEXT_SEARCH_RADIUS_M, type: 'mosque', key },
      timeout: GOOGLE_TIMEOUT_MS,
    })
    // rankby=distance returns the 20 NEAREST mosques. A radius query ranks by
    // "prominence", so a famous masjid 15 km away would beat the one next door.
    : await axios.get('https://maps.googleapis.com/maps/api/place/nearbysearch/json', {
      params: { location: `${cell.lat},${cell.lng}`, rankby: 'distance', type: 'mosque', key },
      timeout: GOOGLE_TIMEOUT_MS,
    });

  const status = data?.status;
  if (status === 'OK' || status === 'ZERO_RESULTS') {
    return { ok: true, mosques: (data.results || []).filter((p) => p.geometry?.location).map(legacyPlaceToMosque) };
  }
  return { ok: false, hard: GOOGLE_HARD_FAILURES.has(status), reason: `${status} ${data?.error_message || ''}`.trim() };
}

// Resolves to an array (possibly empty) when Google answered, or null when
// Google is unavailable and the caller should try another source.
async function fetchGoogleMosques(lat, lng, keyword) {
  const key = process.env.GOOGLE_MAPS_API_KEY;
  if (!key || isSourceDown('google')) return null;

  const cell = gridCell(lat, lng);
  const cacheKey = keyword
    ? `google:v2:text:${cell.key}:${keyword.toLowerCase()}`
    : `google:v2:near:${cell.key}`;
  const cached = await cacheGet(cacheKey);
  if (cached) return cached;

  const flavours = googleApiFlavour ? [googleApiFlavour] : ['new', 'legacy'];
  let allHard = true;
  for (const flavour of flavours) {
    let result;
    try {
      result = flavour === 'new'
        ? await searchPlacesNew(cell, keyword, key)
        : await searchPlacesLegacy(cell, keyword, key);
    } catch (err) {
      result = { ok: false, hard: false, reason: err.message };
    }
    if (result.ok) {
      googleApiFlavour = flavour;
      await cacheSet(cacheKey, result.mosques, GOOGLE_CACHE_TTL_SECONDS);
      return result.mosques;
    }
    console.error(`Google Places (${flavour}) failed:`, result.reason);
    if (!result.hard) allHard = false;
  }

  // Forget the remembered flavour so both are probed again next time (e.g.
  // after billing or the other API gets enabled), and stop asking for a while
  // if the key is simply not usable right now.
  googleApiFlavour = null;
  if (allHard) markSourceDown('google');
  return null;
}

// ── OpenStreetMap (Overpass) ─────────────────────────────────────────────────
function osmElementToMosque(el) {
  const lat = el.lat ?? el.center?.lat;
  const lng = el.lon ?? el.center?.lon;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const tags = el.tags || {};
  const address = [
    tags['addr:housenumber'],
    tags['addr:street'],
    tags['addr:suburb'] || tags['addr:neighbourhood'],
    tags['addr:city'],
  ].filter(Boolean).join(', ');
  return {
    id: `osm-${el.type}-${el.id}`, // no ':' or '/' — it's used as a URL path segment
    name: tags['name:en'] || tags.name || tags['name:ur'] || tags['name:hi'] || 'Masjid',
    address: address || tags['addr:full'] || '',
    lat,
    lng,
    rating: 0,
    photoUrl: null,
    isGoogle: true, // "not in our DB yet" — see the note at the top of this file
    source: 'osm',
  };
}

// Resolves to an array, or null when no Overpass server answered in time.
async function fetchOsmMosques(lat, lng) {
  if (isSourceDown('osm')) return null;

  const cell = gridCell(lat, lng);
  const cacheKey = `osm:v1:${cell.key}`;
  const cached = await cacheGet(cacheKey);
  if (cached) return cached;

  const query = `[out:json][timeout:${Math.ceil(OSM_TIMEOUT_MS / 1000)}];`
    + `nwr["amenity"="place_of_worship"]["religion"="muslim"](around:${OSM_RADIUS_M},${cell.lat},${cell.lng});`
    + `out center tags ${OSM_MAX_ELEMENTS};`;

  try {
    // Public Overpass servers are often overloaded — ask all mirrors at once
    // and take whichever answers first.
    const data = await Promise.any(OVERPASS_ENDPOINTS.map((url) =>
      axios.get(url, { params: { data: query }, timeout: OSM_TIMEOUT_MS, headers: OSM_HEADERS })
        .then((r) => {
          if (!Array.isArray(r.data?.elements)) throw new Error('Unexpected Overpass response');
          return r.data;
        })
    ));
    const mosques = data.elements.map(osmElementToMosque).filter(Boolean);
    await cacheSet(cacheKey, mosques, OSM_CACHE_TTL_SECONDS);
    return mosques;
  } catch (err) {
    const reasons = err.errors ? err.errors.map((e) => e.response?.status || e.code || e.message).join(', ') : err.message;
    console.error('OSM Overpass lookup failed:', reasons);
    markSourceDown('osm');
    return null;
  }
}

// ── Public entry point ───────────────────────────────────────────────────────
// Returns { source, mosques } — source is 'google', 'osm' or null (nothing worked).
async function findExternalMosques(lat, lng, keyword) {
  const google = await fetchGoogleMosques(lat, lng, keyword);
  if (google) return { source: 'google', mosques: google };

  const osm = await fetchOsmMosques(lat, lng);
  if (osm) {
    const tokens = keywordTokens(keyword);
    return { source: 'osm', mosques: keyword ? osm.filter((m) => matchesKeyword(m, tokens)) : osm };
  }
  return { source: null, mosques: [] };
}

module.exports = {
  findExternalMosques,
  distanceMeters,
  keywordTokens,
  // exported for tests
  _internal: { fetchGoogleMosques, fetchOsmMosques, osmElementToMosque, gridCell, matchesKeyword, sourceDownUntil, resetGoogleFlavour: () => { googleApiFlavour = null; } },
};
