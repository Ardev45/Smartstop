const dotenv = require('dotenv');
dotenv.config();

const express = require('express');
const axios = require('axios');
const { getCoordinates, getStopsAlongRoute, getPlaceDetails, getTimezoneOffsetMinutes } = require('./services/places');
const { getRoute } = require('./services/directions');
const { findBestStop, findBestStopCombo } = require('./utils/scorer');
const { findBestStopInSegmentByPolyline, findBestStopsComboInSegment, findBestStopsComboRouteConditioned } = require('./utils/scorer2');
const polyline = require('@mapbox/polyline');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const hpp = require('hpp');
const { isDeviceAllowed, getRateLimitIdentity } = require('./auth/devices');
const { isKeyAllowed } = require('./auth/keys');
const { execSync } = require('child_process');
const { connectToDatabase } = require('./database/connection');
const { generateToken, authenticateToken, optionalAuth } = require('./middleware/auth');
const User = require('./models/User');
const Trip = require('./models/Trip');

// Helper to calculate Haversine distance in meters
function getDistanceMeters(lat1, lon1, lat2, lon2) {
  const R = 6371e3; // meters
  const toRad = x => x * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

const app = express();

// App version (git short hash or env)
let APP_VERSION = process.env.APP_VERSION || '';
try { APP_VERSION = execSync('git rev-parse --short HEAD').toString().trim(); } catch (_) { if (!APP_VERSION) APP_VERSION = String(Date.now()); }

// Behind proxies (Elastic Beanstalk / Load Balancer)
app.set('trust proxy', 1);

const enableHttps = process.env.ENFORCE_HTTPS === 'true';

// Security hardening (CSP disabled; keep basic headers only)
app.disable('x-powered-by');
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  hsts: enableHttps ? undefined : false,
  contentSecurityPolicy: false
}));

// Version header for all responses
app.use((req, res, next) => {
  res.setHeader('X-App-Version', APP_VERSION);
  next();
});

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

// CORS: allow all origins
app.use(cors({ origin: true, methods: ['GET','POST','OPTIONS'], allowedHeaders: ['Origin','X-Requested-With','Content-Type','Accept','x-device-id'], maxAge: 86400 }));

// Rate limiting (global)
const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.RATE_LIMIT_MAX || 60),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req, _res) => getRateLimitIdentity(req)
});
app.use(limiter);

// In-memory storage for trip history (in production, use a database)
const tripHistory = [];

// Store trip in history
async function storeTripInHistory(tripData, userId = null) {
  const trip = {
    id: Date.now().toString(),
    timestamp: new Date().toISOString(),
    origin: tripData.origin,
    destination: tripData.destination,
    originCoords: tripData.originCoords,
    destinationCoords: tripData.destinationCoords,
    stops: tripData.stops,
    orderedStops: tripData.orderedStops,
    totalDetourSeconds: tripData.totalDetourSeconds,
    system: tripData.system,
    deviceId: tripData.deviceId,
    mapsLink: tripData.mapsLink,
    baseRouteDuration: tripData.baseRouteDuration,
    keywords: tripData.keywords
  };
  
  // If user is authenticated, save to database
  if (userId) {
    try {
      const dbTrip = new Trip({
        userId,
        origin: tripData.origin,
        destination: tripData.destination,
        originCoords: tripData.originCoords,
        destinationCoords: tripData.destinationCoords,
        stops: tripData.stops,
        system: tripData.system,
        totalDuration: tripData.baseRouteDuration,
        totalDetourSeconds: tripData.totalDetourSeconds,
        deviceId: tripData.deviceId
      });
      await dbTrip.save();
    } catch (error) {
      console.error('Failed to save trip to database:', error);
    }
  }
  
  // Always store in memory for backward compatibility
  tripHistory.unshift(trip); // Add to beginning
  
  // Keep only last 100 trips
  if (tripHistory.length > 100) {
    tripHistory.splice(100);
  }
  
  return trip;
}

// Per-route stricter limiter for expensive endpoint
const smartStopLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.RATE_LIMIT_SMARTSTOP_MAX || 20),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req, _res) => getRateLimitIdentity(req)
});

// Device-only access middleware
function requireDevice(req, res, next) {
  if (req.method === 'OPTIONS' || req.path === '/healthz') return next();
  const deviceId = req.headers['x-device-id'];
  if (isDeviceAllowed(deviceId)) return next();
  return res.status(401).json({ error: 'Unauthorized' });
}

// In-memory storage for device usage tracking
const deviceUsage = new Map();

// API key authentication middleware with free tier support
function requireApiKey(req, res, next) {
  const apiKey = req.headers['x-api-key'];
  const deviceId = req.headers['x-device-id'];
  
  // If valid API key provided, allow access
  if (apiKey && isKeyAllowed(apiKey, deviceId)) {
    return next();
  }
  
  // If no device ID, require API key
  if (!deviceId) {
    return res.status(401).json({ error: 'Device ID or API key required' });
  }
  
  // Check free tier usage
  const now = Date.now();
  const deviceUsageData = deviceUsage.get(deviceId) || { count: 0, resetTime: now + (24 * 60 * 60 * 1000) }; // 24 hours
  
  // Reset counter if 24 hours have passed
  if (now > deviceUsageData.resetTime) {
    deviceUsageData.count = 0;
    deviceUsageData.resetTime = now + (24 * 60 * 60 * 1000);
  }
  
  // Check if within free limit
  const FREE_REQUESTS_LIMIT = 10;
  if (deviceUsageData.count < FREE_REQUESTS_LIMIT) {
    // Increment usage counter
    deviceUsageData.count++;
    deviceUsage.set(deviceId, deviceUsageData);
    
    // Add usage info to request for logging
    req.deviceUsage = {
      remaining: FREE_REQUESTS_LIMIT - deviceUsageData.count,
      resetTime: deviceUsageData.resetTime
    };
    
    return next();
  }
  
  // Free limit exceeded, require API key
  return res.status(401).json({ 
    error: 'Free request limit exceeded. Please provide a valid API key or subscribe for unlimited access.',
    usage: {
      remaining: 0,
      resetTime: deviceUsageData.resetTime,
      limit: FREE_REQUESTS_LIMIT
    }
  });
}


// Serve static files (CSS, JS, images, etc.)
  app.use(express.static('public'));

// Proxy endpoint for Google Maps API (security)
app.get('/api/maps/js', async (req, res) => {
  try {
    const response = await axios.get('https://maps.googleapis.com/maps/api/js', {
      params: {
        key: process.env.GOOGLE_MAPS_API_KEY,
        libraries: 'places',
        callback: 'initAutocomplete'
      }
    });
    res.set('Content-Type', 'application/javascript');
    res.send(response.data);
  } catch (error) {
    console.error('Error proxying Google Maps API:', error.message);
    res.status(500).send('Error loading Google Maps API');
  }
});

// Middleware to inject Paddle configuration
app.use((req, res, next) => {
  // Validate required environment variables
  if (!process.env.PADDLE_CLIENT_TOKEN) {
    console.warn('⚠️ PADDLE_CLIENT_TOKEN not set in environment variables');
  }
  if (!process.env.PADDLE_NOTIFICATION_SECRET) {
    console.warn('⚠️ PADDLE_NOTIFICATION_SECRET not set in environment variables');
  }
  
  // Get user email if authenticated
  let userEmail = '';
  if (req.user) {
    userEmail = req.user.email;
  }
  
  // Inject Paddle config into response locals
  res.locals.paddleConfig = {
    clientToken: process.env.PADDLE_CLIENT_TOKEN || 'live_f074e5bcccf9285568520048d4e',
    userEmail: userEmail,
    priceBasic: process.env.SMARTSTOP_PRICE_BASIC || 'pri_01k86ws324fsggp7ptwfb1hjy6',
    priceFull: process.env.SMARTSTOP_PRICE_FULL || 'pri_01k86wzcy8jy2qc9qabardwx7m'
  };
  next();
});

// Serve the main HTML page
app.get('/', (req, res) => {
  res.sendFile('index.html', { root: 'public' });
});

// Handle clean URLs without .html extensions
app.get('/home', (req, res) => {
  res.sendFile('index.html', { root: 'public' });
});

app.get('/about', (req, res) => {
  res.sendFile('about.html', { root: 'public' });
});

app.get('/features', (req, res) => {
  res.sendFile('features.html', { root: 'public' });
});

app.get('/pricing', (req, res) => {
  // Read the HTML file and inject Paddle config
  const fs = require('fs');
  const path = require('path');
  const htmlPath = path.join(__dirname, 'public', 'pricing.html');
  
  fs.readFile(htmlPath, 'utf8', (err, data) => {
    if (err) {
      return res.status(500).send('Error loading pricing page');
    }
    
    // Replace the hardcoded values with dynamic ones
    const config = res.locals.paddleConfig;
    const updatedHtml = data
      .replace('window.PADDLE_CLIENT_TOKEN = "live_f074e5bcccf9285568520048d4e";', `window.PADDLE_CLIENT_TOKEN = "${config.clientToken}";`)
      .replace('window.loggedInEmail = "";', `window.loggedInEmail = "${config.userEmail}";`)
      .replace('window.PRICE_BASIC = "pri_01k86ws324fsggp7ptwfb1hjy6";', `window.PRICE_BASIC = "${config.priceBasic}";`)
      .replace('window.PRICE_FULL = "pri_01k86wzcy8jy2qc9qabardwx7m";', `window.PRICE_FULL = "${config.priceFull}";`);
    
    res.send(updatedHtml);
  });
});

app.get('/privacy', (req, res) => {
  res.sendFile('privacy.html', { root: 'public' });
});

app.get('/terms', (req, res) => {
  res.sendFile('terms.html', { root: 'public' });
});

app.get('/signup', (req, res) => {
  // Read the HTML file and inject Paddle config
  const fs = require('fs');
  const path = require('path');
  const htmlPath = path.join(__dirname, 'public', 'signup.html');
  
  fs.readFile(htmlPath, 'utf8', (err, data) => {
    if (err) {
      return res.status(500).send('Error loading signup page');
    }
    
    // Replace the hardcoded values with dynamic ones
    const config = res.locals.paddleConfig;
    const updatedHtml = data
      .replace('window.PADDLE_CLIENT_TOKEN = "live_f074e5bcccf9285568520048d4e";', `window.PADDLE_CLIENT_TOKEN = "${config.clientToken}";`)
      .replace('window.loggedInEmail = "";', `window.loggedInEmail = "${config.userEmail}";`)
      .replace('window.PRICE_BASIC = "pri_01k86ws324fsggp7ptwfb1hjy6";', `window.PRICE_BASIC = "${config.priceBasic}";`)
      .replace('window.PRICE_FULL = "pri_01k86wzcy8jy2qc9qabardwx7m";', `window.PRICE_FULL = "${config.priceFull}";`);
    
    res.send(updatedHtml);
  });
});

// Redirect .html requests to clean URLs
app.get('/index.html', (req, res) => {
  res.redirect(301, '/home');
});

app.get('/about.html', (req, res) => {
  res.redirect(301, '/about');
});

app.get('/features.html', (req, res) => {
  res.redirect(301, '/features');
});

app.get('/pricing.html', (req, res) => {
  res.redirect(301, '/pricing');
});

