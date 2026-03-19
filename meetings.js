const express = require('express')
const router = express.Router()
const Meeting = require('../models/Meeting')

// Helper — generates a code like abc-defg-hjk
function generateMeetingCode() {
  const chars = 'abcdefghijkmnopqrstuvwxyz' // 25 chars, no 'l' (looks like 1)
  const rand = (len) =>
    Array.from(
      { length: len },
      () => chars[Math.floor(Math.random() * chars.length)],
    ).join('')
  return `${rand(3)}-${rand(4)}-${rand(3)}`
}

// POST /api/meetings/create
// Host creates a new meeting
router.post('/create', async (req, res) => {
  let code
  let attempts = 0

  // Keep generating until we find a unique code
  while (true) {
    attempts++
    code = generateMeetingCode()
    const existing = await Meeting.findOne({ code })
    if (!existing) break
    if (attempts > 10)
      return res
        .status(500)
        .json({ error: 'Could not generate unique code, try again' })
  }

  const meeting = await Meeting.create({ code })
  res.json({ success: true, code: meeting.code, status: meeting.status })
})

// POST /api/meetings/start
// Host starts the meeting — waiting → active
router.post('/start', async (req, res) => {
  const { code } = req.body
  const meeting = await Meeting.findOne({ code })

  if (!meeting) return res.status(404).json({ error: 'Invalid meeting code' })
  if (meeting.status === 'expired')
    return res.status(400).json({ error: 'Meeting has expired' })
  if (meeting.status === 'active')
    return res.json({ success: true, message: 'Meeting already active' })

  meeting.status = 'active'
  meeting.lastActiveAt = new Date()
  await meeting.save()

  res.json({ success: true, code, status: 'active' })
})

// POST /api/meetings/validate
// Participant checks if a code is valid before joining
router.post('/validate', async (req, res) => {
  const { code } = req.body
  const meeting = await Meeting.findOne({ code })

  if (!meeting) return res.status(404).json({ error: 'Invalid meeting code' })
  if (meeting.status === 'expired')
    return res.status(400).json({ error: 'Meeting has expired' })

  // Update lastActiveAt since someone is active
  meeting.lastActiveAt = new Date()
  await meeting.save()

  res.json({ success: true, code, status: meeting.status })
})

// POST /api/meetings/end
// Host ends the meeting → expired
router.post('/end', async (req, res) => {
  const { code } = req.body
  const meeting = await Meeting.findOne({ code })

  if (!meeting) return res.status(404).json({ error: 'Invalid meeting code' })

  meeting.status = 'expired'
  meeting.lastActiveAt = new Date()
  await meeting.save()

  res.json({ success: true, code, status: 'expired' })
})

// GET /api/meetings/status/:code
// Anyone can poll the current status
router.get('/status/:code', async (req, res) => {
  const meeting = await Meeting.findOne({ code: req.params.code })

  if (!meeting) return res.status(404).json({ error: 'Invalid meeting code' })

  res.json({ success: true, code: meeting.code, status: meeting.status })
})

module.exports = router
