const express          = require("express");
const fs               = require("fs");
const llamaParse       = require("../lib/llamaParse");
const { uploadMedia }  = require("../lib/multer");
const decodeEntities   = require("../lib/decodeEntities");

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
| Item Code | Item Description | Qty | UOM |
|-----------|-----------------|-----|-----|
| <code> | <description> | <qty> | <uom> |

Output Section I (if present):
## SECTION I
| Item Code | Item Description | Qty | UOM |
|-----------|-----------------|-----|-----|
| <code> | <description> | <qty> | <uom> |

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
`;

const parseGenericPackageMarkdown = (markdown) => {
  let cleaned = markdown.trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```[\w]*\n?/, "").replace(/\n?```\s*$/, "");
  }

  const packageInfo = { package_type: "", package_code: "" };
  const patient     = {};
  const sectionC    = [];
  const sectionI    = [];
  const sections    = cleaned.split(/^##\s+/m).filter(Boolean);

  const cleanUom = (val) => (/^empty$/i.test(val.trim()) ? "" : val.trim());
  const parseQty = (val) => { const n = parseInt(val); return isNaN(n) ? 0 : n; };

  const extractRows = (lines, body, targetArr) => {
    // HTML table (v2 API)
    const trRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let trMatch;
    while ((trMatch = trRegex.exec(body)) !== null) {
      const cells = [...trMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) =>
        decodeEntities(m[1].trim())
      );
      if (cells.length >= 4 && cells[0] && !/item\s*code/i.test(cells[0])) {
        targetArr.push({
          item_code:        cells[0],
          item_description: cells[1],
          qty:              parseQty(cells[2]),
          uom:              cleanUom(cells[3]),
        });
      }
    }

    // Pipe table fallback
    if (targetArr.length === 0) {
      lines.slice(1).forEach((line) => {
        const parts = line.split("|").map((p) => p.trim()).filter(Boolean);
        if (
          parts.length >= 4 &&
          !/item\s*code/i.test(parts[0]) &&
          !/---/.test(parts[0])
        ) {
          targetArr.push({
            item_code:        parts[0],
            item_description: decodeEntities(parts[1]),
            qty:              parseQty(parts[2]),
            uom:              cleanUom(parts[3]),
          });
        }
      });
    }
  };

  sections.forEach((section) => {
    const lines       = section.trim().split("\n");
    const sectionName = lines[0].trim().toUpperCase();
    const body        = lines.slice(1).join("\n");

    if (sectionName === "PACKAGE INFO") {
      lines.slice(1).forEach((line) => {
        const match = line.match(/^-\s*(.+?):\s*(.+)/);
        if (!match) return;
        const key = match[1].trim().toLowerCase();
        if (key === "package type")  packageInfo.package_type = match[2].trim();
        if (key === "package code")  packageInfo.package_code = match[2].trim();
      });
      return;
    }

    if (sectionName === "PATIENT DEMOGRAPHICS" || sectionName === "PATIENT METADATA") {
      lines.slice(1).forEach((line) => {
        const match = line.match(/^-\s*(.+?):\s*(.+)/);
        if (match) patient[match[1].trim()] = match[2].trim();
      });
      return;
    }

    if (sectionName === "SECTION C") {
      extractRows(lines, body, sectionC);
      return;
    }

    if (sectionName === "SECTION I") {
      extractRows(lines, body, sectionI);
    }
  });

  return { packageInfo, patient, section_c: sectionC, section_i: sectionI };
};

router.post("/package", uploadMedia.single("file"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No file uploaded (PDF, JPG, or PNG required)" });
  }

  try {
    const fileBuffer          = fs.readFileSync(req.file.path);
    const { jobId, markdown } = await llamaParse(fileBuffer, req.file.originalname, req.file.mimetype, GENERIC_PACKAGE_PROMPT);

    fs.unlinkSync(req.file.path);

    const { packageInfo, patient, section_c, section_i } = parseGenericPackageMarkdown(markdown);

    res.json({
      success:          true,
      job_id:           jobId,
      package_type:     packageInfo.package_type,
      package_code:     packageInfo.package_code,
      total_section_c:  section_c.length,
      total_section_i:  section_i.length,
      patient:          Object.keys(patient).length > 0 ? patient : null,
      section_c,
      section_i,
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
