const express = require('express');

const router = express.Router();

const {
  uploadTrack,
  getAllTracks,
  getTrackById,
  getMyTracks,
  deleteTrack
} = require('../controllers/trackController');

const {
  protect
} = require('../middleware/auth');

const requireAdmin = require('../middleware/requireAdmin');

// GET /api/tracks?admin=true returns inactive (unapproved) tracks.
// That mode is only for administrators. Ordinary requests are unchanged.
const adminQueryGuard = (req, res, next) =>
  req.query.admin === 'true'
    ? requireAdmin(req, res, next)
    : next();


// =========================================================
// TRACK ROUTES
// =========================================================

// Upload a track
router.post(
  '/upload',
  protect,
  uploadTrack
);


// Get all active tracks
router.get(
  '/',
  protect,
  adminQueryGuard,
  getAllTracks
);


// Get artist's own tracks
router.get(
  '/mine',
  protect,
  getMyTracks
);


// Get ONE specific track
//
// IMPORTANT:
// This must come before DELETE /:id
// and gives the Stream page:
//
// GET /api/tracks/:id
//
router.get(
  '/:id',
  protect,
  getTrackById
);


// Delete/deactivate a track
router.delete(
  '/:id',
  protect,
  deleteTrack
);


module.exports = router;
