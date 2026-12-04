#!/usr/bin/env node

import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TAURI_APP = join(ROOT, 'packages', 'tauri');
const WORKSPACE_FILE = join(ROOT, 'pnpm-workspace.yaml');
const CARGO_TOML = join(TAURI_APP, 'src-tauri', 'Cargo.toml');
const TAURI_CONF = join(TAURI_APP, 'src-tauri', 'tauri.conf.json');

interface CrateVersion {
  num: string;
  yanked: boolean;
}

interface Registry {
  npmVersions(packageName: string): string[];
  crateVersions(crateName: string): CrateVersion[];
}

type TauriVersions = Record<
  | 'npm:@tauri-apps/api'
  | 'npm:@tauri-apps/cli'
  | 'npm:@tauri-apps/plugin-log'
  | 'cargo:tauri'
  | 'cargo:tauri-build'
  | 'cargo:tauri-plugin-fs'
  | 'cargo:tauri-plugin-log',
  string
>;

function isStableVersion(version: string): boolean {
  return /^\d+\.\d+\.\d+$/.test(version);
}

function stableNpmVersions(versions: string[]): string[] {
  return versions.filter(isStableVersion);
}

function stableCrateVersions(versions: CrateVersion[]): string[] {
  return versions.filter((version) => !version.yanked && isStableVersion(version.num)).map((version) => version.num);
}

function fetchNpmVersions(packageName: string): string[] {
  try {
    const output = execSync(`npm view ${packageName} versions --json`, { encoding: 'utf8' });
    return JSON.parse(output);
  } catch {
    throw new Error(`Failed to fetch versions for npm package ${packageName}`);
  }
}

function parseCratesIoResponse(output: string, request: string) {
  try {
    return JSON.parse(output);
  } catch {
    throw new Error(`${request}: crates.io returned non-JSON: ${output.slice(0, 200)}`);
  }
}

// crates.io rejects generic User-Agents such as curl's default with a 403 (https://crates.io/data-access).
const USER_AGENT =
  'wdio-desktop-mobile-example update-tauri-version (https://github.com/goosewobbler/wdio-desktop-mobile-example)';

function fetchCrateVersions(packageName: string): CrateVersion[] {
  let output: string;
  try {
    output = execSync(`curl -s -A ${JSON.stringify(USER_AGENT)} https://crates.io/api/v1/crates/${packageName}`, {
      encoding: 'utf8',
    });
  } catch (error) {
    throw new Error(`Failed to fetch versions for cargo package ${packageName}: ${(error as Error).message}`);
  }
  const request = `Failed to fetch versions for cargo package ${packageName}`;
  const info = parseCratesIoResponse(output, request);
  if (!Array.isArray(info.versions)) {
    const detail = info?.errors?.[0]?.detail ?? 'crates.io response had no "versions" array';
    throw new Error(`${request}: ${detail}`);
  }
  return info.versions;
}

const liveRegistry: Registry = {
  npmVersions: fetchNpmVersions,
  crateVersions: fetchCrateVersions,
};

function compareVersions(v1: string, v2: string): number {
  const parse = (version: string) => {
    const parts = version.replace(/^v/, '').split('.').map(Number);
    return { major: parts[0] || 0, minor: parts[1] || 0, patch: parts[2] || 0 };
  };
  const a = parse(v1);
  const b = parse(v2);

  if (a.major !== b.major) {
    return b.major - a.major;
  }
  if (a.minor !== b.minor) {
    return b.minor - a.minor;
  }
  return b.patch - a.patch;
}

function findAlignedVersion(npmVersions: string[], cargoVersions: string[]): string {
  const cargoSet = new Set(cargoVersions);
  for (const version of [...npmVersions].sort(compareVersions)) {
    if (cargoSet.has(version)) {
      return version;
    }
  }
  throw new Error('No common version found between npm and cargo');
}

