const express          = require("express");
const fs               = require("fs");
const llamaParse       = require("../lib/llamaParse");
const { uploadMedia }  = require("../lib/multer");
const decodeEntities   = require("../lib/decodeEntities");
const { scoreItem, countReviews } = require("../lib/confidenceHeuristics");

const router = express.Router();

const CATH_PACKAGE_PROMPT = `
You are extracting data from a scanned hospital document titled "CATHERIZATION PACKAGE".

The document has FOUR parts:

PART 1 — TABLE C (first table, labelled "CODE: C")
This table has columns: CODE (Item Code), NAME (Item Description), QTY, UOM.
Extract all rows.

Output exactly:
## TABLE C ITEMS
| Item Code | Item Description | Qty | UOM | Confidence |
|-----------|-----------------|-----|-----|------------|
| <code> | <description> | <qty> | <uom> | HIGH/MEDIUM/LOW |

PART 2 — TABLE I (second table, labelled "ITEM CODE: I")
This table has columns: ITEM CODE, NAME (Item Description), QTY, UOM.
Extract all rows.

Output exactly:
## TABLE I ITEMS
| Item Code | Item Description | Qty | UOM | Confidence |
|-----------|-----------------|-----|-----|------------|
| <code> | <description> | <qty> | <uom> | HIGH/MEDIUM/LOW |

PART 3 — BARCODE LABELS
There are barcode sticker labels on the document. Each has a barcode, an item code below the barcode, and a description.
Some labels may have a handwritten quantity next to them (e.g. "x2", "x3") — capture that as Qty (default 1 if no handwritten qty).

Output exactly:
## BARCODE LABELS
| Item Code | Item Description | Qty | Confidence |
|-----------|-----------------|-----|------------|
| <code> | <description> | <qty> | HIGH/MEDIUM/LOW |

PART 4 — PATIENT DEMOGRAPHICS
Patient info block at the bottom. Extract: Name, ID No, Age/Gender, Adm. No, Ward, Date, MRN.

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
1. Extract ALL rows from both tables — use 0 for blank Qty.
2. Count handwritten slash marks for Qty (one slash "/" = 1, two slashes = 2, etc).
3. For barcode label Qty, look for handwritten numbers like "x2", "x3" next to the label — extract the number. Default to 1 if nothing is written.
4. If UOM is blank, leave it as an empty string — do NOT write "EMPTY" or any placeholder.
5. Do NOT wrap output in code blocks or backticks.
6. If a patient metadata field is not visible, write "N/A".
7. Add a Confidence column (last column) to every table row: HIGH if the printed text was clear and unambiguous OR if qty was counted from a single clear handwritten mark (/,✓), MEDIUM if qty was counted from 2 or more handwritten marks (//,///) OR if text was partly legible, LOW if text was illegible, missing, or guessed.
`;

const parseCathMarkdown = (markdown) => {
  let cleaned = markdown.trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```[\w]*\n?/, "").replace(/\n?```\s*$/, "");
  }

  const patient       = {};
  const tableCItems   = [];
  const tableIItems   = [];
  const barcodeLabels = [];
  const sections      = cleaned.split(/^##\s+/m).filter(Boolean);

  const cleanUom = (val) => (/^empty$/i.test(val.trim()) ? "" : val.trim());
  const parseQty = (val) => { const n = parseInt(val); return isNaN(n) ? 0 : n; };

  const extractTableRows = (lines, body, targetArr, minCols, buildRow) => {
    // HTML table (v2 API)
    const trRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let trMatch;
    while ((trMatch = trRegex.exec(body)) !== null) {
      const cells = [...trMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) =>
        decodeEntities(m[1].trim())
      );
      if (cells.length >= minCols && cells[0] && !/item\s*code/i.test(cells[0]) && !/^code$/i.test(cells[0])) {
        targetArr.push(buildRow(cells));
      }
    }

    // Pipe table fallback
    if (targetArr.length === 0) {
      lines.slice(1).forEach((line) => {
        const parts = line.split("|").map((p) => p.trim()).filter(Boolean);
        if (parts.length >= minCols && !/item\s*code/i.test(parts[0]) && !/^code$/i.test(parts[0]) && !/---/.test(parts[0])) {
          targetArr.push(buildRow(parts.map((p) => decodeEntities(p))));
        }
      });
    }
  };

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

    if (sectionName === "TABLE C ITEMS") {
      extractTableRows(lines, body, tableCItems, 4, (c) => {
        const item = { item_code: c[0], item_description: c[1], qty: parseQty(c[2]), uom: cleanUom(c[3]) };
        const { confidence, needs_review } = scoreItem(item, c[4]);
        return { ...item, confidence, needs_review };
      });
      return;
    }

    if (sectionName === "TABLE I ITEMS") {
      extractTableRows(lines, body, tableIItems, 4, (c) => {
        const item = { item_code: c[0], item_description: c[1], qty: parseQty(c[2]), uom: cleanUom(c[3]) };
        const { confidence, needs_review } = scoreItem(item, c[4]);
        return { ...item, confidence, needs_review };
      });
      return;
    }

    if (sectionName === "BARCODE LABELS") {
      extractTableRows(lines, body, barcodeLabels, 3, (c) => {
        const item = { item_code: c[0], item_description: c[1], qty: parseQty(c[2]) || 1 };
        const { confidence, needs_review } = scoreItem(item, c[3]);
        return { ...item, confidence, needs_review };
      });
    }
  });

  return { patient, table_c: tableCItems, table_i: tableIItems, barcode_labels: barcodeLabels };
};

router.post("/catherization-package", uploadMedia.single("file"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No file uploaded (PDF, JPG, or PNG required)" });
  }

  try {
    const fileBuffer          = fs.readFileSync(req.file.path);
    const { jobId, markdown } = await llamaParse(fileBuffer, req.file.originalname, req.file.mimetype, CATH_PACKAGE_PROMPT);

    fs.unlinkSync(req.file.path);

    const { patient, table_c, table_i, barcode_labels } = parseCathMarkdown(markdown);

    const review_count = countReviews([table_c, table_i, barcode_labels]);

    res.json({
      success:              true,
      job_id:               jobId,
      confidence_source:    "llama+heuristic",
      review_count,
      total_table_c_items:  table_c.length,
      total_table_i_items:  table_i.length,
      total_barcode_labels: barcode_labels.length,
      patient,
      table_c,
      table_i,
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