app.get('/privacy.html', (req, res) => {
  res.redirect(301, '/privacy');
});

app.get('/terms.html', (req, res) => {
  res.redirect(301, '/terms');
});

app.get('/signup.html', (req, res) => {
  res.redirect(301, '/signup');
});

// ───────────── Authentication Routes ─────────────

// Register new user
app.post('/api/auth/register', async (req, res) => {
  try {
    const { email, password, name } = req.body;

    // Validation
    if (!email || !password || !name) {
      return res.status(400).json({ error: 'Email, password, and name are required' });
    }

    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    // Check if user already exists
    if (await User.emailExists(email)) {
      return res.status(409).json({ error: 'User already exists' });
    }

    // Create new user
    const user = new User({ email, password, name });
    const userId = await user.save();

    // Generate token
    const token = generateToken(userId);

    res.status(201).json({
      message: 'User created successfully',
      token,
      user: { id: userId, email, name }
    });
  } catch (error) {
    console.error('Registration error:', error);
    res.status(500).json({ error: 'Registration failed' });
  }
});

// Login user
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    // Find user and validate password
    const user = new User({ email, password });
    const isValid = await user.validatePassword(password);
    
    if (!isValid) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    // Get user data
    const userData = await User.findByEmail(email);
    if (!userData) {
      return res.status(401).json({ error: 'User not found' });
    }

    // Update last login
    await User.updateLastLogin(email);

    // Generate token
    const token = generateToken(userData._id);

    res.json({
      message: 'Login successful',
      token,
      user: userData
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Login failed' });
  }
});

// Get current user profile
app.get('/api/auth/profile', authenticateToken, async (req, res) => {
  try {
    res.json({ user: req.user });
  } catch (error) {
    console.error('Profile error:', error);
    res.status(500).json({ error: 'Failed to get profile' });
  }
});

// Get user account statistics
app.get('/api/auth/statistics', authenticateToken, async (req, res) => {
  try {
    const userId = req.userId;
    const deviceId = req.headers['x-device-id'] || req.query.deviceId;
    
    // Get all trips for the user (both user-based and device-based)
    const userTrips = await Trip.findByUserId(userId);
    
    // Get device-based trips if deviceId is provided
    let deviceTrips = [];
    if (deviceId) {
      const db = await connectToDatabase();
      const tripsCollection = db.collection('trips');
      deviceTrips = await tripsCollection
        .find({ deviceId, userId: { $exists: false } })
        .sort({ timestamp: -1 })
        .toArray();
    }
    
    // Combine and deduplicate trips
    const allTrips = [...userTrips];
    deviceTrips.forEach(deviceTrip => {
      if (!allTrips.find(trip => trip._id.toString() === deviceTrip._id.toString())) {
        allTrips.push(deviceTrip);
      }
    });
    
    const trips = allTrips.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    
    // Calculate statistics
    const totalTrips = trips.length;
    const totalDistance = trips.reduce((sum, trip) => sum + (trip.totalDistance || 0), 0);
    const totalDuration = trips.reduce((sum, trip) => sum + (trip.totalDuration || 0), 0);
    const totalDetour = trips.reduce((sum, trip) => sum + (trip.totalDetour || 0), 0);
    
    // Calculate time saved (detour time that was avoided)
    const timeSaved = totalDetour;
    
    // Calculate average rating of all stops
    const allStops = trips.flatMap(trip => trip.stops || []);
    const ratedStops = allStops.filter(stop => stop.rating && stop.rating > 0);
    const averageRating = ratedStops.length > 0 
      ? (ratedStops.reduce((sum, stop) => sum + stop.rating, 0) / ratedStops.length).toFixed(1)
      : 0;
    
    // Calculate most used stop types
    const stopTypes = {};
    allStops.forEach(stop => {
      if (stop.types && Array.isArray(stop.types)) {
        stop.types.forEach(type => {
          stopTypes[type] = (stopTypes[type] || 0) + 1;
        });
      }
    });
    
    const mostUsedStopType = Object.entries(stopTypes)
      .sort(([,a], [,b]) => b - a)[0];
    
    // Calculate monthly stats
    const monthlyStats = {};
    trips.forEach(trip => {
      const month = new Date(trip.createdAt).toISOString().slice(0, 7); // YYYY-MM
      if (!monthlyStats[month]) {
        monthlyStats[month] = { trips: 0, distance: 0, timeSaved: 0 };
      }
      monthlyStats[month].trips++;
      monthlyStats[month].distance += trip.totalDistance || 0;
      monthlyStats[month].timeSaved += trip.totalDetour || 0;
    });
    
    // Get user's join date
    const user = await User.findById(userId);
    const memberSince = user.createdAt;
    
    const statistics = {
      totalTrips,
      totalDistance: Math.round(totalDistance / 1000 * 100) / 100, // Convert to km
      totalDuration: Math.round(totalDuration / 60), // Convert to minutes
      timeSaved: Math.round(timeSaved / 60), // Convert to minutes
      averageRating: parseFloat(averageRating),
      mostUsedStopType: mostUsedStopType ? mostUsedStopType[0] : null,
      monthlyStats: Object.entries(monthlyStats)
        .sort(([a], [b]) => b.localeCompare(a))
        .slice(0, 6) // Last 6 months
        .map(([month, stats]) => ({
          month,
          trips: stats.trips,
          distance: Math.round(stats.distance / 1000 * 100) / 100,
          timeSaved: Math.round(stats.timeSaved / 60)
        })),
      memberSince,
      lastTripDate: trips.length > 0 ? trips[0].createdAt : null
    };
    
    res.json(statistics);
  } catch (error) {
    console.error('Statistics error:', error);
    res.status(500).json({ error: 'Failed to get statistics' });
  }
});

// Get user activity feed
app.get('/api/auth/activity', authenticateToken, async (req, res) => {
  try {
    const userId = req.userId;
    const deviceId = req.headers['x-device-id'] || req.query.deviceId;
    const limit = parseInt(req.query.limit) || 10;
    
    // Get recent trips (both user-based and device-based)
    const userTrips = await Trip.find({ userId }).sort({ createdAt: -1 }).limit(limit);
    const deviceTrips = deviceId ? await Trip.find({ deviceId, userId: { $exists: false } }).sort({ createdAt: -1 }).limit(limit) : [];
    
    // Combine and deduplicate trips
    const allTrips = [...userTrips];
    deviceTrips.forEach(deviceTrip => {
      if (!allTrips.find(trip => trip._id.toString() === deviceTrip._id.toString())) {
        allTrips.push(deviceTrip);
      }
    });
    
    const trips = allTrips.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, limit);
    
    const activities = trips.map(trip => {
      const origin = trip.origin || 'Unknown';
      const destination = trip.destination || 'Unknown';
      const stopCount = trip.stops ? trip.stops.length : 0;
      
      return {
        id: trip._id,
        type: 'trip_planned',
        title: `Planned route from ${origin} to ${destination}`,
        description: `${stopCount} stops planned`,
        timestamp: trip.createdAt,
        metadata: {
          system: trip.system,
          totalDistance: trip.totalDistance,
          totalDuration: trip.totalDuration,
          totalDetour: trip.totalDetour
        }
      };
    });
    
    res.json({ activities });
  } catch (error) {
    console.error('Activity error:', error);
    res.status(500).json({ error: 'Failed to get activity' });
  }
});

// Update user profile
app.put('/api/auth/profile', authenticateToken, async (req, res) => {
  try {
    const userId = req.userId;
    const { name, preferences } = req.body;
    
    const updateData = {};
    if (name) updateData.name = name;
    if (preferences) updateData.preferences = preferences;
    
    const user = await User.findByIdAndUpdate(
      userId, 
      updateData, 
      { new: true, runValidators: true }
    );
    
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    
    res.json({ 
      message: 'Profile updated successfully',
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        preferences: user.preferences,
        createdAt: user.createdAt
      }
    });
  } catch (error) {
    console.error('Profile update error:', error);
    res.status(500).json({ error: 'Failed to update profile' });
  }
});

// Migrate device-based trips to user-based trips
app.post('/api/auth/migrate-trips', authenticateToken, async (req, res) => {
  try {
    const userId = req.userId;
    const deviceId = req.headers['x-device-id'] || req.body.deviceId;
    
    if (!deviceId) {
      return res.status(400).json({ error: 'Device ID is required for migration' });
    }
    
    // Find all device-based trips that don't have a userId
    const deviceTrips = await Trip.find({ deviceId, userId: { $exists: false } });
    
    if (deviceTrips.length === 0) {
      return res.json({ 
        message: 'No trips to migrate',
        migratedCount: 0 
      });
    }
    
    // Update all device trips to include the userId
    const updateResult = await Trip.updateMany(
      { deviceId, userId: { $exists: false } },
      { $set: { userId } }
    );
    
    res.json({ 
      message: `Successfully migrated ${updateResult.modifiedCount} trips`,
      migratedCount: updateResult.modifiedCount
    });
  } catch (error) {
    console.error('Trip migration error:', error);
    res.status(500).json({ error: 'Failed to migrate trips' });
  }
});

// Update user preferences
app.put('/api/auth/preferences', authenticateToken, async (req, res) => {
  try {
    const { preferences } = req.body;
    
    if (!preferences || typeof preferences !== 'object') {
      return res.status(400).json({ error: 'Invalid preferences' });
    }

    await User.updatePreferences(req.user.email, preferences);
    
    res.json({ message: 'Preferences updated successfully' });
  } catch (error) {
    console.error('Preferences update error:', error);
    res.status(500).json({ error: 'Failed to update preferences' });
  }
});


// Distance calculation helper function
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

// Helpers: segment sampling and POI de-duplication for System 2
function getSegmentFractionBounds(segment) {
  if (segment === 'start') return { minF: 0, maxF: 1/3 };
  if (segment === 'middle') return { minF: 1/3, maxF: 2/3 };
  if (segment === 'end') return { minF: 2/3, maxF: 1 };
  throw new Error('Invalid segment');
}

function getSampleFractionsInRange(minF, maxF, count) {
  if (count <= 1) return [Math.min(Math.max((minF + maxF) / 2, 0), 1)];
  const fracs = [];
  for (let i = 0; i < count; i++) {
    const t = i / (count - 1);
    const f = minF + t * (maxF - minF);
    fracs.push(Math.min(Math.max(f, 0), 1));
  }
  return fracs;
}

function getPointsForSegment(overviewPolyline, segment, count) {
  const { minF, maxF } = getSegmentFractionBounds(segment);
  const fractions = getSampleFractionsInRange(minF, maxF, count);
  return fractions.map(frac => getInterpolatedPointByFraction(overviewPolyline, frac).point);
}

function dedupePoisByPlaceIdAndCoords(pois) {
  const seenIds = new Set();
  const seenCoords = new Set();
  const out = [];
  for (const p of pois) {
    const id = p.place_id && String(p.place_id);
    const coordKey = `${p.location.lat.toFixed(6)},${p.location.lng.toFixed(6)}`;
    if (id) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      out.push(p);
    } else {
      if (seenCoords.has(coordKey)) continue;
      seenCoords.add(coordKey);
      out.push(p);
    }
  }
  return out;
}

