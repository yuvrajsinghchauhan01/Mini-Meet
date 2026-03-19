const mongoose = require('mongoose')

const meetingSchema = new mongoose.Schema({
  code: {
    type: String,
    required: true,
    unique: true, // no duplicate codes ever
  },
  status: {
    type: String,
    enum: ['waiting', 'active', 'expired'],
    default: 'waiting',
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
  lastActiveAt: {
    type: Date,
    default: Date.now,
  },
  expiresAt: {
    type: Date,
    default: () => new Date(Date.now() + 24 * 60 * 60 * 1000), // 24hrs from now
  },
})

module.exports = mongoose.model('Meeting', meetingSchema)
