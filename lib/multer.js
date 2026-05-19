const multer = require("multer");
const fs     = require("fs");

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    if (!fs.existsSync("./uploads")) fs.mkdirSync("./uploads");
    cb(null, "./uploads");
  },
  filename: (req, file, cb) => {
    cb(null, Date.now() + "-" + file.originalname);
  },
});

const PDF_TYPES   = ["application/pdf"];
const IMAGE_TYPES = ["image/jpeg", "image/jpg", "image/png"];

// PDF only — used by /extract (theatre supply)
const uploadPdf = multer({
  storage,
  fileFilter: (req, file, cb) => {
    PDF_TYPES.includes(file.mimetype)
      ? cb(null, true)
      : cb(new Error("Only PDF files allowed"), false);
  },
});

// PDF + images — used by /extract-charge-sheet
const uploadMedia = multer({
  storage,
  fileFilter: (req, file, cb) => {
    [...PDF_TYPES, ...IMAGE_TYPES].includes(file.mimetype)
      ? cb(null, true)
      : cb(new Error("Only PDF, JPG, or PNG files allowed"), false);
  },
});

module.exports = { uploadPdf, uploadMedia };
