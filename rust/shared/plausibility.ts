/**
 * Physical and definitional bounds of quantities, by GeoKG concept. A value outside them is not "unusual",
 * it is wrong (a unit mix-up, a no-data code read as data, a wrong join): the run says so instead of mapping it.
 * Bounds are deliberately wide; they catch errors, not outliers.
 */
export interface Range { min?: number; max?: number; why: string }

const RULES: [RegExp, (unit?: string) => Range | null][] = [
  [/^analysis\.composite_index$/, () => ({ min: 0, max: 1, why: 'a 0–1 score' })],
  [/^analysis\.trend$/, (u) => (u && u.startsWith('%') ? { min: -100, why: 'a decline cannot exceed 100 % of the mean per year' } : null)],
  [/^analysis\.change$/, (u) => (u && u.startsWith('%') ? { min: -100, why: 'a decrease cannot exceed 100 %' } : null)],
  [/^analysis\.rate_per_population$/, () => ({ min: 0, why: 'a rate per population is never negative' })],
  [/temperature|\.sst$|sea_surface/, (u) => (u && /K\b|kelvin/i.test(u) ? { min: 180, max: 340, why: 'near-surface temperature in K' } : { min: -95, max: 65, why: 'near-surface temperature in °C' })],
  [/elevation|\.dem$|terrain\.height/, () => ({ min: -11000, max: 9000, why: 'Earth surface elevation in m' })],
  [/precipitation|rainfall/, () => ({ min: 0, max: 30000, why: 'precipitation is never negative' })],
  [/life_expectancy/, () => ({ min: 15, max: 100, why: 'life expectancy in years' })],
  [/gdp_growth|growth_rate/, () => ({ min: -100, max: 300, why: 'an annual growth rate in %' })],
  [/gini/, () => ({ min: 0, max: 100, why: 'the Gini index is 0–100' })],
  [/(_share|_rate|literacy|internet_use|basic_water|electricity_access|coverage)$/, (u) => (u === '%' ? { min: 0, max: 100, why: 'a percentage' } : u && /ratio|fraction|0.?1/i.test(u) ? { min: 0, max: 1, why: 'a fraction' } : { min: 0, why: 'a share is never negative' })],
  [/density|\.count$|\.total$|^population\.|^facility\.|per_capita|physicians|hospital_beds|mortality|expenditure|energy\.use|co2|pm25|emissions/, () => ({ min: 0, why: 'never negative' })],
];

export function plausibleRange(semantic?: string, unit?: string): Range | null {
  if (!semantic) return null;
  for (const [re, f] of RULES) if (re.test(semantic)) return f(unit);
  return null;
}

/** Values outside the range, with up to three examples. */
export function outOfRange(values: number[], r: Range): { bad: number; examples: number[] } {
  const bad = values.filter((v) => (r.min !== undefined && v < r.min) || (r.max !== undefined && v > r.max));
  return { bad: bad.length, examples: bad.slice(0, 3) };
}
