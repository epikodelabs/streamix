#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { entries } from './restructure-dist.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(root, 'dist', 'streamix');
const releaseDir = path.join(root, 'dist', 'release');
const packPath = path.join(releaseDir, 'pack.json');
const packageName = '@epikodelabs/streamix';

const errors = [];

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

function fail(message) {
  errors.push(message);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectExportTargets(value, targets) {
  if (typeof value === 'string') {
    targets.push(value);
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      collectExportTargets(item, targets);
    }
    return;
  }

  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) {
      collectExportTargets(item, targets);
    }
  }
}

let packOutput;
try {
  packOutput = await readJson(packPath);
} catch (error) {
  console.error(
    `error: cannot read ${path.relative(root, packPath)} (${error.message}). Run "npm pack ./dist/streamix --pack-destination dist/release --json > dist/release/pack.json" first.`,
  );
  process.exit(1);
}

const entry = Array.isArray(packOutput) ? packOutput[0] : Object.values(packOutput)[0];

if (!entry || typeof entry !== 'object') {
  console.error(`error: ${path.relative(root, packPath)} does not contain a npm pack result.`);
  process.exit(1);
}

const distManifest = await readJson(path.join(distDir, 'package.json'));
const expectedVersion = process.env.RELEASE_VERSION || distManifest.version;

if (distManifest.name !== packageName) {
  fail(`dist/streamix/package.json is named "${distManifest.name}", expected "${packageName}".`);
}

if (distManifest.private === true) {
  fail('dist/streamix/package.json is private; a private package cannot be published to npm.');
}

if (entry.name !== distManifest.name) {
  fail(`npm pack produced "${entry.name}", expected "${distManifest.name}".`);
}

if (distManifest.version !== expectedVersion) {
  fail(
    `dist/streamix/package.json has version "${distManifest.version}", expected "${expectedVersion}". Rebuild after updating the version.`,
  );
}

if (entry.version !== expectedVersion) {
  fail(`npm pack produced version "${entry.version}", expected "${expectedVersion}".`);
}

const expectedFilename = `${distManifest.name.replace(/^@/, '').replace(/\//g, '-')}-${expectedVersion}.tgz`;

if (entry.filename !== expectedFilename) {
  fail(`npm pack produced "${entry.filename}", expected "${expectedFilename}".`);
}

const tarballPath = path.join(releaseDir, entry.filename);
let tarball;
let tarballStat;

try {
  tarballStat = await stat(tarballPath);
  tarball = await readFile(tarballPath);
} catch (error) {
  console.error(
    `error: cannot read the packed tarball ${path.relative(root, tarballPath)} (${error.message}).`,
  );
  process.exit(1);
}

const files = new Set(
  (Array.isArray(entry.files) ? entry.files : [])
    .map((file) => file?.path)
    .filter((file) => typeof file === 'string'),
);

if (files.size === 0) {
  fail('npm pack reported no files; refusing to release an empty package.');
}

const requiredFiles = [
  'package.json',
  'CHANGELOG.md',
  'LICENSE',
  'README.md',
  ...entries.flatMap((entry) =>
    entry.dir
      ? [
          `${entry.dir}/package.json`,
          `${entry.dir}/index.js`,
          `${entry.dir}/index.d.ts`,
        ]
      : ['index.js', 'index.d.ts'],
  ),
  'angular/builder/application.mjs',
  'angular/builder/builders.json',
  'react/builder/application.mjs',
  'react/builder/builders.json',
  'vue/builder/application.mjs',
  'vue/builder/builders.json',
  'vue/builder/vite.mjs',
  'angular/editor/tsserver.cjs',
  'react/editor/tsserver.cjs',
  'vue/editor/tsserver.cjs',
];

for (const file of requiredFiles) {
  if (!files.has(file)) {
    fail(`missing required file in the tarball: ${file}`);
  }
}

const infrastructureEntryKeys = new Set([
  'compiler',
  'angular/compiler',
  'angular/builder',
  'angular/editor',
  'react/compiler',
  'react/builder',
  'react/editor',
  'react/vite',
  'vue/compiler',
  'vue/builder',
  'vue/editor',
  'vue/vite',
]);

for (const entry of entries) {
  const sourceMap = entry.dir ? `${entry.dir}/index.js.map` : 'index.js.map';

  if (infrastructureEntryKeys.has(entry.key)) {
    if (files.has(sourceMap)) {
      fail(`infrastructure source map should not ship: ${sourceMap}`);
    }
  } else if (!files.has(sourceMap)) {
    fail(`missing runtime source map: ${sourceMap}`);
  }
}

const requiredExports = [
  '.',
  './package.json',
  ...entries
    .filter((entry) => entry.key !== 'core')
    .map((entry) => `./${entry.key}`),
  ...entries
    .filter((entry) => entry.builder)
    .map((entry) => `./${entry.key}/package.json`),
  ...entries
    .filter((entry) => entry.editor)
    .map((entry) => `./${entry.key}/tsserver`),
];

for (const key of requiredExports) {
  if (!distManifest.exports || !(key in distManifest.exports)) {
    fail(`missing package export: ${key}`);
  }
}

const exportTargets = [];
collectExportTargets(distManifest.exports ?? {}, exportTargets);

