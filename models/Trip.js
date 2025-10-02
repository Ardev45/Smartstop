const { connectToDatabase } = require('../database/connection');

class Trip {
  constructor(data) {
    this.userId = data.userId;
    this.origin = data.origin;
    this.destination = data.destination;
    this.originCoords = data.originCoords;
    this.destinationCoords = data.destinationCoords;
    this.stops = data.stops || [];
    this.system = data.system;
    this.totalDuration = data.totalDuration;
    this.totalDetourSeconds = data.totalDetourSeconds;
    this.timestamp = data.timestamp || new Date();
    this.deviceId = data.deviceId; // Keep for backward compatibility
  }

  async save() {
    const db = await connectToDatabase();
    const trips = db.collection('trips');
    
    const result = await trips.insertOne(this);
    return result.insertedId;
  }

  static async findByUserId(userId, limit = 50) {
    const db = await connectToDatabase();
    const trips = db.collection('trips');
    
    return await trips
      .find({ userId })
      .sort({ timestamp: -1 })
      .limit(limit)
      .toArray();
  }

  static async findById(tripId) {
    const db = await connectToDatabase();
    const trips = db.collection('trips');
    const ObjectId = require('mongodb').ObjectId;
    
    return await trips.findOne({ _id: new ObjectId(tripId) });
  }

  static async deleteById(tripId, userId) {
    const db = await connectToDatabase();
    const trips = db.collection('trips');
    const ObjectId = require('mongodb').ObjectId;
    
    const result = await trips.deleteOne({ 
      _id: new ObjectId(tripId), 
      userId // Ensure user can only delete their own trips
    });
    
    return result.deletedCount > 0;
  }

  static async getStats(userId) {
    const db = await connectToDatabase();
    const trips = db.collection('trips');
    
    const stats = await trips.aggregate([
      { $match: { userId } },
      {
        $group: {
          _id: null,
          totalTrips: { $sum: 1 },
          totalStops: { $sum: { $size: '$stops' } },
          avgDetourMinutes: { $avg: { $divide: ['$totalDetourSeconds', 60] } },
          lastTrip: { $max: '$timestamp' }
        }
      }
    ]).toArray();
    
    return stats[0] || {
      totalTrips: 0,
      totalStops: 0,
      avgDetourMinutes: 0,
      lastTrip: null
    };
  }
}

module.exports = Trip;
