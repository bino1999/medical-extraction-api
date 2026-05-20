const express        = require("express");
const fs             = require("fs");
const llamaParse     = require("../lib/llamaParse");
const { uploadPdf }  = require("../lib/multer");
const decodeEntities = require("../lib/decodeEntities");
const { scoreItem }  = require("../lib/confidenceHeuristics");

const router = express.Router();

const EXTRACTION_PROMPT = `
You are extracting data from a scanned hospital theatre supply form.

DOCUMENT STRUCTURE:
- This is a scanned physical form with multiple columns side by side on each page.
- Each data row has three parts: a prefix code (#), an item name, and a QTY (quantity).
- The prefix code tells you which category the item belongs to:
    SP or SP2  → SURGICAL SUPPLIES
    DM         → DRESSING / MISCELLANEOUS
    SCS        → SUTURES / CLIPS / STAPLER
    S          → SPECIMEN
    W          → WRAPPERS
    SC         → SOLUTIONS / CREAM
    RM         → RECOVERY ROOM
- The DRUGS section has no prefix code — it is a handwritten block with a "DRUGS" header.

REQUIRED OUTPUT FORMAT (follow exactly):

## SURGICAL SUPPLIES
| No. | Item Name | Quantity | Confidence |
|-----|-----------|----------|------------|
| 1   | Patient's Cap | 0 | HIGH |

## DRESSING / MISCELLANEOUS
| No. | Item Name | Quantity | Confidence |
|-----|-----------|----------|------------|
| 1   | Linen Pack | 0 | HIGH |

(continue for every category in this order: SURGICAL SUPPLIES, DRESSING / MISCELLANEOUS, SUTURES / CLIPS / STAPLER, SPECIMEN, DRUGS, WRAPPERS, SOLUTIONS / CREAM, RECOVERY ROOM)

RULES:
1. CRITICAL: Every category MUST start with "## CATEGORY NAME" on its own line
2. Do NOT wrap output in a code block or backticks
3. Extract every single row — do not skip any item
4. Numbers only in the Quantity column — if blank write 0, if "Amp" write 1
5. Do NOT include the prefix code in item names
6. Group items by prefix code, not by physical position on the page
7. Preserve exact item names including sizes
8. Add a Confidence column (last column) to every table row: HIGH if the printed text was clear and unambiguous OR if qty was counted from a single clear handwritten mark (/,✓), MEDIUM if qty was counted from 2 or more handwritten marks (//,///) OR if text was partly legible, LOW if text was illegible, missing, or guessed.
`;

// Handles duplicate category names by merging items (renumbered sequentially).
const parseMarkdownToJSON = (markdown) => {
  let cleaned = markdown.trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```[\w]*\n?/, "").replace(/\n?```\s*$/, "");
  }

  const result   = {};
  const sections = cleaned.split(/^##\s+/m).filter(Boolean);

  sections.forEach((section) => {
    const lines        = section.trim().split("\n");
    const categoryName = lines[0].trim();
    const items        = [];
    const sectionText  = lines.slice(1).join("\n");

    // HTML table format (v2 API returns this)
    const trRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let trMatch;
    while ((trMatch = trRegex.exec(sectionText)) !== null) {
      const cells = [...trMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1].trim());
      if (cells.length >= 3 && /^\d+$/.test(cells[0])) {
        const item = {
          no:       parseInt(cells[0]),
          item:     decodeEntities(cells[1]),
          quantity: parseInt(cells[2]) || 0,
        };
        const { confidence, needs_review } = scoreItem(item, cells[3]);
        items.push({ ...item, confidence, needs_review });
      }
    }

    // Pipe table format fallback
    if (items.length === 0) {
      lines.forEach((line) => {
        const match = line.match(/^\|\s*(\d+)\s*\|\s*(.+?)\s*\|\s*(\d+)\s*\|(?:\s*([^|]*?)\s*\|)?/);
        if (match) {
          const item = {
            no:       parseInt(match[1]),
            item:     decodeEntities(match[2].trim()),
            quantity: parseInt(match[3]),
          };
          const { confidence, needs_review } = scoreItem(item, match[4]);
          items.push({ ...item, confidence, needs_review });
        }
      });
    }

    if (items.length === 0) return;

    if (result[categoryName]) {
      const offset = result[categoryName].length;
      items.forEach((item, i) => {
        result[categoryName].push({ ...item, no: offset + i + 1 });
      });
    } else {
      result[categoryName] = items;
    }
  });

  return result;
};

router.post("/extract", uploadPdf.single("pdf"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No PDF file uploaded" });
  }

  try {
    const fileBuffer          = fs.readFileSync(req.file.path);
    const { jobId, markdown } = await llamaParse(fileBuffer, req.file.originalname, "application/pdf", EXTRACTION_PROMPT);

    fs.unlinkSync(req.file.path);

    const jsonResult   = parseMarkdownToJSON(markdown);
    const allItems     = Object.values(jsonResult).flat();
    const review_count = allItems.filter((i) => i.needs_review).length;

    res.json({
      success:           true,
      job_id:            jobId,
      confidence_source: "llama+heuristic",
      review_count,
      total_categories:  Object.keys(jsonResult).length,
      total_items:       allItems.length,
      data:              jsonResult,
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
