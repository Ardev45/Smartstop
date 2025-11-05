const axios = require('axios');
const API_KEY = process.env.GOOGLE_MAPS_API_KEY;

// Calculate distance from a point to a line segment
function calculateDistanceToLine(lineLat1, lineLng1, lineLat2, lineLng2, pointLat, pointLng) {
  // Convert to radians
  const lat1 = lineLat1 * Math.PI / 180;
  const lng1 = lineLng1 * Math.PI / 180;
  const lat2 = lineLat2 * Math.PI / 180;
  const lng2 = lineLng2 * Math.PI / 180;
  const lat3 = pointLat * Math.PI / 180;
  const lng3 = pointLng * Math.PI / 180;

  // Calculate the distance using the haversine formula
  const R = 6371000; // Earth's radius in meters
  
  // Distance from point to line using cross-track distance
  const d13 = Math.acos(Math.sin(lat1) * Math.sin(lat3) + Math.cos(lat1) * Math.cos(lat3) * Math.cos(lng3 - lng1));
  const d12 = Math.acos(Math.sin(lat1) * Math.sin(lat2) + Math.cos(lat1) * Math.cos(lat2) * Math.cos(lng2 - lng1));
  const d23 = Math.acos(Math.sin(lat2) * Math.sin(lat3) + Math.cos(lat2) * Math.cos(lat3) * Math.cos(lng3 - lng2));
  
  // Calculate cross-track distance
  const crossTrack = Math.asin(Math.sin(d13) * Math.sin(Math.acos((Math.cos(d13) - Math.cos(d12) * Math.cos(d23)) / (Math.sin(d12) * Math.sin(d23)))));
  
  return Math.abs(crossTrack * R);
}

