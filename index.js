const dotenv = require('dotenv');
const express = require('express');
const axios = require('axios');
const { getCoordinates, getStopsAlongRoute, getPlaceDetails, getTimezoneOffsetMinutes } = require('./services/places');
const { getRoute } = require('./services/directions');
const { findBestStop, findBestStopCombo } = require('./utils/scorer');
const { findBestStopInSegmentByPolyline, findBestStopsComboInSegment, findBestStopsComboRouteConditioned } = require('./utils/scorer2');
const polyline = require('@mapbox/polyline');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const hpp = require('hpp');
const { isDeviceAllowed, getRateLimitIdentity } = require('./auth/devices');
const { execSync } = require('child_process');

dotenv.config();

const app = express();

// App version (git short hash or env)
let APP_VERSION = process.env.APP_VERSION || '';
try { APP_VERSION = execSync('git rev-parse --short HEAD').toString().trim(); } catch (_) { if (!APP_VERSION) APP_VERSION = String(Date.now()); }

// Behind proxies (Elastic Beanstalk / Load Balancer)
app.set('trust proxy', 1);

const enableHttps = process.env.ENFORCE_HTTPS === 'true';

// Security hardening (CSP disabled; keep basic headers only)
app.disable('x-powered-by');
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  hsts: enableHttps ? undefined : false,
  contentSecurityPolicy: false
}));

// Version header for all responses
app.use((req, res, next) => {
  res.setHeader('X-App-Version', APP_VERSION);
  next();
});

// Optional HTTPS enforcement
if (process.env.ENFORCE_HTTPS === 'true') {
  app.use((req, res, next) => {
    if (req.secure || req.headers['x-forwarded-proto'] === 'https') return next();
    const host = req.headers.host;
    return res.redirect(301, `https://${host}${req.originalUrl}`);
  });
}

// Set axios sane defaults
axios.defaults.timeout = Number(process.env.AXIOS_TIMEOUT_MS || 10000);

// Body size limits
app.use(express.json({ limit: '200kb' }));
app.use(express.urlencoded({ extended: false, limit: '200kb' }));

// Prevent HTTP Parameter Pollution
app.use(hpp());

// CORS: allow all origins
app.use(cors({ origin: true, methods: ['GET','POST','OPTIONS'], allowedHeaders: ['Origin','X-Requested-With','Content-Type','Accept','x-device-id'], maxAge: 86400 }));

// Rate limiting (global)
const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.RATE_LIMIT_MAX || 60),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req, _res) => getRateLimitIdentity(req)
});
app.use(limiter);

// Per-route stricter limiter for expensive endpoint
const smartStopLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.RATE_LIMIT_SMARTSTOP_MAX || 20),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req, _res) => getRateLimitIdentity(req)
});

// Device-only access middleware
function requireDevice(req, res, next) {
  if (req.method === 'OPTIONS' || req.path === '/healthz') return next();
  const deviceId = req.headers['x-device-id'];
  if (isDeviceAllowed(deviceId)) return next();
  return res.status(401).json({ error: 'Unauthorized' });
}

// Block test endpoints unless enabled
const enableTestEndpoints = process.env.ENABLE_TEST_ENDPOINTS === 'true';
if (!enableTestEndpoints) {
  app.use(['/test/geocode', '/test/google'], (_req, res) => res.status(404).send('Not found'));
}

// Serve static files when enabled
if (process.env.ENABLE_STATIC === 'true') {
  app.use(express.static('public'));
}

// ───────────── Test endpoint ─────────────
app.get('/test/geocode', async (req, res) => {
  const address = req.query.address;
  if (!address) return res.status(400).send('Missing address param');
  try {
    const coords = await getCoordinates(address);
    res.json(coords);
  } catch (err) {
    console.error('Geocode test failed:', err);
    res.status(500).send('Failed to fetch coordinates');
  }
});



// ───────────── Distance validation endpoint (for long route filters) ─────────────
app.get('/validate-distance', requireDevice, async (req, res) => {
  const { origin, destination } = req.query;
  const isNonEmptyString = v => typeof v === 'string' && v.trim().length > 0 && v.length <= 200;
  if (!isNonEmptyString(origin) || !isNonEmptyString(destination)) {
    return res.status(400).json({ error: 'Missing or invalid origin or destination' });
  }

  try {
    const [originCoords, destinationCoords] = await Promise.all([
      getCoordinates(origin),
      getCoordinates(destination)
    ]);
    const distanceMeters = getDistanceBetweenCoords(originCoords, destinationCoords);
    res.json({ 
      distanceKm: distanceMeters / 1000, 
      useSystem2: distanceMeters > 30000,
      originCoords: originCoords,
      destinationCoords: destinationCoords
    });
  } catch (err) {
    const includeDetails = process.env.NODE_ENV !== 'production';
    res.status(500).json({ error: 'Failed to validate distance', ...(includeDetails ? { details: err.message } : {}) });
  }
});

