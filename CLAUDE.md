# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Running the server

```bash
node server.js
```

Requires a `.env` file with:
```
LLAMA_CLOUD_API_KEY=...
LLAMA_PROJECT_ID=...
PORT=3000
```

## Architecture

A Node.js/Express API that pipes scanned hospital documents through LlamaCloud (LlamaParse) and returns structured JSON. No database — each request is stateless: upload file → parse → return JSON → delete temp file.

### Shared lib layer

- **`lib/llamaParse.js`** — the only file that talks to LlamaCloud. Handles the full pipeline: upload file to `/api/v1/beta/files`, create agentic parse job on `/api/v2/parse`, poll for completion, return `{ jobId, markdown }`. All routes call this.
- **`lib/multer.js`** — exports two configs: `uploadPdf` (PDF only, used by `/extract`) and `uploadMedia` (PDF + JPG/PNG, used by everything else).
- **`lib/decodeEntities.js`** — strips HTML entities from cell text. Must be applied to all extracted strings.

### Route pattern

Every route follows the same structure — copy an existing one when adding a new document type:

1. Define a `const PROMPT = ...` string that instructs LlamaParse exactly what sections and columns to output.
2. Define a `parseXxxMarkdown(markdown)` function that splits on `## SECTION NAME` headers, then for each section tries **HTML `<tr>/<td>` regex first** (v2 API returns HTML tables), then falls back to **pipe-table regex** (`| col | col |`).
3. `router.post(...)` reads the file, calls `llamaParse(fileBuffer, filename, mimetype, PROMPT)`, runs the parser, deletes the temp file, sends JSON.

### Endpoints and their output shapes

| Endpoint | Route file | Output fields |
|---|---|---|
| `POST /extract` | `theatreSupply.js` | `{ data: { CATEGORY: [{no, item, quantity}] } }` |
| `POST /barcode` | `barcodeRouter.js` | `{ patient, items: [{item_code, item_name, quantity}] }` |
| `POST /iv-cannula` | `ivCannula.js` | `{ patient, items: [{item_code, item_description, qty, oum}] }` |
| `POST /ryles-package` | `rylesPackage.js` | `{ patient, items, barcode_labels }` |
| `POST /catherization-package` | `catheterizationPackage.js` | `{ patient, table_c, table_i, barcode_labels }` |
| `POST /package` | `genericPackage.js` | `{ packages: [{package_type, package_code, patient, section_c, section_i}] }` |
| `POST /iv-infusion-package` | `ivInfusionPackage.js` | `{ package_type, package_code, patient, items: [{item_code, item_description, qty, oum}] }` |

### Prompt conventions

- Always instruct LlamaParse to output named `## SECTION` headers — the parser keys off these.
- Include `IMPORTANT: The document may be rotated 90 degrees` for package documents photographed sideways.
- Quantity rules to include in every prompt: blank Qty → `0`; handwritten `/` slash marks → count them (`/` = 1, `//` = 2); tick/checkmark → `1`.
- Always include: `If UOM/OUM is blank, leave it as an empty string — never write "EMPTY"` and `Do NOT wrap output in code blocks or backticks`.

### Parser conventions

- Strip code fences at the top of every parser before doing anything else.
- Header filter to skip table header rows: `!/item\s*code/i.test(cells[0])`.
- Always apply `decodeEntities()` to description/name fields.
- `cleanOum`/`cleanUom`: `(/^empty$/i.test(val) ? "" : val.trim())` — guards against LlamaParse ignoring the blank-UOM rule.
- `parseQty`: `parseInt(val)` with `isNaN` fallback to `0`.
- `theatreSupply.js` is the only route that merges duplicate category sections (renumbers `no` sequentially with an offset).
- `genericPackage.js` handles multi-package documents by splitting on `## PACKAGE INFO` before splitting on other section headers.
