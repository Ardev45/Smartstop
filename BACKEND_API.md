# SmartStop Backend API Documentation

## 🔗 Base URL

```
Production: https://stopassistant.com
```

---

## 🔐 Authentication

### Register New User
```http
POST /api/auth/register
Content-Type: application/json
```

**Request Body:**
```json
{
  "email": "user@example.com",
  "password": "SecurePassword123!",
  "name": "John Doe"
}
```

**Response (201 Created):**
```json
{
  "message": "User created successfully",
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "user": {
    "id": "user_123",
    "email": "user@example.com",
    "name": "John Doe"
  }
}
```

---

### Login
```http
POST /api/auth/login
Content-Type: application/json
```

**Request Body:**
```json
{
  "email": "user@example.com",
  "password": "SecurePassword123!"
}
```

**Response (200 OK):**
```json
{
  "message": "Login successful",
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "user": {
    "id": "user_123",
    "email": "user@example.com",
    "name": "John Doe"
  }
}
```

---

### Get User Profile
```http
GET /api/auth/profile
Authorization: Bearer <token>
```

**Response (200 OK):**
```json
{
  "user": {
    "id": "user_123",
    "email": "user@example.com",
    "name": "John Doe"
  }
}
```

---

## 🗺️ Route Planning

### Find Smart Stops (Single Route)
```http
POST /smart-stop
Content-Type: application/json
x-device-id: <device-id>
Authorization: Bearer <token>  // Optional
```

**Request Body:**
```json
{
  "origin": "Chisinau, Moldova",
  "destination": "Bucharest, Romania",
  "keywords": [
    {
      "keyword": "gas station",
      "preference": "start",
      "minRating": 4
    },
    {
      "keyword": "restaurant",
      "preference": "middle",
      "minRating": 3.5
    }
  ],
  "system": 1
}
```

**Request Parameters:**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `origin` | string | ✅ Yes | Starting location (address, city, or place name) |
| `destination` | string | ✅ Yes | Ending location (address, city, or place name) |
| `keywords` | array | ✅ Yes | Array of stop types to search for (max 5) |
| `keywords[].keyword` | string | ✅ Yes | Type of stop (e.g., "McDonald's", "Shell", "gas station") |
| `keywords[].preference` | string | ❌ No | Stop timing: `"start"`, `"middle"`, or `"end"` (System 2 only) |
| `keywords[].minRating` | number | ❌ No | Minimum rating filter (0-5) |
| `system` | integer | ✅ Yes | Optimization system: `1` (≤30km) or `2` (>30km) |
| `originCoords` | object | ❌ No | Pre-calculated origin coordinates `{lat, lng}` |
| `destinationCoords` | object | ❌ No | Pre-calculated destination coordinates `{lat, lng}` |

**System Differences:**
- **System 1**: Short trips (≤30km), origin-based optimization, no preference support
- **System 2**: Long trips (>30km), segment-aware optimization with stop timing preferences

**Response (200 OK):**
```json
{
  "stops": [
    {
      "keyword": "gas station",
      "stop": {
        "name": "Petrom Gas Station",
        "location": {
          "lat": 44.4268,
          "lng": 26.1025
        },
        "rating": 4.2,
        "address": "Str. Victoriei 15, București",
        "detourSeconds": 180
      },
      "detourSeconds": 180,
      "distanceMeters": 1200
    },
    {
      "keyword": "restaurant",
      "stop": {
        "name": "Caru' cu Bere",
        "location": {
          "lat": 44.4323,
          "lng": 26.0998
        },
        "rating": 4.6,
        "address": "Strada Stavropoleos 5, București",
        "detourSeconds": 240
      },
      "detourSeconds": 240,
      "distanceMeters": 1500
    }
  ],
  "orderedStops": [
    {
      "keyword": "gas station",
      "stop": { ... },
      "detourSeconds": 180
    }
  ],
  "mapsLink": "https://www.google.com/maps/dir/?api=1&origin=Chisinau,+Moldova&destination=Bucharest,+Romania&waypoints=44.4268,26.1025|44.4323,26.0998",
  "totalDetourSeconds": 420
}
```

**Response Fields:**

