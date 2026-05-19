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

// Chain detection: Check if a keyword represents a recognized chain/brand
async function detectChain(keyword) {
  if (!keyword || keyword.trim().length < 2) {
    return null;
  }

  try {
    // Make a quick Text Search to see if results indicate a chain
    const searchRes = await axios.get('https://maps.googleapis.com/maps/api/place/textsearch/json', {
      params: {
        query: keyword.trim(),
        key: API_KEY
      }
    });

    if (searchRes.data.status !== 'OK' || !searchRes.data.results || searchRes.data.results.length < 5) {
      return null; // Need at least 5 results to confidently detect a chain
    }

    const results = searchRes.data.results;
    
    // List of generic business type names that shouldn't be detected as chains
    const genericNames = new Set([
      'coffee shop', 'restaurant', 'cafe', 'bar', 'pub', 'store', 'shop', 'market',
      'gas station', 'gas', 'petrol station', 'petrol', 'fuel', 'pharmacy', 'drugstore',
      'hotel', 'motel', 'bakery', 'pizzeria', 'pizza', 'barber', 'salon', 'clinic',
      'hospital', 'clinic', 'bank', 'atm', 'mall', 'supermarket', 'grocery',
      'laundromat', 'car wash', 'parking', 'garage', 'repair', 'auto', 'mechanic'
    ]);
    
    // Normalize business names for comparison (remove location suffixes, extra spaces, etc.)
    const normalizeName = (name) => {
      return name
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .replace(/[^a-z0-9\s]/g, '')
        .trim();
    };

    // Extract base name (remove location-specific suffixes like "McDonald's - Times Square" -> "mcdonalds")
    const extractBaseName = (name) => {
      const normalized = normalizeName(name);
      // Remove common location indicators: "- Location", "(Location)", "at Location"
      const withoutLocation = normalized
        .replace(/\s*-\s*[^-]+$/, '')
        .replace(/\s*\([^)]+\)$/, '')
        .replace(/\s+at\s+.+$/, '')
        .replace(/\s+on\s+.+$/, '')
        .replace(/\s+&.+$/, ''); // Remove "& More" type suffixes
      return withoutLocation.trim();
    };

    // Check if a name is generic (not a real chain)
    const isGenericName = (baseName) => {
      // Check if it's in our generic names list
      if (genericNames.has(baseName)) return true;
      
      // Check if it's just a generic word (single word, common business type)
      const words = baseName.split(/\s+/);
      if (words.length === 1 && words[0].length < 8) {
        // Single short word is likely generic
        return true;
      }
      
      // Check if it ends with generic suffixes
      const genericSuffixes = [' shop', ' store', ' restaurant', ' cafe', ' bar', ' market'];
      for (const suffix of genericSuffixes) {
        if (baseName.endsWith(suffix) && baseName.length < 15) {
          return true;
        }
      }
      
      return false;
    };

    // Group results by exact normalized name (stricter matching)
    const exactNameGroups = new Map();
    results.forEach(result => {
      const exactName = normalizeName(result.name);
      if (!exactNameGroups.has(exactName)) {
        exactNameGroups.set(exactName, []);
      }
      exactNameGroups.get(exactName).push(result);
    });

    // Find the most common exact name
    let dominantGroup = null;
    let maxCount = 0;
    
    for (const [exactName, group] of exactNameGroups.entries()) {
      if (group.length >= 3 && group.length > maxCount) {
        maxCount = group.length;
        dominantGroup = {
          exactName,
          results: group,
          canonicalName: group[0].name
        };
      }
    }

    // If we found a dominant exact name group, verify it's a real chain
    if (dominantGroup && maxCount >= 3) {
      const baseName = extractBaseName(dominantGroup.canonicalName);
      
      // Reject if it's a generic name
      if (isGenericName(baseName)) {
        return null;
      }
      
      // Require that the dominant group represents at least 60% of results
      // This ensures it's actually a chain, not just coincidental matches
      const dominanceRatio = maxCount / results.length;
      if (dominanceRatio < 0.6) {
        return null; // Not dominant enough to be a real chain
      }
      
      // Check name consistency - at least 70% should have the same exact normalized name
      const sameNameCount = dominantGroup.results.filter(r => 
        normalizeName(r.name) === dominantGroup.exactName
      ).length;
      
      if (sameNameCount < maxCount * 0.7) {
        return null; // Names too inconsistent
      }

      // Get photo from first result if available
      const firstResult = dominantGroup.results[0];
      const photoReference = firstResult.photos && firstResult.photos.length > 0 
        ? firstResult.photos[0].photo_reference 
        : null;

      return {
        detected: true,
        chainName: dominantGroup.canonicalName,
        baseName: baseName,
        photoReference,
        locationCount: maxCount,
        placeId: firstResult.place_id
      };
    }

    return null;
  } catch (error) {
    console.error('❌ Error in chain detection:', error.message);
    return null;
  }
}

module.exports = {
  getCoordinates,
  getStopsAlongRoute,
  getPlaceDetails,
  getTimezoneOffsetMinutes,
  detectChain
};




