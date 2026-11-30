const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const Mosque = require('../models/Mosque');
const { protect } = require('../middleware/auth');
const { uploadMem } = require('../middleware/upload');
const { Op, literal } = require('sequelize');
const axios = require('axios');
const { findExternalMosques, distanceMeters, keywordTokens } = require('../utils/externalMosques');

// ── Rate limiter for write operations ─────────────────────────────────────────
// Auth is already required, but this caps a compromised/malicious account too.
const writeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  // See authLimiter in routes/auth.js for why this is relaxed under the test suite only.
  max: process.env.NODE_ENV === 'test' ? 1000 : 30,
  message: { message: 'Too many requests. Please try again in 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// ── Same-mosque matching (Google Places ↔ DB) ──────────────────────────────────
// Most DB mosques are added by hand (map pin + free-text name) and never carry a
// googlePlaceId, so an exact-id match alone misses the vast majority of real
// duplicates — the same physical mosque then shows up as two separate,
// unlinked cards. This falls back to proximity + fuzzy name matching so a DB
// mosque and its Google Places twin are recognised as ONE mosque and combined
// into a single card instead of either duplicating or silently dropping data.
const SAME_MOSQUE_DISTANCE_THRESHOLD = 0.0009; // ~100 m — also the radius of POST /api/mosques's duplicate check
// Tighter radius used when neither name is usable for comparison (e.g. both
// normalise to "" after stripping generic words like "Jama Masjid") — proximity
// alone is a much weaker signal, so require near-exact overlap (~30-40 m) to
// avoid merging two genuinely distinct, closely-spaced mosques.
const SAME_MOSQUE_NAMELESS_DISTANCE_THRESHOLD = 0.0003;

function normaliseMosqueName(name) {
  return (name || '')
    .toLowerCase()
    .replace(/masjid|mosque|jama|jamia|jame|the/g, '')
    .replace(/[^a-z0-9]/g, '')
    .trim();
}

function isSameMosque(a, b) {
  const n1 = normaliseMosqueName(a.name);
  const n2 = normaliseMosqueName(b.name);
  const hasUsableName = n1 && n2;
  const threshold = hasUsableName ? SAME_MOSQUE_DISTANCE_THRESHOLD : SAME_MOSQUE_NAMELESS_DISTANCE_THRESHOLD;
  const closeBy = Math.abs(a.lat - b.lat) < threshold && Math.abs(a.lng - b.lng) < threshold;
  if (!closeBy) return false;
  if (!hasUsableName) return true; // no usable name on one side — only trust very tight proximity
  return n1 === n2 || n1.includes(n2) || n2.includes(n1);
}

// ── Duplicate-submission matching (POST /api/mosques) ──────────────────────────
// Deliberately stricter than isSameMosque(): that one may fall back to proximity
// alone, which is fine for folding a Google Places twin into its DB row, but here
// a false positive stops someone adding a genuinely different masjid that simply
// stands next door. So a nearby row only counts as "already added" when the NAME
// matches too — and when neither name survives normalisation (both generic like
// "Jama Masjid", or written in a non-Latin script) only an identical name counts.
// A miss costs little: every new submission still goes through admin review.
function isDuplicateSubmission(existing, incomingName) {
  const n1 = normaliseMosqueName(existing.name);
  const n2 = normaliseMosqueName(incomingName);
  if (n1 && n2) return n1 === n2 || n1.includes(n2) || n2.includes(n1);
  if (n1 || n2) return false; // one generic name, one distinctive — not the same masjid
  const raw = (s) => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  return raw(existing.name) === raw(incomingName);
}

// ── Whitelist of allowed fields from client-supplied mosqueData ────────────────
// SECURITY: prevents clients from injecting arbitrary columns (userId, isApproved…)
function sanitiseMosqueData(raw) {
  const { name, address, lat, lng, googlePlaceId, school, photoUrl } = raw || {};
  return { name, address, lat, lng, googlePlaceId, school, photoUrl };
}

// ── GET /api/mosques ───────────────────────────────────────────────────────────
// Returns approved DB mosques merged with nearby mosques from Google Places (or
// OpenStreetMap when Google is unavailable), nearest first.
// Supports: ?lat=&lng= (nearby), ?keyword= (search), ?limit=, and ?page= (only
// for the plain list without coordinates).
const NEARBY_DB_RADIUS_KM = 50;
const DEFAULT_LIMIT = 60;
const MAX_KEYWORD_LENGTH = 80;

// Escapes LIKE wildcards so a search for "50%" doesn't match everything.
const likePattern = (s) => `%${s.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

// ORDER BY expression for "nearest first". Plain equirectangular distance —
// accurate enough for ranking within a city and cheap for MySQL. Only ever
// called with numbers that already passed parseFloat + range validation.
const distanceOrder = (lat, lng) => {
  const cosLat = Math.cos(lat * Math.PI / 180);
  return literal(`(POW(lat - (${Number(lat)}), 2) + POW((lng - (${Number(lng)})) * ${cosLat}, 2))`);
};

// Folds each external result that is the same physical mosque as a DB row INTO
// that row's card, and returns the external results that had no DB twin.
async function mergeExternalIntoDb(dbMosques, external) {
  const consumedIds = new Set();
  const backfills = [];

  for (const m of dbMosques) {
    const linkedId = m.googlePlaceId;
    // 'osm-…' = an OpenStreetMap place; 'map-…' = a spot the app's map gave no
    // id for (keyed by position) — no source's id, so it is always matched by
    // proximity + name; anything else is a Google place id.
    const linkedSource = !linkedId ? null
      : linkedId.startsWith('osm-') ? 'osm'
      : linkedId.startsWith('map-') ? 'map'
      : 'google';
    let match = linkedId ? external.mosques.find((e) => e.id === linkedId) : null;

    // A link to a place from THIS source is authoritative — never fuzzy-match an
    // already-linked mosque to a *different* nearby place. A link to the other
    // source (e.g. OSM id while Google is answering) can't be compared by id,
    // so fall back to proximity + name.
    if (!match && linkedSource !== external.source) {
      match = external.mosques.find((e) => !consumedIds.has(e.id) && isSameMosque(m, e));
      // Backfill only Google ids so future requests match instantly by id. OSM
      // matches are not stored: that would block linking to Google later. A
      // position-only 'map-…' key is replaced by the real Google id.
      if (match && (!linkedId || linkedSource === 'map') && match.source === 'google') {
        m.googlePlaceId = match.id;
        backfills.push(
          Mosque.update({ googlePlaceId: match.id }, { where: { id: m.id } })
            .catch((err) => console.error('Failed to backfill googlePlaceId link:', err.message))
        );
      }
    }

    if (match) {
      consumedIds.add(match.id);
      m.rating = match.rating || m.rating || 0;
      if (!m.photoUrl) m.photoUrl = match.photoUrl;
      m.isGoogle = false; // Backed by a real DB row — edits always target it directly
    }
  }

  await Promise.all(backfills);
  const linkedIds = new Set(dbMosques.map((m) => m.googlePlaceId).filter(Boolean));
  return external.mosques.filter((e) => !consumedIds.has(e.id) && !linkedIds.has(e.id));
}

router.get('/', async (req, res) => {
  try {
    const { lat, lng } = req.query;
    const keyword = String(req.query.keyword || '').trim().replace(/\s+/g, ' ').slice(0, MAX_KEYWORD_LENGTH);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || DEFAULT_LIMIT));
    const page = Math.max(1, parseInt(req.query.page) || 1);

    // Validate coordinates
    let latNum = null, lngNum = null;
    if (lat || lng) {
      latNum = parseFloat(lat);
      lngNum = parseFloat(lng);
      if (isNaN(latNum) || isNaN(lngNum) || latNum < -90 || latNum > 90 || lngNum < -180 || lngNum > 180) {
        return res.status(400).json({ message: 'Invalid latitude or longitude' });
      }
    }
    const hasLocation = latNum !== null;
    // external=0: our own DB only (the app uses it to ask "is a saved masjid
    // standing right here?" without a Google/OpenStreetMap search).
    const includeExternal = req.query.external !== '0';

    const where = { isApproved: true };
    if (keyword) {
      // Every specific word must appear in the name or address, so
      // "Masjid-e-Noor" finds "Noor Masjid" and vice versa.
      where[Op.and] = keywordTokens(keyword).map((token) => ({
        [Op.or]: [
          { name: { [Op.like]: likePattern(token) } },
          { address: { [Op.like]: likePattern(token) } },
        ],
      }));
    } else if (hasLocation) {
      // Nearby list: only mosques around the user. A name search stays global
      // (sorted nearest first) so a masjid in another city can still be found.
      const latDelta = NEARBY_DB_RADIUS_KM / 111;
      const lngDelta = NEARBY_DB_RADIUS_KM / (111 * Math.max(0.01, Math.cos(latNum * Math.PI / 180)));
      where.lat = { [Op.between]: [latNum - latDelta, latNum + latDelta] };
      where.lng = { [Op.between]: [lngNum - lngDelta, lngNum + lngDelta] };
    }

    // No "show every mosque" fallback when nothing is nearby: that used to send
    // mosques from 1000 km away as the user's "nearby" list.
    const dbQuery = Mosque.findAll({
      where,
      limit,
      offset: hasLocation ? 0 : (page - 1) * limit,
      order: hasLocation ? [[distanceOrder(latNum, lngNum), 'ASC']] : [['createdAt', 'DESC']],
    });
    // DB and external lookups are independent — run them together.
    const [rows, external] = await Promise.all([
      dbQuery,
      hasLocation && includeExternal ? findExternalMosques(latNum, lngNum, keyword) : { source: null, mosques: [] },
    ]);

    let mosques = rows.map((m) => m.toJSON());
    if (external.mosques.length) {
      mosques = [...mosques, ...(await mergeExternalIntoDb(mosques, external))];
    }

    if (hasLocation) {
      for (const m of mosques) {
        m.distanceMeters = Math.round(distanceMeters(latNum, lngNum, Number(m.lat), Number(m.lng)));
      }
      mosques.sort((a, b) => a.distanceMeters - b.distanceMeters);
      mosques = mosques.slice(0, limit);
    }

    res.json(mosques);
  } catch (err) {
    console.error('[mosques GET] Fatal error:', err.message, err.stack);
    res.status(500).json({ message: 'Server Error' });
  }
});

// ── GET /api/mosques/proxy-photo ───────────────────────────────────────────────
// Proxies Google Places photo requests so the API key stays server-side only.
// ?name=places/<id>/photos/<ref>  → Places API (New)
// ?ref=<photo_reference>          → legacy Places API (older cached results)
const PLACES_NEW_PHOTO_NAME = /^places\/[A-Za-z0-9_-]+\/photos\/[A-Za-z0-9_-]+$/;

router.get('/proxy-photo', async (req, res) => {
  try {
    const { ref, name } = req.query;
    const key = process.env.GOOGLE_MAPS_API_KEY;
    const validName = typeof name === 'string' && PLACES_NEW_PHOTO_NAME.test(name);
    const validRef = typeof ref === 'string' && ref.length > 0;
    if (!key || (!validName && !validRef)) {
      return res.status(400).json({ message: 'Invalid photo reference' });
    }

    const googleUrl = validName
      ? `https://places.googleapis.com/v1/${name}/media?maxWidthPx=400&key=${encodeURIComponent(key)}`
      : `https://maps.googleapis.com/maps/api/place/photo?maxwidth=400&photo_reference=${encodeURIComponent(ref)}&key=${encodeURIComponent(key)}`;
    const response = await axios.get(googleUrl, { responseType: 'stream', timeout: 8000 });

    res.set('Content-Type', response.headers['content-type'] || 'image/jpeg');
    res.set('Cache-Control', 'public, max-age=86400'); // Cache photos for 24h on client
    response.data.pipe(res);
  } catch (err) {
    console.error('Photo proxy error:', err.message);
    res.status(502).json({ message: 'Could not fetch photo' });
  }
});