| Field | Type | Description |
|-------|------|-------------|
| `stops` | array | Array of optimal stops found |
| `orderedStops` | array | Ordered stops for optimal route (System 2 only) |
| `stops[].keyword` | string | Original search keyword |
| `stops[].stop.name` | string | Name of the business/location |
| `stops[].stop.location` | object | GPS coordinates |
| `stops[].stop.rating` | number | Rating (1-5) |
| `stops[].stop.detourSeconds` | integer | Extra time added (seconds) |
| `stops[].detourSeconds` | integer | Extra time added (seconds) |
| `stops[].distanceMeters` | integer | Distance from route (meters) |
| `mapsLink` | string | Google Maps URL with route and waypoints |
| `totalDetourSeconds` | integer | Total extra time for all stops |

---

## 🚗 Multi-Destination Routes

### Find Smart Stops (Multiple Destinations)
```http
POST /smart-stop-multi
Content-Type: application/json
x-device-id: <device-id>
Authorization: Bearer <token>  // Optional
```

**Request Body:**
```json
{
  "destinations": [
    "Chisinau, Moldova",
    "Bucharest, Romania",
    "Sofia, Bulgaria",
    "Athens, Greece"
  ],
  "keywords": [
    [
      {
        "keyword": "gas station",
        "minRating": 4
      }
    ],
    [
      {
        "keyword": "restaurant",
        "minRating": 3.5
      },
      {
        "keyword": "atm"
      }
    ],
    [
      {
        "keyword": "hotel",
        "minRating": 4
      }
    ]
  ],
  "system": 2
}
```

**Request Parameters:**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `destinations` | array | ✅ Yes | Array of cities/locations in order (2-10 destinations) |
| `keywords` | array | ✅ Yes | Array of keyword arrays, one per segment |
| `keywords[n][]` | array | ✅ Yes | Keywords for segment n (between destination n and n+1) |
| `system` | integer | ✅ Yes | Optimization system: `1` or `2` |

**Note:** Keywords array should have `destinations.length - 1` elements (one per route segment).

**Response (200 OK):**
```json
{
  "destinations": ["Chisinau, Moldova", "Bucharest, Romania", "Sofia, Bulgaria", "Athens, Greece"],
  "destinationCoords": [
    {"lat": 47.0105, "lng": 28.8638},
    {"lat": 44.4268, "lng": 26.1025},
    {"lat": 42.6977, "lng": 23.3219},
    {"lat": 37.9755, "lng": 23.7348}
  ],
  "segments": [
    {
      "from": "Chisinau, Moldova",
      "to": "Bucharest, Romania",
      "stops": [
        {
          "keyword": "gas station",
          "stop": {
            "name": "Petrom Gas Station",
            "location": { "lat": 44.4268, "lng": 26.1025 },
            "rating": 4.2,
            "detourSeconds": 180
          },
          "detourSeconds": 180
        }
      ]
    },
    {
      "from": "Bucharest, Romania",
      "to": "Sofia, Bulgaria",
      "stops": [
        {
          "keyword": "restaurant",
          "stop": {
            "name": "Happy Grill",
            "location": { "lat": 43.2141, "lng": 27.9147 },
            "rating": 4.1,
            "detourSeconds": 240
          },
          "detourSeconds": 240
        }
      ]
    }
  ],
  "allStops": [
    {
      "keyword": "gas station",
      "stop": { ... },
      "detourSeconds": 180
    }
  ],
  "totalBaseDuration": 108000,
  "totalDetourSeconds": 840,
  "mapsLink": "https://www.google.com/maps/dir/?api=1&origin=Chisinau,+Moldova&destination=Athens,+Greece&waypoints=44.4268,26.1025|43.2141,27.9147|...",
  "summary": {
    "totalSegments": 3,
    "totalStops": 3,
    "totalDetourMinutes": 14
  }
}
```

---

## 📊 Trip History

### Get Trip History
```http
GET /history
x-device-id: <device-id>
Authorization: Bearer <token>  // Optional
```

**Response (200 OK):**
```json
{
  "trips": [
    {
      "origin": "Chisinau, Moldova",
      "destination": "Bucharest, Romania",
      "stops": [...],
      "totalDetourSeconds": 420,
      "createdAt": "2024-01-15T10:30:00Z"
    }
  ]
}
```

### Get Trip Statistics
```http
GET /statistics
x-device-id: <device-id>
Authorization: Bearer <token>  // Optional
```

**Response (200 OK):**
```json
{
  "totalTrips": 15,
  "totalDistance": "6750 km"
}
```

### Get Trip Details
```http
GET /history/:tripId
x-device-id: <device-id>
Authorization: Bearer <token>  // Optional
```

### Delete Trip
```http
DELETE /history/:tripId
x-device-id: <device-id>
Authorization: Bearer <token>  // Optional
```

