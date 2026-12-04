/**
 * Manifest, license, distribution, compatibility, and peer validation for the
 * native gate. Separated from `scripts/check.mjs` so package contract rules
 * stay pure and testable apart from CLI dispatch and subprocess management.
 */
import { compareSemver, parseSemver, parseStableSemver, sameReleaseTuple } from './semver.mjs';

export const LICENSE_FILE = 'LICENSE';

const EXPECTED_LICENSE = 'MIT';
const EXPECTED_LICENSE_HEADER = 'MIT License\n';
const EXPECTED_LICENSE_GRANT = 'Permission is hereby granted, free of charge';
const NODE_FLOOR_PATTERN = /^>=(\S+)$/u;
const ALPHA_IDENTIFIER = /(?:^|-)alpha(?:$|\d|-)/iu;
const RANGE_ALTERNATIVE_PATTERN = /^>=(\S+) <(\S+)$/u;
const RANGE_SEPARATOR = '||';
const LOWEST_PRERELEASE = 0;
const ENGINES_DSH_FIELD = 'engines.dsh';
const LOCAL_SCOPE_PREFIX = '@local/';
const DSH_PACKAGE_PATTERN = /^@deepseek-ai\/dsh(?:-|$)/u;
const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u;
const WEB_HOST_PEER = '@deepseek-ai/dsh-web-app';
const CLIENT_WEB_PLATFORM = 'web';
const DISALLOWED_DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'];
const COMPATIBLE_STATUS = 'compatible';
const INCOMPATIBLE_STATUS = 'incompatible';
const ALLOWED_PROFILES = new Set(['web', 'desktop', 'tui', 'headless', 'acp', 'sdk', 'sdk-minimal']);
const PRIVATE_DIST_PATTERNS = [
  /^(?:scripts|\.githooks|\.git|node_modules)(?:\/|$)/u,
  /(?:^|\/)(?:\.?mise(?:\.[^/]+)?\.toml|(?:\.mise|mise)\/config\.toml)$/u,
  /(?:\.env|\.log$|\.tgz$)/u,
];
const REQUIRED_FILES = ['index.js', 'client.js', 'cordis.patch.yml', 'icon.svg', LICENSE_FILE, 'README.md'];

/** A single boundary error keeps command output useful without printing source secrets. */
export class CheckError extends Error {}

/** Reject arrays and null so manifest tables cannot silently pass as empty objects. */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate a non-empty list of unique strings against a caller-supplied domain predicate. */
function uniqueStringSet(value, field, isValid) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new CheckError(`manifest: ${field} must be a non-empty list`);
  }
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || !isValid(item) || seen.has(item)) {
      throw new CheckError(`manifest: invalid or duplicate ${field} entry: ${String(item)}`);
    }
    seen.add(item);
  }
  return seen;
}

/** Keep alpha builds out of declared lower bounds and verified compatibility entries. */
function isAlphaPrerelease(version) {
  return version.prerelease.some((part) => typeof part === 'string' && ALPHA_IDENTIFIER.test(part));
}

/** Require one bounded `>=lower <upper-0` alternative so untested future prerelease lines fail closed. */
function parseRangeAlternative(part) {
  const trimmed = part.trim();
  const match = RANGE_ALTERNATIVE_PATTERN.exec(trimmed);
  if (!match) {
    throw new CheckError(`manifest: ${ENGINES_DSH_FIELD} must declare bounded ">=lower <upper-0" alternatives`);
  }
  const lower = parseSemver(match[1]);
  const upper = parseSemver(match[2]);
  if (!lower || !upper) throw new CheckError(`manifest: ${ENGINES_DSH_FIELD} contains invalid semver in "${trimmed}"`);
  if (isAlphaPrerelease(lower)) throw new CheckError(`manifest: ${ENGINES_DSH_FIELD} must not target alpha versions`);
  if (upper.prerelease.length !== 1 || upper.prerelease[0] !== LOWEST_PRERELEASE) {
    throw new CheckError(
      `manifest: ${ENGINES_DSH_FIELD} upper bound must end with -${LOWEST_PRERELEASE} (${match[2]})`,
    );
  }
  if (compareSemver(lower, upper) >= 0) {
    throw new CheckError(`manifest: ${ENGINES_DSH_FIELD} lower bound must precede upper bound (${trimmed})`);
  }
  return { lower, upper };
}