// Opening-hours helpers
function minutesSinceMidnight(date, tzOffsetMinutes) {
  // date: JS Date in UTC; tzOffsetMinutes: minutes to add to UTC to get local time
  const localMs = date.getTime() + (tzOffsetMinutes || 0) * 60 * 1000;
  const d = new Date(localMs);
  return d.getHours() * 60 + d.getMinutes();
}

function isOpenAtWithTz(details, etaUtc, tzMinutes, safetyMinutes = 5) {
  if (!details) return true; // if no details, don't exclude
  if (details.business_status && details.business_status !== 'OPERATIONAL') return false;
  const oh = details.opening_hours;
  if (!oh || !Array.isArray(oh.periods)) return true;
  const tz = typeof tzMinutes === 'number' ? tzMinutes : 0;
  const day = new Date(etaUtc.getTime() + tz * 60 * 1000).getDay(); // 0..6
  const mins = minutesSinceMidnight(etaUtc, tz);
  // Look for a period where day/time falls into open-close interval
  // Google returns periods with open.day, open.time (HHMM), close.day/time possibly next day
  for (const p of oh.periods) {
    if (!p.open || !p.close || typeof p.open.time !== 'string' || typeof p.close.time !== 'string') continue;
    const openDay = p.open.day; const closeDay = p.close.day;
    const openMin = parseInt(p.open.time.slice(0,2)) * 60 + parseInt(p.open.time.slice(2,4));
    const closeMin = parseInt(p.close.time.slice(0,2)) * 60 + parseInt(p.close.time.slice(2,4));
    // Normalize to current day context
    const sameDay = openDay === closeDay;
    const wraps = !sameDay && ((closeDay + 7 - openDay) % 7) === 1 && closeMin <= openMin; // overnight
    let inWindow = false;
    if (openDay === day && sameDay) {
      inWindow = mins >= (openMin) && mins <= (closeMin - safetyMinutes);
    } else if (wraps) {
      if (day === openDay) inWindow = mins >= openMin; // after open until midnight
      else if (day === ((openDay + 1) % 7)) inWindow = mins <= (closeMin - safetyMinutes); // after midnight
    } else if (openDay === day && !sameDay) {
      // multi-day unusual schedule, be permissive
      inWindow = mins >= openMin;
    } else if (closeDay === day && !sameDay) {
      inWindow = mins <= (closeMin - safetyMinutes);
    }
    if (inWindow) return true;
  }
  return false;
}

async function filterOpenCandidatesWithEta(originCoords, destinationCoords, baseRoute, pois, etaOffsetSec, forceLocalTzMinutes = null) {
  if (!Array.isArray(pois) || pois.length === 0) return [];
  if (process.env.ENABLE_OPEN_FILTER !== 'true') return pois;
  const nowUtc = new Date();
  const results = [];
  for (const poi of pois) {
    try {
      // Estimate arriving at this POI: base ETA offset + small buffer for detour simulation
      const details = await getPlaceDetails(poi.place_id);
      const eta = new Date(nowUtc.getTime() + etaOffsetSec * 1000);
      if (typeof poi.open_now === 'boolean' && poi.open_now === false) {
        // quick reject when clearly closed now and ETA is near-now (e.g., System 1)
        if (!forceLocalTzMinutes || etaOffsetSec <= 1200) continue;
      }
      // Determine tz minutes: prefer explicit override, otherwise details, otherwise Time Zone API
      let tzMin = forceLocalTzMinutes;
      if (tzMin === null || tzMin === undefined) {
        tzMin = (details && typeof details.utc_offset_minutes === 'number') ? details.utc_offset_minutes : null;
      }
      if (tzMin === null) {
        tzMin = await getTimezoneOffsetMinutes(poi.location.lat, poi.location.lng);
      }
      if (tzMin === null) tzMin = 0;
      if (!isOpenAtWithTz(details, eta, tzMin)) continue;
      results.push(poi);
    } catch (_) {
      results.push(poi);
    }
  }
  return results;
}