---

## ⚠️ Error Handling

### HTTP Status Codes

| Code | Meaning | Description |
|------|---------|-------------|
| `200` | OK | Request successful |
| `201` | Created | Resource created successfully |
| `400` | Bad Request | Invalid request parameters |
| `401` | Unauthorized | Missing or invalid authentication token |
| `404` | Not Found | Resource not found |
| `409` | Conflict | User already exists (registration) |
| `415` | Unsupported Media Type | Missing or invalid Content-Type |
| `429` | Too Many Requests | Rate limit exceeded |
| `500` | Internal Server Error | Server error |

### Error Response Format
```json
{
  "error": "Human-readable error message"
}
```

### Common Error Messages

| Error Message | Description | Solution |
|---------------|-------------|----------|
| `Email, password, and name are required` | Missing required fields | Provide all required fields |
| `Password must be at least 6 characters` | Password too short | Use password with 6+ characters |
| `User already exists` | Email already registered | Use different email or login |
| `Invalid credentials` | Wrong email/password | Check credentials |
| `Invalid origin or destination` | Location not found | Provide valid location names |
| `Invalid keywords` | Keywords array invalid | Provide valid keywords array |
| `Invalid keyword value` | Empty or invalid keyword | Use non-empty keyword strings |
| `minRating must be a number between 0 and 5` | Invalid rating | Use rating between 0-5 |
| `Destinations must be an array of 2-10 locations` | Invalid destinations | Provide 2-10 destinations |
| `Keywords array must have X elements` | Keywords don't match segments | Provide correct number of keyword arrays |

---

## 🚦 Rate Limiting

### Limits
- **Global**: 60 requests per minute
- **Smart-stop endpoints**: 20 requests per minute
- **Rate limits are per device ID or IP address**

### Headers
- `X-RateLimit-Limit`: Request limit per window
- `X-RateLimit-Remaining`: Requests remaining in current window
- `X-RateLimit-Reset`: Time when limit resets (Unix timestamp)

---

## 💻 Code Examples

### JavaScript/Node.js

```javascript
// Device ID generation (store persistently)
const deviceId = crypto.randomUUID();

// Find Smart Stops
const findSmartStops = async (origin, destination, keywords, system = 1) => {
  try {
    const response = await fetch('https://stopassistant.com/smart-stop', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-device-id': deviceId,
        'Authorization': `Bearer ${token}` // Optional
      },
      body: JSON.stringify({
        origin,
        destination,
        keywords,
        system
      })
    });

    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.error);
    }

    return await response.json();
  } catch (error) {
    console.error('Error finding stops:', error);
    throw error;
  }
};

// Usage
const result = await findSmartStops(
  'Chisinau, Moldova',
  'Bucharest, Romania',
  [
    { keyword: 'gas station', minRating: 4 },
    { keyword: 'restaurant', minRating: 3.5 }
  ],
  1
);

console.log('Found stops:', result.stops);
console.log('Maps link:', result.mapsLink);
```

### Authentication Example

```javascript
// Login
const login = async (email, password) => {
  const response = await fetch('https://stopassistant.com/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });
  
  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error);
  }
  
  const data = await response.json();
  
  // Store token securely
  localStorage.setItem('authToken', data.token);
  return data.user;
};

// Get user profile
const getUserProfile = async () => {
  const token = localStorage.getItem('authToken');
  
  const response = await fetch('https://stopassistant.com/api/auth/profile', {
    headers: {
      'Authorization': `Bearer ${token}`,
      'x-device-id': deviceId
    }
  });
  
  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error);
  }
  
  const data = await response.json();
  return data.user;
};
```

### Multi-Destination Example

```javascript
const findMultiDestinationRoute = async () => {
  const response = await fetch('https://stopassistant.com/smart-stop-multi', {
    method: 'POST',
    headers: { 
      'Content-Type': 'application/json',
      'x-device-id': deviceId
    },
    body: JSON.stringify({
      destinations: [
        'Chisinau, Moldova',
        'Bucharest, Romania',
        'Sofia, Bulgaria',
        'Athens, Greece'
      ],
      keywords: [
        [{ keyword: 'gas station', minRating: 4 }],
        [{ keyword: 'restaurant' }, { keyword: 'atm' }],
        [{ keyword: 'hotel', minRating: 4 }]
      ],
      system: 2
    })
  });
  
  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error);
  }
  
  const data = await response.json();
  
  console.log('Total detour:', data.totalDetourSeconds, 'seconds');
  console.log('Segments:', data.segments.length);
  
  data.segments.forEach((segment, index) => {
    console.log(`Segment ${index + 1}: ${segment.from} → ${segment.to}`);
    console.log(`Stops:`, segment.stops.map(s => s.stop.name));
  });
};
```

