// server.js
const express = require("express");
const multer  = require("multer");
const cors    = require("cors");
const fs      = require("fs");
require("dotenv").config();

const { LlamaCloudIndex } = require("@llamaindex/cloud");

const app = express();
app.use(cors());
app.use(express.json());

// ── Multer: save uploaded PDFs temporarily ──────────────────
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    if (!fs.existsSync("./uploads")) fs.mkdirSync("./uploads");
    cb(null, "./uploads");
  },
  filename: (req, file, cb) => {
    cb(null, Date.now() + "-" + file.originalname);
  },
});

const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    file.mimetype === "application/pdf"
      ? cb(null, true)
      : cb(new Error("Only PDF files allowed"), false);
  },
});

// ── Custom extraction prompt ────────────────────────────────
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
| No. | Item Name | Quantity |
|-----|-----------|----------|
| 1   | Patient's Cap | 0 |

## DRESSING / MISCELLANEOUS
| No. | Item Name | Quantity |
|-----|-----------|----------|
| 1   | Linen Pack | 0 |

(continue for every category in this order: SURGICAL SUPPLIES, DRESSING / MISCELLANEOUS, SUTURES / CLIPS / STAPLER, SPECIMEN, DRUGS, WRAPPERS, SOLUTIONS / CREAM, RECOVERY ROOM)

RULES:
1. CRITICAL: Every category MUST start with "## CATEGORY NAME" on its own line
2. Do NOT wrap output in a code block or backticks
3. Extract every single row — do not skip any item
4. Numbers only in the Quantity column — if blank write 0, if "Amp" write 1
5. Do NOT include the prefix code in item names
6. Group items by prefix code, not by physical position on the page
7. Preserve exact item names including sizes
`;

// ── Helper: Decode HTML entities in item names ──────────────
const decodeEntities = (str) =>
  str
    .replace(/&#x26;/g, "&")
    .replace(/&amp;/g, "&")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");

// ── Helper: Parse markdown tables → clean JSON ──────────────
// Handles duplicate category names by merging items (renumbered sequentially).
const parseMarkdownToJSON = (markdown) => {
  // Strip markdown code fence wrapper if LlamaParse adds one
  let cleaned = markdown.trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```[\w]*\n?/, "").replace(/\n?```\s*$/, "");
  }

  const result = {};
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
        items.push({
          no:       parseInt(cells[0]),
          item:     decodeEntities(cells[1]),
          quantity: parseInt(cells[2]) || 0,
        });
      }
    }

    // Pipe table format fallback (v1 API / future)
    if (items.length === 0) {
      lines.forEach((line) => {
        const match = line.match(/^\|\s*(\d+)\s*\|\s*(.+?)\s*\|\s*(\d+)\s*\|/);
        if (match) {
          items.push({
            no:       parseInt(match[1]),
            item:     decodeEntities(match[2].trim()),
            quantity: parseInt(match[3]),
          });
        }
      });
    }

    if (items.length === 0) return;

    if (result[categoryName]) {
      // Same category appears twice in the doc — merge and renumber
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

// ── ROUTE: Upload PDF → Extract via LlamaParse ──────────────
app.post("/extract", upload.single("pdf"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No PDF file uploaded" });
  }

  try {
    const fileBuffer = fs.readFileSync(req.file.path);
    const fileName   = req.file.originalname;

    const FormData = require("form-data");
    const axios    = require("axios");
    const AUTH     = { Authorization: `Bearer ${process.env.LLAMA_CLOUD_API_KEY}` };

    // Step 1: Upload file to beta files endpoint → get file_id
    const uploadForm = new FormData();
    uploadForm.append("file", fileBuffer, {
      filename:    fileName,
      contentType: "application/pdf",
    });
    uploadForm.append("purpose", "parse");

    const uploadRes = await axios.post(
      `https://api.cloud.llamaindex.ai/api/v1/beta/files?project_id=${process.env.LLAMA_PROJECT_ID}`,
      uploadForm,
      { headers: { ...uploadForm.getHeaders(), ...AUTH } }
    );
    const fileId = uploadRes.data.id;
    console.log("✅ File uploaded, file_id:", fileId);

    // Step 2: Create parse job — include expand params so results are returned immediately
    const jobRes = await axios.post(
      "https://api.cloud.llamaindex.ai/api/v2/parse?expand=text&expand=markdown&expand=items&expand=images_content_metadata&expand=metadata",
      {
        tier:    "agentic",
        version: "latest",
        agentic_options: {
          custom_prompt: EXTRACTION_PROMPT,
        },
        file_id: fileId,
      },
      { headers: { ...AUTH, "Content-Type": "application/json" } }
    );
    const jobId  = jobRes.data.id;
    let   status = jobRes.data.status;

    const DONE_STATUSES = ["SUCCESS", "COMPLETED"];

    // Step 3: Poll only if not already done (v2 often completes synchronously)
    if (!DONE_STATUSES.includes(status)) {
      let attempts = 0;
      while (!DONE_STATUSES.includes(status) && attempts < 30) {
        await new Promise((r) => setTimeout(r, 3000));
        const statusRes = await axios.get(
          `https://api.cloud.llamaindex.ai/api/v2/parse/${jobId}`,
          { headers: AUTH }
        );
        // v2 GET nests status under .job
        status = statusRes.data.job?.status ?? statusRes.data.status;
        console.log(`⏳ Status: ${status} (attempt ${++attempts})`);
        if (status === "ERROR") throw new Error("LlamaParse job failed");
      }
      if (!DONE_STATUSES.includes(status)) throw new Error("LlamaParse job timed out");
    }

    // Step 4: Use markdown from POST response if present, otherwise GET with expand
    let markdown = jobRes.data.markdown;
    if (!markdown) {
      const resultRes = await axios.get(
        `https://api.cloud.llamaindex.ai/api/v2/parse/${jobId}?expand=text&expand=markdown&expand=items&expand=images_content_metadata&expand=metadata`,
        { headers: AUTH }
      );
      const raw = resultRes.data.markdown ?? resultRes.data.markdown_full ?? resultRes.data.text;
      // v2 returns { pages: [{ page_number, markdown }] }
      if (raw && raw.pages) {
        markdown = raw.pages.map((p) => p.markdown).join("\n\n");
      } else if (Array.isArray(raw)) {
        markdown = raw.join("\n\n");
      } else {
        markdown = raw;
      }
    }
    if (!markdown) throw new Error(`No markdown returned. Job ID: ${jobId}`);
    const jsonResult = parseMarkdownToJSON(markdown);

    fs.unlinkSync(req.file.path);

    res.json({
      success:          true,
      job_id:           jobId,
      total_categories: Object.keys(jsonResult).length,
      total_items:      Object.values(jsonResult).flat().length,
      data:             jsonResult,
      markdown:         markdown,
    });

  } catch (err) {
    const detail = err.response?.data ?? err.message;
    console.error("❌ Error:", JSON.stringify(detail, null, 2));
    if (req.file && fs.existsSync(req.file.path)) {
      fs.unlinkSync(req.file.path);
    }
    res.status(500).json({ error: "Extraction failed", details: detail });
  }
});

// ── Health check ────────────────────────────────────────────
app.get("/health", (req, res) => {
  res.json({ status: "OK", message: "LlamaParse Extraction API is running" });
});

// ── Start ───────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`✅ Server running → http://localhost:${PORT}`);
  console.log(`📄 POST http://localhost:${PORT}/extract  (form-data: pdf)`);
});