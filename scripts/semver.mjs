/**
 * Pure SemVer 2.0.0 parsing, tuple matching, and precedence ordering.
 *
 * Shared by tool-floor checks and manifest compatibility checks so both use one
 * strict version parser and comparator without adding runtime or dev dependencies.
 */

const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;
const NUMERIC_IDENTIFIER = /^\d+$/u;

/** Parse strict SemVer 2.0.0 strings so malformed tuples, leading zeros, and unsafe integers fail closed. */
export function parseSemver(text) {
  if (typeof text !== 'string') return null;
  const match = SEMVER_PATTERN.exec(text);
  if (!match) return null;
  const numbers = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (!numbers.every(Number.isSafeInteger)) return null;
  const prerelease = [];
  if (match[4] !== undefined) {
    for (const part of match[4].split('.')) {
      if (NUMERIC_IDENTIFIER.test(part)) {
        const numeric = Number(part);
        if ((part.length > 1 && part.startsWith('0')) || !Number.isSafeInteger(numeric)) return null;
        prerelease.push(numeric);
      } else {
        prerelease.push(part);
      }
    }
  }
  return { raw: text, numbers, prerelease };
}

/** Accept only stable X.Y.Z triples for pinned tool floors and Node engine floors. */
export function parseStableSemver(text) {
  const parsed = parseSemver(text);
  if (!parsed || parsed.prerelease.length > 0) return null;
  return parsed;
}

/** Order two SemVer prerelease identifiers using separate returns so complexity parsing stays accurate. */
function compareIdentifiers(left, right) {
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  if (typeof left === 'number') return -1;
  if (typeof right === 'number') return 1;
  if (left === right) return 0;
  if (left < right) return -1;
  return 1;
}

/** Compare parsed SemVer versions following SemVer 2.0.0 precedence. */
export function compareSemver(left, right) {
  for (let i = 0; i < left.numbers.length; i += 1) {
    if (left.numbers[i] !== right.numbers[i]) return left.numbers[i] - right.numbers[i];
  }
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return right.prerelease.length - left.prerelease.length;
  }
  const shared = Math.min(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < shared; i += 1) {
    const order = compareIdentifiers(left.prerelease[i], right.prerelease[i]);
    if (order !== 0) return order;
  }
  return left.prerelease.length - right.prerelease.length;
}

/** Match npm's rule that a prerelease satisfies a comparator only on the same X.Y.Z tuple. */
export function sameReleaseTuple(left, right) {
  return left.numbers.every((number, index) => number === right.numbers[index]);
}