function getDistanceBetweenCoords(origin, destination) {
  const R = 6371e3; // Earth radius in meters
  const toRad = deg => deg * (Math.PI / 180);

  const φ1 = toRad(origin.lat);
  const φ2 = toRad(destination.lat);
  const Δφ = toRad(destination.lat - origin.lat);
  const Δλ = toRad(destination.lng - origin.lng);

  const a = Math.sin(Δφ / 2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return R * c;
}

// Helper to sample points along a polyline
function getSampledPoint(polylineStr, fraction) {
  const points = polyline.decode(polylineStr);
  const idx = Math.floor(points.length * fraction);
  const [lat, lng] = points[Math.min(idx, points.length - 1)];
  return { lat, lng };
}

function getPointByFractionOfDistance(polylineStr, fraction) {
  const points = polyline.decode(polylineStr);
  let totalDist = 0;
  const dists = [];

  // Calculate distances between points
  for (let i = 1; i < points.length; i++) {
    const [lat1, lng1] = points[i - 1];
    const [lat2, lng2] = points[i];
    const d = getDistanceBetweenCoords({ lat: lat1, lng: lng1 }, { lat: lat2, lng: lng2 });
    dists.push(d);
    totalDist += d;
  }

  const targetDist = totalDist * fraction;
  let cumDist = 0;
  for (let i = 1; i < points.length; i++) {
    const prevCumDist = cumDist;
    cumDist += dists[i - 1];
    if (cumDist >= targetDist) {
      const segmentDist = dists[i - 1];
      const fracInSegment = (targetDist - prevCumDist) / segmentDist;
      const point = interpolatePoint(points[i - 1], points[i], fracInSegment);
      return { point, totalDist }; // <--- return both
    }
  }
  return { point: points[points.length - 1], totalDist };
}

function interpolatePoint(p1, p2, frac) {
  // Linear interpolation between two lat/lng points
  return {
    lat: p1.lat + (p2.lat - p1.lat) * frac,
    lng: p1.lng + (p2.lng - p1.lng) * frac
  };
}

function getInterpolatedPointByFraction(polylineStr, fraction) {
  const points = polyline.decode(polylineStr).map(([lat, lng]) => ({ lat, lng }));
  let totalDist = 0;
  const dists = [];

  for (let i = 1; i < points.length; i++) {
    const d = getDistanceBetweenCoords(points[i - 1], points[i]);
    dists.push(d);
    totalDist += d;
  }

  const targetDist = totalDist * fraction;
  let cumDist = 0;
  for (let i = 1; i < points.length; i++) {
    const prevCumDist = cumDist;
    cumDist += dists[i - 1];
    if (cumDist >= targetDist) {
      const segmentDist = dists[i - 1];
      const fracInSegment = (targetDist - prevCumDist) / segmentDist;
      const point = interpolatePoint(points[i - 1], points[i], fracInSegment);
      return { point, totalDist }; // <--- return both
    }
  }
  return { point: points[points.length - 1], totalDist };
}

function getDistanceFromOrigin(origin, poi) {
  return getDistanceBetweenCoords(origin, poi.location);
}

// Add this helper at the top (after polyline import):
function getRouteDistanceToPOI(routePoints, poi) {
  // Find the closest point on the polyline to the POI
  let minDist = Number.MAX_SAFE_INTEGER;
  let closestIdx = 0;
  for (let i = 0; i < routePoints.length; i++) {
    const d = getDistanceBetweenCoords(
      { lat: routePoints[i][0], lng: routePoints[i][1] },
      poi.location
    );
    if (d < minDist) {
      minDist = d;
      closestIdx = i;
    }
  }
  // Sum the distances along the polyline up to the closest point
  let cumDist = 0;
  for (let i = 1; i <= closestIdx; i++) {
    cumDist += getDistanceBetweenCoords(
      { lat: routePoints[i-1][0], lng: routePoints[i-1][1] },
      { lat: routePoints[i][0], lng: routePoints[i][1] }
    );
  }
  return cumDist;
}

// Helpers: segment sampling and POI de-duplication for System 2
function getSegmentFractionBounds(segment) {
  if (segment === 'start') return { minF: 0, maxF: 1/3 };
  if (segment === 'middle') return { minF: 1/3, maxF: 2/3 };
  if (segment === 'end') return { minF: 2/3, maxF: 1 };
  throw new Error('Invalid segment');
}

function getSampleFractionsInRange(minF, maxF, count) {
  if (count <= 1) return [Math.min(Math.max((minF + maxF) / 2, 0), 1)];
  const fracs = [];
  for (let i = 0; i < count; i++) {
    const t = i / (count - 1);
    const f = minF + t * (maxF - minF);
    fracs.push(Math.min(Math.max(f, 0), 1));
  }
  return fracs;
}

function getPointsForSegment(overviewPolyline, segment, count) {
  const { minF, maxF } = getSegmentFractionBounds(segment);
  const fractions = getSampleFractionsInRange(minF, maxF, count);
  return fractions.map(frac => getInterpolatedPointByFraction(overviewPolyline, frac).point);
}

function dedupePoisByPlaceIdAndCoords(pois) {
  const seenIds = new Set();
  const seenCoords = new Set();
  const out = [];
  for (const p of pois) {
    const id = p.place_id && String(p.place_id);
    const coordKey = `${p.location.lat.toFixed(6)},${p.location.lng.toFixed(6)}`;
    if (id) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      out.push(p);
    } else {
      if (seenCoords.has(coordKey)) continue;
      seenCoords.add(coordKey);
      out.push(p);
    }
  }
  return out;
}