// Helper to calculate Haversine distance in meters
function getDistanceMeters(lat1, lon1, lat2, lon2) {
  const R = 6371e3; // meters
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

// Single-stop scoring with progressive expansion
async function findBestStop(origin, destination, baseRoute, pois) {
  const INITIAL_CAP = 6;
  const EXPANDED_CAP = 20;
  const DETOUR_THRESHOLD_SECONDS = 300; // 5 minutes

  let best = null;
  let bestScore = Number.MAX_SAFE_INTEGER;

  // Check if any POI is within 100 meters of destination (prioritize destination stops)
  const [destLat, destLng] = destination.split(',').map(Number);
  const thresholdMeters = 100;
  
  // First, scan all candidates for destination stops (most efficient)
  let destinationPoi = null;
  for (const poi of pois) {
    const dist = getDistanceMeters(poi.location.lat, poi.location.lng, destLat, destLng);
    if (dist <= thresholdMeters) {
      destinationPoi = poi;
      console.log(`🏁 Found destination POI "${poi.name}" within ${Math.round(dist)}m of destination`);
      break; // Found one, that's enough
    }
  }
  
  // If we found a destination POI, return it immediately (highest priority)
  if (destinationPoi) {
    return {
      ...destinationPoi,
      detourSeconds: 0,
      isAtDestination: true
    };
  }

  // Helper function to evaluate a candidate
  async function evaluateCandidate(poi) {
    const poiLocation = `${poi.location.lat},${poi.location.lng}`;
    const label = `${poi.name} @ ${poiLocation}`;

    // Check if POI is on the direct route path (within 100m of straight line)
    const [originLat, originLng] = origin.split(',').map(Number);
    const [destLat, destLng] = destination.split(',').map(Number);
    const poiLat = poi.location.lat;
    const poiLng = poi.location.lng;
    
    // Calculate distance from POI to straight line between origin and destination
    const distanceToRoute = calculateDistanceToLine(originLat, originLng, destLat, destLng, poiLat, poiLng);
    
    let detour = 0;
    let totalDuration = baseRoute.duration;
    
    if (distanceToRoute <= 100) {
      // POI is on the route path, assign 0 detour
      detour = 0;
      totalDuration = baseRoute.duration;
      console.log(`🧪 ${label} → Detour: 0 min (ON ROUTE - ${Math.round(distanceToRoute)}m from direct path)`);
    } else {
      // Calculate actual detour using Google Directions API
      try {
        const response = await axios.get('https://maps.googleapis.com/maps/api/directions/json', {
          params: {
            origin,
            destination,
            waypoints: poiLocation,
            key: API_KEY,
            // Use same parameters as base route for consistent calculation
            mode: 'driving',
            avoid: '',
            traffic_model: 'best_guess',
            departure_time: 'now'
          }
        });

        const data = response.data;
        if (data.status !== 'OK') {
          console.warn(`⚠️ Skipping ${label} — API status: ${data.status}`);
          return null;
        }

        totalDuration = data.routes[0].legs.reduce((sum, leg) => sum + leg.duration.value, 0);
        detour = totalDuration - baseRoute.duration;
        console.log(`🧪 ${label} → Detour: ${Math.round(detour / 60)} min (raw: ${detour}s, total: ${totalDuration}s, base: ${baseRoute.duration}s)`);
      } catch (err) {
        console.warn(`❌ Error calculating route for ${label}:`, err.message);
        return null;
      }
    }

    const isAtDestination = getDistanceMeters(poi.location.lat, poi.location.lng, destLat, destLng) <= thresholdMeters;
    return {
      poi,
      detour,
      isAtDestination
    };
  }

  // Stage 1: Evaluate first 6 candidates (fast path)
  const initialCandidates = pois.slice(0, INITIAL_CAP);
  console.log(`🔍 Stage 1: Evaluating first ${initialCandidates.length} candidates...`);
  
  for (const poi of initialCandidates) {
    const result = await evaluateCandidate(poi);
    if (result) {
      // Prefer destination stops over 0 detour on-route stops
      const isBetter = result.detour < bestScore || 
                       (result.detour === bestScore && result.isAtDestination && !best?.isAtDestination) ||
                       (result.isAtDestination && bestScore === 0 && !best?.isAtDestination);
      
      if (isBetter) {
        best = {
          ...result.poi,
          detourSeconds: result.detour,
          isAtDestination: result.isAtDestination
        };
        bestScore = result.detour;
        console.log(`🏆 New best stop: ${result.poi.name} (${Math.round(result.detour / 60)} min detour${result.isAtDestination ? ', at destination' : ''})`);
      }
    }
  }

  // Stage 2: If best detour >= 5 minutes and we have more candidates, expand search
  // Also expand if all Stage 1 candidates failed (bestScore still MAX_SAFE_INTEGER)
  if ((bestScore >= DETOUR_THRESHOLD_SECONDS || best === null) && pois.length > INITIAL_CAP) {
    const expandedCandidates = pois.slice(0, EXPANDED_CAP);
    const alreadyEvaluated = new Set(
      initialCandidates.map(p => `${p.location.lat.toFixed(6)},${p.location.lng.toFixed(6)}`)
    );
    
    // Only evaluate candidates we haven't seen yet
    const newCandidates = expandedCandidates.filter(p => {
      const key = `${p.location.lat.toFixed(6)},${p.location.lng.toFixed(6)}`;
      return !alreadyEvaluated.has(key);
    });

    if (newCandidates.length > 0) {
      if (best === null) {
        console.log(`🔍 Stage 2: All Stage 1 candidates failed, expanding to ${expandedCandidates.length} total candidates...`);
      } else {
        console.log(`🔍 Stage 2: Best detour was ${Math.round(bestScore / 60)} min (≥5 min threshold), expanding to ${expandedCandidates.length} total candidates...`);
      }
      
      for (const poi of newCandidates) {
        const result = await evaluateCandidate(poi);
        if (result) {
          // Prefer destination stops over 0 detour on-route stops
          const isBetter = result.detour < bestScore || 
                           (result.detour === bestScore && result.isAtDestination && !best?.isAtDestination) ||
                           (result.isAtDestination && bestScore === 0 && !best?.isAtDestination);
          
          if (isBetter) {
            best = {
              ...result.poi,
              detourSeconds: result.detour,
              isAtDestination: result.isAtDestination
            };
            bestScore = result.detour;
            console.log(`🏆 New best stop: ${result.poi.name} (${Math.round(result.detour / 60)} min detour${result.isAtDestination ? ', at destination' : ''})`);
          }
        }
      }
      
      if (bestScore < DETOUR_THRESHOLD_SECONDS && best !== null) {
        console.log(`✅ Found better stop with ${Math.round(bestScore / 60)} min detour after expansion`);
      }
    }
  } else if (bestScore < DETOUR_THRESHOLD_SECONDS && best !== null) {
    console.log(`✅ Found good stop with ${Math.round(bestScore / 60)} min detour in initial search (no expansion needed)`);
  }

  return best;
}

// Multi-stop combo scoring (NEW)
async function findBestStopCombo(origin, destination, baseRoute, stopGroups) {
  const [firstStops, ...restGroups] = stopGroups;
  if (!firstStops || restGroups.length === 0) {
    throw new Error("Need at least two groups of stops to calculate combos");
  }

  let bestCombo = null;
  let bestTotalTime = Number.MAX_SAFE_INTEGER;

  const [destLat, destLng] = destination.split(',').map(Number);

  for (const stop1 of firstStops) {
    for (const stop2 of restGroups[0]) {
      const isStop1AtDest = getDistanceMeters(stop1.location.lat, stop1.location.lng, destLat, destLng) <= 100;
      const isStop2AtDest = getDistanceMeters(stop2.location.lat, stop2.location.lng, destLat, destLng) <= 100;

      // If both stops are at destination, skip this combo
      if (isStop1AtDest && isStop2AtDest) {
        continue;
      }

      // Build waypoints array (excluding stops at destination)
      const waypoints = [];
      const stopMapping = []; // Track which stop each waypoint corresponds to
      
      if (!isStop1AtDest) {
        waypoints.push(`${stop1.location.lat},${stop1.location.lng}`);
        stopMapping.push({ stop: stop1, isAtDest: false, index: 0 });
      }
      
      if (!isStop2AtDest) {
        waypoints.push(`${stop2.location.lat},${stop2.location.lng}`);
        stopMapping.push({ stop: stop2, isAtDest: false, index: 1 });
      }

      // If no waypoints (both at destination), skip
      if (waypoints.length === 0) {
        continue;
      }

      try {
        // Use optimize:true to find the best waypoint order, and use same params as base route
        const waypointsStr = waypoints.length > 1 ? `optimize:true|${waypoints.join('|')}` : waypoints.join('|');
        
        const response = await axios.get('https://maps.googleapis.com/maps/api/directions/json', {
          params: {
            origin,
            destination,
            waypoints: waypointsStr,
            key: API_KEY,
            // Use same parameters as base route for consistent calculation
            mode: 'driving',
            avoid: '',
            traffic_model: 'best_guess',
            departure_time: 'now'
          }
        });

        const data = response.data;
        if (data.status !== 'OK') {
          console.warn(`⚠️ Skipping combo — API status: ${data.status}`);
          continue;
        }

        const totalTime = data.routes[0].legs.reduce((sum, leg) => sum + leg.duration.value, 0);
        const detour = Math.max(0, totalTime - baseRoute.duration);

        // Get optimized waypoint order if available
        let optimizedOrder = stopMapping.map((_, idx) => idx);
        if (waypoints.length > 1 && data.routes[0].waypoint_order) {
          optimizedOrder = data.routes[0].waypoint_order;
        }

        console.log(`🧪 Combo: ${stop1.name} + ${stop2.name} → Detour: ${Math.round(detour / 60)} min (optimized order)`);

        if (totalTime < bestTotalTime) {
          // Build stops array matching original keyword order (stop1 first, stop2 second)
          // but with optimized waypoint order for the maps link
          const stop1Out = !isStop1AtDest ? { ...stop1, detourSeconds: null, isAtDestination: false } : 
                          isStop1AtDest ? { ...stop1, detourSeconds: 0, isAtDestination: true } : null;
          const stop2Out = !isStop2AtDest ? { ...stop2, detourSeconds: null, isAtDestination: false } : 
                          isStop2AtDest ? { ...stop2, detourSeconds: 0, isAtDestination: true } : null;

          // Build ordered stops for maps link (optimized route order)
          const orderedStops = [];
          for (const wpIdx of optimizedOrder) {
            const mapping = stopMapping[wpIdx];
            if (mapping && !mapping.isAtDest) {
              orderedStops.push(mapping.stop);
            }
          }
          
          // Add stops that are at destination
          if (isStop1AtDest) {
            orderedStops.push(stop1);
          }
          if (isStop2AtDest) {
            orderedStops.push(stop2);
          }

          bestCombo = {
            stops: [stop1Out, stop2Out].filter(Boolean),
            orderedStops: orderedStops, // Optimized route order for waypoint construction
            totalDetourSeconds: detour
          };
          bestTotalTime = totalTime;
          console.log(`🏆 New best combo found (route order optimized)`);
        }
      } catch (err) {
        console.warn(`❌ Error simulating route with ${stop1.name} & ${stop2.name}:`, err.message);
      }
    }
  }

  return bestCombo;
}

module.exports = {
  findBestStop,
  findBestStopCombo
};