// ───────────── Main Smart-Stop endpoint ─────────────
app.post('/smart-stop', requireApiKey, optionalAuth, smartStopLimiter, async (req, res) => {
  console.log('Smart-stop request:', { deviceId: req.headers['x-device-id'], body: req.body });
  const contentType = req.headers['content-type'] || '';
  if (!contentType.includes('application/json')) {
    return res.status(415).json({ error: 'Unsupported Media Type. Use application/json.' });
  }

  const { origin, destination, keywords, system } = req.body;
  
  // Check subscription limits for authenticated users
  if (req.user && req.userId) {
    const canMakeTrip = await User.canMakeTrip(req.userId, 1);
    if (!canMakeTrip.allowed) {
      return res.status(403).json({ 
        error: canMakeTrip.reason,
        limit: canMakeTrip.limit,
        used: canMakeTrip.used,
        tier: canMakeTrip.tier,
        upgradeRequired: true
      });
    }
  }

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

    // Auto-determine system based on distance (override any explicit system parameter)
    const distanceMeters = getDistanceBetweenCoords(originCoords, destinationCoords);
    const selectedSystem = distanceMeters > 30000 ? 2 : 1;
    console.log(`🔄 Auto-selected System ${selectedSystem} for ${Math.round(distanceMeters/1000)}km route (${distanceMeters}m, threshold: 30000m)`);

    const baseRoute = await getRoute(
      `${originCoords.lat},${originCoords.lng}`,
      `${destinationCoords.lat},${destinationCoords.lng}`
    );
    console.log('🛣️ Base route duration:', baseRoute.duration);

    if (selectedSystem === 2) {
      // ───────────── SYSTEM 2 LOGIC (long trips, segment-aware with combo optimization) ─────────────
      const segPref = kwObj => (kwObj.preference || 'end');

      // Build per-segment groups with original indices
      const segments = { start: [], middle: [], end: [] };
      normalizedKeywords.forEach((kw, idx) => {
        const segment = segPref(kw);
        if (!segments[segment]) segments[segment] = [];
        segments[segment].push({ ...kw, __origIndex: idx });
      });

      const resultsByOrigIndex = new Map();
      const orderedWaypoints = [];

      // Helper to apply rating filter
      function filterByMinRating(pois, minRating) {
        if (typeof minRating !== 'number' || isNaN(minRating)) return pois;
        const filtered = pois.filter(poi => typeof poi.rating === 'number' && poi.rating >= minRating);
        console.log(`[FILTER] minRating: ${minRating} → remaining: ${filtered.length}`);
        return filtered;
      }

      // For each segment, fetch candidates per keyword then compute best combo and ordered waypoints
      for (const segmentName of ['start','middle','end']) {
        const group = segments[segmentName];
        if (!group || group.length === 0) continue;

        // Sample multiple points across the segment to broaden candidates
        const sampleCount = Number(process.env.SEGMENT_SAMPLE_POINTS || 5);
        const samplePoints = getPointsForSegment(baseRoute.polyline, segmentName, sampleCount);

        // Fetch candidate lists per keyword in this segment across sampled points and merge
        const perKeywordPois = [];
        const targetCap = Number(process.env.MAX_CANDIDATES_PER_KEYWORD || 8);
        // Dynamic end-of-trip distance allowance: if multiple keywords in 'end', allow a larger distance
        const endStrictDist = Number(process.env.END_SEGMENT_MAX_DEST_DIST_M || 2000);
        const endFlexDist = Number(process.env.END_SEGMENT_MAX_DEST_DIST_FLEX_M || 8000);
        const endAllowedDist = segmentName === 'end' && group.length > 1 ? endFlexDist : endStrictDist;
        for (const kw of group) {
          const keyword = kw.keyword;
          const minRating = kw.minRating !== undefined ? Number(kw.minRating) : null;
          let collected = [];
          const seenIds = new Set();
          const seenCoords = new Set();
          // First pass: fixed 30km around segment anchor (origin for start, destination for end)
          const fixedRadius = Number(process.env.START_END_FIXED_RADIUS_M || 23000);
          const fixedAnchors = segmentName === 'start' ? [originCoords] : segmentName === 'end' ? [destinationCoords] : [];
          for (const anchor of fixedAnchors) {
            const useRankByDistance = true;
            const stops = await getStopsAlongRoute(anchor, destinationCoords, keyword, fixedRadius, useRankByDistance);
            for (const poi of stops) {
              if (typeof minRating === 'number' && !isNaN(minRating)) {
                if (!(typeof poi.rating === 'number' && poi.rating >= minRating)) continue;
              }
              if (segmentName === 'end') {
                if (getDistanceBetweenCoords(destinationCoords, poi.location) > endAllowedDist) continue;
              }
              const id = poi.place_id && String(poi.place_id);
              const coordKey = `${poi.location.lat.toFixed(6)},${poi.location.lng.toFixed(6)}`;
              if (id) {
                if (seenIds.has(id)) continue;
                seenIds.add(id);
              } else {
                if (seenCoords.has(coordKey)) continue;
                seenCoords.add(coordKey);
              }
              collected.push(poi);
              if (collected.length >= targetCap) break;
            }
          }
          // Second pass: expand across segment only if none found in fixed radius (or not enough)
          if (collected.length < Math.max(1, targetCap)) {
            for (const sp of samplePoints) {
              const radius = Number(process.env.SEGMENT_SEARCH_RADIUS_M || 30000);
              const useRankByDistance = true; // closest first
              const stops = await getStopsAlongRoute(sp, destinationCoords, keyword, radius, useRankByDistance);
              for (const poi of stops) {
                if (typeof minRating === 'number' && !isNaN(minRating)) {
                  if (!(typeof poi.rating === 'number' && poi.rating >= minRating)) continue;
                }
                if (segmentName === 'end') {
                  if (getDistanceBetweenCoords(destinationCoords, poi.location) > endAllowedDist) continue;
                }
                const id = poi.place_id && String(poi.place_id);
                const coordKey = `${poi.location.lat.toFixed(6)},${poi.location.lng.toFixed(6)}`;
                if (id) {
                  if (seenIds.has(id)) continue;
                  seenIds.add(id);
                } else {
                  if (seenCoords.has(coordKey)) continue;
                  seenCoords.add(coordKey);
                }
                collected.push(poi);
                if (collected.length >= targetCap) break;
              }
              if (collected.length >= targetCap) break;
            }
          }
          // Pre-filter by business status
          collected = collected.filter(p => !p.business_status || p.business_status === 'OPERATIONAL');
          // Apply opening-hours filter with rough ETA to segment point
          // For 'start' segment, ETA is near-now; for 'end', ETA is near baseRoute duration; middle ~ half
          let etaOffset = 0;
          if (segmentName === 'start') etaOffset = Number(process.env.START_SEGMENT_ETA_OFFSET_S || 600);
          else if (segmentName === 'middle') etaOffset = Number(process.env.MIDDLE_SEGMENT_ETA_OFFSET_S || Math.floor(baseRoute.duration/2));
          else if (segmentName === 'end') etaOffset = Number(process.env.END_SEGMENT_ETA_OFFSET_S || baseRoute.duration - 600);
          const openFiltered = await filterOpenCandidatesWithEta(originCoords, destinationCoords, baseRoute, collected, etaOffset);
          perKeywordPois.push(openFiltered);
        }

        // End-segment fallback: if a keyword has zero candidates, expand destination radius stepwise until found
        if (segmentName === 'end') {
          for (let idxInGroup = 0; idxInGroup < perKeywordPois.length; idxInGroup++) {
            if (perKeywordPois[idxInGroup] && perKeywordPois[idxInGroup].length > 0) continue;
            const kw = group[idxInGroup];
            const keyword = kw.keyword;
            const minRating = kw.minRating !== undefined ? Number(kw.minRating) : null;
            let radius = Number(process.env.END_SEGMENT_MAX_DEST_DIST_M || 2000);
            const step = Number(process.env.END_SEGMENT_EXPAND_STEP_M || 20000);
            const maxRadius = Number(process.env.END_SEGMENT_EXPAND_MAX_M || 200000);
            const seenIds = new Set();
            const seenCoords = new Set();
            const collectedExp = [];
            while (radius <= maxRadius && collectedExp.length === 0) {
              // Use Text Search (useRankByDistance=false) so radius applies around destination
              const stops = await getStopsAlongRoute(destinationCoords, destinationCoords, keyword, radius, false);
              for (const poi of stops) {
                if (typeof minRating === 'number' && !isNaN(minRating)) {
                  if (!(typeof poi.rating === 'number' && poi.rating >= minRating)) continue;
                }
                const id = poi.place_id && String(poi.place_id);
                const coordKey = `${poi.location.lat.toFixed(6)},${poi.location.lng.toFixed(6)}`;
                if (id) {
                  if (seenIds.has(id)) continue;
                  seenIds.add(id);
                } else {
                  if (seenCoords.has(coordKey)) continue;
                  seenCoords.add(coordKey);
                }
                collectedExp.push(poi);
                if (collectedExp.length >= targetCap) break;
              }
              if (collectedExp.length === 0) radius += step;
            }
            if (process.env.DEBUG_FINAL_ORDER === 'true') {
              console.log(`[RC][${segmentName}] expanded radius to ${radius}m for "${keyword}" → ${collectedExp.length} candidates`);
            }
            perKeywordPois[idxInGroup] = collectedExp;
          }
        }

        const combo = await findBestStopsComboRouteConditioned(
          `${originCoords.lat},${originCoords.lng}`,
          `${destinationCoords.lat},${destinationCoords.lng}`,
          baseRoute,
          perKeywordPois,
          segmentName,
          baseRoute.polyline,
          { maxCandidatesPerKeyword: Number(process.env.MAX_CANDIDATES_PER_KEYWORD || 6), beamWidth: Number(process.env.BEAM_WIDTH || 5) }
        );

        if (!combo) {
          console.warn(`⚠️ No optimal stop(s) found for segment "${segmentName}"`);
          // Fallback: choose best per keyword independently, then order by along-route distance
          const routePoints = polyline.decode(baseRoute.polyline);
          const fallbackStops = [];
          for (let idxInGroup = 0; idxInGroup < group.length; idxInGroup++) {
            const kw = group[idxInGroup];
            const stops = perKeywordPois[idxInGroup] || [];
            if (!stops.length) continue;
            const bestInd = await findBestStop(
              `${originCoords.lat},${originCoords.lng}`,
              `${destinationCoords.lat},${destinationCoords.lng}`,
              baseRoute,
              stops
            );
            if (bestInd) {
              const arDist = getRouteDistanceToPOI(routePoints, bestInd);
              fallbackStops.push({ idxInGroup, bestInd, arDist });
            }
          }
          if (fallbackStops.length === 0) continue;

          // Map back to original indices
          fallbackStops.forEach(({ idxInGroup, bestInd }) => {
            const { __origIndex, keyword } = group[idxInGroup];
            resultsByOrigIndex.set(__origIndex, { keyword, stop: bestInd });
          });

          // Order by along-route distance and append waypoints
          fallbackStops
            .sort((a, b) => a.arDist - b.arDist)
            .forEach(({ bestInd }) => {
              if (!bestInd.isAtDestination) {
                orderedWaypoints.push(`${bestInd.location.lat},${bestInd.location.lng}`);
              }
            });

          continue;
        }

        // Map back to original keyword indices
        combo.selectedByKeywordIndex.forEach((stop, idxInGroup) => {
          const { __origIndex, keyword } = group[idxInGroup];
          resultsByOrigIndex.set(__origIndex, { keyword, stop });
        });

        // Build ordered waypoints for this segment
        if (Array.isArray(combo.orderedWaypoints) && combo.orderedWaypoints.length > 0) {
          orderedWaypoints.push(...combo.orderedWaypoints);
        } else {
          combo.ordered.forEach(({ keywordIndex }) => {
            const chosenStop = combo.selectedByKeywordIndex[keywordIndex];
            if (!chosenStop.isAtDestination) {
              orderedWaypoints.push(`${chosenStop.location.lat},${chosenStop.location.lng}`);
            }
          });
        }
      }

      // Assemble final results in the original keywords order
      const results = [];
      normalizedKeywords.forEach((kw, idx) => {
        const entry = resultsByOrigIndex.get(idx);
        if (entry && entry.stop) {
          results.push({ keyword: entry.keyword, stop: entry.stop });
        }
      });

      if (results.length === 0) {
        return res.status(404).json({ message: 'No optimal stops found for any keyword' });
      }

      const waypointsArr = orderedWaypoints;
      let mapsLink;
      let totalDetourSeconds = 0;
      if (waypointsArr.length > 0) {
        // Default link in the given order (will be overwritten by best order below)
        const originCoordStr = `${originCoords.lat},${originCoords.lng}`;
        const destCoordStr = `${destinationCoords.lat},${destinationCoords.lng}`;
        const defaultWpStr = waypointsArr.join('|');
        mapsLink = `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(originCoordStr)}&destination=${encodeURIComponent(destCoordStr)}&waypoints=${encodeURIComponent(defaultWpStr)}&travelmode=driving`;
        try {
          const LIMIT = Number(process.env.FINAL_PERMUTATION_LIMIT || 6);
          const coords = [...waypointsArr];
          let bestOrder = coords;
          let bestDuration = Number.MAX_SAFE_INTEGER;
          const debugFinal = process.env.DEBUG_FINAL_ORDER === 'true';
          // Evaluate a given waypoint order
          async function evalOrder(orderArr) {
            const orderStr = orderArr.join('|');
            const params = {
              origin: `${originCoords.lat},${originCoords.lng}`,
              destination: `${destinationCoords.lat},${destinationCoords.lng}`,
              waypoints: orderStr,
              key: process.env.GOOGLE_MAPS_API_KEY
            };
            const resp = await axios.get('https://maps.googleapis.com/maps/api/directions/json', { params });
            if (!resp.data || resp.data.status !== 'OK') return Number.MAX_SAFE_INTEGER;
            const dur = resp.data.routes[0].legs.reduce((s, l) => s + l.duration.value, 0);
            if (debugFinal) {
              console.log('[FINAL-ORDER][eval]', orderStr, '→', dur);
            }
            return dur;
          }
          // Permutation generator (Heap's algorithm)
          async function searchBestPermutation(arr) {
            const a = arr.slice();
            const c = new Array(a.length).fill(0);
            // Evaluate initial order
            let dur = await evalOrder(a);
            if (dur < bestDuration) { bestDuration = dur; bestOrder = a.slice(); }
            let i = 0;
            while (i < a.length) {
              if (c[i] < i) {
                if (i % 2 === 0) { [a[0], a[i]] = [a[i], a[0]]; } else { [a[c[i]], a[i]] = [a[i], a[c[i]]]; }
                c[i]++;
                i = 0;
                dur = await evalOrder(a);
                if (dur < bestDuration) { bestDuration = dur; bestOrder = a.slice(); }
              } else {
                c[i] = 0; i++;
              }
            }
          }
          if (coords.length <= LIMIT) {
            await searchBestPermutation(coords);
          } else {
            // Fallback: use Google's optimize:true when permutations are too many
            const params = {
              origin: `${originCoords.lat},${originCoords.lng}`,
              destination: `${destinationCoords.lat},${destinationCoords.lng}`,
              waypoints: `optimize:true|${defaultWpStr}`,
              key: process.env.GOOGLE_MAPS_API_KEY
            };
            const resp = await axios.get('https://maps.googleapis.com/maps/api/directions/json', { params });
            if (resp.data && resp.data.status === 'OK') {
              const order = Array.isArray(resp.data.routes[0].waypoint_order) ? resp.data.routes[0].waypoint_order : [];
              if (order.length === coords.length) bestOrder = order.map(i => coords[i]);
              bestDuration = resp.data.routes[0].legs.reduce((s, l) => s + l.duration.value, 0);
            }
          }
          if (debugFinal) {
            console.log('[FINAL-ORDER][best]', bestOrder.join('|'), '→', bestDuration);
          }
          // Build final waypoint string from coordinates (stable for Maps URLs)
          const finalWpStr = bestOrder.join('|');
          const originCoordStr = `${originCoords.lat},${originCoords.lng}`;
          const destCoordStr = `${destinationCoords.lat},${destinationCoords.lng}`;
          // Build orderedStops for debugging/clarity
          const coordToName = new Map();
          results.forEach(({ stop }) => {
            if (!stop || !stop.location) return;
            const key = `${stop.location.lat.toFixed(6)},${stop.location.lng.toFixed(6)}`;
            coordToName.set(key, stop.name);
          });
          const orderedStops = bestOrder.map(c => {
            const [lat, lng] = c.split(',').map(Number);
            const key = `${lat.toFixed(6)},${lng.toFixed(6)}`;
            return coordToName.get(key) || c;
          });
          if (process.env.DEBUG_FINAL_ORDER === 'true') {
            console.log('[FINAL-ORDER][names]', orderedStops.join(' -> '));
          }
          mapsLink = `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(originCoordStr)}&destination=${encodeURIComponent(destCoordStr)}&waypoints=${encodeURIComponent(finalWpStr)}&travelmode=driving`;
          totalDetourSeconds = Math.max(0, bestDuration - baseRoute.duration);
          // Attach orderedStops to response object via closure var for later return
          req._orderedStops = orderedStops;
        } catch (_) {
          totalDetourSeconds = results.reduce((acc, r) => acc + (r.stop?.detourSeconds || 0), 0);
        }
      } else {
        const originCoordStr = `${originCoords.lat},${originCoords.lng}`;
        const destCoordStr = `${destinationCoords.lat},${destinationCoords.lng}`;
        mapsLink = `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(originCoordStr)}&destination=${encodeURIComponent(destCoordStr)}&travelmode=driving`;
        totalDetourSeconds = 0;
      }
      const response = { stops: results, orderedStops: req._orderedStops, totalDetourSeconds, mapsLink, system: selectedSystem };
      
      // Store trip in history
      const tripData = {
        origin,
        destination,
        originCoords,
        destinationCoords,
        stops: results,
        orderedStops: req._orderedStops,
        totalDetourSeconds,
        system: selectedSystem,
        deviceId: req.headers['x-device-id'],
        mapsLink,
        baseRouteDuration: baseRoute.duration,
        keywords: normalizedKeywords
      };
      await storeTripInHistory(tripData, req.userId);
      
      // Increment usage counter for authenticated users
      if (req.user && req.userId) {
        await User.incrementTripUsage(req.userId);
      }
      
      return res.json(response);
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
        
        // Use optimized waypoint order if available, otherwise fall back to keyword order
        const stopsForWaypoints = combo.orderedStops || combo.stops;
        const waypoints = stopsForWaypoints
          .filter(s => s && !s.isAtDestination)
          .map(s => `${s.location.lat},${s.location.lng}`)
          .join('|');
        const originStr = originCoords ? `${originCoords.lat},${originCoords.lng}` : origin;
        const destStr = destinationCoords ? `${destinationCoords.lat},${destinationCoords.lng}` : destination;
        const mapsLink = waypoints
          ? `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(originStr)}&destination=${encodeURIComponent(destStr)}&waypoints=${encodeURIComponent(waypoints)}`
          : `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(originStr)}&destination=${encodeURIComponent(destStr)}`;
        const response = {
          stops: [
            { keyword: normalizedKeywords[0].keyword || normalizedKeywords[0], stop: combo.stops[0] },
            { keyword: normalizedKeywords[1].keyword || normalizedKeywords[1], stop: combo.stops[1] }
          ],
          totalDetourSeconds: combo.totalDetourSeconds,
          mapsLink,
          system: selectedSystem
        };
        
        // Store trip in history
        const tripData = {
          origin,
          destination,
          originCoords,
          destinationCoords,
          stops: response.stops,
          orderedStops: null,
          totalDetourSeconds: combo.totalDetourSeconds,
          system: selectedSystem,
          deviceId: req.headers['x-device-id'],
          mapsLink,
          baseRouteDuration: baseRoute.duration,
          keywords: normalizedKeywords
        };
        await storeTripInHistory(tripData, req.userId);
        
        // Increment usage counter for authenticated users
        if (req.user && req.userId) {
          await User.incrementTripUsage(req.userId);
        }
        
        return res.json(response);
      }

      // Fallback: single-keyword or >2-keyword logic
      const results = [];
      for (const kwObj of normalizedKeywords) {
        const keyword = kwObj.keyword || kwObj;
        const minRating = kwObj.minRating !== undefined ? Number(kwObj.minRating) : null;
        let stops = await getStopsAlongRoute(originCoords, destinationCoords, keyword);
        stops = stops.filter(p => !p.business_status || p.business_status === 'OPERATIONAL');
        // Determine origin local time offset to avoid device-time ambiguity
        let originTzMin = await getTimezoneOffsetMinutes(originCoords.lat, originCoords.lng);
        if (originTzMin === null) originTzMin = 0;
        // Filter by opening-hours using near-now ETA for System 1 (origin local time)
        const etaOffset = Number(process.env.SYS1_ETA_OFFSET_S || 600);
        stops = await filterOpenCandidatesWithEta(originCoords, destinationCoords, baseRoute, stops, etaOffset, originTzMin);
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
      
      // Deduplicate stops at the same location (within 50m radius)
      const deduplicatedResults = [];
      const locationThreshold = 50; // meters
      
      for (const result of results) {
        const { stop } = result;
        const stopLocation = `${stop.location.lat},${stop.location.lng}`;
        
        // Check if we already have a stop at this location
        const existingStop = deduplicatedResults.find(existing => {
          const existingLocation = `${existing.stop.location.lat},${existing.stop.location.lng}`;
          const distance = getDistanceMeters(
            stop.location.lat, stop.location.lng,
            existing.stop.location.lat, existing.stop.location.lng
          );
          return distance <= locationThreshold;
        });
        
        if (existingStop) {
          // Combine the keywords for stops at the same location
          console.log(`🔄 Combining stops at same location: "${existingStop.keyword}" + "${result.keyword}"`);
          existingStop.keyword = `${existingStop.keyword}, ${result.keyword}`;
          existingStop.stop.name = `${existingStop.stop.name} (${result.stop.name})`;
          
          // Use the better detour time (lower is better)
          if (result.stop.detourSeconds < existingStop.stop.detourSeconds) {
            existingStop.stop.detourSeconds = result.stop.detourSeconds;
            console.log(`📈 Updated detour time to ${result.stop.detourSeconds}s for combined stop`);
          }
        } else {
          deduplicatedResults.push(result);
        }
      }
      
      console.log(`🎯 Deduplication: ${results.length} stops → ${deduplicatedResults.length} unique locations`);
      
      const waypoints = deduplicatedResults
        .filter(r => !r.stop.isAtDestination)
        .map(r => `${r.stop.location.lat},${r.stop.location.lng}`)
        .join('|');
      const originStr = originCoords ? `${originCoords.lat},${originCoords.lng}` : origin;
      const destStr = destinationCoords ? `${destinationCoords.lat},${destinationCoords.lng}` : destination;
      const mapsLink = waypoints
        ? `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(originStr)}&destination=${encodeURIComponent(destStr)}&waypoints=${encodeURIComponent(waypoints)}`
        : `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(originStr)}&destination=${encodeURIComponent(destStr)}`;
      const totalDetourSeconds = deduplicatedResults.reduce((acc, r) => acc + (r.stop?.detourSeconds || 0), 0);
      const response = { stops: deduplicatedResults, totalDetourSeconds, mapsLink, system: selectedSystem };
      
      // Store trip in history
      const tripData = {
        origin,
        destination,
        originCoords,
        destinationCoords,
        stops: deduplicatedResults,
        orderedStops: null,
        totalDetourSeconds,
        system: selectedSystem,
        deviceId: req.headers['x-device-id'],
        mapsLink,
        baseRouteDuration: baseRoute.duration,
        keywords: normalizedKeywords
      };
      await storeTripInHistory(tripData, req.userId);
      
      // Increment usage counter for authenticated users
      if (req.user && req.userId) {
        await User.incrementTripUsage(req.userId);
      }
      
      res.json(response);
    }
  } catch (err) {
    console.error('Smart stop error:', err);
    const includeDetails = process.env.NODE_ENV === 'development';
    res.status(500).json({ error: 'Failed to process smart stop', ...(includeDetails ? { details: err.message } : {}) });
  }
});