// Opening-hours helpers
function minutesSinceMidnight(date, tzOffsetMinutes) {
  // date: JS Date in UTC; tzOffsetMinutes: minutes to add to UTC to get local time
  const localMs = date.getTime() + (tzOffsetMinutes || 0) * 60 * 1000;
  const d = new Date(localMs);
  return d.getHours() * 60 + d.getMinutes();
}

function isOpenAtWithTz(details, etaUtc, tzMinutes, safetyMinutes = 5) {
  if (!details) return true; // if no details, don't exclude
  if (details.business_status && details.business_status !== 'OPERATIONAL') return false;
  const oh = details.opening_hours;
  if (!oh || !Array.isArray(oh.periods)) return true;
  const tz = typeof tzMinutes === 'number' ? tzMinutes : 0;
  const day = new Date(etaUtc.getTime() + tz * 60 * 1000).getDay(); // 0..6
  const mins = minutesSinceMidnight(etaUtc, tz);
  // Look for a period where day/time falls into open-close interval
  // Google returns periods with open.day, open.time (HHMM), close.day/time possibly next day
  for (const p of oh.periods) {
    if (!p.open || !p.close || typeof p.open.time !== 'string' || typeof p.close.time !== 'string') continue;
    const openDay = p.open.day; const closeDay = p.close.day;
    const openMin = parseInt(p.open.time.slice(0,2)) * 60 + parseInt(p.open.time.slice(2,4));
    const closeMin = parseInt(p.close.time.slice(0,2)) * 60 + parseInt(p.close.time.slice(2,4));
    // Normalize to current day context
    const sameDay = openDay === closeDay;
    const wraps = !sameDay && ((closeDay + 7 - openDay) % 7) === 1 && closeMin <= openMin; // overnight
    let inWindow = false;
    if (openDay === day && sameDay) {
      inWindow = mins >= (openMin) && mins <= (closeMin - safetyMinutes);
    } else if (wraps) {
      if (day === openDay) inWindow = mins >= openMin; // after open until midnight
      else if (day === ((openDay + 1) % 7)) inWindow = mins <= (closeMin - safetyMinutes); // after midnight
    } else if (openDay === day && !sameDay) {
      // multi-day unusual schedule, be permissive
      inWindow = mins >= openMin;
    } else if (closeDay === day && !sameDay) {
      inWindow = mins <= (closeMin - safetyMinutes);
    }
    if (inWindow) return true;
  }
  return false;
}

async function filterOpenCandidatesWithEta(originCoords, destinationCoords, baseRoute, pois, etaOffsetSec, forceLocalTzMinutes = null) {
  if (!Array.isArray(pois) || pois.length === 0) return [];
  if (process.env.ENABLE_OPEN_FILTER !== 'true') return pois;
  const nowUtc = new Date();
  const results = [];
  for (const poi of pois) {
    try {
      // Estimate arriving at this POI: base ETA offset + small buffer for detour simulation
      const details = await getPlaceDetails(poi.place_id);
      const eta = new Date(nowUtc.getTime() + etaOffsetSec * 1000);
      if (typeof poi.open_now === 'boolean' && poi.open_now === false) {
        // quick reject when clearly closed now and ETA is near-now (e.g., System 1)
        if (!forceLocalTzMinutes || etaOffsetSec <= 1200) continue;
      }
      // Determine tz minutes: prefer explicit override, otherwise details, otherwise Time Zone API
      let tzMin = forceLocalTzMinutes;
      if (tzMin === null || tzMin === undefined) {
        tzMin = (details && typeof details.utc_offset_minutes === 'number') ? details.utc_offset_minutes : null;
      }
      if (tzMin === null) {
        tzMin = await getTimezoneOffsetMinutes(poi.location.lat, poi.location.lng);
      }
      if (tzMin === null) tzMin = 0;
      if (!isOpenAtWithTz(details, eta, tzMin)) continue;
      results.push(poi);
    } catch (_) {
      results.push(poi);
    }
  }
  return results;
}

