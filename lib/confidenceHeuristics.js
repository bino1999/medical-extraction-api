const LEVELS = { high: 2, medium: 1, low: 0 };
const NAMES  = ["low", "medium", "high"];

function resolveConfidence(raw) {
  if (!raw || typeof raw !== "string") return "high";
  const s = raw.trim().toLowerCase();
  if (s.startsWith("high"))   return "high";
  if (s.startsWith("med"))    return "medium";
  if (s.startsWith("low"))    return "low";
  if (s === "h")              return "high";
  if (s === "m")              return "medium";
  if (s === "l")              return "low";
  return "high";
}

function hasControlChars(str) {
  return /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(str);
}

function applyHeuristics(item) {
  const code   = item.item_code !== undefined ? String(item.item_code).trim() : null;
  const desc   = String(item.item_description ?? item.item ?? "").trim();
  const hasQty = item.qty !== undefined || item.quantity !== undefined;
  const qty    = item.qty ?? item.quantity ?? null;
  const uom    = String(item.uom ?? item.oum ?? "").trim();

  // LOW
  if (code !== null && code === "")                               return "low";
  if (desc === "")                                                return "low";
  if (desc.length < 3)                                           return "low";
  if (/\?\?/.test(code ?? "") || /\?\?/.test(desc))             return "low";
  if (hasControlChars(code ?? "") || hasControlChars(desc))      return "low";

  // MEDIUM
  if (/\?/.test(desc))                                           return "medium";
  if (code !== null && /[^\w\-\s./\\]/.test(code))              return "medium";
  if (hasQty && qty === 0)                                       return "medium";
  if (uom && (/\?\?/.test(uom) || hasControlChars(uom)))        return "medium";

  return "high";
}

function scoreItem(item, llamaRaw) {
  const llama     = resolveConfidence(llamaRaw);
  const heuristic = applyHeuristics(item);
  const final     = NAMES[Math.min(LEVELS[llama], LEVELS[heuristic])];
  return { confidence: final, needs_review: final !== "high" };
}

function countReviews(itemArrays) {
  return itemArrays.flat().filter(i => i.needs_review).length;
}

module.exports = { scoreItem, countReviews };