// ── POST /api/mosques — Submit a new mosque ───────────────────────────────────
router.post('/', protect, writeLimiter, async (req, res) => {
  try {
    const { name, address, location, school, iqamahTimings, photoUrl, confirmNew } = req.body;
    if (!name || !address || !location?.lat) {
      return res.status(400).json({ message: 'Name, address and location are required' });
    }

    // Duplicate check — same name within ~100 m (bounded box so it stays fast as
    // the table grows). Being close is NOT enough on its own: two different
    // masjids can stand a few metres apart and both must be addable.
    // `confirmNew` is the submitter saying "I've seen the match below and this is
    // a different masjid" — it skips the check; the row is still created
    // unapproved, so an admin makes the final call either way.
    if (confirmNew !== true) {
      const threshold = SAME_MOSQUE_DISTANCE_THRESHOLD;
      const nearbyMosques = await Mosque.findAll({
        where: {
          lat: { [Op.between]: [location.lat - threshold, location.lat + threshold] },
          lng: { [Op.between]: [location.lng - threshold, location.lng + threshold] },
        },
      });
      const duplicate = nearbyMosques.find(m => isDuplicateSubmission(m, name));

      if (duplicate) {
        // Report it, never touch it: a new submission must not rewrite an existing
        // masjid's name/address/timings/photo — that would let any logged-in user
        // alter a live, approved masjid with no review. Edits to an existing
        // masjid go through PUT /:id/timings and PUT /:id/photo instead.
        return res.status(409).json({
          message: `"${duplicate.name}" is already added at this location. You can open it to view or update its timings.`,
          mosque: duplicate,
        });
      }
    }

    const createdMosque = await Mosque.create({
      name, address, lat: location.lat, lng: location.lng,
      userId: req.user.id,
      isApproved: false,   // All new submissions need admin approval
      school: school === 'hanafi' ? 'hanafi' : 'shafi',
      iqamahTimings,
      photoUrl,
      timingsApproved: false,
    });
    res.status(201).json(createdMosque);
  } catch (err) {
    console.error('Mosque submit error:', err);
    res.status(500).json({ message: 'Failed to submit mosque' });
  }
});

