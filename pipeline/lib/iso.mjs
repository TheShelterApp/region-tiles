// ISO3 canonicalization: map Natural Earth's non-standard codes onto the
// canonical ISO3 used by the geoBoundaries ADM2 filenames.
//
// Country codes become file and directory names, so every code must be three
// capital letters. Anything else means a source changed: the build stops.
import { ISO_ALIAS } from '../../config.mjs';

const ISO3 = /^[A-Z]{3}$/;
// Empty, or Natural Earth's "no code" markers.
const NO_CODE = new Set(['', '-99', '-1']);

/** Canonical ISO3 for a Natural Earth adm0_a3 / ADM0_A3 code; null when there is no code. */
export function canonIso(code) {
  const up = String(code ?? '').trim().toUpperCase();
  if (NO_CODE.has(up)) return null;
  const iso = Object.hasOwn(ISO_ALIAS, up) ? ISO_ALIAS[up] : up;
  if (!ISO3.test(iso)) throw new Error(`unexpected country code ${JSON.stringify(code)}`);
  return iso;
}

/**
 * Check a name that already has to be a canonical ISO3 (an ADM2 file name, an output file name). It is rejected, never
 * converted: an alias or a lower-case name would silently change identity or merge with another country.
 */
export function assertIso3(name) {
  if (typeof name !== 'string' || !ISO3.test(name) || canonIso(name) !== name) {
    throw new Error(`not a canonical ISO3 code: ${JSON.stringify(name)}`);
  }
  return name;
}

/** Pull an ISO3 out of a Natural Earth admin-0 feature's properties. */
export function iso3FromAdmin0(props) {
  // NE 10m admin-0 uses ADM0_A3 (sometimes lowercase keys in mirrors).
  const raw =
    props.ADM0_A3 || props.adm0_a3 || props.ISO_A3 || props.iso_a3 ||
    props.SOV_A3 || props.sov_a3 || props.GU_A3 || props.gu_a3;
  return canonIso(raw);
}

/** Pull a display name out of a Natural Earth admin-0 feature's properties. */
export function nameFromAdmin0(props) {
  return props.ADMIN || props.admin || props.NAME || props.name || props.NAME_LONG || props.name_long || '';
}
