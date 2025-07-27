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

async function findBestStopInSegmentByPolyline(origin, destination, baseRoute, pois, segment, overviewPolyline) {
    const decodedPoints = polyline.decode(overviewPolyline); // Array of [lat, lng]
    const segmentLength = Math.floor(decodedPoints.length / 3);
  
    let rangeStart, rangeEnd;
    switch (segment) {
      case 'start':
        rangeStart = 0;
        rangeEnd = segmentLength;
        break;
      case 'middle':
        rangeStart = segmentLength;
        rangeEnd = segmentLength * 2;
        break;
      case 'end':
        rangeStart = segmentLength * 2;
        rangeEnd = decodedPoints.length;
        break;
      default:
        throw new Error("Invalid segment. Must be 'start', 'middle', or 'end'");
    }
  
    const segmentPoints = decodedPoints.slice(rangeStart, rangeEnd);
  
    // Score stops only near the chosen segment
    const maxDistanceFromSegment = 1000; // meters
    const segmentStops = pois.filter(poi => {
      return segmentPoints.some(([segLat, segLng]) => {
        const dist = getDistanceMeters(poi.location.lat, poi.location.lng, segLat, segLng);
        return dist <= maxDistanceFromSegment;
      });
    });
  
    if (segmentStops.length === 0) {
      console.warn(`⚠️ No stops found within ${segment} segment`);
      return null;
    }
  
    // Reuse original scoring logic on filtered POIs
    const best = await findBestStop(origin, destination, baseRoute, segmentStops);
    return best;
  }
  

module.exports = {
  findBestStopInSegmentByPolyline
};