/** Validate a full bounded DSH range and return a cohesive object for downstream checks. */
function parseBoundedDshRange(declared) {
  if (typeof declared !== 'string' || declared.trim() === '' || declared !== declared.trim()) {
    throw new CheckError(`manifest: missing or padded ${ENGINES_DSH_FIELD} range`);
  }
  const alternatives = declared.split(RANGE_SEPARATOR).map(parseRangeAlternative);
  return { raw: declared, alternatives };
}

/** Evaluate one bounded `<upper-0` alternative under DSH includePrerelease or strict npm peer semantics. */
function satisfiesAlternative({ lower, upper }, version, includePrerelease) {
  if (compareSemver(version, lower) < 0 || compareSemver(version, upper) >= 0) return false;
  if (includePrerelease || version.prerelease.length === 0) return true;
  // Upper bounds are `<X.Y.Z-0`, so any version sharing upper's tuple was already excluded above.
  return lower.prerelease.length > 0 && sameReleaseTuple(lower, version);
}

/** Evaluate all alternatives of a bounded DSH range against a verified release version. */
function satisfiesBoundedRange(range, version, { includePrerelease = false } = {}) {
  return range.alternatives.some((alternative) => satisfiesAlternative(alternative, version, includePrerelease));
}

/** Distribution is an explicit allowlist, not whatever happens to be in a checkout. */
function checkManifestShape(manifest) {
  if (
    manifest.type !== 'module' || typeof manifest.name !== 'string' || !manifest.name.startsWith('@') ||
    !PACKAGE_NAME_PATTERN.test(manifest.name)
  ) {
    throw new CheckError('manifest: require scoped ESM package');
  }
  if (manifest.name.startsWith(LOCAL_SCOPE_PREFIX) && manifest.private !== true) {
    throw new CheckError('manifest: @local packages must remain private');
  }
  if (!parseSemver(manifest.version)) {
    throw new CheckError('manifest: require a valid release version');
  }
  for (const key of DISALLOWED_DEP_FIELDS) {
    if (manifest[key] !== undefined && (!isPlainObject(manifest[key]) || Object.keys(manifest[key]).length > 0)) {
      throw new CheckError(`dependency review required: ${key} must remain empty`);
    }
  }
  if (!Array.isArray(manifest.files) || !manifest.files.length) {
    throw new CheckError('manifest: missing distribution allowlist');
  }
}

/** Enforce Node floor and bounded DSH runtime compatibility in manifest engines. */
function checkEngines(manifest) {
  if (!isPlainObject(manifest.engines)) throw new CheckError('manifest: missing engines object');
  const nodeRange = manifest.engines.node;
  if (typeof nodeRange !== 'string') throw new CheckError('manifest: missing engines.node');
  const floorMatch = NODE_FLOOR_PATTERN.exec(nodeRange);
  if (!floorMatch || !parseStableSemver(floorMatch[1])) {
    throw new CheckError(`manifest: engines.node must declare a stable ">=X.Y.Z" floor (${nodeRange})`);
  }
  return parseBoundedDshRange(manifest.engines.dsh);
}

