// How many decimals a currency has (ISO 4217). Money in the module is always whole minor units of the currency; this says what a minor unit is: a paisa or cent
// (2 decimals, the default), a yen or won (0), a fils or dinar thousandth (3). Converting between currencies scales by the difference.
const ZERO = ["BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "UYI", "VND", "VUV", "XAF", "XOF", "XPF"];
const THREE = ["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"];

export function exponent(currency) {
  const code = String(currency || "").trim().toUpperCase();
  if (ZERO.includes(code)) return 0;
  if (THREE.includes(code)) return 3;
  return 2;
}

/** Whole minor units for an amount in major units, e.g. 12.5 INR -> 1250, 300 JPY -> 300, 1.234 KWD -> 1234. */
export const toMinor = (major, currency) => Math.round(Number(major) * 10 ** exponent(currency));

/** The amount in major units for whole minor units. */
export const toMajor = (minor, currency) => Number(minor) / 10 ** exponent(currency);

/** Minor units of `from` converted at `rate` (units of `to` per unit of `from`) into minor units of `to`. */
export const scaleMinor = (amountMinor, rate, from, to) => Math.round(Number(amountMinor) * Number(rate) * 10 ** (exponent(to) - exponent(from)));

/** An amount in major units rounded to the currency's own decimals (0 for yen, 3 for dinars, otherwise 2). */
export const roundMajor = (major, currency) => Math.round(Number(major) * 10 ** exponent(currency)) / 10 ** exponent(currency);
