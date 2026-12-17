import * as fs from 'fs';
import * as path from 'path';
import { diskStorage } from 'multer';

/** Temp files on disk with a random name; CloudinaryService deletes them after the upload. */
export const tempDiskStorage = (folder = 'uploads/files') =>
  diskStorage({
    destination: (_req, _file, cb) => {
      fs.mkdirSync(folder, { recursive: true });
      cb(null, folder);
    },
    filename: (_req, file, cb) =>
      cb(
        null,
        `${Date.now()}-${Math.round(Math.random() * 1e9)}${path.extname(file.originalname)}`,
      ),
  });
