const FormData = require("form-data");
const axios    = require("axios");

const DONE_STATUSES = ["SUCCESS", "COMPLETED"];

const llamaParse = async (fileBuffer, fileName, mimeType, prompt) => {
  const AUTH = { Authorization: `Bearer ${process.env.LLAMA_CLOUD_API_KEY}` };

  // Step 1: upload file
  const uploadForm = new FormData();
  uploadForm.append("file", fileBuffer, { filename: fileName, contentType: mimeType });
  uploadForm.append("purpose", "parse");

  const uploadRes = await axios.post(
    `https://api.cloud.llamaindex.ai/api/v1/beta/files?project_id=${process.env.LLAMA_PROJECT_ID}`,
    uploadForm,
    { headers: { ...uploadForm.getHeaders(), ...AUTH } }
  );
  const fileId = uploadRes.data.id;
  console.log("✅ File uploaded, file_id:", fileId);

  // Step 2: create parse job
  const jobRes = await axios.post(
    "https://api.cloud.llamaindex.ai/api/v2/parse?expand=text&expand=markdown&expand=items&expand=images_content_metadata&expand=metadata",
    { tier: "agentic", version: "latest", agentic_options: { custom_prompt: prompt }, file_id: fileId },
    { headers: { ...AUTH, "Content-Type": "application/json" } }
  );
  const jobId = jobRes.data.id;
  let status  = jobRes.data.status;

  // Step 3: poll if not already done
  if (!DONE_STATUSES.includes(status)) {
    let attempts = 0;
    while (!DONE_STATUSES.includes(status) && attempts < 30) {
      await new Promise((r) => setTimeout(r, 3000));
      const statusRes = await axios.get(
        `https://api.cloud.llamaindex.ai/api/v2/parse/${jobId}`,
        { headers: AUTH }
      );
      status = statusRes.data.job?.status ?? statusRes.data.status;
      console.log(`⏳ Status: ${status} (attempt ${++attempts})`);
      if (status === "ERROR") throw new Error("LlamaParse job failed");
    }
    if (!DONE_STATUSES.includes(status)) throw new Error("LlamaParse job timed out");
  }

  // Step 4: get markdown
  let markdown = jobRes.data.markdown;
  if (!markdown) {
    const resultRes = await axios.get(
      `https://api.cloud.llamaindex.ai/api/v2/parse/${jobId}?expand=text&expand=markdown&expand=items&expand=images_content_metadata&expand=metadata`,
      { headers: AUTH }
    );
    const raw = resultRes.data.markdown ?? resultRes.data.markdown_full ?? resultRes.data.text;
    if (raw && raw.pages) {
      markdown = raw.pages.map((p) => p.markdown).join("\n\n");
    } else if (Array.isArray(raw)) {
      markdown = raw.join("\n\n");
    } else {
      markdown = raw;
    }
  }
  if (!markdown) throw new Error(`No markdown returned. Job ID: ${jobId}`);

  return { jobId, markdown };
};

module.exports = llamaParse;
