// Match both the raw amount and the thousands separators copied from the UI.
// Normalise values individually so digits in neighbouring fields cannot merge.
export function searchKey(value: unknown): string {
  return String(value ?? '').toLowerCase().trim().replace(/\s+/gu, ' ').replace(/(\d) (?=\d)/gu, '$1')
}
