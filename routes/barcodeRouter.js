const express          = require("express");
const fs               = require("fs");
const llamaParse       = require("../lib/llamaParse");
const { uploadMedia }  = require("../lib/multer");
const decodeEntities   = require("../lib/decodeEntities");
const { scoreItem }    = require("../lib/confidenceHeuristics");
const redactPatient    = require("../lib/patientRedactor");

const router = express.Router();

const CHARGE_SHEET_PROMPT = `
You are extracting data from a scanned hospital "PATIENT BLANK CHARGE SHEET".

MEDICAL SUPPLY ITEMS
There are barcode sticker blocks arranged in a grid.
Each block contains:
- A barcode image
- An item code printed directly below the barcode (alphanumeric, e.g. M-CON001157, MED001078)
- A descriptive item name below the code
- A quantity — look for a multiplier like "X 1", "X 2", etc. If no multiplier is visible, quantity is 1.

Output exactly:
## MEDICAL SUPPLY ITEMS
| Item Code | Item Name | Quantity | Confidence |
|-----------|-----------|----------|------------|
| M-CON001157 | Tegaderm IV 7 Cm X 8.5 Cm (Ref-1633) | 1 | HIGH/MEDIUM/LOW |

RULES:
1. Extract EVERY barcode sticker block — do not skip any
2. Item Code must be exactly as printed (preserve hyphens and capitalisation)
3. Quantity: use the digit after "X" if present, otherwise 1
4. Do NOT wrap output in code blocks or backticks
5. Preserve exact item names including sizes, ref numbers, and parentheses
6. If a field in Part 1 is not visible, write "N/A" for its value
7. Add a Confidence column (last column) to every table row: HIGH if the printed text was clear and unambiguous OR if qty was counted from a single clear handwritten mark (/,✓), MEDIUM if qty was counted from 2 or more handwritten marks (//,///) OR if text was partly legible, LOW if text was illegible, missing, or guessed.
`;

const parseChargeSheetMarkdown = (markdown) => {
  let cleaned = markdown.trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```[\w]*\n?/, "").replace(/\n?```\s*$/, "");
  }

  const items    = [];
  const sections = cleaned.split(/^##\s+/m).filter(Boolean);

  sections.forEach((section) => {
    const lines       = section.trim().split("\n");
    const sectionName = lines[0].trim().toUpperCase();
    const body        = lines.slice(1).join("\n");

    if (sectionName === "MEDICAL SUPPLY ITEMS") {
      // HTML table (v2 API)
      const trRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
      let trMatch;
      while ((trMatch = trRegex.exec(body)) !== null) {
        const cells = [...trMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) =>
          decodeEntities(m[1].trim())
        );
        if (cells.length >= 3 && cells[0] && !/item\s*code/i.test(cells[0])) {
          const item = {
            item_code: cells[0],
            item_name: cells[1],
            quantity:  parseInt(cells[2]) || 1,
          };
          const { confidence, needs_review } = scoreItem(
            { item_code: item.item_code, item_description: item.item_name, quantity: item.quantity },
            cells[3]
          );
          items.push({ ...item, confidence, needs_review });
        }
      }

      // Pipe table fallback
      if (items.length === 0) {
        lines.slice(1).forEach((line) => {
          const match = line.match(/^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*(\d+)\s*\|(?:\s*([^|]+?)\s*\|)?/);
          if (match && !/item\s*code/i.test(match[1])) {
            const item = {
              item_code: match[1].trim(),
              item_name: decodeEntities(match[2].trim()),
              quantity:  parseInt(match[3]) || 1,
            };
            const { confidence, needs_review } = scoreItem(
              { item_code: item.item_code, item_description: item.item_name, quantity: item.quantity },
              match[4]
            );
            items.push({ ...item, confidence, needs_review });
          }
        });
      }
    }
  });

  return { items };
};

router.post("/barcode", uploadMedia.single("file"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No file uploaded (PDF, JPG, or PNG required)" });
  }

  try {
    const fileBuffer = fs.readFileSync(req.file.path);

    const { patientData, redactedBuffer, redactedMimeType } =
      await redactPatient(fileBuffer, req.file.mimetype);

    const { jobId, markdown } = await llamaParse(
      redactedBuffer, req.file.originalname, redactedMimeType, CHARGE_SHEET_PROMPT
    );

    fs.unlinkSync(req.file.path);

    const { items } = parseChargeSheetMarkdown(markdown);

    const review_count = items.filter((i) => i.needs_review).length;

    res.json({
      success:           true,
      job_id:            jobId,
      confidence_source: "llama+heuristic",
      review_count,
      total_items:       items.length,
      patient:           patientData,
      items,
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
