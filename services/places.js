require('dotenv').config(); // ← Required to load .env in this module
const axios = require('axios');
const API_KEY = process.env.GOOGLE_MAPS_API_KEY;

console.log("🚀 Loaded API KEY:", API_KEY);

// Basic geocoding function
async function getCoordinates(address) {
  try {
    const geoRes = await axios.get('https://maps.googleapis.com/maps/api/geocode/json', {
      params: {
        address,
        key: API_KEY
      }
    });

    const geoData = geoRes.data;

    if (geoData.status !== 'OK' || !geoData.results.length) {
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

    const params = {
      query: keyword,
      location: `${lat},${lng}`,
      key: API_KEY
    };
    if (useRankByDistance) {
      params.rankby = 'distance';
    } else {
      params.radius = Math.round(radius);
    }

    const searchRes = await axios.get('https://maps.googleapis.com/maps/api/place/textsearch/json', {
      params
    });

    if (searchRes.data.status !== 'OK') {
      console.warn(`⚠️ Places search failed: ${searchRes.data.status}`);
      return [];
    }

    const places = searchRes.data.results.map(place => ({
      name: place.name,
      location: {
        lat: place.geometry.location.lat,
        lng: place.geometry.location.lng
      },
      place_id: place.place_id,
      rating: typeof place.rating === 'number' ? place.rating : null
    }));
    

    console.log(`✅ Found ${places.length} place(s) for keyword "${keyword}"`);

    return places;
  } catch (error) {
    console.error('❌ Error fetching places:', error.message);
    return [];
  }
}

module.exports = {
  getCoordinates,
  getStopsAlongRoute
};




