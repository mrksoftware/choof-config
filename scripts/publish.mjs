import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const files = ['config.json', 'rfi-place-ids.json'];
const repositoryFiles = [...files, 'README.md', 'package.json', 'scripts/build-rfi-place-ids.mjs', 'scripts/publish.mjs'];

// Keep in step with the app (mrksoftware/choof, src/lib/remoteConfig.ts):
// CONFIG_SCHEMA_VERSION is the newest shape the app knows (5 since #282, the `features` block).
// The app merges every field defensively, so older schemas still load; 3 is what is published today.
export const SCHEMA_VERSIONS = { min: 3, max: 5 };
const FEATURES_MIN_SCHEMA = 5;
const FEATURE_KEYS = ['watchApp', 'widgets', 'map3d', 'trainNotify', 'wearOs'];
const API_HOSTS = ['api-choof.mrksoftware.it'];
const TTL_KEYS = ['solutions', 'journey', 'board', 'stationsSearch', 'nextTrains'];
const DIRECT_API_KEYS = ['train', 'board', 'stations', 'nextTrains', 'solutions'];
const CACHE_ARTIFACTS = ['rfiPlaceIds', 'stationsCatalog', 'liveQueryCache'];
// Read by nothing in the app since #284: harmless in the file, pointless to keep editing.
const DEAD_FIELDS = ['boardRefetchSec', 'ttlSec.mapStations'];
const VERSION_KEYS = ['minSupported', 'recommended', 'storeUrlIos', 'storeUrlAndroid'];
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const IOS_STORE_PREFIX = 'https://apps.apple.com/';
const ANDROID_STORE_PREFIX = 'https://play.google.com/store/apps/details?id=';

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isCounter = (value) => Number.isInteger(value) && value >= 1;
const compareVersions = (a, b) => {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] - right[i];
  return 0;
};

/**
 * Checks a parsed config.json before it is committed. Stricter than the app on purpose: the
 * app silently ignores a wrong value (and keeps its default), which is right at run time and
 * exactly why a typo must be stopped here, before it ships. Missing fields are fine (the app
 * has a default for each); present ones must be valid. Returns `{ errors, warnings }`.
 */
export function validateConfig(config) {
  const errors = [];
  const warnings = [];
  const fail = (path, message) => errors.push(`${path}: ${message}`);

  if (!isRecord(config)) return { errors: ['config.json must be a JSON object'], warnings };

  const { min, max } = SCHEMA_VERSIONS;
  if (!Number.isInteger(config.schemaVersion) || config.schemaVersion < min || config.schemaVersion > max) {
    fail('schemaVersion', `must be an integer from ${min} to ${max} (the app understands up to ${max}), got ${JSON.stringify(config.schemaVersion)}`);
  }

  if ('cacheEnabled' in config && typeof config.cacheEnabled !== 'boolean') fail('cacheEnabled', 'must be true or false');

  if ('apiBaseUrl' in config) {
    try {
      const url = new URL(config.apiBaseUrl);
      if (url.protocol !== 'https:' || !API_HOSTS.includes(url.hostname)) throw new Error('host');
    } catch {
      fail('apiBaseUrl', `must be an https URL on ${API_HOSTS.join(' or ')} (the app ignores any other host)`);
    }
  }

  if ('ttlSec' in config) {
    if (!isRecord(config.ttlSec)) fail('ttlSec', 'must be an object');
    else for (const key of TTL_KEYS) if (key in config.ttlSec && !isNumber(config.ttlSec[key])) fail(`ttlSec.${key}`, 'must be a number of seconds >= 0');
  }

  if ('carouselAutoAdvanceMs' in config && !isNumber(config.carouselAutoAdvanceMs)) fail('carouselAutoAdvanceMs', 'must be a number of milliseconds >= 0');

  if ('directApi' in config) {
    if (!isRecord(config.directApi)) fail('directApi', 'must be an object');
    else for (const key of DIRECT_API_KEYS) if (key in config.directApi && typeof config.directApi[key] !== 'boolean') fail(`directApi.${key}`, 'must be true or false (a string "true" would be ignored)');
  }

  if ('cacheVersions' in config) {
    if (!isRecord(config.cacheVersions)) fail('cacheVersions', 'must be an object');
    else for (const key of CACHE_ARTIFACTS) if (key in config.cacheVersions && !isCounter(config.cacheVersions[key])) fail(`cacheVersions.${key}`, 'must be an integer >= 1');
  }

  if ('maxManualSubscriptions' in config && !isCounter(config.maxManualSubscriptions)) fail('maxManualSubscriptions', 'must be an integer >= 1');

  validateVersion(config.version, 'version' in config, fail, warnings);
  validateFeatures(config, fail, warnings);

  for (const field of DEAD_FIELDS) {
    const [head, tail] = field.split('.');
    const present = tail ? isRecord(config[head]) && tail in config[head] : head in config;
    if (present) warnings.push(`${field}: no longer read by the app (#284), it can be deleted`);
  }

  return { errors, warnings };
}