// ───────────── Multi-Destination Smart-Stop endpoint ─────────────
app.post('/smart-stop-multi', requireApiKey, optionalAuth, smartStopLimiter, async (req, res) => {
  console.log('Multi-destination smart-stop request:', { deviceId: req.headers['x-device-id'], body: req.body });
  const contentType = req.headers['content-type'] || '';
  if (!contentType.includes('application/json')) {
    return res.status(415).json({ error: 'Unsupported Media Type. Use application/json.' });
  }

  const { destinations, keywords, system } = req.body;
  
  // Check subscription limits for authenticated users (multi-destination)
  if (req.user && req.userId) {
    const destinationCount = Array.isArray(destinations) ? destinations.length : 0;
    const canMakeTrip = await User.canMakeTrip(req.userId, destinationCount);
    if (!canMakeTrip.allowed) {
      return res.status(403).json({ 
        error: canMakeTrip.reason,
        limit: canMakeTrip.limit,
        used: canMakeTrip.used,
        requested: canMakeTrip.requested,
        tier: canMakeTrip.tier,
        upgradeRequired: true
      });
    }
  }

  // Input validation for multi-destination trips
  const isNonEmptyString = v => typeof v === 'string' && v.trim().length > 0 && v.length <= 200;
  
  // Validate destinations array
  if (!Array.isArray(destinations) || destinations.length < 2 || destinations.length > 10) {
    return res.status(400).json({ error: 'Destinations must be an array of 2-10 locations' });
  }
  
  for (const dest of destinations) {
    if (!isNonEmptyString(dest)) {
      return res.status(400).json({ error: 'All destinations must be non-empty strings' });
    }
  }

  // Validate keywords array (per segment)
  if (!Array.isArray(keywords) || keywords.length === 0) {
    return res.status(400).json({ error: 'Keywords array is required' });
  }

  // Validate keywords structure - should match number of segments
  const numSegments = destinations.length - 1;
  if (keywords.length !== numSegments) {
    return res.status(400).json({ error: `Keywords array must have ${numSegments} elements (one per segment)` });
  }

  // Validate each segment's keywords
  for (let i = 0; i < keywords.length; i++) {
    const segmentKeywords = keywords[i];
    if (!Array.isArray(segmentKeywords) || segmentKeywords.length === 0) {
      return res.status(400).json({ error: `Segment ${i + 1} keywords must be a non-empty array` });
    }
    if (segmentKeywords.length > Number(process.env.MAX_KEYWORDS || 5)) {
      return res.status(400).json({ error: `Segment ${i + 1} has too many keywords (max ${process.env.MAX_KEYWORDS || 5})` });
    }
    
    // Validate keyword objects/strings
    const normalizedSegmentKeywords = segmentKeywords.map(k => (typeof k === 'string' ? { keyword: k } : k));
    for (const kw of normalizedSegmentKeywords) {
      if (!isNonEmptyString(kw.keyword || '')) {
        return res.status(400).json({ error: `Invalid keyword value in segment ${i + 1}` });
      }
      if (kw.minRating !== undefined) {
        const n = Number(kw.minRating);
        if (Number.isNaN(n) || n < 0 || n > 5) {
          return res.status(400).json({ error: `minRating must be a number between 0 and 5 in segment ${i + 1}` });
        }
      }
    }
  }

  try {
    // Get coordinates for all destinations
    console.log('📍 Getting coordinates for all destinations...');
    const destinationCoords = [];
    for (const dest of destinations) {
      const coords = await getCoordinates(dest);
      destinationCoords.push(coords);
    }

    // Auto-determine system based on total distance (first to last destination)
    const totalDistanceMeters = getDistanceBetweenCoords(destinationCoords[0], destinationCoords[destinationCoords.length - 1]);
    const selectedSystem = totalDistanceMeters > 30000 ? 2 : 1;
    console.log(`🔄 Auto-selected System ${selectedSystem} for multi-destination trip (${Math.round(totalDistanceMeters/1000)}km total, threshold: 30000m)`);

    // Process each segment independently
    console.log(`🛣️ Processing ${numSegments} segments...`);
    const segmentResults = [];
    let totalBaseDuration = 0;
    let totalDetourSeconds = 0;

    for (let i = 0; i < numSegments; i++) {
      const origin = destinations[i];
      const destination = destinations[i + 1];
      const originCoords = destinationCoords[i];
      const destCoords = destinationCoords[i + 1];
      const segmentKeywords = keywords[i];

      console.log(`\n🔄 Processing segment ${i + 1}: ${origin} → ${destination}`);
      console.log(`📍 Segment ${i + 1} coordinates: origin=${originCoords.lat},${originCoords.lng} destination=${destCoords.lat},${destCoords.lng}`);

      // Get base route for this segment
      const baseRoute = await getRoute(
        `${originCoords.lat},${originCoords.lng}`,
        `${destCoords.lat},${destCoords.lng}`
      );
      totalBaseDuration += baseRoute.duration;

      // Auto-determine system for this segment based on distance
      const segmentDistanceMeters = getDistanceBetweenCoords(originCoords, destCoords);
      const segmentSystem = segmentDistanceMeters > 30000 ? 2 : 1;
      console.log(`🔄 Segment ${i + 1} auto-selected System ${segmentSystem} (${Math.round(segmentDistanceMeters/1000)}km, threshold: 30000m)`);

      // Process keywords for this segment
      const normalizedKeywords = segmentKeywords.map(k => (typeof k === 'string' ? { keyword: k } : k));
      console.log(`📋 Segment ${i + 1} keywords with preferences:`, JSON.stringify(normalizedKeywords.map(k => ({ keyword: k.keyword, preference: k.preference })), null, 2));
      const segmentStops = [];

      if (segmentSystem === 2) {
        // ───────────── SYSTEM 2 LOGIC for this segment (long trips, segment-aware with preferences) ─────────────
        const segPref = kwObj => (kwObj.preference || 'end');

        // Build per-segment groups with original indices
        const segments = { start: [], middle: [], end: [] };
        normalizedKeywords.forEach((kw, idx) => {
          const segment = segPref(kw);
          console.log(`   Keyword "${kw.keyword}" → preference: "${kw.preference || 'none'}" → segment: "${segment}"`);
          if (!segments[segment]) segments[segment] = [];
          segments[segment].push({ ...kw, __origIndex: idx });
        });
        console.log(`📊 Segment ${i + 1} grouped: start=${segments.start.length}, middle=${segments.middle.length}, end=${segments.end.length}`);

        const resultsByOrigIndex = new Map();

        // Helper to apply rating filter
        function filterByMinRating(pois, minRating) {
          if (typeof minRating !== 'number' || isNaN(minRating)) return pois;
          const filtered = pois.filter(poi => typeof poi.rating === 'number' && poi.rating >= minRating);
          console.log(`[FILTER] minRating: ${minRating} → remaining: ${filtered.length}`);
          return filtered;
        }

        // For each segment preference (start, middle, end), fetch candidates and compute best combo
        for (const segmentName of ['start','middle','end']) {
          const group = segments[segmentName];
          if (!group || group.length === 0) continue;

          // Sample multiple points across the segment to broaden candidates
          const sampleCount = Number(process.env.SEGMENT_SAMPLE_POINTS || 5);
          const samplePoints = getPointsForSegment(baseRoute.polyline, segmentName, sampleCount);

          // Fetch candidate lists per keyword in this segment across sampled points and merge
          const perKeywordPois = [];
          const targetCap = Number(process.env.MAX_CANDIDATES_PER_KEYWORD || 8);
          const endStrictDist = Number(process.env.END_SEGMENT_MAX_DEST_DIST_M || 2000);
          const endFlexDist = Number(process.env.END_SEGMENT_MAX_DEST_DIST_FLEX_M || 8000);
          const endAllowedDist = segmentName === 'end' && group.length > 1 ? endFlexDist : endStrictDist;
          
          for (const kw of group) {
            const keyword = kw.keyword;
            const minRating = kw.minRating !== undefined ? Number(kw.minRating) : null;
            let collected = [];
            const seenIds = new Set();
            const seenCoords = new Set();
            
            // First pass: fixed 30km around segment anchor (origin for start, destination for end)
            const fixedRadius = Number(process.env.START_END_FIXED_RADIUS_M || 23000);
            const fixedAnchors = segmentName === 'start' ? [originCoords] : segmentName === 'end' ? [destCoords] : [];
            console.log(`🔍 Segment ${i + 1} [${segmentName}]: Searching for "${keyword}" around ${segmentName === 'end' ? 'destination' : 'origin'} (${fixedAnchors.length} anchor(s))`);
            for (const anchor of fixedAnchors) {
              const useRankByDistance = true;
              const stops = await getStopsAlongRoute(anchor, destCoords, keyword, fixedRadius, useRankByDistance);
              console.log(`   Found ${stops.length} candidates from fixed anchor search`);
              for (const poi of stops) {
                if (typeof minRating === 'number' && !isNaN(minRating)) {
                  if (!(typeof poi.rating === 'number' && poi.rating >= minRating)) continue;
                }
                if (segmentName === 'end') {
                  const distFromDest = getDistanceBetweenCoords(destCoords, poi.location);
                  if (distFromDest > endAllowedDist) {
                    console.log(`   ⛔ Rejected "${poi.name}" (${Math.round(distFromDest/1000)}km from destination, max: ${endAllowedDist}m)`);
                    continue;
                  }
                  console.log(`   ✅ Accepted "${poi.name}" (${Math.round(distFromDest)}m from destination)`);
                }
                const id = poi.place_id && String(poi.place_id);
                const coordKey = `${poi.location.lat.toFixed(6)},${poi.location.lng.toFixed(6)}`;
                if (id) {
                  if (seenIds.has(id)) continue;
                  seenIds.add(id);
                } else {
                  if (seenCoords.has(coordKey)) continue;
                  seenCoords.add(coordKey);
                }
                collected.push(poi);
                if (collected.length >= targetCap) break;
              }
            }
            
            // Second pass: expand across segment only if none found in fixed radius
            // For "end" preference, skip second pass (sample points) - we should only search near destination
            if (collected.length < Math.max(1, targetCap) && segmentName !== 'end') {
              console.log(`   Expanding search to ${samplePoints.length} sample points along route`);
              for (const sp of samplePoints) {
                const radius = Number(process.env.SEGMENT_SEARCH_RADIUS_M || 30000);
                const useRankByDistance = true;
                const stops = await getStopsAlongRoute(sp, destCoords, keyword, radius, useRankByDistance);
                for (const poi of stops) {
                  if (typeof minRating === 'number' && !isNaN(minRating)) {
                    if (!(typeof poi.rating === 'number' && poi.rating >= minRating)) continue;
                  }
                  // For "end", we already filtered in first pass, so skip here
                  if (segmentName === 'end') {
                    if (getDistanceBetweenCoords(destCoords, poi.location) > endAllowedDist) continue;
                  }
                  const id = poi.place_id && String(poi.place_id);
                  const coordKey = `${poi.location.lat.toFixed(6)},${poi.location.lng.toFixed(6)}`;
                  if (id) {
                    if (seenIds.has(id)) continue;
                    seenIds.add(id);
                  } else {
                    if (seenCoords.has(coordKey)) continue;
                    seenCoords.add(coordKey);
                  }
                  collected.push(poi);
                  if (collected.length >= targetCap) break;
                }
                if (collected.length >= targetCap) break;
              }
            }
            
            // Pre-filter by business status
            collected = collected.filter(p => !p.business_status || p.business_status === 'OPERATIONAL');
            
            // Apply opening-hours filter
            let etaOffset = 0;
            if (segmentName === 'start') etaOffset = Number(process.env.START_SEGMENT_ETA_OFFSET_S || 600);
            else if (segmentName === 'middle') etaOffset = Number(process.env.MIDDLE_SEGMENT_ETA_OFFSET_S || Math.floor(baseRoute.duration/2));
            else if (segmentName === 'end') etaOffset = Number(process.env.END_SEGMENT_ETA_OFFSET_S || baseRoute.duration - 600);
            const openFiltered = await filterOpenCandidatesWithEta(originCoords, destCoords, baseRoute, collected, etaOffset);
            perKeywordPois.push(openFiltered);
          }

          // End-segment fallback: expand destination radius if needed
          if (segmentName === 'end') {
            for (let idxInGroup = 0; idxInGroup < perKeywordPois.length; idxInGroup++) {
              if (perKeywordPois[idxInGroup] && perKeywordPois[idxInGroup].length > 0) continue;
              const kw = group[idxInGroup];
              const keyword = kw.keyword;
              const minRating = kw.minRating !== undefined ? Number(kw.minRating) : null;
              let radius = Number(process.env.END_SEGMENT_MAX_DEST_DIST_M || 2000);
              const step = Number(process.env.END_SEGMENT_EXPAND_STEP_M || 20000);
              const maxRadius = Number(process.env.END_SEGMENT_EXPAND_MAX_M || 200000);
              const seenIds = new Set();
              const seenCoords = new Set();
              const collectedExp = [];
              while (radius <= maxRadius && collectedExp.length === 0) {
                const stops = await getStopsAlongRoute(destCoords, destCoords, keyword, radius, false);
                for (const poi of stops) {
                  if (typeof minRating === 'number' && !isNaN(minRating)) {
                    if (!(typeof poi.rating === 'number' && poi.rating >= minRating)) continue;
                  }
                  const id = poi.place_id && String(poi.place_id);
                  const coordKey = `${poi.location.lat.toFixed(6)},${poi.location.lng.toFixed(6)}`;
                  if (id) {
                    if (seenIds.has(id)) continue;
                    seenIds.add(id);
                  } else {
                    if (seenCoords.has(coordKey)) continue;
                    seenCoords.add(coordKey);
                  }
                  collectedExp.push(poi);
                  if (collectedExp.length >= targetCap) break;
                }
                if (collectedExp.length === 0) radius += step;
              }
              perKeywordPois[idxInGroup] = collectedExp;
            }
          }

          const combo = await findBestStopsComboRouteConditioned(
            `${originCoords.lat},${originCoords.lng}`,
            `${destCoords.lat},${destCoords.lng}`,
            baseRoute,
            perKeywordPois,
            segmentName,
            baseRoute.polyline,
            { maxCandidatesPerKeyword: Number(process.env.MAX_CANDIDATES_PER_KEYWORD || 6), beamWidth: Number(process.env.BEAM_WIDTH || 5) }
          );

          if (combo && combo.selectedByKeywordIndex) {
            // Map results back to original keyword indices
            Object.entries(combo.selectedByKeywordIndex).forEach(([kwIdxStr, stop]) => {
              const kwIdx = parseInt(kwIdxStr);
              if (kwIdx >= 0 && kwIdx < group.length) {
                const { __origIndex, keyword } = group[kwIdx];
                resultsByOrigIndex.set(__origIndex, { keyword, stop });
              }
            });
          } else {
            // Fallback: choose best per keyword independently
            for (let idxInGroup = 0; idxInGroup < group.length; idxInGroup++) {
              const kw = group[idxInGroup];
              const stops = perKeywordPois[idxInGroup] || [];
              if (!stops.length) continue;
              const bestInd = await findBestStop(
                `${originCoords.lat},${originCoords.lng}`,
                `${destCoords.lat},${destCoords.lng}`,
                baseRoute,
                stops
              );
              if (bestInd) {
                const { __origIndex, keyword } = group[idxInGroup];
                resultsByOrigIndex.set(__origIndex, { keyword, stop: bestInd });
              }
            }
          }
        }

        // Convert results to segmentStops array in original keyword order
        normalizedKeywords.forEach((kw, idx) => {
          const result = resultsByOrigIndex.get(idx);
          if (result) {
            segmentStops.push(result);
          }
        });

      } else {
        // ───────────── SYSTEM 1 LOGIC for this segment (short trips, no preferences) ─────────────
        console.log(`⚠️ Segment ${i + 1} using System 1 (short trip), preferences will be ignored`);
        for (const kwObj of normalizedKeywords) {
          const keyword = kwObj.keyword || kwObj;
          const minRating = kwObj.minRating !== undefined ? Number(kwObj.minRating) : null;
          console.log(`   System 1: Searching for "${keyword}" from origin (${originCoords.lat},${originCoords.lng})`);
          
          let stops = await getStopsAlongRoute(originCoords, destCoords, keyword);
          stops = stops.filter(p => !p.business_status || p.business_status === 'OPERATIONAL');
          
          // Apply opening hours filter
          let originTzMin = await getTimezoneOffsetMinutes(originCoords.lat, originCoords.lng);
          if (originTzMin === null) originTzMin = 0;
          const etaOffset = Number(process.env.SYS1_ETA_OFFSET_S || 600);
          stops = await filterOpenCandidatesWithEta(originCoords, destCoords, baseRoute, stops, etaOffset, originTzMin);
          
          // Apply rating filter
          if (typeof minRating === 'number' && !isNaN(minRating)) {
            stops = stops.filter(poi => typeof poi.rating === 'number' && poi.rating >= minRating);
          }
          
          if (!stops.length) {
            console.warn(`⚠️ No stops found for keyword "${keyword}" in segment ${i + 1}`);
            continue;
          }

          const best = await findBestStop(
            `${originCoords.lat},${originCoords.lng}`,
            `${destCoords.lat},${destCoords.lng}`,
            baseRoute,
            stops
          );

          if (best) {
            segmentStops.push({ keyword, stop: best });
          }
        }
      }

      // Deduplicate stops within this segment
      const deduplicatedSegmentStops = [];
      const locationThreshold = 50; // meters
      
      for (const result of segmentStops) {
        const { stop } = result;
        
        const existingStop = deduplicatedSegmentStops.find(existing => {
          const distance = getDistanceMeters(
            stop.location.lat, stop.location.lng,
            existing.stop.location.lat, existing.stop.location.lng
          );
          return distance <= locationThreshold;
        });
        
        if (existingStop) {
          console.log(`🔄 Combining stops in segment ${i + 1}: "${existingStop.keyword}" + "${result.keyword}"`);
          existingStop.keyword = `${existingStop.keyword}, ${result.keyword}`;
          existingStop.stop.name = `${existingStop.stop.name} (${result.stop.name})`;
          
          if (result.stop.detourSeconds < existingStop.stop.detourSeconds) {
            existingStop.stop.detourSeconds = result.stop.detourSeconds;
          }
        } else {
          deduplicatedSegmentStops.push(result);
        }
      }

      const segmentDetour = deduplicatedSegmentStops.reduce((acc, r) => acc + (r.stop?.detourSeconds || 0), 0);
      totalDetourSeconds += segmentDetour;

      segmentResults.push({
        segmentIndex: i,
        origin,
        destination,
        originCoords,
        destinationCoords,
        baseRoute,
        stops: deduplicatedSegmentStops,
        segmentDetourSeconds: segmentDetour
      });

      console.log(`✅ Segment ${i + 1} complete: ${deduplicatedSegmentStops.length} stops, ${Math.round(segmentDetour / 60)}min detour`);
    }

    // Construct final optimized route
    console.log('\n🔗 Constructing final multi-destination route...');
    const finalWaypoints = [];
    const allStops = [];

    for (const segment of segmentResults) {
      // Add stops for this segment (excluding those at destination)
      const segmentWaypoints = segment.stops
        .filter(r => !r.stop.isAtDestination)
        .map(r => `${r.stop.location.lat},${r.stop.location.lng}`);
      
      finalWaypoints.push(...segmentWaypoints);
      allStops.push(...segment.stops.map(s => ({
        ...s,
        segmentIndex: segment.segmentIndex,
        segmentOrigin: segment.origin,
        segmentDestination: segment.destination
      })));
    }

    // Create Google Maps link for the complete route
    const originStr = `${destinationCoords[0].lat},${destinationCoords[0].lng}`;
    const destStr = `${destinationCoords[destinationCoords.length - 1].lat},${destinationCoords[destinationCoords.length - 1].lng}`;
    const waypointsStr = finalWaypoints.join('|');
    
    const mapsLink = waypointsStr
      ? `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(originStr)}&destination=${encodeURIComponent(destStr)}&waypoints=${encodeURIComponent(waypointsStr)}`
      : `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(originStr)}&destination=${encodeURIComponent(destStr)}`;

    const response = {
      destinations,
      destinationCoords,
      segments: segmentResults,
      allStops,
      totalBaseDuration,
      totalDetourSeconds,
      mapsLink,
      system: selectedSystem,
      summary: {
        totalSegments: numSegments,
        totalStops: allStops.length,
        totalDuration: totalBaseDuration + totalDetourSeconds,
        totalDetourMinutes: Math.round(totalDetourSeconds / 60)
      }
    };

    // Store trip in history
    const tripData = {
      destinations,
      destinationCoords,
      stops: allStops,
      orderedStops: null,
      totalDetourSeconds,
      system: selectedSystem,
      deviceId: req.headers['x-device-id'],
      mapsLink,
      baseRouteDuration: totalBaseDuration,
      keywords,
      isMultiDestination: true
    };
    await storeTripInHistory(tripData, req.userId);
    
    // Increment usage counter for authenticated users
    if (req.user && req.userId) {
      await User.incrementTripUsage(req.userId);
    }

    console.log(`🎯 Multi-destination trip complete: ${allStops.length} total stops, ${Math.round(totalDetourSeconds / 60)}min total detour`);
    res.json(response);

  } catch (err) {
    console.error('Multi-destination smart stop error:', err);
    const includeDetails = process.env.NODE_ENV === 'development';
    res.status(500).json({ error: 'Failed to process multi-destination smart stop', ...(includeDetails ? { details: err.message } : {}) });
  }
});