/** One path policy is shared by every distribution entry. */
function distributionMatches(pattern, files) {
  if (
    typeof pattern !== 'string' || pattern.startsWith('/') || pattern.includes('..') || !/^[\w./*-]+$/u.test(pattern)
  ) throw new CheckError('manifest: unsafe distribution path');
  const matcher = new RegExp(
    `^${pattern.replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replaceAll('*', '[^/]*')}(?:/.*)?$`,
    'u',
  );
  const matches = files.filter((file) => matcher.test(file));
  if (!matches.length) throw new CheckError(`manifest: empty distribution entry ${pattern}`);
  return matches;
}

/** Files must be explicitly distributable before exports can expose them. */
function checkDistribution(manifest, files) {
  const listed = new Set();
  for (const pattern of manifest.files) {
    const matches = distributionMatches(pattern, files);
    for (const path of matches) {
      if (PRIVATE_DIST_PATTERNS.some((privatePattern) => privatePattern.test(path))) {
        throw new CheckError(`manifest: private tooling in distribution: ${path}`);
      }
      listed.add(path);
    }
  }
  for (const path of REQUIRED_FILES) {
    if (!listed.has(path)) throw new CheckError(`manifest: required artifact not distributed: ${path}`);
  }
  return listed;
}

/** Keep package license metadata aligned with the distributed MIT LICENSE file. */
function checkLicense(manifest, read) {
  if (manifest.license !== EXPECTED_LICENSE) {
    throw new CheckError(`manifest: license must be ${EXPECTED_LICENSE}`);
  }
  const text = read(LICENSE_FILE);
  if (!text.startsWith(EXPECTED_LICENSE_HEADER) || !text.includes(EXPECTED_LICENSE_GRANT)) {
    throw new CheckError(`${LICENSE_FILE}: require MIT license text`);
  }
}

/** An export must exist in the publishable file set, not only the working tree. */
function checkExports(manifest, files, listed) {
  const targets = Object.values(manifest.exports ?? {});
  if (!targets.length || manifest.exports['.'] !== './index.js' || manifest.exports['./client'] !== './client.js') {
    throw new CheckError('manifest: missing host/client exports');
  }
  for (const target of targets) {
    if (typeof target !== 'string' || !target.startsWith('./')) {
      throw new CheckError('manifest: exports must be local file targets');
    }
    const pattern = target.slice(2);
    const matcher = new RegExp(`^${pattern.replaceAll('.', '\\.').replaceAll('*', '[^/]*')}$`, 'u');
    const matches = files.filter((path) => matcher.test(path));
    if (!matches.length || matches.some((path) => !listed.has(path))) {
      throw new CheckError(`manifest: export missing from distribution: ${target}`);
    }
  }
}

/** Loader and locale shape checks catch incompatible package metadata without runtime packages. */
function checkLoaderMetadata(manifest, files, listed, read) {
  if (manifest.dsh?.bundle?.patch !== './cordis.patch.yml' || manifest.dsh?.client?.platform !== CLIENT_WEB_PLATFORM) {
    throw new CheckError('manifest: missing bundle/client contract');
  }
  const patch = read('cordis.patch.yml');
  if (!patch.includes(manifest.name)) throw new CheckError('patch package name does not match manifest');
  const locales = files.filter((path) => /^locale\/[^/]+\.json$/u.test(path));
  const localeKeys = locales.map((path) => Object.keys(JSON.parse(read(path))).sort().join('\n'));
  if (locales.length < 2 || new Set(localeKeys).size !== 1) {
    throw new CheckError('locale dictionaries must have matching keys');
  }
  for (const path of files.filter((file) => file.startsWith('vendor/'))) {
    if (!listed.has(path)) throw new CheckError(`vendor asset missing from distribution: ${path}`);
  }
}

/** Verify every listed DSH release agrees with the bounded compatibility range under DSH and npm rules. */
function checkCompatibilityReleases(releases, dshRange) {
  if (!isPlainObject(releases) || Object.keys(releases).length === 0) {
    throw new CheckError('manifest: dsh.compatibility.dshReleases must name at least one verified release');
  }
  let compatibleCount = 0;
  for (const [release, status] of Object.entries(releases)) {
    const parsed = parseSemver(release);
    if (!parsed || isAlphaPrerelease(parsed)) {
      throw new CheckError(`manifest: invalid or alpha release in dsh.compatibility.dshReleases: ${release}`);
    }
    if (status === COMPATIBLE_STATUS) {
      if (!satisfiesBoundedRange(dshRange, parsed, { includePrerelease: true })) {
        throw new CheckError(`manifest: verified compatible release ${release} falls outside dsh.compatibility.dsh`);
      }
      if (!satisfiesBoundedRange(dshRange, parsed)) {
        throw new CheckError(
          `manifest: verified compatible prerelease ${release} fails strict npm peer resolution under ` +
            `${dshRange.raw}; add an explicit || >=${release} <upper-0 alternative`,
        );
      }
      compatibleCount += 1;
    } else if (status === INCOMPATIBLE_STATUS) {
      if (satisfiesBoundedRange(dshRange, parsed, { includePrerelease: true })) {
        throw new CheckError(`manifest: incompatible release ${release} must not satisfy dsh.compatibility.dsh`);
      }
    } else {
      throw new CheckError(`manifest: unsupported compatibility status for ${release}: ${String(status)}`);
    }
  }
  if (compatibleCount === 0) {
    throw new CheckError('manifest: dsh.compatibility.dshReleases must include at least one compatible release');
  }
}

/** Keep dsh.compatibility synchronized with engines.dsh and the web client platform contract. */
function checkCompatibility(manifest, dshRange) {
  const compatibility = manifest.dsh?.compatibility;
  if (!isPlainObject(compatibility)) throw new CheckError('manifest: missing dsh.compatibility');
  if (compatibility.dsh !== dshRange.raw) {
    throw new CheckError('manifest: dsh.compatibility.dsh must match engines.dsh');
  }
  checkCompatibilityReleases(compatibility.dshReleases, dshRange);
  const profiles = uniqueStringSet(
    compatibility.profiles,
    'dsh.compatibility.profiles',
    (profile) => ALLOWED_PROFILES.has(profile),
  );
  if (!profiles.has(CLIENT_WEB_PLATFORM)) {
    throw new CheckError(
      `manifest: web client plugin must include "${CLIENT_WEB_PLATFORM}" in dsh.compatibility.profiles`,
    );
  }
}

/** Keep DSH peerDependencies aligned with engines.dsh, dsh.client.inject, and the web host bundle. */
function checkPeers(manifest, dshRange) {
  const peers = manifest.peerDependencies;
  if (!isPlainObject(peers) || Object.keys(peers).length === 0) {
    throw new CheckError('manifest: missing peerDependencies');
  }
  for (const [name, range] of Object.entries(peers)) {
    if (!PACKAGE_NAME_PATTERN.test(name) || typeof range !== 'string' || range.trim() === '') {
      throw new CheckError(`manifest: invalid peerDependencies entry: ${name}`);
    }
    if (DSH_PACKAGE_PATTERN.test(name) && range !== dshRange.raw) {
      throw new CheckError(`manifest: peer ${name} must match engines.dsh (${dshRange.raw})`);
    }
  }
  const requiredPeers = uniqueStringSet(
    manifest.dsh?.client?.inject,
    'dsh.client.inject',
    (pkg) => PACKAGE_NAME_PATTERN.test(pkg),
  );
  requiredPeers.add(WEB_HOST_PEER);
  for (const pkg of requiredPeers) {
    if (!Object.hasOwn(peers, pkg)) {
      throw new CheckError(`manifest: required peer missing from peerDependencies: ${pkg}`);
    }
  }
}

/** Validate package metadata, distribution allowlist, exports, loader contract, compatibility, and peers. */
export function checkManifest(files, read) {
  const manifest = JSON.parse(read('package.json'));
  if (!isPlainObject(manifest)) throw new CheckError('manifest: package.json must be a JSON object');
  checkManifestShape(manifest);
  const dshRange = checkEngines(manifest);
  const listed = checkDistribution(manifest, files);
  checkLicense(manifest, read);
  checkExports(manifest, files, listed);
  checkLoaderMetadata(manifest, files, listed, read);
  checkCompatibility(manifest, dshRange);
  checkPeers(manifest, dshRange);
  return manifest;
}
