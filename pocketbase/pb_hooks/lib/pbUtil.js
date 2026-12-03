/**
 * Small helpers the hook services share (#245): PocketBase dates, the seeded RNG, list parameters and the single-row lookup.
 * A leaf module (it requires nothing), so any service can load it first.
 */

/** A Date or epoch ms as PocketBase stores a datetime: "YYYY-MM-DD HH:MM:SS.sssZ". */
function toPbDate(d) {
  var x = d instanceof Date ? d : new Date(d);
  return x.toISOString().replace("T", " ").replace("Z", "") + "Z";
}

/** A PocketBase datetime (string, DateTime or JS Date) as epoch ms; NaN when empty. A value without a zone is UTC. */
function parsePbDate(v) {
  if (v == null || v === "") return NaN;
  if (Object.prototype.toString.call(v) === "[object Date]") return v.getTime();
  var s = String(v).trim().replace(" ", "T");
  if (!/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)) s += "Z";
  return new Date(s).getTime();
}

/** Seeded PRNG in [0, 1): the engine's and the draw's reproducible stream. Changing it changes every seeded match. */
function mulberry32(seed) {
  var a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    var t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A positive integer query parameter in [1, max], `def` when absent; anything else is a 400 with `msg`. */
function listParam(v, def, max, msg) {
  if (v == null || v === "") return def;
  var s = String(v);
  if (!/^\d{1,7}$/.test(s)) throw new BadRequestError(msg);
  var n = parseInt(s, 10);
  if (n < 1 || n > max) throw new BadRequestError(msg);
  return n;
}

/** The first record matching `filter` (in `sort` order), or null. */
function one($app, col, filter, sort, params) {
  var rows = $app.findRecordsByFilter(col, filter, sort || "", 1, 0, params || {});
  return rows && rows.length ? rows[0] : null;
}

if (typeof module !== "undefined") {
  module.exports = {
    toPbDate: toPbDate,
    parsePbDate: parsePbDate,
    mulberry32: mulberry32,
    listParam: listParam,
    one: one,
  };
}