// ───────────── History API endpoints ─────────────

// Get trip history for a user (authenticated) or device (fallback)
app.get('/history', requireApiKey, optionalAuth, async (req, res) => {
  try {
    let trips = [];
    
    if (req.user) {
      // User is authenticated - get trips from database
      trips = await Trip.findByUserId(req.userId);
    } else {
      // Fallback to device-based history
      const deviceId = req.headers['x-device-id'];
      if (deviceId) {
        const db = await connectToDatabase();
        const tripsCollection = db.collection('trips');
        trips = await tripsCollection
          .find({ deviceId })
          .sort({ timestamp: -1 })
          .limit(50)
          .toArray();
      }
    }
    
    res.json({ trips });
  } catch (err) {
    console.error('History fetch error:', err);
    res.status(500).json({ error: 'Failed to fetch trip history' });
  }
});

// Get trip statistics for a user
app.get('/history/stats', authenticateToken, async (req, res) => {
  try {
    const stats = await Trip.getStats(req.userId);
    
    // Calculate additional stats
    const totalDistance = stats.totalTrips * 10; // Rough estimate - you might want to calculate this properly
    const totalTime = stats.totalTrips * 30; // Rough estimate in minutes
    
    res.json({
      totalTrips: stats.totalTrips,
      totalDistance: totalDistance,
      totalTime: totalTime,
      avgDetour: Math.round(stats.avgDetourMinutes || 0)
    });
  } catch (err) {
    console.error('History stats error:', err);
    res.status(500).json({ error: 'Failed to fetch trip statistics' });
  }
});

