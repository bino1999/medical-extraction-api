const express          = require("express");
const fs               = require("fs");
const llamaParse       = require("../lib/llamaParse");
const { uploadMedia }  = require("../lib/multer");
const decodeEntities   = require("../lib/decodeEntities");
const { scoreItem }    = require("../lib/confidenceHeuristics");

const router = express.Router();

const IV_CANNULA_PROMPT = `
Extract the printed data from this medical document into a clean Markdown table.
The table must contain these exact column headers: Item Code, Item Description, Qty, and OUM.
Include the handwritten tally marks/slashes in the 'Qty' column as a number count (e.g., '/' or '\\' equals 1, '//' equals 2).
Below the main table, extract the patient metadata at the bottom into key-value pairs (Name, ID No, Age/Gender, Adm No, Ward, Date, MRN).

Output exactly in this format:

## IV CANNULA ITEMS
| Item Code | Item Description | Qty | OUM | Confidence |
|-----------|-----------------|-----|-----|------------|
| <code> | <description> | <qty> | <oum> | HIGH/MEDIUM/LOW |

## PATIENT DEMOGRAPHICS
- Name: <value>
- ID No: <value>
- Age/Gender: <value>
- Adm No: <value>
- Ward: <value>
- Date: <value>
- MRN: <value>

RULES:
1. Extract ALL rows from the table — including rows where the Qty column is blank. Use 0 for blank Qty.
2. If a handwritten slash "/" or tally mark is present, count the number of marks (e.g. one slash = 1, two slashes = 2).
3. If the OUM column is blank or empty, leave it as an empty string — do NOT write "EMPTY" or any placeholder.
4. Do NOT wrap output in code blocks or backticks.
5. If a patient metadata field is not visible, write "N/A".
6. Add a Confidence column (last column) to every table row: HIGH if the printed text was clear and unambiguous OR if qty was counted from a single clear handwritten mark (/,✓), MEDIUM if qty was counted from 2 or more handwritten marks (//,///) OR if text was partly legible, LOW if text was illegible, missing, or guessed.
`;

const parseIvCannulaMarkdown = (markdown) => {
  let cleaned = markdown.trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```[\w]*\n?/, "").replace(/\n?```\s*$/, "");
  }

  const patient  = {};
  const items    = [];
  const sections = cleaned.split(/^##\s+/m).filter(Boolean);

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

    if (sectionName === "IV CANNULA ITEMS") {
      const cleanOum = (val) => (/^empty$/i.test(val.trim()) ? "" : val.trim());
      const parseQty = (val) => { const n = parseInt(val); return isNaN(n) ? 0 : n; };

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

  return { patient, items };
};

router.post("/iv-cannula", uploadMedia.single("file"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No file uploaded (PDF, JPG, or PNG required)" });
  }

  try {
    const fileBuffer          = fs.readFileSync(req.file.path);
    const { jobId, markdown } = await llamaParse(fileBuffer, req.file.originalname, req.file.mimetype, IV_CANNULA_PROMPT);

    fs.unlinkSync(req.file.path);

    const { patient, items } = parseIvCannulaMarkdown(markdown);

    const review_count = items.filter((i) => i.needs_review).length;

    res.json({
      success:           true,
      job_id:            jobId,
      confidence_source: "llama+heuristic",
      review_count,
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
