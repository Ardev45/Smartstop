const axios = require('axios');
const API_KEY = process.env.GOOGLE_MAPS_API_KEY;

/**
 * Fetches the base route information between origin and destination.
 * Calculates total duration across all legs and returns the polyline as well.
 */
async function getRoute(origin, destination) {
  try {
    const response = await axios.get('https://maps.googleapis.com/maps/api/directions/json', {
      params: {
        origin,
        destination,
        key: API_KEY
      }
    });

    const data = response.data;

    if (data.status !== 'OK') {
      throw new Error(`Google Directions error: ${data.status}`);
    }

    const route = data.routes[0];

    console.log(`📍 Base route from ${origin} to ${destination}`);
    console.log(`🛣️ Found ${route.legs.length} legs`);

    const totalDuration = route.legs.reduce((sum, leg) => sum + leg.duration.value, 0);

    return {
      duration: totalDuration, // in seconds
      polyline: route.overview_polyline.points
    };
  } catch (error) {
    console.error('❌ Error fetching directions:', error.message);
    throw error;
  }
}

module.exports = {
  getRoute
};

  