function validateVersion(version, present, fail, warnings) {
  if (!present) return;
  if (!isRecord(version)) return fail('version', 'must be an object');

  for (const key of Object.keys(version)) {
    if (!VERSION_KEYS.includes(key)) fail(`version.${key}`, `unknown field (the app ignores it, so it would do nothing), expected ${VERSION_KEYS.join(', ')}`);
  }
  for (const key of ['minSupported', 'recommended']) {
    if (key in version && version[key] !== null && !(typeof version[key] === 'string' && VERSION_PATTERN.test(version[key]))) {
      fail(`version.${key}`, 'must be null or a plain major.minor.patch such as "1.4.0" (anything else is ignored by the app and the gate stays off)');
    }
  }
  if (typeof version.minSupported === 'string' && typeof version.recommended === 'string'
    && VERSION_PATTERN.test(version.minSupported) && VERSION_PATTERN.test(version.recommended)
    && compareVersions(version.recommended, version.minSupported) < 0) {
    fail('version.recommended', `is below version.minSupported (${version.minSupported}): the blocking screen would always win`);
  }

  for (const [key, prefix] of [['storeUrlIos', IOS_STORE_PREFIX], ['storeUrlAndroid', ANDROID_STORE_PREFIX]]) {
    if (!(key in version)) continue;
    const url = version[key];
    if (typeof url !== 'string') fail(`version.${key}`, 'must be a string');
    // '' is allowed: the update screen then shows no store button on that platform.
    else if (url !== '' && !url.startsWith(prefix)) fail(`version.${key}`, `must be empty or start with ${prefix}`);
    else if (/\bid0{6,}\b/.test(url)) warnings.push(`version.${key}: placeholder store id, the store button would open a page that does not exist (needs the real App Store id before the first iOS release)`);
  }
}

function validateFeatures(config, fail, warnings) {
  if (!('features' in config)) return;
  const { features } = config;
  if (!isRecord(features)) return fail('features', 'must be an object');
  if (Number.isInteger(config.schemaVersion) && config.schemaVersion < FEATURES_MIN_SCHEMA) {
    fail('features', `needs schemaVersion ${FEATURES_MIN_SCHEMA} or higher, got ${config.schemaVersion}`);
  }
  for (const [name, feature] of Object.entries(features)) {
    if (!FEATURE_KEYS.includes(name)) {
      fail(`features.${name}`, `unknown feature (the app drops it silently), expected one of ${FEATURE_KEYS.join(', ')}`);
      continue;
    }
    if (!isRecord(feature)) {
      fail(`features.${name}`, 'must be an object such as { "tier": "free", "enabled": true }');
      continue;
    }
    for (const key of Object.keys(feature)) if (key !== 'tier' && key !== 'enabled') fail(`features.${name}.${key}`, 'unknown field, expected tier and enabled');
    if ('tier' in feature && feature.tier !== 'free' && feature.tier !== 'premium') fail(`features.${name}.tier`, 'must be exactly "free" or "premium" (anything else is treated as free)');
    if ('enabled' in feature && typeof feature.enabled !== 'boolean') fail(`features.${name}.enabled`, 'must be true or false (only an exact false switches the feature off)');
    if (feature.tier === 'premium') warnings.push(`features.${name}.tier: "premium" locks the feature for EVERY user: the app has no payments yet (README of the app, "Feature tiers")`);
    if (feature.enabled === false) warnings.push(`features.${name}.enabled: false is a kill switch, the feature disappears for every user at their next foreground`);
  }
}

async function publish() {
  const message = process.argv.slice(2).join(' ').trim() || `Update Choof config ${new Date().toISOString()}`;

  const problems = [];
  for (const file of files) {
    const value = JSON.parse(await readFile(file, 'utf8'));
    if (file === 'config.json') {
      const { errors, warnings } = validateConfig(value);
      for (const warning of warnings) console.warn(`warning  ${file} ${warning}`);
      problems.push(...errors.map((error) => `${file} ${error}`));
    } else if (!isRecord(value)) {
      problems.push(`${file}: must be a JSON object of station code -> RFI place id`);
    }
  }
  if (problems.length) {
    throw new Error(`Nothing was committed, fix these first:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
  }

  execFileSync('git', ['add', ...repositoryFiles], { stdio: 'inherit' });
  execFileSync('git', ['commit', '-m', message], { stdio: 'inherit' });
  execFileSync('git', ['push', 'origin', 'HEAD:main'], { stdio: 'inherit' });

  for (const file of files) {
    const url = `https://purge.jsdelivr.net/gh/mrksoftware/choof-config@main/${file}`;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`jsDelivr purge failed for ${file}: HTTP ${response.status}`);
    console.log(`Purged ${file}`);
  }
}

// Importing this file (to test validateConfig) must not publish anything, but running it must
// never silently do nothing either: compare real paths (symlinks, Windows drive-letter case),
// and when they cannot be resolved fall back to the file name.
function isRunDirectly() {
  if (!process.argv[1]) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(self);
  } catch {
    return basename(process.argv[1]) === basename(self);
  }
}
if (isRunDirectly()) await publish();
