const express          = require("express");
const fs               = require("fs");
const llamaParse       = require("../lib/llamaParse");
const { uploadMedia }  = require("../lib/multer");
const decodeEntities   = require("../lib/decodeEntities");
const { scoreItem, countReviews } = require("../lib/confidenceHeuristics");

const router = express.Router();

const GENERIC_PACKAGE_PROMPT = `
You are extracting data from a scanned hospital medical supply package document.

IMPORTANT: The document may be rotated 90 degrees — detect the correct orientation and read accordingly before extracting.

STEP 1 — Identify the package:
Read the document title (e.g. "INTRAVENOUS INFUSION PACKAGE", "NEBULIZER PACKAGE", "OXYGEN ADMIN PACKAGE", etc.) and any package code (e.g. "PKG 000003", "RM65.00").

Output:
## PACKAGE INFO
- Package Type: <full title>
- Package Code: <code or "N/A">

STEP 2 — Extract items:
Documents may have one or two item sections labelled in various ways:
  - "ITEM CODE: C" or "ItemType: C" or "ITEM TYPE: C ..." → this is Section C
  - "ITEM CODE: I" or "ItemType: I" or "ITEM TYPE: I" → this is Section I
  - If there is only one unlabelled table with no section headers, treat all rows as Section C.

For EACH section present, output a table. Always use these exact column headers regardless of what the document uses:
  Item Code | Item Description | Qty | UOM

If the document has an extra column (e.g. "UNIT PRICES"), ignore it.

Output Section C (if present):
## SECTION C
| Item Code | Item Description | Qty | UOM | Confidence |
|-----------|-----------------|-----|-----|------------|
| <code> | <description> | <qty> | <uom> | HIGH/MEDIUM/LOW |

Output Section I (if present):
## SECTION I
| Item Code | Item Description | Qty | UOM | Confidence |
|-----------|-----------------|-----|-----|------------|
| <code> | <description> | <qty> | <uom> | HIGH/MEDIUM/LOW |

STEP 3 — Patient demographics (if present):
Some documents have a patient info block. If found, extract: Name, ID No, Age/Gender, Adm. No, Ward, Date, MRN.

Output (only if patient info is present):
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
2. Handwritten marks in Qty: count slash marks (one "/" = 1, "//" = 2); a tick/checkmark "✓" = 1.
3. If UOM is blank, leave it as an empty string — never write "EMPTY" or any placeholder.
4. Do NOT wrap output in code blocks or backticks.
5. If a patient metadata field is not visible, write "N/A".
6. If Section I is not present in the document, omit the ## SECTION I block entirely.
7. Preserve exact item descriptions including sizes, ref numbers, and special characters.
8. Add a Confidence column (last column) to every table row: HIGH if the printed text was clear and unambiguous OR if qty was counted from a single clear handwritten mark (/,✓), MEDIUM if qty was counted from 2 or more handwritten marks (//,///) OR if text was partly legible, LOW if text was illegible, missing, or guessed.
`;

const parseGenericPackageMarkdown = (markdown) => {
  let cleaned = markdown.trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```[\w]*\n?/, "").replace(/\n?```\s*$/, "");
  }

  const cleanUom = (val) => (/^empty$/i.test(val.trim()) ? "" : val.trim());
  const parseQty = (val) => { const n = parseInt(val); return isNaN(n) ? 0 : n; };

  const extractRows = (lines, body) => {
    const rows = [];
    // HTML table (v2 API)
    const trRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let trMatch;
    while ((trMatch = trRegex.exec(body)) !== null) {
      const cells = [...trMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) =>
        decodeEntities(m[1].trim())
      );
      if (cells.length >= 4 && cells[0] && !/item\s*code/i.test(cells[0])) {
        const item = { item_code: cells[0], item_description: cells[1], qty: parseQty(cells[2]), uom: cleanUom(cells[3]) };
        const { confidence, needs_review } = scoreItem(item, cells[4]);
        rows.push({ ...item, confidence, needs_review });
      }
    }
    // Pipe table fallback
    if (rows.length === 0) {
      lines.slice(1).forEach((line) => {
        const parts = line.split("|").map((p) => p.trim()).filter(Boolean);
        if (parts.length >= 4 && !/item\s*code/i.test(parts[0]) && !/---/.test(parts[0])) {
          const item = { item_code: parts[0], item_description: decodeEntities(parts[1]), qty: parseQty(parts[2]), uom: cleanUom(parts[3]) };
          const { confidence, needs_review } = scoreItem(item, parts[4]);
          rows.push({ ...item, confidence, needs_review });
        }
      });
    }
    return rows;
  };

  // Split the markdown into per-package blocks using PACKAGE INFO as the boundary
  // Each block starts at a ## PACKAGE INFO heading
  const rawBlocks = cleaned.split(/(?=^## PACKAGE INFO)/m).filter(Boolean);

  const packages = rawBlocks.map((block) => {
    const pkg      = { package_type: "", package_code: "", patient: null, section_c: [], section_i: [] };
    const sections = block.split(/^##\s+/m).filter(Boolean);

    sections.forEach((section) => {
      const lines       = section.trim().split("\n");
      const sectionName = lines[0].trim().toUpperCase();
      const body        = lines.slice(1).join("\n");

      if (sectionName === "PACKAGE INFO") {
        lines.slice(1).forEach((line) => {
          const match = line.match(/^-\s*(.+?):\s*(.+)/);
          if (!match) return;
          const key = match[1].trim().toLowerCase();
          if (key === "package type") pkg.package_type = match[2].trim();
          if (key === "package code") pkg.package_code = match[2].trim();
        });
        return;
      }

      if (sectionName === "PATIENT DEMOGRAPHICS" || sectionName === "PATIENT METADATA") {
        pkg.patient = {};
        lines.slice(1).forEach((line) => {
          const match = line.match(/^-\s*(.+?):\s*(.+)/);
          if (match) pkg.patient[match[1].trim()] = match[2].trim();
        });
        return;
      }

      if (sectionName === "SECTION C") { pkg.section_c = extractRows(lines, body); return; }
      if (sectionName === "SECTION I") { pkg.section_i = extractRows(lines, body); }
    });

    return pkg;
  });

  return packages;
};

router.post("/package", uploadMedia.single("file"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No file uploaded (PDF, JPG, or PNG required)" });
  }

  try {
    const fileBuffer          = fs.readFileSync(req.file.path);
    const { jobId, markdown } = await llamaParse(fileBuffer, req.file.originalname, req.file.mimetype, GENERIC_PACKAGE_PROMPT);

    fs.unlinkSync(req.file.path);

    const packages = parseGenericPackageMarkdown(markdown);

    packages.forEach((pkg) => {
      pkg.review_count = countReviews([pkg.section_c, pkg.section_i]);
    });
    const review_count = packages.reduce((sum, p) => sum + p.review_count, 0);

    res.json({
      success:           true,
      job_id:            jobId,
      confidence_source: "llama+heuristic",
      review_count,
      total_packages:    packages.length,
      packages,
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
