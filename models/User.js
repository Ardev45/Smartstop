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
}

module.exports = User;