// Get specific trip details
app.get('/history/:tripId', requireApiKey, optionalAuth, async (req, res) => {
  try {
    const { tripId } = req.params;
    const deviceId = req.headers['x-device-id'];
    
    let trip;
    if (req.user) {
      // User is authenticated - get trip from database
      trip = await Trip.findById(tripId);
      // Verify the trip belongs to the user
      if (trip && trip.userId !== req.userId) {
        trip = null;
      }
    } else {
      // Fallback to device-based history
      const db = await connectToDatabase();
      const tripsCollection = db.collection('trips');
      const ObjectId = require('mongodb').ObjectId;
      trip = await tripsCollection.findOne({ 
        _id: new ObjectId(tripId), 
        deviceId 
      });
    }
    
    if (!trip) {
      return res.status(404).json({ error: 'Trip not found' });
    }
    
    res.json({ trip });
  } catch (err) {
    console.error('Trip details fetch error:', err);
    res.status(500).json({ error: 'Failed to fetch trip details' });
  }
});

// Delete a trip from history
app.delete('/history/:tripId', requireApiKey, optionalAuth, async (req, res) => {
  try {
    const { tripId } = req.params;
    const deviceId = req.headers['x-device-id'];
    
    let deleted;
    if (req.user) {
      // User is authenticated - delete from database
      deleted = await Trip.deleteById(tripId, req.userId);
    } else {
      // Fallback to device-based deletion
      const db = await connectToDatabase();
      const tripsCollection = db.collection('trips');
      const ObjectId = require('mongodb').ObjectId;
      const result = await tripsCollection.deleteOne({ 
        _id: new ObjectId(tripId), 
        deviceId 
      });
      deleted = result.deletedCount > 0;
    }
    
    if (!deleted) {
      return res.status(404).json({ error: 'Trip not found' });
    }
    
    res.json({ message: 'Trip deleted successfully' });
  } catch (err) {
    console.error('Trip deletion error:', err);
    res.status(500).json({ error: 'Failed to delete trip' });
  }
});

// Clear all history for a device
app.delete('/history', requireApiKey, optionalAuth, async (req, res) => {
  try {
    const deviceId = req.headers['x-device-id'];
    
    if (req.user) {
      // User is authenticated - delete all user trips from database
      await Trip.deleteMany({ userId: req.userId });
    } else {
      // Fallback to device-based deletion
      await Trip.deleteMany({ deviceId });
    }
    
    res.json({ message: 'All trips deleted successfully' });
  } catch (err) {
    console.error('History clear error:', err);
    res.status(500).json({ error: 'Failed to clear trip history' });
  }
});

// ───────────── Subscription API endpoints ─────────────

// Get subscription status
app.get('/api/subscription/status', authenticateToken, async (req, res) => {
  try {
    const subscription = await User.getSubscription(req.userId);
    
    if (!subscription) {
      return res.status(404).json({ error: 'Subscription not found' });
    }
    
    res.json({ subscription });
  } catch (err) {
    console.error('Subscription status error:', err);
    res.status(500).json({ error: 'Failed to fetch subscription status' });
  }
});

