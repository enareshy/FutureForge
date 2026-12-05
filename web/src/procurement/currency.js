// How many decimals a currency has (the same table as the server's): money is whole minor units, and a minor unit is a paisa or cent (2), a yen (0) or a fils (3).
const ZERO = ["BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "UYI", "VND", "VUV", "XAF", "XOF", "XPF"];
const THREE = ["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"];

export function exponent(currency) {
  const code = String(currency || "").trim().toUpperCase();
  if (ZERO.includes(code)) return 0;
  if (THREE.includes(code)) return 3;
  return 2;
}

/** Whole minor units for an amount typed in major units. */
export const toMinor = (major, currency) => Math.round(Number(major) * 10 ** exponent(currency));

/** The amount in major units for whole minor units. */
export const toMajor = (minor, currency) => Number(minor) / 10 ** exponent(currency);

/** "1,250.00 INR", "300 JPY", "1.234 KWD". */
export function formatMoney(minor, currency) {
  const e = exponent(currency);
  return `${toMajor(minor || 0, currency).toLocaleString(undefined, { minimumFractionDigits: e, maximumFractionDigits: e })} ${currency || ""}`.trim();
}
