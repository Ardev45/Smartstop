const dotenv = require('dotenv');
const express = require('express');
const axios = require('axios');
const { getCoordinates, getStopsAlongRoute } = require('./services/places');
const { getRoute } = require('./services/directions');
const { findBestStop, findBestStopCombo } = require('./utils/scorer');

dotenv.config();

const app = express();
app.use(express.json());
app.use(express.static('public')); // Serve static files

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

// ───────────── Main Smart-Stop endpoint ─────────────
app.post('/smart-stop', async (req, res) => {
  const { origin, destination, keywords } = req.body;

  if (!origin || !destination || !Array.isArray(keywords) || keywords.length === 0) {
    return res.status(400).json({ error: 'Missing origin, destination, or keywords' });
  }

  try {
    const [originCoords, destinationCoords] = await Promise.all([
      getCoordinates(origin),
      getCoordinates(destination)
    ]);

    const baseRoute = await getRoute(
      `${originCoords.lat},${originCoords.lng}`,
      `${destinationCoords.lat},${destinationCoords.lng}`
    );
    console.log('🛣️ Base route duration:', baseRoute.duration);

    // ── Combo logic for EXACTLY 2 keywords ──
    if (keywords.length === 2) {
      const [firstStops, secondStops] = await Promise.all([
        getStopsAlongRoute(originCoords, destinationCoords, keywords[0]),
        getStopsAlongRoute(originCoords, destinationCoords, keywords[1])
      ]);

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

      // 🔑 Filter out stops already at destination
      const validStops = combo.stops.filter(s => !s.isAtDestination);

      const waypoints = combo.stops
        .filter(s => !s.isAtDestination)
        .map(s => `${s.location.lat},${s.location.lng}`)
        .join('|');

      const mapsLink = waypoints
        ? `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(origin)}&destination=${encodeURIComponent(destination)}&waypoints=${encodeURIComponent(waypoints)}`
        : `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(origin)}&destination=${encodeURIComponent(destination)}`;
      

      return res.json({
        stops: [
          { keyword: keywords[0], stop: combo.stops[0] },
          { keyword: keywords[1], stop: combo.stops[1] }
        ],
        totalDetourSeconds: combo.totalDetourSeconds,
        mapsLink
      });
    }

    // ── Fallback: single-keyword or >2-keyword logic ──
    const results = [];

    for (const keyword of keywords) {
      const stops = await getStopsAlongRoute(originCoords, destinationCoords, keyword);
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

    // 🔑 Filter out destination-overlapping stops for the URL
    const validStops = results.filter(r => !r.stop.isAtDestination);

    const waypoints = results
      .filter(r => !r.stop.isAtDestination)
      .map(r => `${r.stop.location.lat},${r.stop.location.lng}`)
      .join('|');

    const mapsLink = waypoints
      ? `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(origin)}&destination=${encodeURIComponent(destination)}&waypoints=${encodeURIComponent(waypoints)}`
      : `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(origin)}&destination=${encodeURIComponent(destination)}`;

    res.json({ stops: results, mapsLink });
  } catch (err) {
    console.error('Smart stop error:', err);
    res.status(500).json({ error: 'Failed to process smart stop', details: err.message });
  }
});

// ───────────── Simple API test endpoint ─────────────
app.get('/test/google', async (_req, res) => {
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

// ───────────── Start server ─────────────
app.listen(3000, () => {
  console.log('✅ Server running on http://localhost:3000');
});