// ───────────── Main Smart-Stop endpoint ─────────────
app.post('/smart-stop', requireDevice, smartStopLimiter, async (req, res) => {
  const contentType = req.headers['content-type'] || '';
  if (!contentType.includes('application/json')) {
    return res.status(415).json({ error: 'Unsupported Media Type. Use application/json.' });
  }

  const { origin, destination, keywords, system } = req.body;

  // Basic input validation / constraints
  const isNonEmptyString = v => typeof v === 'string' && v.trim().length > 0 && v.length <= 200;
  if (!isNonEmptyString(origin) || !isNonEmptyString(destination)) {
    return res.status(400).json({ error: 'Invalid origin or destination' });
  }
  if (!Array.isArray(keywords) || keywords.length === 0 || keywords.length > Number(process.env.MAX_KEYWORDS || 5)) {
    return res.status(400).json({ error: 'Invalid keywords' });
  }
  // Validate keyword objects/strings
  const normalizedKeywords = keywords.map(k => (typeof k === 'string' ? { keyword: k } : k));
  for (const kw of normalizedKeywords) {
    if (!isNonEmptyString(kw.keyword || '')) {
      return res.status(400).json({ error: 'Invalid keyword value' });
    }
    if (kw.minRating !== undefined) {
      const n = Number(kw.minRating);
      if (Number.isNaN(n) || n < 0 || n > 5) {
        return res.status(400).json({ error: 'minRating must be a number between 0 and 5' });
      }
    }
  }

  try {
    const originCoords = req.body.originCoords || await getCoordinates(origin);
    const destinationCoords = req.body.destinationCoords || await getCoordinates(destination);

    const baseRoute = await getRoute(
      `${originCoords.lat},${originCoords.lng}`,
      `${destinationCoords.lat},${destinationCoords.lng}`
    );
    console.log('🛣️ Base route duration:', baseRoute.duration);

    if (system === 2) {
      // ───────────── SYSTEM 2 LOGIC (long trips, segment-aware with combo optimization) ─────────────
      const segPref = kwObj => (kwObj.preference || 'end');

      // Build per-segment groups with original indices
      const segments = { start: [], middle: [], end: [] };
      normalizedKeywords.forEach((kw, idx) => {
        const segment = segPref(kw);
        if (!segments[segment]) segments[segment] = [];
        segments[segment].push({ ...kw, __origIndex: idx });
      });

      const resultsByOrigIndex = new Map();
      const orderedWaypoints = [];

      // Helper to apply rating filter
      function filterByMinRating(pois, minRating) {
        if (typeof minRating !== 'number' || isNaN(minRating)) return pois;
        const filtered = pois.filter(poi => typeof poi.rating === 'number' && poi.rating >= minRating);
        console.log(`[FILTER] minRating: ${minRating} → remaining: ${filtered.length}`);
        return filtered;
      }

      // For each segment, fetch candidates per keyword then compute best combo and ordered waypoints
      for (const segmentName of ['start','middle','end']) {
        const group = segments[segmentName];
        if (!group || group.length === 0) continue;

        // Sample multiple points across the segment to broaden candidates
        const sampleCount = Number(process.env.SEGMENT_SAMPLE_POINTS || 5);
        const samplePoints = getPointsForSegment(baseRoute.polyline, segmentName, sampleCount);

        // Fetch candidate lists per keyword in this segment across sampled points and merge
        const perKeywordPois = [];
        const targetCap = Number(process.env.MAX_CANDIDATES_PER_KEYWORD || 8);
        // Dynamic end-of-trip distance allowance: if multiple keywords in 'end', allow a larger distance
        const endStrictDist = Number(process.env.END_SEGMENT_MAX_DEST_DIST_M || 2000);
        const endFlexDist = Number(process.env.END_SEGMENT_MAX_DEST_DIST_FLEX_M || 8000);
        const endAllowedDist = segmentName === 'end' && group.length > 1 ? endFlexDist : endStrictDist;
        for (const kw of group) {
          const keyword = kw.keyword;
          const minRating = kw.minRating !== undefined ? Number(kw.minRating) : null;
          let collected = [];
          const seenIds = new Set();
          const seenCoords = new Set();
          // First pass: fixed 30km around segment anchor (origin for start, destination for end)
          const fixedRadius = Number(process.env.START_END_FIXED_RADIUS_M || 23000);
          const fixedAnchors = segmentName === 'start' ? [originCoords] : segmentName === 'end' ? [destinationCoords] : [];
          for (const anchor of fixedAnchors) {
            const useRankByDistance = true;
            const stops = await getStopsAlongRoute(anchor, destinationCoords, keyword, fixedRadius, useRankByDistance);
            for (const poi of stops) {
              if (typeof minRating === 'number' && !isNaN(minRating)) {
                if (!(typeof poi.rating === 'number' && poi.rating >= minRating)) continue;
              }
              if (segmentName === 'end') {
                if (getDistanceBetweenCoords(destinationCoords, poi.location) > endAllowedDist) continue;
              }
              const id = poi.place_id && String(poi.place_id);
              const coordKey = `${poi.location.lat.toFixed(6)},${poi.location.lng.toFixed(6)}`;
              if (id) {
                if (seenIds.has(id)) continue;
                seenIds.add(id);
              } else {
                if (seenCoords.has(coordKey)) continue;
                seenCoords.add(coordKey);
              }
              collected.push(poi);
              if (collected.length >= targetCap) break;
            }
          }
          // Second pass: expand across segment only if none found in fixed radius (or not enough)
          if (collected.length < Math.max(1, targetCap)) {
            for (const sp of samplePoints) {
              const radius = Number(process.env.SEGMENT_SEARCH_RADIUS_M || 30000);
              const useRankByDistance = true; // closest first
              const stops = await getStopsAlongRoute(sp, destinationCoords, keyword, radius, useRankByDistance);
              for (const poi of stops) {
                if (typeof minRating === 'number' && !isNaN(minRating)) {
                  if (!(typeof poi.rating === 'number' && poi.rating >= minRating)) continue;
                }
                if (segmentName === 'end') {
                  if (getDistanceBetweenCoords(destinationCoords, poi.location) > endAllowedDist) continue;
                }
                const id = poi.place_id && String(poi.place_id);
                const coordKey = `${poi.location.lat.toFixed(6)},${poi.location.lng.toFixed(6)}`;
                if (id) {
                  if (seenIds.has(id)) continue;
                  seenIds.add(id);
                } else {
                  if (seenCoords.has(coordKey)) continue;
                  seenCoords.add(coordKey);
                }
                collected.push(poi);
                if (collected.length >= targetCap) break;
              }
              if (collected.length >= targetCap) break;
            }
          }
          // Pre-filter by business status
          collected = collected.filter(p => !p.business_status || p.business_status === 'OPERATIONAL');
          // Apply opening-hours filter with rough ETA to segment point
          // For 'start' segment, ETA is near-now; for 'end', ETA is near baseRoute duration; middle ~ half
          let etaOffset = 0;
          if (segmentName === 'start') etaOffset = Number(process.env.START_SEGMENT_ETA_OFFSET_S || 600);
          else if (segmentName === 'middle') etaOffset = Number(process.env.MIDDLE_SEGMENT_ETA_OFFSET_S || Math.floor(baseRoute.duration/2));
          else if (segmentName === 'end') etaOffset = Number(process.env.END_SEGMENT_ETA_OFFSET_S || baseRoute.duration - 600);
          const openFiltered = await filterOpenCandidatesWithEta(originCoords, destinationCoords, baseRoute, collected, etaOffset);
          perKeywordPois.push(openFiltered);
        }

        // End-segment fallback: if a keyword has zero candidates, expand destination radius stepwise until found
        if (segmentName === 'end') {
          for (let idxInGroup = 0; idxInGroup < perKeywordPois.length; idxInGroup++) {
            if (perKeywordPois[idxInGroup] && perKeywordPois[idxInGroup].length > 0) continue;
            const kw = group[idxInGroup];
            const keyword = kw.keyword;
            const minRating = kw.minRating !== undefined ? Number(kw.minRating) : null;
            let radius = Number(process.env.END_SEGMENT_MAX_DEST_DIST_M || 2000);
            const step = Number(process.env.END_SEGMENT_EXPAND_STEP_M || 20000);
            const maxRadius = Number(process.env.END_SEGMENT_EXPAND_MAX_M || 200000);
            const seenIds = new Set();
            const seenCoords = new Set();
            const collectedExp = [];
            while (radius <= maxRadius && collectedExp.length === 0) {
              // Use Text Search (useRankByDistance=false) so radius applies around destination
              const stops = await getStopsAlongRoute(destinationCoords, destinationCoords, keyword, radius, false);
              for (const poi of stops) {
                if (typeof minRating === 'number' && !isNaN(minRating)) {
                  if (!(typeof poi.rating === 'number' && poi.rating >= minRating)) continue;
                }
                const id = poi.place_id && String(poi.place_id);
                const coordKey = `${poi.location.lat.toFixed(6)},${poi.location.lng.toFixed(6)}`;
                if (id) {
                  if (seenIds.has(id)) continue;
                  seenIds.add(id);
                } else {
                  if (seenCoords.has(coordKey)) continue;
                  seenCoords.add(coordKey);
                }
                collectedExp.push(poi);
                if (collectedExp.length >= targetCap) break;
              }
              if (collectedExp.length === 0) radius += step;
            }
            if (process.env.DEBUG_FINAL_ORDER === 'true') {
              console.log(`[RC][${segmentName}] expanded radius to ${radius}m for "${keyword}" → ${collectedExp.length} candidates`);
            }
            perKeywordPois[idxInGroup] = collectedExp;
          }
        }

        const combo = await findBestStopsComboRouteConditioned(
          `${originCoords.lat},${originCoords.lng}`,
          `${destinationCoords.lat},${destinationCoords.lng}`,
          baseRoute,
          perKeywordPois,
          segmentName,
          baseRoute.polyline,
          { maxCandidatesPerKeyword: Number(process.env.MAX_CANDIDATES_PER_KEYWORD || 6), beamWidth: Number(process.env.BEAM_WIDTH || 5) }
        );

        if (!combo) {
          console.warn(`⚠️ No optimal stop(s) found for segment "${segmentName}"`);
          // Fallback: choose best per keyword independently, then order by along-route distance
          const routePoints = polyline.decode(baseRoute.polyline);
          const fallbackStops = [];
          for (let idxInGroup = 0; idxInGroup < group.length; idxInGroup++) {
            const kw = group[idxInGroup];
            const stops = perKeywordPois[idxInGroup] || [];
            if (!stops.length) continue;
            const bestInd = await findBestStop(
              `${originCoords.lat},${originCoords.lng}`,
              `${destinationCoords.lat},${destinationCoords.lng}`,
              baseRoute,
              stops
            );
            if (bestInd) {
              const arDist = getRouteDistanceToPOI(routePoints, bestInd);
              fallbackStops.push({ idxInGroup, bestInd, arDist });
            }
          }
          if (fallbackStops.length === 0) continue;

          // Map back to original indices
          fallbackStops.forEach(({ idxInGroup, bestInd }) => {
            const { __origIndex, keyword } = group[idxInGroup];
            resultsByOrigIndex.set(__origIndex, { keyword, stop: bestInd });
          });

          // Order by along-route distance and append waypoints
          fallbackStops
            .sort((a, b) => a.arDist - b.arDist)
            .forEach(({ bestInd }) => {
              if (!bestInd.isAtDestination) {
                orderedWaypoints.push(`${bestInd.location.lat},${bestInd.location.lng}`);
              }
            });

          continue;
        }

        // Map back to original keyword indices
        combo.selectedByKeywordIndex.forEach((stop, idxInGroup) => {
          const { __origIndex, keyword } = group[idxInGroup];
          resultsByOrigIndex.set(__origIndex, { keyword, stop });
        });

        // Build ordered waypoints for this segment
        if (Array.isArray(combo.orderedWaypoints) && combo.orderedWaypoints.length > 0) {
          orderedWaypoints.push(...combo.orderedWaypoints);
        } else {
          combo.ordered.forEach(({ keywordIndex }) => {
            const chosenStop = combo.selectedByKeywordIndex[keywordIndex];
            if (!chosenStop.isAtDestination) {
              orderedWaypoints.push(`${chosenStop.location.lat},${chosenStop.location.lng}`);
            }
          });
        }
      }

      // Assemble final results in the original keywords order
      const results = [];
      normalizedKeywords.forEach((kw, idx) => {
        const entry = resultsByOrigIndex.get(idx);
        if (entry && entry.stop) {
          results.push({ keyword: entry.keyword, stop: entry.stop });
        }
      });

      if (results.length === 0) {
        return res.status(404).json({ message: 'No optimal stops found for any keyword' });
      }

      const waypointsArr = orderedWaypoints;
      let mapsLink;
      let totalDetourSeconds = 0;
      if (waypointsArr.length > 0) {
        // Default link in the given order (will be overwritten by best order below)
        const originCoordStr = `${originCoords.lat},${originCoords.lng}`;
        const destCoordStr = `${destinationCoords.lat},${destinationCoords.lng}`;
        const defaultWpStr = waypointsArr.join('|');
        mapsLink = `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(originCoordStr)}&destination=${encodeURIComponent(destCoordStr)}&waypoints=${encodeURIComponent(defaultWpStr)}&travelmode=driving`;
        try {
          const LIMIT = Number(process.env.FINAL_PERMUTATION_LIMIT || 6);
          const coords = [...waypointsArr];
          let bestOrder = coords;
          let bestDuration = Number.MAX_SAFE_INTEGER;
          const debugFinal = process.env.DEBUG_FINAL_ORDER === 'true';
          // Evaluate a given waypoint order
          async function evalOrder(orderArr) {
            const orderStr = orderArr.join('|');
            const params = {
              origin: `${originCoords.lat},${originCoords.lng}`,
              destination: `${destinationCoords.lat},${destinationCoords.lng}`,
              waypoints: orderStr,
              key: process.env.GOOGLE_MAPS_API_KEY
            };
            const resp = await axios.get('https://maps.googleapis.com/maps/api/directions/json', { params });
            if (!resp.data || resp.data.status !== 'OK') return Number.MAX_SAFE_INTEGER;
            const dur = resp.data.routes[0].legs.reduce((s, l) => s + l.duration.value, 0);
            if (debugFinal) {
              console.log('[FINAL-ORDER][eval]', orderStr, '→', dur);
            }
            return dur;
          }
          // Permutation generator (Heap's algorithm)
          async function searchBestPermutation(arr) {
            const a = arr.slice();
            const c = new Array(a.length).fill(0);
            // Evaluate initial order
            let dur = await evalOrder(a);
            if (dur < bestDuration) { bestDuration = dur; bestOrder = a.slice(); }
            let i = 0;
            while (i < a.length) {
              if (c[i] < i) {
                if (i % 2 === 0) { [a[0], a[i]] = [a[i], a[0]]; } else { [a[c[i]], a[i]] = [a[i], a[c[i]]]; }
                c[i]++;
                i = 0;
                dur = await evalOrder(a);
                if (dur < bestDuration) { bestDuration = dur; bestOrder = a.slice(); }
              } else {
                c[i] = 0; i++;
              }
            }
          }
          if (coords.length <= LIMIT) {
            await searchBestPermutation(coords);
          } else {
            // Fallback: use Google's optimize:true when permutations are too many
            const params = {
              origin: `${originCoords.lat},${originCoords.lng}`,
              destination: `${destinationCoords.lat},${destinationCoords.lng}`,
              waypoints: `optimize:true|${defaultWpStr}`,
              key: process.env.GOOGLE_MAPS_API_KEY
            };
            const resp = await axios.get('https://maps.googleapis.com/maps/api/directions/json', { params });
            if (resp.data && resp.data.status === 'OK') {
              const order = Array.isArray(resp.data.routes[0].waypoint_order) ? resp.data.routes[0].waypoint_order : [];
              if (order.length === coords.length) bestOrder = order.map(i => coords[i]);
              bestDuration = resp.data.routes[0].legs.reduce((s, l) => s + l.duration.value, 0);
            }
          }
          if (debugFinal) {
            console.log('[FINAL-ORDER][best]', bestOrder.join('|'), '→', bestDuration);
          }
          // Build final waypoint string from coordinates (stable for Maps URLs)
          const finalWpStr = bestOrder.join('|');
          const originCoordStr = `${originCoords.lat},${originCoords.lng}`;
          const destCoordStr = `${destinationCoords.lat},${destinationCoords.lng}`;
          // Build orderedStops for debugging/clarity
          const coordToName = new Map();
          results.forEach(({ stop }) => {
            if (!stop || !stop.location) return;
            const key = `${stop.location.lat.toFixed(6)},${stop.location.lng.toFixed(6)}`;
            coordToName.set(key, stop.name);
          });
          const orderedStops = bestOrder.map(c => {
            const [lat, lng] = c.split(',').map(Number);
            const key = `${lat.toFixed(6)},${lng.toFixed(6)}`;
            return coordToName.get(key) || c;
          });
          if (process.env.DEBUG_FINAL_ORDER === 'true') {
            console.log('[FINAL-ORDER][names]', orderedStops.join(' -> '));
          }
          mapsLink = `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(originCoordStr)}&destination=${encodeURIComponent(destCoordStr)}&waypoints=${encodeURIComponent(finalWpStr)}&travelmode=driving`;
          totalDetourSeconds = Math.max(0, bestDuration - baseRoute.duration);
          // Attach orderedStops to response object via closure var for later return
          req._orderedStops = orderedStops;
        } catch (_) {
          totalDetourSeconds = results.reduce((acc, r) => acc + (r.stop?.detourSeconds || 0), 0);
        }
      } else {
        const originCoordStr = `${originCoords.lat},${originCoords.lng}`;
        const destCoordStr = `${destinationCoords.lat},${destinationCoords.lng}`;
        mapsLink = `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(originCoordStr)}&destination=${encodeURIComponent(destCoordStr)}&travelmode=driving`;
        totalDetourSeconds = 0;
      }
      return res.json({ stops: results, orderedStops: req._orderedStops, totalDetourSeconds, mapsLink });
    } else {
      // ───────────── SYSTEM 1 LOGIC (short trips, ≤30km, origin-based) ─────────────

      // Combo logic for EXACTLY 2 keywords
      if (normalizedKeywords.length === 2) {
        const minRating0 = normalizedKeywords[0].minRating !== undefined ? Number(normalizedKeywords[0].minRating) : null;
        const minRating1 = normalizedKeywords[1].minRating !== undefined ? Number(normalizedKeywords[1].minRating) : null;
        const [firstStopsRaw, secondStopsRaw] = await Promise.all([
          getStopsAlongRoute(originCoords, destinationCoords, normalizedKeywords[0].keyword || normalizedKeywords[0]),
          getStopsAlongRoute(originCoords, destinationCoords, normalizedKeywords[1].keyword || normalizedKeywords[1])
        ]);
        // Apply minRating filter if present
        let firstStops = firstStopsRaw;
        let secondStops = secondStopsRaw;
        if (typeof minRating0 === 'number' && !isNaN(minRating0)) {
          firstStops.forEach(poi => {
            if (typeof poi.rating === 'number' && poi.rating < minRating0) {
              console.log(`❌ Excluded: ${poi.name} — Rating ${poi.rating}`);
            }
          });
          firstStops = firstStops.filter(poi => typeof poi.rating === 'number' && poi.rating >= minRating0);
          console.log(`[FILTER] minRating: ${minRating0} → remaining: ${firstStops.length}`);
        }
        if (typeof minRating1 === 'number' && !isNaN(minRating1)) {
          secondStops.forEach(poi => {
            if (typeof poi.rating === 'number' && poi.rating < minRating1) {
              console.log(`❌ Excluded: ${poi.name} — Rating ${poi.rating}`);
            }
          });
          secondStops = secondStops.filter(poi => typeof poi.rating === 'number' && poi.rating >= minRating1);
          console.log(`[FILTER] minRating: ${minRating1} → remaining: ${secondStops.length}`);
        }
        if (!firstStops.length || !secondStops.length) {
          return res.status(404).json({ message: 'No stops found for one or both keywords' });
        }
        const combo = await findBestStopCombo(
          `${originCoords.lat},${originCoords.lng}`,
          `${destinationCoords.lat},${destinationCoords.lng}`,
          baseRoute,
          [firstStops, secondStops]
        );
        if (!combo) {
          return res.status(404).json({ message: 'No optimal stop combination found' });
        }
        const waypoints = combo.stops
          .filter(s => !s.isAtDestination)
          .map(s => `${s.location.lat},${s.location.lng}`)
          .join('|');
        const mapsLink = waypoints
          ? `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(origin)}&destination=${encodeURIComponent(destination)}&waypoints=${encodeURIComponent(waypoints)}`
          : `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(origin)}&destination=${encodeURIComponent(destination)}`;
        return res.json({
          stops: [
            { keyword: normalizedKeywords[0].keyword || normalizedKeywords[0], stop: combo.stops[0] },
            { keyword: normalizedKeywords[1].keyword || normalizedKeywords[1], stop: combo.stops[1] }
          ],
          totalDetourSeconds: combo.totalDetourSeconds,
          mapsLink
        });
      }

      // Fallback: single-keyword or >2-keyword logic
      const results = [];
      for (const kwObj of normalizedKeywords) {
        const keyword = kwObj.keyword || kwObj;
        const minRating = kwObj.minRating !== undefined ? Number(kwObj.minRating) : null;
        let stops = await getStopsAlongRoute(originCoords, destinationCoords, keyword);
        stops = stops.filter(p => !p.business_status || p.business_status === 'OPERATIONAL');
        // Determine origin local time offset to avoid device-time ambiguity
        let originTzMin = await getTimezoneOffsetMinutes(originCoords.lat, originCoords.lng);
        if (originTzMin === null) originTzMin = 0;
        // Filter by opening-hours using near-now ETA for System 1 (origin local time)
        const etaOffset = Number(process.env.SYS1_ETA_OFFSET_S || 600);
        stops = await filterOpenCandidatesWithEta(originCoords, destinationCoords, baseRoute, stops, etaOffset, originTzMin);
        // Apply minRating filter if present
        if (typeof minRating === 'number' && !isNaN(minRating)) {
          stops.forEach(poi => {
            if (typeof poi.rating === 'number' && poi.rating < minRating) {
              console.log(`❌ Excluded: ${poi.name} — Rating ${poi.rating}`);
            }
          });
          stops = stops.filter(poi => typeof poi.rating === 'number' && poi.rating >= minRating);
          console.log(`[FILTER] minRating: ${minRating} → remaining: ${stops.length}`);
        }
        if (!stops.length) {
          console.warn(`⚠️ No stops found for keyword "${keyword}"`);
          continue;
        }
        const best = await findBestStop(
          `${originCoords.lat},${originCoords.lng}`,
          `${destinationCoords.lat},${destinationCoords.lng}`,
          baseRoute,
          stops
        );
        if (best) {
          results.push({ keyword, stop: best });
        } else {
          console.warn(`⚠️ No optimal stop found for "${keyword}"`);
        }
      }
      if (results.length === 0) {
        return res.status(404).json({ message: 'No optimal stops found for any keyword' });
      }
      const waypoints = results
        .filter(r => !r.stop.isAtDestination)
        .map(r => `${r.stop.location.lat},${r.stop.location.lng}`)
        .join('|');
      const mapsLink = waypoints
        ? `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(origin)}&destination=${encodeURIComponent(destination)}&waypoints=${encodeURIComponent(waypoints)}`
        : `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(origin)}&destination=${encodeURIComponent(destination)}`;
      res.json({ stops: results, mapsLink });
    }
  } catch (err) {
    console.error('Smart stop error:', err);
    const includeDetails = process.env.NODE_ENV !== 'production';
    res.status(500).json({ error: 'Failed to process smart stop', ...(includeDetails ? { details: err.message } : {}) });
  }
});

// ───────────── Simple API test endpoint ─────────────
app.get('/test/google', requireDevice, async (_req, res) => {
  try {
    const result = await axios.get('https://maps.googleapis.com/maps/api/geocode/json', {
      params: { address: 'Chisinau', key: process.env.GOOGLE_MAPS_API_KEY }
    });
    res.json(result.data);
  } catch (error) {
    console.error('Geocode fetch error:', error.response?.data || error.message);
    res.status(500).json({ error: error.response?.data || error.message });
  }
});

// Health check
app.get('/healthz', (_req, res) => res.status(200).json({ status: 'ok', version: APP_VERSION }));

// ───────────── Start server ─────────────
const PORT = process.env.PORT || 8080; // Prefer env PORT
app.listen(PORT, () => {
  console.log(`✅ Server running on http://localhost:${PORT}`);
  console.log(`🌍 Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log(`🔧 Port: ${PORT}`);
  console.log(`🧩 Version: ${APP_VERSION}`);
});