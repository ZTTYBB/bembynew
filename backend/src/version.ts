import { readFileSync } from 'node:fs';
import path from 'node:path';

export type ReleaseChannel = 'stable' | 'beta' | 'dev';

/**
 * The build this process is running.
 *
 * The release workflow stamps BEMBY_VERSION / BEMBY_CHANNEL into the image (see
 * the Dockerfile's ARGs), which is what lets the panel compare itself against
 * published releases and offer an upgrade.
 *
 * A source checkout or a locally built image has no stamp. That is deliberate:
 * the published tags do not describe such a build, so it must never be told an
 * update is available or be offered one.
 */
const stamped = (process.env.BEMBY_VERSION ?? '').trim();
const stampedChannel = (process.env.BEMBY_CHANNEL ?? '').trim();

/** True only for an image the release workflow produced. */
export const IS_PUBLISHED_BUILD = stamped !== '';

function packageVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'),
    ) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** Bare version, without a leading `v`. */
export const RUNNING_VERSION = IS_PUBLISHED_BUILD
  ? stamped.replace(/^v/, '')
  : packageVersion();

/**
 * The channel this build came from. The release workflow stamps `latest`, `beta`
 * or `dev`; `latest` and an unstamped build both read as the stable channel.
 */
export const RUNNING_CHANNEL: ReleaseChannel =
  stampedChannel === 'beta' || stampedChannel === 'dev' ? stampedChannel : 'stable';

/**
 * The image the upgrade path should pull. Only used for the command shown when
 * one-click upgrade is not configured; Watchtower resolves the image from the
 * running container itself.
 */
export const UPGRADE_IMAGE =
  (process.env.BEMBY_UPGRADE_IMAGE ?? '').trim() || 'ghcr.io/zttybb/bembynew';

/** Owner/repo the update check reads releases from. */
export const UPDATE_REPO =
  (process.env.BEMBY_UPDATE_REPO ?? '').trim() || 'ZTTYBB/bembynew';

/** A parsed SemVer core plus an optional prerelease. Build metadata is intentionally omitted. */
type ParsedVersion = {
  core: [bigint, bigint, bigint];
  prerelease: string[] | null;
  dev: boolean;
};

const MAX_VERSION_LENGTH = 256;
const CORE_PATTERN = '(0|[1-9]\\d*)(?:\\.(0|[1-9]\\d*))?(?:\\.(0|[1-9]\\d*))?';
const SEMVER_PATTERN = new RegExp(
  `^v?${CORE_PATTERN}(?:-([0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*))?(?:\\+([0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*))?$`,
);
const DEV_PATTERN = new RegExp(`^dev-(v?${CORE_PATTERN})-(0|[1-9]\\d*)$`);

function parseCore(major: string, minor?: string, patch?: string): [bigint, bigint, bigint] {
  return [BigInt(major), BigInt(minor ?? '0'), BigInt(patch ?? '0')];
}

function validPrereleaseIdentifiers(value: string): string[] | null {
  const identifiers = value.split('.');
  if (identifiers.some((id) => /^\d+$/.test(id) && id.length > 1 && id.startsWith('0'))) {
    return null;
  }
  return identifiers;
}

function parseVersion(value: string): ParsedVersion | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_VERSION_LENGTH) return null;

  const dev = DEV_PATTERN.exec(value);
  if (dev) {
    const [, , major, minor, patch, counter] = dev;
    return {
      core: parseCore(major, minor, patch),
      prerelease: ['dev', counter],
      dev: true,
    };
  }

  const match = SEMVER_PATTERN.exec(value);
  if (!match) return null;
  const [, major, minor, patch, prereleaseText] = match;
  const prerelease = prereleaseText === undefined
    ? null
    : validPrereleaseIdentifiers(prereleaseText);
  if (prereleaseText !== undefined && prerelease === null) return null;
  return { core: parseCore(major, minor, patch), prerelease, dev: false };
}

/** True only for a SemVer tag (allowing the project's `dev-vX.Y.Z-N` form). */
export function isValidVersion(value: string): boolean {
  return parseVersion(value) !== null;
}

function comparePrerelease(left: string[] | null, right: string[] | null): number {
  if (left === null) return right === null ? 0 : 1;
  if (right === null) return -1;

  const count = Math.min(left.length, right.length);
  for (let i = 0; i < count; i++) {
    const a = left[i];
    const b = right[i];
    if (a === b) continue;

    const aNumeric = /^\d+$/.test(a);
    const bNumeric = /^\d+$/.test(b);
    if (aNumeric && bNumeric) {
      const an = BigInt(a);
      const bn = BigInt(b);
      return an < bn ? -1 : 1;
    }
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return a < b ? -1 : 1;
  }
  if (left.length === right.length) return 0;
  return left.length < right.length ? -1 : 1;
}

/**
 * Compares SemVer, including numeric prerelease identifiers; build metadata is ignored.
 * Missing minor/patch components are treated as zero for legacy `1` / `1.2` tags.
 * Invalid values are unordered and compare equal so callers never offer them as updates.
 */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return 0;

  for (let i = 0; i < 3; i++) {
    if (left.core[i] !== right.core[i]) return left.core[i] < right.core[i] ? -1 : 1;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