// ── POST /api/mosques/upload-photo ────────────────────────────────────────────
router.post('/upload-photo', protect, writeLimiter, (req, res, next) => {
  uploadMem.single('photo')(req, res, (err) => {
    if (err) {
      console.error('[upload-photo] Multer error:', err.code, err.message);
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ message: 'File too large. Maximum size is 5 MB.' });
      }
      return res.status(400).json({ message: err.message || 'Upload error' });
    }
    console.log('[upload-photo] Multer OK. File:', req.file
      ? `${req.file.originalname} (${req.file.mimetype}, ${req.file.size} bytes)`
      : 'NONE');
    next();
  });
}, async (req, res) => {
  try {
    if (!req.file) {
      console.error('[upload-photo] No file in request. Content-Type:', req.headers['content-type']);
      return res.status(400).json({ message: 'No file uploaded' });
    }
    const { smartUpload } = require('../utils/uploadHandler');
    const photoUrl = await smartUpload(req.file);
    console.log('[upload-photo] Success. URL:', photoUrl);
    res.json({ photoUrl });
  } catch (err) {
    console.error('Smart Upload Error:', err.message);
    res.status(500).json({ message: `Upload failed: ${err.message}` });
  }
});

// ── PUT /api/mosques/:id/timings — Update mosque timings ─────────────────────
router.put('/:id/timings', protect, writeLimiter, async (req, res) => {
  try {
    const { iqamahTimings, mosqueData } = req.body;
    let mosque = null;

    try { mosque = await Mosque.findByPk(req.params.id); } catch { }
    if (!mosque) mosque = await Mosque.findOne({ where: { googlePlaceId: req.params.id } });

    // If Google-sourced mosque not yet in DB and caller supplied mosqueData, create it.
    // SECURITY: whitelist fields — never spread raw client data directly.
    if (!mosque && mosqueData) {
      mosque = await Mosque.create({
        ...sanitiseMosqueData(mosqueData),
        userId: req.user.id,
        isApproved: false, // New mosques always start as pending
      });
    }

    if (!mosque) return res.status(404).json({ message: 'Mosque not found' });

    if (!iqamahTimings || Object.keys(iqamahTimings).length === 0) {
      return res.status(400).json({ message: 'Please provide at least one prayer time' });
    }

    const raw = typeof iqamahTimings === 'string' ? JSON.parse(iqamahTimings) : iqamahTimings;
    // Strip empty values so partial updates don't erase existing times
    const incoming = Object.fromEntries(Object.entries(raw).filter(([, v]) => v && v.trim() !== ''));
    if (Object.keys(incoming).length === 0) {
      return res.status(400).json({ message: 'Please provide at least one prayer time' });
    }

    // A mosque's first-ever timing submission (or one from someone other than
    // whoever's timing was last approved) needs admin review. Once a specific
    // user's submission has been approved, THAT SAME user's later updates to
    // this same mosque go live immediately — anyone else still needs review.
    const isTrustedSubmitter = mosque.timingsApproved && mosque.timingsSubmittedBy?.id === req.user.id;

    const existing = mosque.iqamahTimings || {};
    mosque.iqamahTimings   = { ...existing, ...incoming };
    mosque.timingsApproved = isTrustedSubmitter;
    mosque.timingsSubmittedBy = {
      id: req.user.id, name: req.user.name, email: req.user.email, submittedAt: new Date().toISOString(),
    };
    await mosque.save();

    res.json({
      message: isTrustedSubmitter ? 'Timings updated successfully' : 'Timings submitted for admin review',
      iqamahTimings: mosque.iqamahTimings,
      timingsApproved: mosque.timingsApproved,
    });
  } catch (err) {
    console.error('Timings update error:', err);
    res.status(500).json({ message: 'Server Error' });
  }
});

