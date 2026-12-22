const express = require('express');
const router = express.Router();
const pool = require('../config/db');

const {
  getDashboardStats,
  getAllUsers,
  getPendingCompletions,
  approveCompletion,
  rejectCompletion,
  getPendingCashouts,
  approveCashout,
  createTask,
  deactivateTask
} = require('../controllers/adminController');

const { getOutbox, retryOutbox } = require('../controllers/outboxAdminController');
const { protect } = require('../middleware/auth');
const requireAdmin = require('../middleware/requireAdmin');

// Every route in this file is administrator only. Role is read from the database by requireAdmin.
router.use(protect, requireAdmin);

router.get('/stats', protect, getDashboardStats);
router.get('/users', protect, getAllUsers);
router.get('/completions/pending', protect, getPendingCompletions);
router.patch('/completions/:id/approve', protect, approveCompletion);
router.patch('/completions/:id/reject', protect, rejectCompletion);
router.get('/cashouts/pending', protect, getPendingCashouts);
router.patch('/cashouts/:id/approve', protect, approveCashout);
router.post('/tasks/create', protect, createTask);
router.patch('/tasks/:id/deactivate', protect, deactivateTask);

// Approve track
router.patch('/tracks/:id/approve', protect, async (req, res) => {
  try {
    const { notify } = require('../config/notifications');

    const track = await pool.query(
      `SELECT t.*, u.id as artist_user_id
       FROM tracks t
       JOIN users u ON t.artist_id = u.id
       WHERE t.id = $1`,
      [req.params.id]
    );

    await pool.query(
      'UPDATE tracks SET is_active = true WHERE id = $1',
      [req.params.id]
    );

    if (track.rows[0]) {
      await notify(
        track.rows[0].artist_user_id,
        'Track Approved',
        `Your track "${track.rows[0].title}" is now live on the Stream Feed. Users are streaming it and earning coins.`,
        'success'
      );
    }

    res.json({ message: 'Track approved and artist notified' });
  } catch (err) {
    res.status(500).json({
      message: 'Server error',
      error: err.message
    });
  }
});

// Pause campaign
router.patch('/tracks/:id/pause', protect, async (req, res) => {
  try {
    const { notify } = require('../config/notifications');

    const track = await pool.query(
      `SELECT t.*, u.id as artist_user_id
       FROM tracks t
       JOIN users u ON t.artist_id = u.id
       WHERE t.id = $1`,
      [req.params.id]
    );

    await pool.query(
      'UPDATE tracks SET is_active = false WHERE id = $1',
      [req.params.id]
    );

    if (track.rows[0]) {
      await notify(
        track.rows[0].artist_user_id,
        'Campaign Paused',
        `Your campaign for "${track.rows[0].title}" has been paused. Contact info@rewaiq.com.ng for more information.`,
        'info'
      );
    }

    res.json({ message: 'Campaign paused' });
  } catch (err) {
    res.status(500).json({
      message: 'Server error',
      error: err.message
    });
  }
});

// Resume campaign
router.patch('/tracks/:id/resume', protect, async (req, res) => {
  try {
    await pool.query(
      'UPDATE tracks SET is_active = true WHERE id = $1',
      [req.params.id]
    );

    res.json({ message: 'Campaign resumed' });
  } catch (err) {
    res.status(500).json({
      message: 'Server error',
      error: err.message
    });
  }
});

// Get blocked IPs
router.get('/blocked-ips', protect, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM blocked_ips
       ORDER BY blocked_at DESC
       LIMIT 50`
    );

    res.json({
      blocked_ips: result.rows
    });
  } catch (err) {
    res.status(500).json({
      message: 'Server error',
      error: err.message
    });
  }
});

// Unblock IP
router.delete('/blocked-ips/:id', protect, async (req, res) => {
  try {
    const result = await pool.query(
      'DELETE FROM blocked_ips WHERE id = $1 RETURNING *',
      [req.params.id]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({
        message: 'Blocked IP not found'
      });
    }

    res.json({
      message: 'IP unblocked'
    });
  } catch (err) {
    res.status(500).json({
      message: 'Server error',
      error: err.message
    });
  }
});
router.get('/outbox', getOutbox);
router.post('/outbox/retry', retryOutbox);

module.exports = router;
