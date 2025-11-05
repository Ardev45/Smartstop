const axios = require('axios');
const polyline = require('@mapbox/polyline');
const { findBestStop } = require('./scorer');

function getDistanceMeters(lat1, lon1, lat2, lon2) {
  const R = 6371e3;
  const toRad = x => x * Math.PI / 180;
  const φ1 = toRad(lat1);
  const φ2 = toRad(lat2);
  const Δφ = toRad(lat2 - lat1);
  const Δλ = toRad(lon2 - lon1);

  const a = Math.sin(Δφ/2)**2 +
            Math.cos(φ1) * Math.cos(φ2) *
            Math.sin(Δλ/2)**2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
  return R * c;
}

// Route-aware helpers
function decodePolyline(overviewPolyline) {
  return polyline.decode(overviewPolyline).map(([lat, lng]) => ({ lat, lng }));
}

function accumulatePolylineDistances(points) {
  const cum = [0];
  for (let i = 1; i < points.length; i++) {
    cum[i] = cum[i - 1] + getDistanceMeters(
      points[i-1].lat, points[i-1].lng, points[i].lat, points[i].lng
    );
  }
  return cum;
}

function closestPointIndex(points, poi) {
  let min = Infinity, minIdx = 0;
  for (let i = 0; i < points.length; i++) {
    const d = getDistanceMeters(points[i].lat, points[i].lng, poi.location.lat, poi.location.lng);
    if (d < min) { min = d; minIdx = i; }
  }
  return minIdx;
}

function projectAlongRouteMeters(overviewPolyline, poi) {
  const pts = decodePolyline(overviewPolyline);
  if (pts.length === 0) return 0;
  const cum = accumulatePolylineDistances(pts);
  const idx = closestPointIndex(pts, poi);
  return cum[idx];
}

async function findBestStopInSegmentByPolyline(origin, destination, baseRoute, pois, segment, overviewPolyline) {
  // Use robust segment filtering with along-route projection
  const segmentStops = filterPoisBySegment(overviewPolyline, pois, segment, Number(process.env.SEGMENT_FILTER_DISTANCE_M || 1000));
  if (segmentStops.length === 0) {
    console.warn(`⚠️ No stops found within ${segment} segment`);
    return null;
  }
  // Reuse original scoring logic on filtered POIs
  const best = await findBestStop(origin, destination, baseRoute, segmentStops);
  return best;
}

// Helper: filter POIs by proximity to a segment portion of the polyline
function filterPoisBySegment(overviewPolyline, pois, segment, maxDistanceFromSegment = 1000) {
  const points = decodePolyline(overviewPolyline);
  if (points.length === 0) return [];

  const cum = accumulatePolylineDistances(points);
  const total = cum[cum.length - 1] || 1;
  const oneThird = total / 3;

  let minM = 0, maxM = total;
  if (segment === 'start') { minM = 0; maxM = oneThird; }
  else if (segment === 'middle') { minM = oneThird; maxM = 2 * oneThird; }
  else if (segment === 'end') { minM = 2 * oneThird; maxM = total; }
  else throw new Error("Invalid segment");

  const annotated = [];
  for (const poi of pois) {
    // compute min lateral distance to route
    let minDist = Infinity;
    for (let i = 0; i < points.length; i++) {
      const d = getDistanceMeters(poi.location.lat, poi.location.lng, points[i].lat, points[i].lng);
      if (d < minDist) minDist = d;
      if (minDist <= maxDistanceFromSegment) break;
    }
    if (minDist > maxDistanceFromSegment) continue;

    const ar = projectAlongRouteMeters(overviewPolyline, poi);
    if (ar < minM || ar > maxM) continue;

    annotated.push({ ...poi, _arDist: ar, _routeProximityM: minDist });
  }

  return annotated;
}

