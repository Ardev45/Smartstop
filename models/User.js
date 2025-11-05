const bcrypt = require('bcryptjs');
const { connectToDatabase } = require('../database/connection');

class User {
  constructor(data) {
    this.email = data.email;
    this.password = data.password;
    this.name = data.name;
    this.createdAt = data.createdAt || new Date();
    this.lastLogin = data.lastLogin || null;
    this.preferences = data.preferences || {
      defaultSystem: 1,
      maxDetourMinutes: 10,
      preferredKeywords: []
    };
    
    // Subscription fields
    this.subscription = data.subscription || {
      tier: 'free', // 'free' | 'basic' | 'full'
      status: 'active', // 'active' | 'cancelled' | 'expired' | 'past_due'
      startDate: new Date(),
      endDate: null,
      paddleSubscriptionId: null,
      paddleCustomerId: null,
      subscriptionStatus: 'active', // Paddle subscription status
      currentPeriodEnd: null // Paddle billing period end
    };
    
    // Usage tracking
    this.usage = data.usage || {
      tripsThisMonth: 0,
      lastResetDate: new Date(),
      totalTrips: 0
    };
  }

  async save() {
    const db = await connectToDatabase();
    const users = db.collection('users');
    
    // Hash password before saving
    if (this.password) {
      this.password = await bcrypt.hash(this.password, 12);
    }
    
    const result = await users.insertOne(this);
    return result.insertedId;
  }

  async validatePassword(password) {
    const db = await connectToDatabase();
    const users = db.collection('users');
    
    const user = await users.findOne({ email: this.email });
    if (!user) return false;
    
    return await bcrypt.compare(password, user.password);
  }

  static async findByEmail(email) {
    const db = await connectToDatabase();
    const users = db.collection('users');
    
    const user = await users.findOne({ email });
    if (!user) return null;
    
    // Remove password from returned object
    const { password, ...userWithoutPassword } = user;
    return userWithoutPassword;
  }

  static async findById(id) {
    const db = await connectToDatabase();
    const users = db.collection('users');
    const ObjectId = require('mongodb').ObjectId;
    
    const user = await users.findOne({ _id: new ObjectId(id) });
    if (!user) return null;
    
    // Remove password from returned object
    const { password, ...userWithoutPassword } = user;
    return userWithoutPassword;
  }

  static async updateLastLogin(email) {
    const db = await connectToDatabase();
    const users = db.collection('users');
    
    await users.updateOne(
      { email },
      { $set: { lastLogin: new Date() } }
    );
  }

  static async updatePreferences(email, preferences) {
    const db = await connectToDatabase();
    const users = db.collection('users');
    
    await users.updateOne(
      { email },
      { $set: { preferences } }
    );
  }

  static async emailExists(email) {
    const db = await connectToDatabase();
    const users = db.collection('users');
    
    const user = await users.findOne({ email });
    return !!user;
  }

  // Subscription tier limits
  static TIER_LIMITS = {
    free: { tripsPerMonth: 5, maxDestinations: 1 },
    basic: { tripsPerMonth: 50, maxDestinations: 3 },
    full: { tripsPerMonth: 700, maxDestinations: 10 }
  };

  // Check if user can make a trip (within limits)
  static async canMakeTrip(userId, destinationCount = 1) {
    const user = await User.findById(userId);
    if (!user) return { allowed: false, reason: 'User not found' };

    // Reset monthly usage if needed
    await User.resetMonthlyUsageIfNeeded(userId);

    const tier = user.subscription?.tier || 'free';
    const limits = User.TIER_LIMITS[tier];
    const usage = user.usage || { tripsThisMonth: 0 };

    // Check trip limit
    if (limits.tripsPerMonth !== -1 && usage.tripsThisMonth >= limits.tripsPerMonth) {
      return { 
        allowed: false, 
        reason: 'Monthly trip limit reached',
        limit: limits.tripsPerMonth,
        used: usage.tripsThisMonth,
        tier
      };
    }

    // Check destination limit
    if (destinationCount > limits.maxDestinations) {
      return { 
        allowed: false, 
        reason: 'Destination limit exceeded',
        limit: limits.maxDestinations,
        requested: destinationCount,
        tier
      };
    }

    return { allowed: true, tier, usage };
  }

  // Increment trip usage
  static async incrementTripUsage(userId) {
    const db = await connectToDatabase();
    const users = db.collection('users');
    const ObjectId = require('mongodb').ObjectId;

    await users.updateOne(
      { _id: new ObjectId(userId) },
      { 
        $inc: { 
          'usage.tripsThisMonth': 1,
          'usage.totalTrips': 1
        }
      }
    );
  }

  // Reset monthly usage if needed (called at start of each month)
  static async resetMonthlyUsageIfNeeded(userId) {
    const db = await connectToDatabase();
    const users = db.collection('users');
    const ObjectId = require('mongodb').ObjectId;

    const user = await users.findOne({ _id: new ObjectId(userId) });
    if (!user) return;

    const lastReset = new Date(user.usage?.lastResetDate || user.createdAt);
    const now = new Date();

    // Check if we're in a new month
    if (lastReset.getMonth() !== now.getMonth() || lastReset.getFullYear() !== now.getFullYear()) {
      await users.updateOne(
        { _id: new ObjectId(userId) },
        { 
          $set: { 
            'usage.tripsThisMonth': 0,
            'usage.lastResetDate': now
          }
        }
      );
    }
  }

  // Update subscription
  static async updateSubscription(userId, subscriptionData) {
    const db = await connectToDatabase();
    const users = db.collection('users');
    const ObjectId = require('mongodb').ObjectId;

    await users.updateOne(
      { _id: new ObjectId(userId) },
      { $set: { subscription: subscriptionData } }
    );
  }

  // Get subscription info
  static async getSubscription(userId) {
    const user = await User.findById(userId);
    if (!user) return null;

    const tier = user.subscription?.tier || 'free';
    const limits = User.TIER_LIMITS[tier];
    
    return {
      ...user.subscription,
      limits,
      usage: user.usage
    };
  }

  // Cancel subscription (mark as cancelled but keep active until end date)
  static async cancelSubscription(userId) {
    const db = await connectToDatabase();
    const users = db.collection('users');
    const ObjectId = require('mongodb').ObjectId;

    await users.updateOne(
      { _id: new ObjectId(userId) },
      { $set: { 'subscription.status': 'cancelled' } }
    );
  }

  // Find user by Paddle customer ID
  static async findByPaddleCustomerId(customerId) {
    const db = await connectToDatabase();
    const users = db.collection('users');
    
    const userData = await users.findOne({ 'subscription.paddleCustomerId': customerId });
    return userData ? new User(userData) : null;
  }

  // Find user by email
  static async findByEmail(email) {
    const db = await connectToDatabase();
    const users = db.collection('users');
    
    const userData = await users.findOne({ email: email });
    return userData ? new User(userData) : null;
  }
}

module.exports = User;
