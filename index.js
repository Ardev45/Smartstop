const dotenv = require('dotenv');
const express = require('express');
const axios = require('axios');
const { getCoordinates, getStopsAlongRoute } = require('./services/places');
const { getRoute } = require('./services/directions');
const { findBestStop, findBestStopCombo } = require('./utils/scorer');
const { findBestStopInSegmentByPolyline } = require('./utils/scorer2');
const polyline = require('@mapbox/polyline');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const hpp = require('hpp');
const { isKeyAllowed, getRateLimitIdentity } = require('./auth/keys');

dotenv.config();

const app = express();

// Behind proxies (Elastic Beanstalk / Load Balancer)
app.set('trust proxy', 1);

const enableHttps = process.env.ENFORCE_HTTPS === 'true';

// Security hardening
app.disable('x-powered-by');
if (enableHttps) {
  const cspDirectives = {
    defaultSrc: ["'self'"],
    baseUri: ["'self'"],
    frameAncestors: ["'self'"],
    objectSrc: ["'none'"],
    scriptSrc: ["'self'", "'unsafe-inline'", 'https://maps.googleapis.com', 'https://maps.gstatic.com'],
    scriptSrcAttr: ["'none'"],
    styleSrc: ["'self'", 'https:', "'unsafe-inline'"],
    imgSrc: ["'self'", 'data:', 'https://maps.gstatic.com', 'https://maps.googleapis.com'],
    connectSrc: ["'self'", 'https://maps.googleapis.com'],
    fontSrc: ["'self'", 'https:', 'data:'],
    upgradeInsecureRequests: []
  };
  app.use(helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    // HSTS only on HTTPS envs
    hsts: undefined,
    contentSecurityPolicy: { directives: cspDirectives }
  }));
} else {
  // No HSTS and no CSP in HTTP-only mode to avoid upgrades blocking assets
  app.use(helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    hsts: false,
    contentSecurityPolicy: false
  }));
}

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

// CORS
const defaultAllowedOrigins = ['http://localhost:3000'];
const envAllowed = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);
const allowedOrigins = envAllowed.length ? envAllowed : (process.env.NODE_ENV === 'development' ? ['*'] : defaultAllowedOrigins);

app.use(cors({
  origin: allowedOrigins.includes('*') ? true : function(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    return callback(new Error('Not allowed by CORS'));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Origin', 'X-Requested-With', 'Content-Type', 'Accept'],
  maxAge: 86400
}));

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

// Reusable route-level API key middleware (device-aware)
function requireApiKey(req, res, next) {
  // If neither a global token nor allowed list is configured, allow traffic (dev)
  const hasGate = Boolean(process.env.API_ACCESS_TOKEN) || Boolean(process.env.ALLOWED_API_KEYS || process.env.ALLOWED_API_KEYS_JSON || process.env.ALLOWED_KEYS_FILE);
  if (!hasGate) return next();
  if (req.method === 'OPTIONS') return next();
  if (req.path === '/healthz') return next();
  const providedKey = req.headers['x-api-key'];
  const providedDeviceId = req.headers['x-device-id'];
  if (isKeyAllowed(providedKey, providedDeviceId)) return next();
  return res.status(401).json({ error: 'Unauthorized' });
}

// Block test endpoints unless enabled
const enableTestEndpoints = process.env.ENABLE_TEST_ENDPOINTS === 'true';
if (!enableTestEndpoints) {
  app.use(['/test/geocode', '/test/google'], (_req, res) => res.status(404).send('Not found'));
}

// Serve static files (disabled by default in production)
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
app.get('/validate-distance', requireApiKey, async (req, res) => {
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
    cumDist += dists[i - 1];
    if (cumDist >= targetDist) {
      const [lat, lng] = points[i];
      return { lat, lng };
    }
  }
  // Fallback: last point
  const [lat, lng] = points[points.length - 1];
  return { lat, lng };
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

// ───────────── Main Smart-Stop endpoint ─────────────
app.post('/smart-stop', requireApiKey, smartStopLimiter, async (req, res) => {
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
      const results = [];
      for (const kwObj of normalizedKeywords) {
        const keyword = kwObj.keyword || kwObj;
        const preference = kwObj.preference || 'end';
        const minRating = kwObj.minRating !== undefined ? Number(kwObj.minRating) : null;
        let radius = 30000; // default 30km
        let useRankByDistance = false;
        let searchPoint = originCoords;
        if (preference === 'start') {
          searchPoint = originCoords;
        } else if (preference === 'middle') {
          // Use the midpoint along the route
          const { point } = getInterpolatedPointByFraction(baseRoute.polyline, 1/2);
          searchPoint = point;
        } else if (preference === 'end') {
          searchPoint = destinationCoords; // Use the actual destination
        }
        let stops = await getStopsAlongRoute(searchPoint, destinationCoords, keyword, radius, useRankByDistance);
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
          console.warn(`⚠️ No stops found for keyword "${keyword}" at preference "${preference}"`);
          continue;
        }
        let best;
        if (preference === 'end') {
          // Strictly filter to POIs within 2km of the destination
          const maxDistToDest = 2000; // meters
          stops = stops.filter(poi => {
            const distToDest = getDistanceBetweenCoords(destinationCoords, poi.location);
            const included = distToDest <= maxDistToDest;
            console.log(`[END FINAL FILTER] POI ${poi.name} at ${(distToDest/1000).toFixed(2)}km from destination - ${included ? 'INCLUDED' : 'EXCLUDED'}`);
            return included;
          });
          if (!stops.length) {
            console.warn(`⚠️ No stops found within 2km of destination for keyword "${keyword}"`);
            continue;
          }
          best = await findBestStop(
            `${originCoords.lat},${originCoords.lng}`,
            `${destinationCoords.lat},${destinationCoords.lng}`,
            baseRoute,
            stops
          );
        } else if (preference === 'middle') {
          best = await findBestStopInSegmentByPolyline(
            `${originCoords.lat},${originCoords.lng}`,
            `${destinationCoords.lat},${destinationCoords.lng}`,
            baseRoute,
            stops,
            preference,
            baseRoute.polyline
          );
        } else if (preference === 'start') {
          // No filtering, just use all POIs from the API
          console.log(`[START] POIs found:`, stops.map(poi => `${poi.name} (${poi.location.lat},${poi.location.lng})`).join('; '));
          best = await findBestStop(
            `${originCoords.lat},${originCoords.lng}`,
            `${destinationCoords.lat},${destinationCoords.lng}`,
            baseRoute,
            stops
          );
        }
        if (best) {
          results.push({ keyword, stop: best });
        } else {
          console.warn(`⚠️ No optimal stop found for "${keyword}" in segment "${preference}"`);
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
      return res.json({ stops: results, mapsLink });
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
app.get('/test/google', requireApiKey, async (_req, res) => {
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
app.get('/healthz', (_req, res) => res.status(200).json({ status: 'ok' }));

// ───────────── Start server ─────────────
const PORT = process.env.PORT || 8080; // Prefer env PORT
app.listen(PORT, () => {
  console.log(`✅ Server running on http://localhost:${PORT}`);
  console.log(`🌍 Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log(`🔧 Port: ${PORT}`);
});