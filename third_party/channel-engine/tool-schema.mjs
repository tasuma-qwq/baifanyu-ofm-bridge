// A desktop tool declares a UTF-16 surrogate exclusion with \uD800-\uDFFF.
// TRAE's schema parser rejects that syntax. Express the same allowed BMP set
// as scalar ranges in its wire schema; the host keeps its original validator.
const NO_SURROGATES = '^[^\\ud800-\\udfff]*$';
const BMP_SCALARS = '^[\\x{0000}-\\x{D7FF}\\x{E000}-\\x{FFFF}]*$';
export function toTraeToolSchema(value) {
  if (Array.isArray(value)) return value.map(toTraeToolSchema);
  if (!value || typeof value !== 'object') return value;
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    result[key] = key === 'pattern' && typeof child === 'string' && child.toLowerCase() === NO_SURROGATES
      ? BMP_SCALARS : toTraeToolSchema(child);
  }
  return result;
}
