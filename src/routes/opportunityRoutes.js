const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const c = require('../controllers/opportunityController');
const { protect } = require('../middleware/auth');
const requireAdmin = require('../middleware/requireAdmin');
const optionalAuth = require('../middleware/optionalAuth');
const { opportunityUpload } = require('../config/opportunityUpload');

const notFound = (req, res) => res.status(404).json({ message: 'Not found' });
const validId = (req, res, next, val) => (/^\d{1,9}$/.test(val) ? next() : notFound(req, res));

const reportLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, limit: 10,
  keyGenerator: (req) => `user-${req.user.id}`,
  message: { message: 'Too many reports. Please try again later.' },
  standardHeaders: true, legacyHeaders: false,
});

// ---------------- ADMIN (existing JWT + database role check). Mounted before /:id routes.
const admin = express.Router();
admin.use(protect, requireAdmin);
admin.param('id', validId);
admin.param('reportId', validId);

admin.get('/list', c.adminList);
admin.get('/reports', c.adminListReports);
admin.patch('/reports/:reportId', c.adminUpdateReport);
admin.post('/expire-overdue', c.adminExpireOverdue);
admin.post('/upload-image', (req, res, next) => {
  opportunityUpload.single('image')(req, res, (err) => {
    if (err) {
      const message = err.code === 'LIMIT_FILE_SIZE' ? 'Image must be 2MB or smaller' : (err.message || 'Upload failed');
      return res.status(400).json({ message });
    }
    next();
  });
}, c.adminUploadImage);
admin.post('/', c.adminCreate);
admin.get('/:id', c.adminGet);
admin.put('/:id', c.adminUpdate);
admin.patch('/:id/review', c.adminReview);
admin.patch('/:id/publish', c.adminPublish);
admin.patch('/:id/unpublish', c.adminUnpublish);
admin.patch('/:id/archive', c.adminArchive);
admin.patch('/:id/expire', c.adminExpire);
admin.patch('/:id/reject', c.adminReject);
admin.patch('/:id/verify', c.adminVerify);
admin.get('/:id/verification-history', c.adminVerificationHistory);
router.use('/admin', admin);

// ---------------- SIGNED IN USER (own bookmarks only; user id always comes from the token)
router.get('/me/saved', protect, c.listSaved);

// ---------------- PUBLIC (optional auth only so registered-only details can be revealed to signed in users)
router.get('/', optionalAuth, c.listOpportunities);
router.param('id', validId);
router.get('/:id', optionalAuth, c.getOpportunity);
router.post('/:id/save', protect, c.saveOpportunity);
router.delete('/:id/save', protect, c.unsaveOpportunity);
router.post('/:id/report', protect, reportLimiter, c.reportOpportunity);

module.exports = router;
