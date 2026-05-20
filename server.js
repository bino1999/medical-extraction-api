const express = require("express");
const cors    = require("cors");
require("dotenv").config();

const theatreSupplyRouter = require("./routes/theatreSupply");
const barcodeRouter       = require("./routes/barcodeRouter");
const ivCannulaRouter     = require("./routes/ivCannula");
const rylesPackageRouter       = require("./routes/rylesPackage");
const catheterizationRouter    = require("./routes/catheterizationPackage");
const genericPackageRouter     = require("./routes/genericPackage");
const ivInfusionPackageRouter  = require("./routes/ivInfusionPackage");

const app = express();
app.use(cors());
app.use(express.json());

app.use("/", theatreSupplyRouter);
app.use("/", barcodeRouter);
app.use("/", ivCannulaRouter);
app.use("/", rylesPackageRouter);
app.use("/", catheterizationRouter);
app.use("/", genericPackageRouter);
app.use("/", ivInfusionPackageRouter);

app.get("/health", (req, res) => {
  res.json({ status: "OK", message: "LlamaParse Extraction API is running" });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`✅ Server running → http://localhost:${PORT}`);
  console.log(`📄 POST /extract               (form-data: pdf)  — theatre supply form`);
  console.log(`📄 POST /barcode               (form-data: file) — patient charge sheet (PDF/JPG/PNG)`);
  console.log(`📄 POST /iv-cannula            (form-data: file) — insertion IV cannula (PDF/JPG/PNG)`);
  console.log(`📄 POST /ryles-package         (form-data: file) — ryles tube package (PDF/JPG/PNG)`);
  console.log(`📄 POST /catherization-package (form-data: file) — catherization package (PDF/JPG/PNG)`);
  console.log(`📄 POST /package               (form-data: file) — any generic package type (PDF/JPG/PNG)`);
  console.log(`📄 POST /iv-infusion-package   (form-data: file) — intravenous infusion package (PDF/JPG/PNG)`);
});
