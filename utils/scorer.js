const axios = require('axios');
const API_KEY = process.env.GOOGLE_MAPS_API_KEY;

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

// Single-stop scoring (original logic)
async function findBestStop(origin, destination, baseRoute, pois) {
  let best = null;
  let bestScore = Number.MAX_SAFE_INTEGER;

  // Check if any POI is within 100 meters of destination
  const [destLat, destLng] = destination.split(',').map(Number);
  const thresholdMeters = 100;

  for (const poi of pois) {
    const dist = getDistanceMeters(poi.location.lat, poi.location.lng, destLat, destLng);
    if (dist <= thresholdMeters) {
      console.log(`🏁 POI "${poi.name}" is within ${Math.round(dist)}m of destination — selected as best stop.`);
      return {
        ...poi,
        detourSeconds: 0
      };
    }
  }

  for (const poi of pois) {
    const poiLocation = `${poi.location.lat},${poi.location.lng}`;
    const label = `${poi.name} @ ${poiLocation}`;

    try {
      const response = await axios.get('https://maps.googleapis.com/maps/api/directions/json', {
        params: {
          origin,
          destination,
          waypoints: poiLocation,
          key: API_KEY
        }
      });

      const data = response.data;
      if (data.status !== 'OK') {
        console.warn(`⚠️ Skipping ${label} — API status: ${data.status}`);
        continue;
      }

      const totalDuration = data.routes[0].legs.reduce((sum, leg) => sum + leg.duration.value, 0);
      const detour = totalDuration - baseRoute.duration;
      console.log(`🧪 ${label} → Detour: ${Math.round(detour / 60)} min`);

      if (detour < bestScore) {
        best = { ...poi, detourSeconds: detour };
        bestScore = detour;
        console.log(`🏆 New best stop: ${label}`);
      }
    } catch (error) {
      console.warn(`❌ Error simulating A→${label}→B:`, error.message);
    }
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

  for (const stop1 of firstStops) {
    for (const stop2 of restGroups[0]) {
      const waypoints = `${stop1.location.lat},${stop1.location.lng}|${stop2.location.lat},${stop2.location.lng}`;

      try {
        const response = await axios.get('https://maps.googleapis.com/maps/api/directions/json', {
          params: {
            origin,
            destination,
            waypoints,
            key: API_KEY
          }
        });

        const data = response.data;
        if (data.status !== 'OK') {
          console.warn(`⚠️ Skipping combo — API status: ${data.status}`);
          continue;
        }

        const totalTime = data.routes[0].legs.reduce((sum, leg) => sum + leg.duration.value, 0);
        const detour = totalTime - baseRoute.duration;
        console.log(`🧪 Combo: ${stop1.name} + ${stop2.name} → Detour: ${Math.round(detour / 60)} min`);

        if (totalTime < bestTotalTime) {
          bestCombo = {
            stops: [
              { ...stop1, detourSeconds: null },
              { ...stop2, detourSeconds: null }
            ],
            totalDetourSeconds: detour
          };
          bestTotalTime = totalTime;
          console.log(`🏆 New best combo found`);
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




