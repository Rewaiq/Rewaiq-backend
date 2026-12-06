// Dedicated uploader for opportunity images and logos. Intentionally separate from config/cloudinary.js
// (profile pictures): different folder, no square crop, stricter size limit.
const cloudinary = require('cloudinary').v2;
const { CloudinaryStorage } = require('multer-storage-cloudinary');
const multer = require('multer');
require('dotenv').config();

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const ALLOWED_MIME = ['image/jpeg', 'image/png', 'image/webp'];

const storage = new CloudinaryStorage({
  cloudinary,
  params: {
    folder: 'rewaiq/opportunities',
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
    transformation: [{ width: 1200, height: 1200, crop: 'limit' }],
  },
});

const opportunityUpload = multer({
  storage,
  limits: { fileSize: 2 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => (ALLOWED_MIME.includes(file.mimetype)
    ? cb(null, true)
    : cb(new Error('Only JPG, PNG or WebP images are allowed'))),
});

module.exports = { opportunityUpload, ALLOWED_MIME };