// Compute globally optimal combo of one stop per keyword within a segment (original polyline-based)
async function findBestStopsComboInSegment(origin, destination, baseRoute, perKeywordPois, segment, overviewPolyline, options = {}) {
  const API_KEY = process.env.GOOGLE_MAPS_API_KEY;
  const maxCandidatesPerKeyword = Number(process.env.MAX_CANDIDATES_PER_KEYWORD || options.maxCandidatesPerKeyword || 6);
  const maxDistanceFromSegment = Number(process.env.SEGMENT_FILTER_DISTANCE_M || options.maxDistanceFromSegment || 1000);
  const atDestThresholdM = Number(process.env.AT_DEST_THRESHOLD_M || options.atDestThresholdM || 200);

  // 1) segment-gate + rating/route-proximity sort + cap
  const filteredGroups = perKeywordPois.map(group => {
    const segFiltered = filterPoisBySegment(overviewPolyline, group, segment, maxDistanceFromSegment);

    // Determine segment center for tie-breaking by along-route distance
    const pts = decodePolyline(overviewPolyline);
    const cum = accumulatePolylineDistances(pts);
    const total = cum[cum.length - 1] || 1;
    const oneThird = total / 3;
    const segmentCenterM = segment === 'start' ? oneThird / 2 : segment === 'middle' ? 1.5 * oneThird : (2.5 * oneThird);

    const withScore = [...segFiltered].sort((a, b) => {
      const pa = typeof a._routeProximityM === 'number' ? a._routeProximityM : Infinity;
      const pb = typeof b._routeProximityM === 'number' ? b._routeProximityM : Infinity;
      if (pa !== pb) return pa - pb; // prefer closer to route

      const ra = typeof a.rating === 'number' ? a.rating : -1;
      const rb = typeof b.rating === 'number' ? b.rating : -1;
      if (rb !== ra) return rb - ra; // higher rating next

      // segment-position tie breaker
      const da = segment === 'start' ? a._arDist : segment === 'end' ? -a._arDist : Math.abs(a._arDist - segmentCenterM);
      const db = segment === 'start' ? b._arDist : segment === 'end' ? -b._arDist : Math.abs(b._arDist - segmentCenterM);
      return da - db;
    });

    return withScore.slice(0, Math.max(1, maxCandidatesPerKeyword));
  });

  // If any group has no candidates, no combo possible
  if (filteredGroups.some(g => g.length === 0)) {
    return null;
  }

  // Cartesian product of candidates (choose one stop per keyword)
  function* cartesianProduct(groups) {
    const indices = new Array(groups.length).fill(0);
    const lengths = groups.map(g => g.length);
    let done = false;
    while (!done) {
      yield indices.map((idx, i) => groups[i][idx]);
      // increment
      for (let i = groups.length - 1; i >= 0; i--) {
        indices[i]++;
        if (indices[i] < lengths[i]) break;
        indices[i] = 0;
        if (i === 0) done = true;
      }
    }
  }

  // Generate permutations of array indices [0..n-1]
  function* permutations(arr) {
    const a = arr.slice();
    const n = a.length;
    const c = new Array(n).fill(0);
    yield a.slice();
    let i = 1;
    while (i < n) {
      if (c[i] < i) {
        const k = i % 2 && c[i];
        [a[i], a[k]] = [a[k], a[i]];
        c[i]++;
        i = 1;
        yield a.slice();
      } else {
        c[i] = 0;
        i++;
      }
    }
  }

  const [destLat, destLng] = destination.split(',').map(Number);
  const isAtDestination = poi => getDistanceMeters(poi.location.lat, poi.location.lng, destLat, destLng) <= atDestThresholdM;

  // Simple in-memory cache to avoid duplicate Directions calls for same ordered waypoints
  const routeCache = new Map();
  async function getRouteDurationForWaypoints(orderedPois) {
    // Skip waypoints that are effectively at the destination
    const effectiveWaypoints = orderedPois.filter(p => !isAtDestination(p));
    if (effectiveWaypoints.length === 0) {
      return { totalDuration: baseRoute.duration, detour: 0 };
    }
    const key = `${segment}::` + effectiveWaypoints.map(p => `${p.location.lat},${p.location.lng}`).join('|');
    if (routeCache.has(key)) return routeCache.get(key);

    try {
      const resp = await axios.get('https://maps.googleapis.com/maps/api/directions/json', {
        params: {
          origin,
          destination,
          waypoints: effectiveWaypoints.map(p => `${p.location.lat},${p.location.lng}`).join('|'),
          key: process.env.GOOGLE_MAPS_API_KEY
        }
      });
      const data = resp.data;
      if (data.status !== 'OK') {
        const result = { totalDuration: Number.MAX_SAFE_INTEGER, detour: Number.MAX_SAFE_INTEGER };
        routeCache.set(key, result);
        return result;
      }
      const totalDuration = data.routes[0].legs.reduce((sum, leg) => sum + leg.duration.value, 0);
      const detour = totalDuration - baseRoute.duration;
      const result = { totalDuration, detour };
      routeCache.set(key, result);
      return result;
    } catch (err) {
      const result = { totalDuration: Number.MAX_SAFE_INTEGER, detour: Number.MAX_SAFE_INTEGER };
      routeCache.set(key, result);
      return result;
    }
  }

  let best = null;
  let bestDetour = Number.MAX_SAFE_INTEGER;

  const keywordIndices = filteredGroups.map((_, idx) => idx);

  for (const combo of cartesianProduct(filteredGroups)) {
    // enforce forward order inside segment via _arDist monotonicity
    for (const order of permutations(keywordIndices)) {
      const orderedPois = order.map(i => combo[i]);

      let nonDecreasing = true;
      for (let i = 1; i < orderedPois.length; i++) {
        if ((orderedPois[i]._arDist || 0) < (orderedPois[i-1]._arDist || 0)) {
          nonDecreasing = false; break;
        }
      }
      if (!nonDecreasing) continue;

      const { detour } = await getRouteDurationForWaypoints(orderedPois);
      if (detour < bestDetour) {
        bestDetour = detour;
        best = {
          selectedByKeywordIndex: combo.map(p => ({ ...p, detourSeconds: null, isAtDestination: isAtDestination(p) })),
          ordered: order.map(i => ({ keywordIndex: i, stop: { ...combo[i], detourSeconds: null, isAtDestination: isAtDestination(combo[i]) } })),
          totalDetourSeconds: detour
        };
      }
    }
  }

  if (best) {
    console.log(`[COMBO][${segment}] detour=${Math.round(best.totalDetourSeconds/60)}m, order=`,
      best.ordered.map(o => ({ idx:o.keywordIndex, name: best.selectedByKeywordIndex[o.keywordIndex].name, arDist: Math.round(best.selectedByKeywordIndex[o.keywordIndex]._arDist||0) }))
    );
  }

  return best;
}

