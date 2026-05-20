const express          = require("express");
const fs               = require("fs");
const llamaParse       = require("../lib/llamaParse");
const { uploadMedia }  = require("../lib/multer");
const decodeEntities   = require("../lib/decodeEntities");
const { scoreItem }    = require("../lib/confidenceHeuristics");

const router = express.Router();

const IV_INFUSION_PROMPT = `
You are extracting data from a scanned hospital "INTRAVENOUS INFUSION PACKAGE" document.

STEP 1 — Package Info
Read the document title and package code printed in the header (e.g. "INTRAVENOUS INFUSION PACKAGE(PKG 000003)").

Output exactly:
## PACKAGE INFO
- Package Type: <full title without the code>
- Package Code: <code such as PKG 000003, or "N/A" if not present>

STEP 2 — Item Table
The table has these columns: ITEM CODE, ITEM DESCRIPTION, QTY, OUM.

Output exactly:
## PACKAGE ITEMS
| Item Code | Item Description | Qty | OUM | Confidence |
|-----------|-----------------|-----|-----|------------|
| <code> | <description> | <qty> | <oum> | HIGH/MEDIUM/LOW |

STEP 3 — Patient Demographics (only if a patient info block is present)
If there is a patient info block, extract: Name, ID No, Age/Gender, Adm. No, Ward, Date, MRN.

Output (only if present):
## PATIENT DEMOGRAPHICS
- Name: <value>
- ID No: <value>
- Age/Gender: <value>
- Adm. No: <value>
- Ward: <value>
- Date: <value>
- MRN: <value>

RULES:
1. Extract ALL rows — use 0 for blank Qty.
2. Handwritten slash marks in Qty: count the number of marks (one "/" = 1, "//" = 2, "///" = 3). A tick or checkmark "✓" = 1.
3. If OUM is blank, leave it as an empty string — never write "EMPTY" or any placeholder.
4. Do NOT wrap output in code blocks or backticks.
5. If a patient info block exists but a field is not visible, write "N/A".
6. If no patient info block is present at all, omit the ## PATIENT DEMOGRAPHICS section entirely.
7. Preserve exact item descriptions including sizes, ref numbers, and parentheses.
8. Add a Confidence column (last column) to every table row: HIGH if the printed text was clear and unambiguous OR if qty was counted from a single clear handwritten mark (/,✓), MEDIUM if qty was counted from 2 or more handwritten marks (//,///) OR if text was partly legible, LOW if text was illegible, missing, or guessed.
`;

const parseIvInfusionMarkdown = (markdown) => {
  let cleaned = markdown.trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```[\w]*\n?/, "").replace(/\n?```\s*$/, "");
  }

  const cleanOum = (val) => (/^empty$/i.test(val.trim()) ? "" : val.trim());
  const parseQty = (val) => { const n = parseInt(val); return isNaN(n) ? 0 : n; };

  let packageType = "";
  let packageCode = "";
  let patient     = null;
  const items     = [];

  const sections = cleaned.split(/^##\s+/m).filter(Boolean);

  sections.forEach((section) => {
    const lines       = section.trim().split("\n");
    const sectionName = lines[0].trim().toUpperCase();
    const body        = lines.slice(1).join("\n");

    if (sectionName === "PACKAGE INFO") {
      lines.slice(1).forEach((line) => {
        const match = line.match(/^-\s*(.+?):\s*(.+)/);
        if (!match) return;
        const key = match[1].trim().toLowerCase();
        if (key === "package type") packageType = match[2].trim();
        if (key === "package code") packageCode = match[2].trim();
      });
      return;
    }

    if (sectionName === "PATIENT DEMOGRAPHICS" || sectionName === "PATIENT METADATA") {
      patient = {};
      lines.slice(1).forEach((line) => {
        const match = line.match(/^-\s*(.+?):\s*(.+)/);
        if (match) patient[match[1].trim()] = match[2].trim();
      });
      return;
    }

    if (sectionName === "PACKAGE ITEMS") {
      // HTML table (v2 API)
      const trRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
      let trMatch;
      while ((trMatch = trRegex.exec(body)) !== null) {
        const cells = [...trMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) =>
          decodeEntities(m[1].trim())
        );
        if (cells.length >= 4 && cells[0] && !/item\s*code/i.test(cells[0])) {
          const item = {
            item_code:        cells[0],
            item_description: cells[1],
            qty:              parseQty(cells[2]),
            oum:              cleanOum(cells[3]),
          };
          const { confidence, needs_review } = scoreItem(item, cells[4]);
          items.push({ ...item, confidence, needs_review });
        }
      }

      // Pipe table fallback
      if (items.length === 0) {
        lines.slice(1).forEach((line) => {
          const match = line.match(/^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|(?:\s*([^|]+?)\s*\|)?/);
          if (match && !/item\s*code/i.test(match[1]) && !/---/.test(match[1])) {
            const item = {
              item_code:        match[1].trim(),
              item_description: decodeEntities(match[2].trim()),
              qty:              parseQty(match[3]),
              oum:              cleanOum(match[4]),
            };
            const { confidence, needs_review } = scoreItem(item, match[5]);
            items.push({ ...item, confidence, needs_review });
          }
        });
      }
    }
  });

  return { packageType, packageCode, patient, items };
};

router.post("/iv-infusion-package", uploadMedia.single("file"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No file uploaded (PDF, JPG, or PNG required)" });
  }

  try {
    const fileBuffer          = fs.readFileSync(req.file.path);
    const { jobId, markdown } = await llamaParse(fileBuffer, req.file.originalname, req.file.mimetype, IV_INFUSION_PROMPT);

    fs.unlinkSync(req.file.path);

    const { packageType, packageCode, patient, items } = parseIvInfusionMarkdown(markdown);

    const review_count = items.filter((i) => i.needs_review).length;

    res.json({
      success:           true,
      job_id:            jobId,
      confidence_source: "llama+heuristic",
      review_count,
      package_type:      packageType,
      package_code:      packageCode,
      total_items:       items.length,
      patient,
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
