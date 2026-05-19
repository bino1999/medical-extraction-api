const decodeEntities = (str) =>
  str
    .replace(/&#x26;/g, "&")
    .replace(/&amp;/g, "&")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");

module.exports = decodeEntities;