// Create Paddle checkout session
app.post('/api/subscription/checkout', authenticateToken, async (req, res) => {
  try {
    const { tier } = req.body;
    
    if (!['basic', 'full'].includes(tier)) {
      return res.status(400).json({ error: 'Invalid subscription tier' });
    }
    
    const user = await User.findById(req.userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    
    // Paddle product IDs
    const PADDLE_PRODUCTS = {
      basic: 'pri_01k86ws324fsggp7ptwfb1hjy6',
      full: 'pri_01k86wzcy8jy2qc9qabardwx7m'
    };
    
    // Return the product ID and user info for frontend to handle
    const checkoutData = {
      productId: PADDLE_PRODUCTS[tier],
      tier,
      userEmail: user.email,
      userId: req.userId
      // TODO: Add webhook URL and checkout URL when implementing Paddle properly
    };
    
    res.json({ checkout: checkoutData });
  } catch (err) {
    console.error('Checkout creation error:', err);
    res.status(500).json({ error: 'Failed to create checkout session' });
  }
});

// Cancel subscription
app.post('/api/subscription/cancel', authenticateToken, async (req, res) => {
  try {
    await User.cancelSubscription(req.userId);
    
    // TODO: Cancel subscription in Paddle when implementing payment integration
    
    res.json({ 
      message: 'Subscription cancelled successfully',
      note: 'Your subscription will remain active until the end of the current billing period'
    });
  } catch (err) {
    console.error('Subscription cancellation error:', err);
    res.status(500).json({ error: 'Failed to cancel subscription' });
  }
});

// Paddle checkout initiation
app.post('/api/paddle/start', optionalAuth, async (req, res) => {
  try {
    const { priceId } = req.body;
    if (!priceId) return res.status(400).json({ error: 'Missing plan' });

    // Map price ID to plan name
    const priceToPlan = {
      'pri_01k86ws324fsggp7ptwfb1hjy6': 'basic',
      'pri_01k86wzcy8jy2qc9qabardwx7m': 'full'
    };
    
    const planName = priceToPlan[priceId];
    if (!planName) {
      return res.status(400).json({ error: 'Invalid price ID' });
    }

    // Check if user is authenticated
    if (!req.userId) {
      return res.json({ redirect: `/signup?plan=${planName}` });
    }

    // Get user info for custom_data and existing customer ID
    const user = await User.findById(req.userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // User is authenticated, proceed with checkout
    return res.json({ 
      proceed: true,
      userId: req.userId,
      tier: planName,
      customerId: user.subscription?.paddleCustomerId || null
    });
  } catch (err) {
    console.error('Paddle start error:', err);
    res.status(500).json({ error: 'Failed to start checkout' });
  }
});

// Paddle subscription status
app.get('/api/paddle/status', authenticateToken, async (req, res) => {
  try {
    const user = await User.findById(req.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    res.json({
      subscription: user.subscription,
      usage: user.usage
    });
  } catch (err) {
    console.error('Paddle status error:', err);
    res.status(500).json({ error: 'Failed to get subscription status' });
  }
});

// Paddle webhook handler
app.post('/api/paddle/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    // Validate HMAC signature
    const webhookSecret = process.env.PADDLE_NOTIFICATION_SECRET;
    const signature = req.headers['paddle-signature'];
    
    if (!signature || !webhookSecret) {
      return res.status(401).json({ error: 'Missing signature or secret' });
    }

    // Verify signature (Paddle uses timestamped format: ts=timestamp,v1=signature)
    const crypto = require('crypto');
    
    // Handle both timestamped format (ts=...,v1=...) and simple HMAC
    let isValid = false;
    if (signature.includes('ts=') && signature.includes('v1=')) {
      // Timestamped format: extract v1 signature
      const parts = signature.split(',');
      const v1Part = parts.find(p => p.startsWith('v1='));
      if (v1Part) {
        const receivedSig = v1Part.split('=')[1];
        const expectedSignature = crypto
          .createHmac('sha256', webhookSecret)
          .update(req.body)
          .digest('hex');
        isValid = crypto.timingSafeEqual(
          Buffer.from(receivedSig),
          Buffer.from(expectedSignature)
        );
      }
    } else {
      // Simple HMAC format (fallback)
      const expectedSignature = crypto
        .createHmac('sha256', webhookSecret)
        .update(req.body)
        .digest('hex');
      isValid = crypto.timingSafeEqual(
        Buffer.from(signature),
        Buffer.from(expectedSignature)
      );
    }
    
    if (!isValid) {
      console.error('Invalid webhook signature');
      return res.status(401).json({ error: 'Invalid signature' });
    }

    const event = JSON.parse(req.body);
    console.log('Paddle webhook received:', event.type);

    // Handle different event types with error handling
    try {
      switch (event.type) {
        case 'subscription.created':
          await handleSubscriptionCreated(event);
          break;
        case 'transaction.completed':
          await handleTransactionCompleted(event);
          break;
        case 'subscription.updated':
          await handleSubscriptionUpdated(event);
          break;
        case 'subscription.canceled':
          await handleSubscriptionCanceled(event);
          break;
        case 'payment.failed':
          await handlePaymentFailed(event);
          break;
        default:
          console.log('Unhandled event type:', event.type);
      }
    } catch (handlerError) {
      // Log but don't fail the webhook - we already validated signature
      console.error(`Error handling ${event.type}:`, handlerError);
      // Still return 204 to prevent Paddle retries for our bugs
      return res.status(204).send();
    }

    res.status(204).send(); // No content
  } catch (err) {
    console.error('Paddle webhook error:', err);
    res.status(500).json({ error: 'Webhook processing failed' });
  }
});

// Webhook event handlers
async function handleSubscriptionCreated(event) {
  const { data } = event;
  const customerId = data.customer_id;
  const subscriptionId = data.id;
  const email = data.customer?.email;
  
  // Determine tier from price ID or custom_data
  let tier = 'free';
  const priceId = data.items?.[0]?.price?.id;
  if (priceId === 'pri_01k86ws324fsggp7ptwfb1hjy6') {
    tier = 'basic';
  } else if (priceId === 'pri_01k86wzcy8jy2qc9qabardwx7m') {
    tier = 'full';
  }
  
  // Use custom_data.userId if available (most reliable), otherwise search by email/customer ID
  let user = null;
  const customData = data.custom_data;
  if (customData?.userId) {
    user = await User.findById(customData.userId);
    if (customData.tier) {
      tier = customData.tier; // Use tier from custom_data if available
    }
  }
  
  if (!user && customerId) {
    user = await User.findByPaddleCustomerId(customerId);
  }
  if (!user && email) {
    user = await User.findByEmail(email);
  }

  if (user) {
    // Only update if subscription doesn't already exist (idempotency check)
    if (user.subscription?.paddleSubscriptionId === subscriptionId) {
      console.log(`Subscription ${subscriptionId} already processed for user ${user._id}`);
      return;
    }
    
    await User.updateSubscription(user._id, {
      tier: tier,
      paddleCustomerId: customerId,
      paddleSubscriptionId: subscriptionId,
      subscriptionStatus: 'active',
      currentPeriodEnd: data.next_billed_at ? new Date(data.next_billed_at) : undefined,
      status: 'active'
    });
    console.log(`✅ Subscription created for user ${user._id}, tier: ${tier}`);
  } else {
    console.warn('⚠️ Could not find user for subscription:', { customerId, email, customData });
  }
}

async function handleTransactionCompleted(event) {
  const { data } = event;
  const customerId = data.customer_id;
  
  // Find user using same logic as subscription.created
  let user = null;
  const customData = data.custom_data;
  if (customData?.userId) {
    user = await User.findById(customData.userId);
  }
  
  if (!user && customerId) {
    user = await User.findByPaddleCustomerId(customerId);
  }
  
  if (!user && data.customer?.email) {
    user = await User.findByEmail(data.customer.email);
  }
  
  if (user) {
    await User.updateSubscription(user._id, {
      subscriptionStatus: 'active',
      currentPeriodEnd: data.next_billed_at ? new Date(data.next_billed_at) : undefined,
      status: 'active'
    });
    console.log(`✅ Transaction completed for user ${user._id}`);
  }
}

async function handleSubscriptionUpdated(event) {
  const { data } = event;
  const customerId = data.customer_id;
  
  // Determine tier from price ID if items changed
  let tier = null;
  const priceId = data.items?.[0]?.price?.id;
  if (priceId === 'pri_01k86ws324fsggp7ptwfb1hjy6') {
    tier = 'basic';
  } else if (priceId === 'pri_01k86wzcy8jy2qc9qabardwx7m') {
    tier = 'full';
  }
  
  // Find user
  let user = null;
  const customData = data.custom_data;
  if (customData?.userId) {
    user = await User.findById(customData.userId);
    if (customData.tier && !tier) {
      tier = customData.tier;
    }
  }
  
  if (!user && customerId) {
    user = await User.findByPaddleCustomerId(customerId);
  }
  
  if (user) {
    const updateData = {
      subscriptionStatus: data.status,
      currentPeriodEnd: data.next_billed_at ? new Date(data.next_billed_at) : undefined
    };
    
    if (tier) {
      updateData.tier = tier;
    }
    
    await User.updateSubscription(user._id, updateData);
    console.log(`✅ Subscription updated for user ${user._id}`);
  }
}

async function handleSubscriptionCanceled(event) {
  const { data } = event;
  const customerId = data.customer_id;
  
  // Find user using same logic
  let user = null;
  const customData = data.custom_data;
  if (customData?.userId) {
    user = await User.findById(customData.userId);
  }
  
  if (!user && customerId) {
    user = await User.findByPaddleCustomerId(customerId);
  }
  
  if (user) {
    await User.updateSubscription(user._id, {
      subscriptionStatus: 'canceled',
      status: 'cancelled'
    });
    console.log(`✅ Subscription canceled for user ${user._id}`);
  }
}

async function handlePaymentFailed(event) {
  const { data } = event;
  const customerId = data.customer_id;
  
  // Find user using same logic
  let user = null;
  const customData = data.custom_data;
  if (customData?.userId) {
    user = await User.findById(customData.userId);
  }
  
  if (!user && customerId) {
    user = await User.findByPaddleCustomerId(customerId);
  }
  
  if (user) {
    await User.updateSubscription(user._id, {
      subscriptionStatus: 'past_due',
      status: 'past_due'
    });
    console.log(`⚠️ Payment failed for user ${user._id}`);
  }
}


// Usage info endpoint
app.get('/usage', (req, res) => {
  const deviceId = req.headers['x-device-id'];
  const apiKey = req.headers['x-api-key'];
  
  // If API key provided, unlimited usage
  if (apiKey && isKeyAllowed(apiKey, deviceId)) {
    return res.json({
      type: 'premium',
      unlimited: true,
      message: 'Unlimited access with API key'
    });
  }
  
  // Check free tier usage
  if (!deviceId) {
    return res.status(400).json({ error: 'Device ID required' });
  }
  
  const now = Date.now();
  const deviceUsageData = deviceUsage.get(deviceId) || { count: 0, resetTime: now + (24 * 60 * 60 * 1000) };
  
  // Reset counter if 24 hours have passed
  if (now > deviceUsageData.resetTime) {
    deviceUsageData.count = 0;
    deviceUsageData.resetTime = now + (24 * 60 * 60 * 1000);
    deviceUsage.set(deviceId, deviceUsageData);
  }
  
  const FREE_REQUESTS_LIMIT = 10;
  const remaining = Math.max(0, FREE_REQUESTS_LIMIT - deviceUsageData.count);
  const resetTime = new Date(deviceUsageData.resetTime).toISOString();
  
  res.json({
    type: 'free',
    remaining,
    limit: FREE_REQUESTS_LIMIT,
    used: deviceUsageData.count,
    resetTime,
    message: remaining > 0 
      ? `${remaining} free requests remaining` 
      : 'Free limit exceeded. API key required.'
  });
});

// Health check
app.get('/healthz', (_req, res) => res.status(200).json({ status: 'ok', version: APP_VERSION }));

// ───────────── Start server ─────────────
const PORT = process.env.PORT || 8080; // Elastic Beanstalk uses 8080 by default

// Initialize database connection and start server
async function startServer() {
  try {
    // Try to connect to database, but don't fail if it doesn't work
    try {
      await connectToDatabase();
      console.log(`🔐 Authentication: Enabled with database`);
    } catch (dbError) {
      console.warn('⚠️ Database connection failed, running without authentication:', dbError.message);
      console.log(`🔐 Authentication: Disabled (database unavailable)`);
    }
    
    // Start server on PORT (nginx will proxy from 80/443 to this port)
    app.listen(PORT, () => {
      console.log(`✅ Server running on port ${PORT}`);
      console.log(`🌍 Environment: ${process.env.NODE_ENV || 'development'}`);
      console.log(`🧩 Version: ${APP_VERSION}`);
      console.log(`📡 Ready to accept connections (nginx proxies 80/443 → ${PORT})`);
    });
    
  } catch (error) {
    console.error('❌ Failed to start server:', error);
    process.exit(1);
  }
}

startServer();