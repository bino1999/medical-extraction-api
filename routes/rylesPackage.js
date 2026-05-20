const express          = require("express");
const fs               = require("fs");
const llamaParse       = require("../lib/llamaParse");
const { uploadMedia }  = require("../lib/multer");
const decodeEntities   = require("../lib/decodeEntities");
const { scoreItem, countReviews } = require("../lib/confidenceHeuristics");

const router = express.Router();

const RYLES_PACKAGE_PROMPT = `
You are extracting data from a scanned hospital document titled "RYLES TUBE PACKAGE".
IMPORTANT: The document may be rotated 90 degrees — read it by rotating the image to find the correct orientation before extracting.

The document has three parts:

PART 1 — MAIN ITEM TABLE
The main table has these columns: M CODE (Item Code), NAME (Item Description), QTY, UOM.
Extract all rows into a markdown table.

Output exactly:
## RYLES PACKAGE ITEMS
| Item Code | Item Description | Qty | UOM | Confidence |
|-----------|-----------------|-----|-----|------------|
| <code> | <description> | <qty> | <uom> | HIGH/MEDIUM/LOW |

PART 2 — BARCODE LABEL (if present)
There may be a barcode sticker label attached to the document with a code and description.
Extract it as a separate section.

Output exactly:
## BARCODE LABEL
| Item Code | Item Description | Confidence |
|-----------|-----------------|------------|
| <code> | <description> | HIGH/MEDIUM/LOW |

If no barcode label is present, omit this section entirely.

PART 3 — PATIENT DEMOGRAPHICS
Patient info block (may appear on the left or bottom). Extract these fields:
Name, ID No, Age/Gender, Adm. No, Ward, Date, MRN.

Output exactly:
## PATIENT DEMOGRAPHICS
- Name: <value>
- ID No: <value>
- Age/Gender: <value>
- Adm. No: <value>
- Ward: <value>
- Date: <value>
- MRN: <value>

RULES:
1. Extract ALL rows from the item table — use 0 for blank Qty.
2. Count handwritten slash marks for Qty (one slash "/" = 1, two slashes = 2).
3. If UOM is blank, leave it as an empty string — do NOT write "EMPTY" or any placeholder.
4. Do NOT wrap output in code blocks or backticks.
5. If a patient metadata field is not visible, write "N/A".
6. Add a Confidence column (last column) to every table row: HIGH if the printed text was clear and unambiguous OR if qty was counted from a single clear handwritten mark (/,✓), MEDIUM if qty was counted from 2 or more handwritten marks (//,///) OR if text was partly legible, LOW if text was illegible, missing, or guessed.
`;

const parseRylesMarkdown = (markdown) => {
  let cleaned = markdown.trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```[\w]*\n?/, "").replace(/\n?```\s*$/, "");
  }

  const patient       = {};
  const items         = [];
  const barcodeLabels = [];
  const sections      = cleaned.split(/^##\s+/m).filter(Boolean);

  const cleanUom = (val) => (/^empty$/i.test(val.trim()) ? "" : val.trim());
  const parseQty = (val) => { const n = parseInt(val); return isNaN(n) ? 0 : n; };

  sections.forEach((section) => {
    const lines       = section.trim().split("\n");
    const sectionName = lines[0].trim().toUpperCase();
    const body        = lines.slice(1).join("\n");

    if (sectionName === "PATIENT DEMOGRAPHICS" || sectionName === "PATIENT METADATA") {
      lines.slice(1).forEach((line) => {
        const match = line.match(/^-\s*(.+?):\s*(.+)/);
        if (match) patient[match[1].trim()] = match[2].trim();
      });
      return;
    }

    if (sectionName === "RYLES PACKAGE ITEMS") {
      // HTML table (v2 API)
      const trRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
      let trMatch;
      while ((trMatch = trRegex.exec(body)) !== null) {
        const cells = [...trMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) =>
          decodeEntities(m[1].trim())
        );
        if (cells.length >= 4 && cells[0] && !/item\s*code/i.test(cells[0]) && !/m\s*code/i.test(cells[0])) {
          const item = {
            item_code:        cells[0],
            item_description: cells[1],
            qty:              parseQty(cells[2]),
            uom:              cleanUom(cells[3]),
          };
          const { confidence, needs_review } = scoreItem(item, cells[4]);
          items.push({ ...item, confidence, needs_review });
        }
      }

      // Pipe table fallback
      if (items.length === 0) {
        lines.slice(1).forEach((line) => {
          const match = line.match(/^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|(?:\s*([^|]+?)\s*\|)?/);
          if (match && !/item\s*code/i.test(match[1]) && !/m\s*code/i.test(match[1]) && !/---/.test(match[1])) {
            const item = {
              item_code:        match[1].trim(),
              item_description: decodeEntities(match[2].trim()),
              qty:              parseQty(match[3]),
              uom:              cleanUom(match[4]),
            };
            const { confidence, needs_review } = scoreItem(item, match[5]);
            items.push({ ...item, confidence, needs_review });
          }
        });
      }
      return;
    }

    if (sectionName === "BARCODE LABEL") {
      // HTML table (v2 API)
      const trRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
      let trMatch;
      while ((trMatch = trRegex.exec(body)) !== null) {
        const cells = [...trMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) =>
          decodeEntities(m[1].trim())
        );
        if (cells.length >= 2 && cells[0] && !/item\s*code/i.test(cells[0])) {
          const item = { item_code: cells[0], item_description: cells[1] };
          const { confidence, needs_review } = scoreItem(item, cells[2]);
          barcodeLabels.push({ ...item, confidence, needs_review });
        }
      }

      // Pipe table fallback
      if (barcodeLabels.length === 0) {
        lines.slice(1).forEach((line) => {
          const match = line.match(/^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|(?:\s*([^|]+?)\s*\|)?/);
          if (match && !/item\s*code/i.test(match[1]) && !/---/.test(match[1])) {
            const item = {
              item_code:        match[1].trim(),
              item_description: decodeEntities(match[2].trim()),
            };
            const { confidence, needs_review } = scoreItem(item, match[3]);
            barcodeLabels.push({ ...item, confidence, needs_review });
          }
        });
      }
    }
  });

  return { patient, items, barcode_labels: barcodeLabels };
};

router.post("/ryles-package", uploadMedia.single("file"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No file uploaded (PDF, JPG, or PNG required)" });
  }

  try {
    const fileBuffer          = fs.readFileSync(req.file.path);
    const { jobId, markdown } = await llamaParse(fileBuffer, req.file.originalname, req.file.mimetype, RYLES_PACKAGE_PROMPT);

    fs.unlinkSync(req.file.path);

    const { patient, items, barcode_labels } = parseRylesMarkdown(markdown);

    const review_count = countReviews([items, barcode_labels]);

    res.json({
      success:           true,
      job_id:            jobId,
      confidence_source: "llama+heuristic",
      review_count,
      total_items:       items.length,
      patient,
      items,
      barcode_labels,
      markdown,
    });
  } catch (err) {
    const detail = err.response?.data ?? err.message;
    console.error("❌ Error:", JSON.stringify(detail, null, 2));
    if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    res.status(500).json({ error: "Extraction failed", details: detail });
  }
});

module.exports = router;