function versionsFor(core: string, build: string, fs: string, log: string, cli: string): TauriVersions {
  return {
    'npm:@tauri-apps/api': core,
    'npm:@tauri-apps/cli': cli,
    'npm:@tauri-apps/plugin-log': log,
    'cargo:tauri': core,
    'cargo:tauri-build': build,
    'cargo:tauri-plugin-fs': fs,
    'cargo:tauri-plugin-log': log,
  };
}

/** Pick the newest stable versions published on both npm and crates.io, or use an explicit version throughout. */
function resolveTauriVersions(registry: Registry, specifiedVersion?: string): TauriVersions {
  if (specifiedVersion) {
    return versionsFor(specifiedVersion, specifiedVersion, specifiedVersion, specifiedVersion, specifiedVersion);
  }

  const npm = (name: string) => stableNpmVersions(registry.npmVersions(name));
  const crates = (name: string) => stableCrateVersions(registry.crateVersions(name));
  const apiVersions = npm('@tauri-apps/api');

  const core = findAlignedVersion(apiVersions, crates('tauri'));
  const build = findAlignedVersion(apiVersions, crates('tauri-build'));
  const fs = findAlignedVersion(npm('@tauri-apps/plugin-fs'), crates('tauri-plugin-fs'));
  const log = findAlignedVersion(npm('@tauri-apps/plugin-log'), crates('tauri-plugin-log'));
  const cli = npm('@tauri-apps/cli').sort(compareVersions)[0];

  return versionsFor(core, build, fs, log, cli);
}

function updateDefaultCatalog(path: string, versions: TauriVersions) {
  console.log(`📝 Updating ${relative(ROOT, path)}...`);
  const npmVersions: Record<string, string> = {
    '@tauri-apps/api': versions['npm:@tauri-apps/api'],
    '@tauri-apps/cli': versions['npm:@tauri-apps/cli'],
    '@tauri-apps/plugin-log': versions['npm:@tauri-apps/plugin-log'],
  };
  const remaining = new Set(Object.keys(npmVersions));
  const lines = readFileSync(path, 'utf8').split('\n');
  let inDefaultCatalog = false;

  const updated = lines.map((line) => {
    if (line === '  default:') {
      inDefaultCatalog = true;
      return line;
    }
    if (inDefaultCatalog && /^ {2}\S/.test(line)) {
      inDefaultCatalog = false;
    }
    if (!inDefaultCatalog) {
      return line;
    }

    const match = line.match(/^ {4}"([^"]+)": /);
    const packageName = match?.[1];
    if (!packageName || !(packageName in npmVersions)) {
      return line;
    }
    remaining.delete(packageName);
    console.log(`  ✓ Updated ${packageName} to ${npmVersions[packageName]}`);
    return `    "${packageName}": ${npmVersions[packageName]}`;
  });

  if (remaining.size > 0) {
    throw new Error(`Default catalog is missing: ${[...remaining].join(', ')}`);
  }

  writeFileSync(path, `${updated.join('\n')}`);
  console.log('✅ Default Tauri catalog entries updated\n');
}

function replaceCargoVersion(content: string, pattern: RegExp, version: string, crate: string): string {
  if (!pattern.test(content)) {
    throw new Error(`Could not find ${crate} in ${relative(ROOT, CARGO_TOML)}`);
  }
  console.log(`  ✓ Updated ${crate} to ${version}`);
  return content.replace(pattern, `$1${version}$2`);
}

