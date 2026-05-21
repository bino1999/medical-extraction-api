'use strict';

const { createWorker } = require('tesseract.js');
const sharp = require('sharp');

// Lazy singleton OCR worker — created once, reused across requests
let _worker = null;
async function getWorker() {
  if (!_worker) {
    _worker = await createWorker('eng');
  }
  return _worker;
}

// The 5 personal data fields to find, capture, and redact
const PATIENT_FIELDS = [
  { key: 'Name',       regex: /\bname\s*:/i },
  { key: 'ID No',      regex: /\bid\s*no\s*:/i },
  { key: 'Age/Gender', regex: /\bage\s*[/\\]\s*gender\s*:/i },
  { key: 'Adm. No',    regex: /\badm\.?\s*no\s*:/i },
  { key: 'MRN',        regex: /\bmrn\s*:/i },
];

// Convert PDF page 1 → PNG buffer using pdfjs-dist v3 + canvas
async function pdfToImage(pdfBuffer) {
  const pdfjsLib = require('pdfjs-dist/legacy/build/pdf.js');
  const { createCanvas } = require('canvas');

  const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(pdfBuffer) });
  const pdf         = await loadingTask.promise;
  const page        = await pdf.getPage(1);
  const viewport    = page.getViewport({ scale: 2.0 });

  const canvas  = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  const context = canvas.getContext('2d');
  await page.render({ canvasContext: context, viewport }).promise;

  return canvas.toBuffer('image/png');
}

// Run OCR on an image buffer and return the flattened lines array
async function ocrLines(imageBuffer) {
  const worker      = await getWorker();
  const { data }    = await worker.recognize(imageBuffer, {}, { blocks: true });
  return (data.blocks || []).flatMap(
    b => (b.paragraphs || []).flatMap(p => p.lines || [])
  );
}

// Count how many PATIENT_FIELDS labels appear in a set of OCR lines
function countPatientHits(lines) {
  return lines.reduce((sum, line) => {
    const t = line.text.trim();
    return sum + PATIENT_FIELDS.filter(f => f.regex.test(t)).length;
  }, 0);
}

/**
 * Try rotating the image 0°/90°/180°/270° and return whichever orientation
 * gives the most patient-label hits in the OCR output.
 * Also handles EXIF auto-rotation first.
 */
async function findBestOrientation(rawImageBuffer) {
  // First apply any EXIF orientation flag (e.g. phone held sideways)
  const exifFixed = await sharp(rawImageBuffer).rotate().png().toBuffer();

  const candidates = [0, 90, 180, 270];
  let best = { angle: 0, buffer: exifFixed, lines: [], hits: -1 };

  for (const angle of candidates) {
    const rotated = angle === 0
      ? exifFixed
      : await sharp(exifFixed).rotate(angle).png().toBuffer();

    const lines = await ocrLines(rotated);
    const hits  = countPatientHits(lines);

    console.log(`[patientRedactor] rotation ${angle}° → ${lines.length} lines, ${hits} patient-label hits`);
    lines.forEach((l, i) => console.log(`    line ${i}: "${l.text.trim()}"`));

    if (hits > best.hits) {
      best = { angle, buffer: rotated, lines, hits };
    }

    // Stop early if we already found all 5 fields
    if (hits >= PATIENT_FIELDS.length) break;
  }

  console.log(`[patientRedactor] using rotation ${best.angle}° (${best.hits} hits)`);
  return { imageBuffer: best.buffer, allLines: best.lines };
}

/**
 * Extracts patient personal data (NAME, ID NO, AGE/GENDER, ADM. NO, MRN) locally
 * via OCR, draws black boxes over those values in the image, and returns both
 * the captured patient data and the redacted image buffer.
 *
 * @param {Buffer} fileBuffer   - raw file bytes (PDF, JPG, or PNG)
 * @param {string} mimetype     - MIME type of the file
 * @returns {{ patientData, redactedBuffer, redactedMimeType }}
 */
async function redactPatient(fileBuffer, mimetype) {
  // ── Step 1: Normalise to PNG ────────────────────────────────────────────────
  const rawImage = mimetype === 'application/pdf'
    ? await pdfToImage(fileBuffer)
    : await sharp(fileBuffer).png().toBuffer();

  // ── Step 2: Find the correct orientation via OCR ────────────────────────────
  const { imageBuffer, allLines } = await findBestOrientation(rawImage);

  // ── Step 3: Extract patient field values + build redaction rectangles ───────
  const patientData    = {};
  const redactionBoxes = [];

  for (const line of allLines) {
    const lineText = line.text.trim();
    const hasLabel = PATIENT_FIELDS.some(f => f.regex.test(lineText));
    if (!hasLabel) continue;

    // Extract values from the text string
    for (const field of PATIENT_FIELDS) {
      if (patientData[field.key]) continue;
      if (!field.regex.test(lineText)) continue;

      const valueMatch = lineText.match(
        new RegExp(
          field.regex.source + '\\s*([^\\n:]+?)(?=\\s+(?:name|id\\s*no|age|adm|mrn)\\s*:|$)',
          'i'
        )
      );
      const val = valueMatch?.[1]?.trim();
      if (val && !/^n\/a$/i.test(val)) {
        patientData[field.key] = val;
      }
    }

    // Find x-position of the leftmost patient-label colon on this line,
    // then redact everything to the right of it
    let redactFromX = null;
    const words = line.words;

    for (let i = 0; i < words.length; i++) {
      const word = words[i];
      if (!word.text.includes(':')) continue;

      const context = words.slice(0, i + 1).map(w => w.text).join(' ');
      if (!PATIENT_FIELDS.some(f => f.regex.test(context))) continue;

      const colonEndIdx = word.text.indexOf(':') + 1;
      const proportion  = colonEndIdx / word.text.length;
      const xAfterColon = word.bbox.x0 + Math.round((word.bbox.x1 - word.bbox.x0) * proportion);

      if (redactFromX === null || xAfterColon < redactFromX) {
        redactFromX = xAfterColon;
      }
    }

    if (redactFromX !== null && line.bbox.x1 > redactFromX) {
      redactionBoxes.push({
        left:   Math.max(0, redactFromX - 2),
        top:    Math.max(0, line.bbox.y0 - 4),
        width:  line.bbox.x1 - redactFromX + 6,
        height: line.bbox.y1 - line.bbox.y0 + 8,
      });
    }
  }

  // ── Step 4: Paint black boxes over the values ───────────────────────────────
  let redactedBuffer = imageBuffer;
  const validBoxes   = redactionBoxes.filter(b => b.width > 0 && b.height > 0);

  if (validBoxes.length > 0) {
    const overlays = validBoxes.map(b => ({
      input: {
        create: {
          width:      Math.ceil(b.width),
          height:     Math.ceil(b.height),
          channels:   3,
          background: { r: 0, g: 0, b: 0 },
        },
      },
      left: Math.floor(b.left),
      top:  Math.floor(b.top),
    }));

    redactedBuffer = await sharp(imageBuffer).composite(overlays).png().toBuffer();
  }

  return {
    patientData,
    redactedBuffer,
    redactedMimeType: 'image/png',
  };
}

module.exports = redactPatient;
