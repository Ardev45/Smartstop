const axios = require('axios');
const API_KEY = process.env.GOOGLE_MAPS_API_KEY;

// Basic geocoding function
async function getCoordinates(address) {
  try {
    const geoRes = await axios.get('https://maps.googleapis.com/maps/api/geocode/json', {
      params: {
        address,
        key: API_KEY
      },
      headers: {
        'User-Agent': 'SmartStop-Backend/1.0'
      }
    });

    const geoData = geoRes.data;

    if (geoData.status !== 'OK' || !geoData.results.length) {
      console.error('Google Geocoding API Response:', JSON.stringify(geoData, null, 2));
      throw new Error(`Geocoding failed for ${address}: ${geoData.status}`);
    }

    const { lat, lng } = geoData.results[0].geometry.location;
    return { lat, lng };
  } catch (error) {
    console.error('❌ Error in getCoordinates:', error.message);
    throw error;
  }
}

// Get nearby POIs (from a point, not a string address)
async function getStopsAlongRoute(originCoords, destinationCoords, keyword, radius = 30000, useRankByDistance = false) {
  try {
    const { lat, lng } = originCoords;

    console.log(`🔍 Searching for "${keyword}" near ${lat},${lng} (radius: ${radius}, rankby: ${useRankByDistance ? 'distance' : 'prominence'})`);

    let url = 'https://maps.googleapis.com/maps/api/place/textsearch/json';
    let params;

    if (useRankByDistance) {
      // Use Nearby Search with rankby=distance for proximity ordering
      url = 'https://maps.googleapis.com/maps/api/place/nearbysearch/json';
      params = {
        keyword,
        location: `${lat},${lng}`,
        rankby: 'distance',
        key: API_KEY
      };
    } else {
      // Use Text Search with radius when ranking by prominence
      params = {
        query: keyword,
        location: `${lat},${lng}`,
        radius: Math.round(radius),
        key: API_KEY
      };
    }

    const searchRes = await axios.get(url, { params });

    if (searchRes.data.status !== 'OK') {
      console.warn(`⚠️ Places search failed: ${searchRes.data.status}`);
      return [];
    }

    const maxPlaces = Number(process.env.MAX_PLACES || 20);
    const places = searchRes.data.results.slice(0, maxPlaces).map(place => ({
      name: place.name,
      location: {
        lat: place.geometry.location.lat,
        lng: place.geometry.location.lng
      },
      place_id: place.place_id,
      rating: typeof place.rating === 'number' ? place.rating : null,
      business_status: place.business_status || null,
      open_now: place.opening_hours && typeof place.opening_hours.open_now === 'boolean' ? place.opening_hours.open_now : null
    }));
    
    // Sort by distance from origin to ensure closest stops are evaluated first
    // This helps find the truly optimal stop even when using prominence ranking
    places.sort((a, b) => {
      const distA = getDistanceMeters(lat, lng, a.location.lat, a.location.lng);
      const distB = getDistanceMeters(lat, lng, b.location.lat, b.location.lng);
      return distA - distB;
    });

    console.log(`✅ Found ${places.length} place(s) for keyword "${keyword}"`);

    return places;
  } catch (error) {
    console.error('❌ Error fetching places:', error.message);
    return [];
  }
}

// Helper function for distance calculation (moved from scorer.js to avoid circular dependency)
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

// Simple in-memory cache for place details
const detailsCache = new Map();

async function getPlaceDetails(placeId) {
  if (!placeId) return null;
  if (detailsCache.has(placeId)) return detailsCache.get(placeId);
  try {
    const resp = await axios.get('https://maps.googleapis.com/maps/api/place/details/json', {
      params: {
        place_id: placeId,
        fields: 'business_status,opening_hours,utc_offset_minutes',
        key: API_KEY
      }
    });
    if (resp.data.status !== 'OK') {
      return null;
    }
    const result = resp.data.result || {};
    const out = {
      business_status: result.business_status || null,
      opening_hours: result.opening_hours || null,
      utc_offset_minutes: typeof result.utc_offset_minutes === 'number' ? result.utc_offset_minutes : null
    };
    detailsCache.set(placeId, out);
    return out;
  } catch (_) {
    return null;
  }
}

// Time Zone API cache and fetcher
const tzCache = new Map(); // key: lat.toFixed(3)+","+lng.toFixed(3)
async function getTimezoneOffsetMinutes(lat, lng) {
  const key = `${lat.toFixed(3)},${lng.toFixed(3)}`;
  if (tzCache.has(key)) return tzCache.get(key);
  try {
    const resp = await axios.get('https://maps.googleapis.com/maps/api/timezone/json', {
      params: {
        location: `${lat},${lng}`,
        timestamp: Math.floor(Date.now() / 1000),
        key: API_KEY
      }
    });
    if (resp.data.status !== 'OK') return null;
    const offset = (resp.data.rawOffset || 0) + (resp.data.dstOffset || 0);
    const minutes = Math.round(offset / 60);
    tzCache.set(key, minutes);
    return minutes;
  } catch (_) {
    return null;
  }
}

module.exports = {
  getCoordinates,
  getStopsAlongRoute,
  getPlaceDetails,
  getTimezoneOffsetMinutes
};