function updateCargoToml(path: string, versions: TauriVersions) {
  console.log(`📝 Updating ${relative(ROOT, path)}...`);
  let content = readFileSync(path, 'utf8');

  content = replaceCargoVersion(
    content,
    /(tauri\s*=\s*\{[^}]*version\s*=\s*")[^"]+(")/,
    versions['cargo:tauri'],
    'tauri',
  );
  content = replaceCargoVersion(
    content,
    /(tauri-build\s*=\s*\{[^}]*version\s*=\s*")[^"]+(")/,
    versions['cargo:tauri-build'],
    'tauri-build',
  );
  content = replaceCargoVersion(
    content,
    /(tauri-plugin-fs\s*=\s*")[^"]+(")/,
    versions['cargo:tauri-plugin-fs'],
    'tauri-plugin-fs',
  );

  if (content.includes('tauri-plugin-log')) {
    content = replaceCargoVersion(
      content,
      /(tauri-plugin-log\s*=\s*")[^"]+(")/,
      versions['cargo:tauri-plugin-log'],
      'tauri-plugin-log',
    );
  }

  writeFileSync(path, content);
  console.log('  ℹ Kept the deep-link npm and Cargo versions pinned for the rust-ini workaround');
  console.log('✅ Cargo.toml updated\n');
}

function getMajor(version: string): number {
  return Number.parseInt(version.replace(/^[^\d]*/, ''), 10);
}

function parseTauriMajor(cargoToml: string): number | undefined {
  const match = cargoToml.match(/^tauri\s*=\s*\{[^}]*version\s*=\s*"([^"]+)"/m);
  return match ? getMajor(match[1]) : undefined;
}

function rewriteTauriConfSchema(content: string, major: number): string | undefined {
  const pattern = /("\$schema"\s*:\s*"https:\/\/schema\.tauri\.app\/config\/)\d+(")/;
  return pattern.test(content) ? content.replace(pattern, `$1${major}$2`) : undefined;
}

function updateTauriConfSchema(path: string, major: number) {
  const updated = rewriteTauriConfSchema(readFileSync(path, 'utf8'), major);
  if (updated === undefined) {
    console.log(`⚠️  No Tauri $schema URL found; set it to https://schema.tauri.app/config/${major} manually`);
    return;
  }
  writeFileSync(path, updated);
  console.log(`✅ Updated ${relative(ROOT, path)} to use the config/${major} schema\n`);
}

function runCommand(command: string, cwd: string) {
  console.log(`📝 Running: ${command}`);
  try {
    execSync(command, { cwd, stdio: 'inherit' });
  } catch (error) {
    console.error(`❌ Command failed: ${command}`);
    throw error;
  }
}

function main() {
  const specifiedVersion = process.argv[2];

  console.log('🔧 Tauri Version Sync Script\n');
  if (specifiedVersion) {
    console.log(`Using specified version: ${specifiedVersion}\n`);
  } else {
    console.log('📦 Fetching stable versions from npm and crates.io...\n');
  }

  const versions = resolveTauriVersions(liveRegistry, specifiedVersion);
  console.log('📋 Aligned versions (highest common version):');
  console.log(`  Core (tauri):          ${versions['cargo:tauri']}`);
  console.log(`  Build (tauri-build):   ${versions['cargo:tauri-build']}`);
  console.log(`  Plugin (fs):           ${versions['cargo:tauri-plugin-fs']}`);
  console.log(`  Plugin (log):          ${versions['cargo:tauri-plugin-log']}`);
  console.log(`  CLI (@tauri-apps/cli): ${versions['npm:@tauri-apps/cli']}\n`);

  const currentMajor = parseTauriMajor(readFileSync(CARGO_TOML, 'utf8'));
  const newMajor = getMajor(versions['cargo:tauri']);

  updateDefaultCatalog(WORKSPACE_FILE, versions);
  updateCargoToml(CARGO_TOML, versions);
  if (currentMajor !== undefined && currentMajor !== newMajor) {
    updateTauriConfSchema(TAURI_CONF, newMajor);
  }

  console.log(`📝 Updating ${relative(ROOT, join(TAURI_APP, 'Cargo.lock'))}...`);
  runCommand('cargo update', TAURI_APP);
  console.log('✅ Cargo.lock updated\n');

  console.log('📦 Installing dependencies...');
  runCommand('pnpm install --no-frozen-lockfile', ROOT);

  console.log('\n🎉 Tauri versions synced successfully!');
  if (currentMajor !== undefined && currentMajor !== newMajor) {
    console.log(
      `\n⚠️  Tauri major version changed from ${currentMajor} to ${newMajor}. The $schema URL was updated, but`,
    );
    console.log('   other config keys, capabilities, and Rust APIs may need migrating by hand. Follow the Tauri');
    console.log(`   v${newMajor} migration guide for packages/tauri/src-tauri/tauri.conf.json.`);
  }
}

main();
