import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { ErrorResponse } from './errorMiddleware.js';

// Ensure uploads folder exists (use /tmp in serverless environments where bundle FS is read-only)
const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
const uploadDir = isServerless ? path.join('/tmp', 'uploads') : './uploads';

const ensureUploadDir = () => {
  try {
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
  } catch (err) {
    console.warn('Upload directory init notice:', err.message);
  }
};

ensureUploadDir();

// Storage engine config
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    ensureUploadDir();
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, file.fieldname + '-' + uniqueSuffix + path.extname(file.originalname));
  },
});

// File filter validator
const fileFilter = (req, file, cb) => {
  const allowedTypes = [
    // Images
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/avif',
    'image/svg+xml',
    // Documents
    'application/pdf',
    'application/zip',
    'application/x-zip-compressed',
    // Video
    'video/mp4',
    'video/quicktime', // MOV
  ];

  if (allowedTypes.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new ErrorResponse(`File type ${file.mimetype} is not supported.`, 400), false);
  }
};

// Limit size to 25MB (25 * 1024 * 1024)
export const upload = multer({
  storage: storage,
  fileFilter: fileFilter,
  limits: {
    fileSize: 25 * 1024 * 1024,
  },
});