// ── PUT /api/mosques/:id/photo — Submit an updated mosque photo ───────────────
// Photo stays pending until an admin approves it; live photoUrl is untouched.
router.put('/:id/photo', protect, writeLimiter, async (req, res) => {
  try {
    const { photoUrl, mosqueData } = req.body;
    if (!photoUrl) return res.status(400).json({ message: 'photoUrl is required' });

    let mosque = null;
    try { mosque = await Mosque.findByPk(req.params.id); } catch { }
    if (!mosque) mosque = await Mosque.findOne({ where: { googlePlaceId: req.params.id } });

    // First-ever photo for a Google-sourced mosque not yet in our DB.
    // SECURITY: whitelist fields — mosqueData is entirely client-supplied, so
    // (like every other new-mosque creation path in this file) it must start
    // unapproved. Trusting it live here would let any authenticated user
    // publish a fabricated mosque straight to the public map with fake
    // name/address/coordinates and no admin review.
    if (!mosque && mosqueData) {
      mosque = await Mosque.create({
        ...sanitiseMosqueData(mosqueData),
        photoUrl,
        userId: req.user.id,
        isApproved: false,
      });
      return res.json({ message: 'Mosque and photo submitted for admin review', photoUrl: mosque.photoUrl, pending: true });
    }

    if (!mosque) return res.status(404).json({ message: 'Mosque not found' });

    mosque.pendingPhotoUrl = photoUrl;
    mosque.photoSubmittedBy = {
      id: req.user.id, name: req.user.name, email: req.user.email, submittedAt: new Date().toISOString(),
    };
    await mosque.save();

    res.json({ message: 'Photo submitted for admin review', pendingPhotoUrl: mosque.pendingPhotoUrl, pending: true });
  } catch (err) {
    console.error('Photo update error:', err);
    res.status(500).json({ message: 'Server Error' });
  }
});

// ── GET /api/mosques/my-mosques — Mosques added by current user ───────────────
router.get('/my-mosques', protect, async (req, res) => {
  try {
    const mosques = await Mosque.findAll({
      where: { userId: req.user.id },
      order: [['createdAt', 'DESC']],
    });
    res.json(mosques);
  } catch (err) {
    console.error('My mosques error:', err);
    res.status(500).json({ message: 'Server Error' });
  }
});

// ── GET /api/mosques/:id — Single mosque by internal ID or Google Place ID ────
// Registered last so it doesn't shadow any more-specific GET routes above.
router.get('/:id', async (req, res) => {
  try {
    let mosque = null;
    try { mosque = await Mosque.findByPk(req.params.id); } catch { }
    if (!mosque) mosque = await Mosque.findOne({ where: { googlePlaceId: req.params.id } });
    if (!mosque) return res.status(404).json({ message: 'Mosque not found' });

    res.json(mosque.toJSON()); // iqamahTimings getter already returns parsed JSON
  } catch (err) {
    console.error('Single mosque fetch error:', err);
    res.status(500).json({ message: 'Server Error' });
  }
});

module.exports = router;