// ───────────── Route-conditioned combo search with beam ─────────────
async function findBestStopsComboRouteConditioned(origin, destination, baseRoute, perKeywordPois, segment, overviewPolyline, options = {}) {
  const SEGMENT_FILTER_DISTANCE_M = Number(process.env.SEGMENT_FILTER_DISTANCE_M || options.maxDistanceFromSegment || 1000);
  const AT_DEST_THRESHOLD_M = Number(process.env.AT_DEST_THRESHOLD_M || options.atDestThresholdM || 200);
  const MAX_CAND = Number(process.env.MAX_CANDIDATES_PER_KEYWORD || options.maxCandidatesPerKeyword || 6);
  const BEAM_WIDTH = Number(process.env.BEAM_WIDTH || options.beamWidth || 5);
  const LOCAL_STEP_RADIUS_M = Number(process.env.LOCAL_STEP_RADIUS_M || options.localStepRadiusM || 3000);
  const LOCAL_STEP_K = Number(process.env.LOCAL_STEP_K || options.localStepK || 10);
  const API_KEY = process.env.GOOGLE_MAPS_API_KEY;

  const [destLat, destLng] = destination.split(',').map(Number);
  const isAtDestination = poi => getDistanceMeters(poi.location.lat, poi.location.lng, destLat, destLng) <= AT_DEST_THRESHOLD_M;

  function filterByPolylineProximity(polylineStr, pois, thresholdM) {
    const pts = decodePolyline(polylineStr);
    if (pts.length === 0) return [];
    return pois
      .map(poi => {
        let minD = Infinity;
        for (let i = 0; i < pts.length; i++) {
          const d = getDistanceMeters(poi.location.lat, poi.location.lng, pts[i].lat, pts[i].lng);
          if (d < minD) minD = d;
        }
        const ar = projectAlongRouteMeters(polylineStr, poi);
        return { poi, minD, ar };
      })
      .filter(x => x.minD <= thresholdM)
      .map(x => ({ ...x.poi, _routeProximityM: x.minD, _arDist: x.ar }));
  }

  function rankAndCap(pois, cap) {
    return [...pois]
      .sort((a, b) => {
        const da = typeof a._arDist === 'number' ? a._arDist : Infinity;
        const db = typeof b._arDist === 'number' ? b._arDist : Infinity;
        if (da !== db) return da - db; // earliest along current route first
        const pa = typeof a._routeProximityM === 'number' ? a._routeProximityM : Infinity;
        const pb = typeof b._routeProximityM === 'number' ? b._routeProximityM : Infinity;
        if (pa !== pb) return pa - pb; // then closest to route
        const ra = typeof a.rating === 'number' ? a.rating : -1;
        const rb = typeof b.rating === 'number' ? b.rating : -1;
        return rb - ra;
      })
      .slice(0, Math.max(1, cap));
  }

  function pickStepCandidates(currentPolyline, group, cap, segment) {
    const pts = decodePolyline(currentPolyline);
    const cum = accumulatePolylineDistances(pts);
    const total = cum.length > 0 ? cum[cum.length - 1] : 0;
    const mid = total / 2;

    // Compute proximity and along-route distance to current polyline for the entire group
    const enriched = filterByPolylineProximity(currentPolyline, group, Number.MAX_SAFE_INTEGER);

    const scored = [...enriched].sort((a, b) => {
      if (segment === 'middle') {
        const da = Math.abs((a._arDist ?? Infinity) - mid);
        const db = Math.abs((b._arDist ?? Infinity) - mid);
        if (da !== db) return da - db; // closest to middle first
      } else if (segment === 'end') {
        const da = typeof a._arDist === 'number' ? a._arDist : -Infinity;
        const db = typeof b._arDist === 'number' ? b._arDist : -Infinity;
        if (da !== db) return db - da; // latest along route first
      } else {
        const da = typeof a._arDist === 'number' ? a._arDist : Infinity;
        const db = typeof b._arDist === 'number' ? b._arDist : Infinity;
        if (da !== db) return da - db; // earliest along route first
      }
      const pa = typeof a._routeProximityM === 'number' ? a._routeProximityM : Infinity;
      const pb = typeof b._routeProximityM === 'number' ? b._routeProximityM : Infinity;
      if (pa !== pb) return pa - pb; // then closest to route
      const ra = typeof a.rating === 'number' ? a.rating : -1;
      const rb = typeof b.rating === 'number' ? b.rating : -1;
      return rb - ra;
    });

    return scored.slice(0, Math.max(1, cap));
  }

  const routeCache = new Map();
  async function routeMetrics(waypoints) {
    // Exclude at-destination waypoints
    const effective = waypoints.filter(p => !isAtDestination(p));
    if (effective.length === 0) {
      return { duration: baseRoute.duration, polylineStr: baseRoute.polyline, waypointOrder: [] };
    }
    const coords = effective.map(p => `${p.location.lat},${p.location.lng}`);
    // Cache by exact input order so waypoint_order indices remain consistent
    const key = `opt:${coords.join('|')}`;
    if (routeCache.has(key)) return routeCache.get(key);
    try {
      const params = { origin, destination, key: API_KEY };
      // Ask Google to optimize waypoint order for minimal duration
      params.waypoints = `optimize:true|${coords.join('|')}`;
      const resp = await axios.get('https://maps.googleapis.com/maps/api/directions/json', { params });
      const data = resp.data;
      if (data.status !== 'OK') {
        const res = { duration: Number.MAX_SAFE_INTEGER, polylineStr: baseRoute.polyline, waypointOrder: [] };
        routeCache.set(key, res);
        return res;
      }
      const duration = data.routes[0].legs.reduce((s, l) => s + l.duration.value, 0);
      const polylineStr = data.routes[0].overview_polyline.points;
      const waypointOrder = Array.isArray(data.routes[0].waypoint_order) ? data.routes[0].waypoint_order : [];
      const res = { duration, polylineStr, waypointOrder };
      routeCache.set(key, res);
      return res;
    } catch (_) {
      const res = { duration: Number.MAX_SAFE_INTEGER, polylineStr: baseRoute.polyline, waypointOrder: [] };
      routeCache.set(key, res);
      return res;
    }
  }

  // Coarse initial filtering per keyword on base polyline
  const coarseGroups = perKeywordPois.map((group, kwIdx) => {
    if (!Array.isArray(group) || group.length === 0) return [];
    
    // If group is already small, keep as-is (no coarse pruning)
    if (group.length <= MAX_CAND) return [...group];

    // Try proximity to base polyline first
    const prox = filterByPolylineProximity(overviewPolyline, group, SEGMENT_FILTER_DISTANCE_M);
    let pool = prox && prox.length > 0 ? prox : group;

    const sorted = pool.sort((a, b) => {
      // If we have proximity metrics, prefer closer and earlier along-route
      const pa = typeof a._routeProximityM === 'number' ? a._routeProximityM : Infinity;
      const pb = typeof b._routeProximityM === 'number' ? b._routeProximityM : Infinity;
      if (pa !== pb) return pa - pb;
      const da = typeof a._arDist === 'number' ? a._arDist : Infinity;
      const db = typeof b._arDist === 'number' ? b._arDist : Infinity;
      if (da !== db) return da - db;
      // Fall back to rating desc
      const ra = typeof a.rating === 'number' ? a.rating : -1;
      const rb = typeof b.rating === 'number' ? b.rating : -1;
      return rb - ra;
    });

    return sorted.slice(0, Math.max(1, MAX_CAND));
  });

  console.log(`[RC][${segment}] coarse sizes:`, coarseGroups.map(g => g.length));

  if (coarseGroups.some(g => g.length === 0)) {
    console.warn(`[RC][${segment}] abort: empty coarse group`);
    return null;
  }

  // Permute keyword order inside segment
  function* permutations(arr) {
    const a = arr.slice();
    const n = a.length;
    const c = new Array(n).fill(0);
    yield a.slice();
    let i = 1;
    while (i < n) {
      if (c[i] < i) {
        const k = i % 2 && c[i];
        [a[i], a[k]] = [a[k], a[i]];
        c[i]++;
        i = 1;
        yield a.slice();
      } else {
        c[i] = 0;
        i++;
      }
    }
  }

  let globalBest = null;
  let globalBestDuration = Number.MAX_SAFE_INTEGER;

  const keywordIdxs = coarseGroups.map((_, idx) => idx);

  for (const perm of permutations(keywordIdxs)) {
    console.log(`[RC][${segment}] perm:`, perm.join('>'));
    // Beam state
    let beam = [{ waypoints: [], duration: baseRoute.duration, polylineStr: baseRoute.polyline, picks: [], perStopIncrements: [], lastPickArDist: 0, lastPickArDistBase: 0 }];

    for (let t = 0; t < perm.length; t++) {
      const kwIdx = perm[t];
      const nextBeam = [];
      for (const state of beam) {
        // Refresh current route metrics for this beam state (ensures polylineStr is valid)
        const current = await routeMetrics(state.waypoints);
        const currentDuration = current.duration === Number.MAX_SAFE_INTEGER ? state.duration : current.duration;
        const currentPolyline = current.polylineStr || state.polylineStr;

        // Route-conditioned step candidates: nearest along current polyline, no strict segment gate
        const dynamicCap = Math.max(BEAM_WIDTH * 3, 10);
        // Broad set
        const broad = pickStepCandidates(currentPolyline, coarseGroups[kwIdx], dynamicCap, segment);
        // Local vicinity set (force-evaluate nearest around current path)
        const local = rankAndCap(
          filterByPolylineProximity(currentPolyline, coarseGroups[kwIdx], LOCAL_STEP_RADIUS_M),
          LOCAL_STEP_K
        );
        // Merge unique by place_id/coords
        const merged = [];
        const seen = new Set();
        for (const src of [local, broad]) {
          for (const p of src) {
            const key = (p.place_id ? `id:${p.place_id}` : `xy:${p.location.lat.toFixed(6)},${p.location.lng.toFixed(6)}`);
            if (seen.has(key)) continue;
            seen.add(key);
            merged.push(p);
          }
        }
        const candidates = merged;
        console.log(`[RC][${segment}] step ${t} candidates: local=${local.length}, broad=${broad.length}, merged=${candidates.length}`);

        for (const cand of candidates) {
          const nextWaypoints = [...state.waypoints];
          const atDest = isAtDestination(cand);
          if (!atDest) nextWaypoints.push(cand);
          const metrics = await routeMetrics(nextWaypoints);
          const newDuration = metrics.duration;
          const inc = Math.max(0, newDuration - currentDuration);
          const candAr = projectAlongRouteMeters(currentPolyline, cand);
          // Base-route projection to avoid backtracking relative to the original route
          const candArBase = projectAlongRouteMeters(overviewPolyline, cand);
          // Enforce non-decreasing along-route distance to avoid backtracking within segment
          const MONO_TOL = Number(process.env.AR_MONO_TOLERANCE_M || 250);
          if (candAr + MONO_TOL < state.lastPickArDist) {
            continue;
          }
          // Enforce monotonicity relative to the base route as well
          if (candArBase + MONO_TOL < state.lastPickArDistBase) {
            continue;
          }
          const nextState = {
            waypoints: nextWaypoints,
            duration: newDuration,
            polylineStr: metrics.polylineStr,
            picks: [...state.picks, { kwIdx, cand, inc }],
            perStopIncrements: [...state.perStopIncrements, inc],
            lastPickArDist: candAr,
            lastPickArDistBase: candArBase
          };
          nextBeam.push(nextState);
        }
      }
      // Keep top BEAM_WIDTH by duration, then earliest along-route pick
      nextBeam.sort((a, b) => (a.duration - b.duration) || (a.lastPickArDist - b.lastPickArDist));
      beam = nextBeam.slice(0, Math.max(1, BEAM_WIDTH));
      if (beam.length === 0) break;
    }

    if (beam.length === 0) continue;
    const bestState = beam[0];
    console.log(`[RC][${segment}] bestState duration:`, bestState.duration, 'stops:', bestState.picks.length);
    if (bestState.duration <= globalBestDuration) {
      // Re-evaluate the final set of waypoints with optimization to get the true minimal duration and order
      const finalMetrics = await routeMetrics(bestState.waypoints);
      globalBestDuration = finalMetrics.duration;
      // Build outputs using optimized order
      const selectedByKeywordIndex = new Array(coarseGroups.length).fill(null);
      // Map kwIdx -> chosen stop
      const kwToStop = new Map();
      const kwToInc = new Map();
      for (let i = 0; i < bestState.picks.length; i++) {
        const { kwIdx, cand, inc } = bestState.picks[i];
        const stopOut = { ...cand, isAtDestination: isAtDestination(cand), detourSeconds: inc };
        kwToStop.set(kwIdx, stopOut);
        kwToInc.set(kwIdx, inc);
        selectedByKeywordIndex[kwIdx] = stopOut;
      }
      // Compose ordered waypoints according to Google's optimized order
      const nonDestStops = bestState.waypoints; // already excludes destination-near points
      const orderIdxs = finalMetrics.waypointOrder && finalMetrics.waypointOrder.length === nonDestStops.length
        ? finalMetrics.waypointOrder
        : nonDestStops.map((_, idx) => idx);
      const orderedWaypoints = orderIdxs.map(i => `${nonDestStops[i].location.lat},${nonDestStops[i].location.lng}`);
      // Also build ordered array of { keywordIndex, stop } in that same order
      const ordered = [];
      // Build a lookup from coordinates to kwIdx (unique by rounded coords)
      const coordToKwIdx = new Map();
      for (const { kwIdx, cand } of bestState.picks) {
        const key = `${cand.location.lat.toFixed(6)},${cand.location.lng.toFixed(6)}`;
        coordToKwIdx.set(key, kwIdx);
      }
      for (const i of orderIdxs) {
        const stop = nonDestStops[i];
        const key = `${stop.location.lat.toFixed(6)},${stop.location.lng.toFixed(6)}`;
        const kwIdx = coordToKwIdx.get(key);
        if (typeof kwIdx === 'number') {
          ordered.push({ keywordIndex: kwIdx, stop: kwToStop.get(kwIdx) });
        }
      }
      globalBest = {
        selectedByKeywordIndex,
        ordered,
        orderedWaypoints,
        totalDetourSeconds: Math.max(0, finalMetrics.duration - baseRoute.duration)
      };
      console.log(`[RC][${segment}] chose plan totalDetourSec=`, globalBest.totalDetourSeconds, 'ordered=', ordered.map(o => o.stop.name).join(' → '));
    }
  }

  if (!globalBest) console.warn(`[RC][${segment}] returning null (no beam result)`);
  return globalBest;
}
  

module.exports = {
  findBestStopInSegmentByPolyline,
  findBestStopsComboInSegment,
  findBestStopsComboRouteConditioned
};