for (const target of new Set(exportTargets)) {
  if (!target.startsWith('./')) {
    fail(`the exports map target must start with "./": ${target}`);
    continue;
  }

  const normalized = path.posix.normalize(target.slice(2));

  if (normalized.startsWith('../') || path.posix.isAbsolute(normalized)) {
    fail(`export target escapes the package: ${target}`);
    continue;
  }

  if (!files.has(normalized)) {
    fail(`export target is not present in the tarball: ${target}`);
  }
}

const legacyTargets = ['main', 'module', 'typings', 'types']
  .map((field) => distManifest[field])
  .filter((target) => typeof target === 'string');

for (const target of new Set(legacyTargets)) {
  const normalized = path.posix.normalize(
    target.startsWith('./') ? target.slice(2) : target,
  );

  if (normalized.startsWith('../') || path.posix.isAbsolute(normalized)) {
    fail(`legacy entry point escapes the package: ${target}`);
    continue;
  }

  if (!files.has(normalized)) {
    fail(`legacy entry point is not present in the tarball: ${target}`);
  }
}

for (const builderDir of ['angular/builder', 'react/builder', 'vue/builder']) {
  let builders;
  let builderPackage;

  try {
    [builders, builderPackage] = await Promise.all([
      readJson(path.join(distDir, builderDir, 'builders.json')),
      readJson(path.join(distDir, builderDir, 'package.json')),
    ]);
  } catch (error) {
    fail(`cannot read ${builderDir} manifests: ${error.message}`);
    continue;
  }

  if (typeof builderPackage.builders !== 'string') {
    fail(`${builderDir}/package.json must point at builders.json.`);
  } else {
    const resolved = path.posix.normalize(
      path.posix.join(builderDir, builderPackage.builders),
    );
    if (!files.has(resolved)) {
      fail(`${builderDir}/package.json references ${builderPackage.builders}, which is not in the tarball.`);
    }
  }

  for (const [name, builder] of Object.entries(builders.builders ?? {})) {
    for (const field of ['implementation', 'schema']) {
      const reference = builder?.[field];

      if (typeof reference !== 'string') {
        fail(`${builderDir}#${name} has no ${field} path.`);
        continue;
      }

      const resolved = path.posix.normalize(
        path.posix.join(builderDir, reference),
      );

      if (!files.has(resolved)) {
        fail(
          `${builderDir}#${name} ${field} references ${reference}, which is not in the tarball.`,
        );
      }
    }
  }
}

const forbiddenFiles = [
  [/^src\//, 'source directory'],
  [/^projects\//, 'workspace source'],
  [/^node_modules\//, 'node_modules'],
  [/^fesm2022\//, 'legacy flat bundle layout'],
  [/^types\//, 'legacy flat type layout'],
  [/^\.git(?:\/|$)/, 'git metadata'],
  [/^\.gitignore$/, 'git metadata'],
  [/^\.npmignore$/, '.npmignore'],
  [/^\.npmrc$/, 'npm config'],
  [/(?:^|\/)\.env(?:\.|$)/, 'environment file'],
  [/\.(?:pem|key|p12|pfx)$/, 'private key material'],
  [/\.tgz$/, 'nested tarball'],
  [/^package-lock\.json$/, 'lockfile'],
  [/(?:^|\/)\.DS_Store$/, 'OS metadata'],
  [/^tsconfig(?:\.[^/]+)?\.json$/, 'TypeScript config'],
];

for (const file of files) {
  for (const [pattern, label] of forbiddenFiles) {
    if (pattern.test(file)) {
      fail(`forbidden ${label} in the package: ${file}`);
    }
  }
}

let changelog = '';
try {
  changelog = await readFile(path.join(distDir, 'CHANGELOG.md'), 'utf8');
} catch (error) {
  fail(`cannot read dist/streamix/CHANGELOG.md: ${error.message}`);
}

if (
  changelog &&
  !new RegExp(`^##\\s+${escapeRegExp(expectedVersion)}(?:\\s|$)`, 'm').test(
    changelog,
  )
) {
  fail(
    `CHANGELOG.md has no "## ${expectedVersion}" heading. Move the Unreleased notes under a released version heading before tagging.`,
  );
}

const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`;
const sha256 = createHash('sha256').update(tarball).digest('hex');

if (!entry.integrity?.startsWith('sha512-')) {
  fail('npm pack did not report a sha512 integrity value.');
} else if (entry.integrity !== integrity) {
  fail(
    `npm pack integrity (${entry.integrity}) does not match the tarball on disk (${integrity}).`,
  );
}

if (errors.length > 0) {
  for (const message of errors) {
    console.error(`error: ${message}`);
  }
  process.exit(1);
}

await writeFile(
  path.join(releaseDir, 'SHA256SUMS'),
  `${sha256}  ${entry.filename}\n`,
);

const relativeTarball = path
  .relative(root, tarballPath)
  .split(path.sep)
  .join('/');

if (process.env.GITHUB_OUTPUT) {
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    [
      `tarball=${relativeTarball}`,
      `tarball_name=${entry.filename}`,
      `integrity=${integrity}`,
      `sha256=${sha256}`,
      `size=${tarballStat.size}`,
      `file_count=${files.size}`,
      '',
    ].join('\n'),
  );
}

console.log(
  `Verified ${distManifest.name}@${expectedVersion}: ${entry.filename} (${files.size} files, ${(tarballStat.size / 1024).toFixed(0)} KB).`,
);
console.log(`  integrity: ${integrity}`);
console.log(`  sha256:    ${sha256}`);