### Python Example

```python
import requests
import uuid

# Device ID generation (store persistently)
device_id = str(uuid.uuid4())

def find_smart_stops(origin, destination, keywords, system=1, token=None):
    url = 'https://stopassistant.com/smart-stop'
    
    headers = {
        'Content-Type': 'application/json',
        'x-device-id': device_id
    }
    
    if token:
        headers['Authorization'] = f'Bearer {token}'
    
    payload = {
        'origin': origin,
        'destination': destination,
        'keywords': keywords,
        'system': system
    }
    
    response = requests.post(url, json=payload, headers=headers)
    
    if response.status_code == 200:
        return response.json()
    else:
        error = response.json()
        raise Exception(error['error'])

# Usage
result = find_smart_stops(
    origin='Chisinau, Moldova',
    destination='Bucharest, Romania',
    keywords=[
        {'keyword': 'gas station', 'minRating': 4},
        {'keyword': 'restaurant', 'minRating': 3.5}
    ],
    system=1
)

print(f"Found {len(result['stops'])} stops")
for stop in result['stops']:
    print(f"- {stop['stop']['name']} (+{stop['detourSeconds']//60} min)")
```

### cURL Examples

```bash
# Find Smart Stops
curl -X POST https://stopassistant.com/smart-stop \
  -H "Content-Type: application/json" \
  -H "x-device-id: your-device-id" \
  -d '{
    "origin": "Chisinau, Moldova",
    "destination": "Bucharest, Romania",
    "keywords": [
      {
        "keyword": "gas station",
        "minRating": 4
      }
    ],
    "system": 1
  }'

# Login
curl -X POST https://stopassistant.com/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{
    "email": "user@example.com",
    "password": "SecurePassword123!"
  }'

# Get Profile
curl -X GET https://stopassistant.com/api/auth/profile \
  -H "Authorization: Bearer your-token" \
  -H "x-device-id: your-device-id"
```

---

## 📝 Important Notes

### Device ID
- **Required for all requests**: Generate a unique device ID (UUID recommended)
- **Store persistently**: Don't regenerate on each app launch
- **Rate limiting**: Limits are applied per device ID
- **Fallback**: If no device ID provided, IP address is used for rate limiting

### Authentication
- **Optional**: All endpoints work without authentication
- **Benefits**: Trip history, statistics, and account management
- **Token storage**: Store JWT tokens securely (localStorage, Keychain, etc.)

### Keyword Formats
The API accepts both formats for keywords:

**Simple strings:**
```json
{
  "keywords": ["gas station", "restaurant"]
}
```

**Objects with preferences:**
```json
{
  "keywords": [
    { "keyword": "gas station", "preference": "start", "minRating": 4 },
    { "keyword": "restaurant", "preference": "middle" }
  ]
}
```

### System Selection
- **System 1**: Use for trips ≤30km (simple optimization)
- **System 2**: Use for trips >30km (advanced optimization with preferences)

### Rate Limiting
- **Respect limits**: Check rate limit headers and implement backoff
- **Device ID**: Always include device ID to get consistent rate limiting
- **Error handling**: Handle 429 responses gracefully

---

## 🔧 Development Setup

### Environment Variables
```bash
# Backend API
BACKEND_URL=https://stopassistant.com

# Optional: Custom rate limits
RATE_LIMIT_MAX=60
RATE_LIMIT_SMARTSTOP_MAX=20
MAX_KEYWORDS=5
```

### Testing
Use any HTTP client (Postman, Insomnia, curl) with:
1. Set base URL to `https://stopassistant.com`
2. Include `x-device-id` header in all requests
3. Test authentication flow first
4. Then test route planning endpoints

---

## 📈 Current Implementation Status

✅ **Fully Implemented:**
- Single route optimization (`POST /smart-stop`)
- Multi-destination routes (`POST /smart-stop-multi`)
- System 1 and System 2 support
- Stop preferences (System 2 only)
- Rating filters
- User authentication and profiles
- Trip history and statistics
- Rate limiting
- Device ID support

✅ **Production Ready:**
- HTTPS with SSL certificates
- Comprehensive error handling
- Input validation and sanitization
- CORS enabled for web clients
- Rate limiting and abuse prevention
