#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDir, '..');
const distDir = path.join(root, 'dist', 'streamix');
const fesmDir = path.join(distDir, 'fesm2022');
const typesDir = path.join(distDir, 'types');

const ranges = {
  angularArchitect: '>=0.2000.0',
  angularCompiler: '>=20.0.0',
  angularCore: '>=20.0.0',
  angularDevkitCore: '>=20.0.0',
  angularLanguageService: '>=20.0.0',
  jridgewellRemapping: '^2.3.5',
  vueCompilerSfc: '>=3.4.0',
  entities: '^4.5.0',
  react: '>=18.0.0',
  rxjs: '>=7.0.0',
  vite: '>=5.0.0',
  vitePluginVue: '>=5.0.0',
  vue: '>=3.4.0',
  typescript: '>=5.9.3',
};

/**
 * Every build entry gets its own folder with index.js, index.d.ts, and a
 * package.json that lists only the external packages that entry needs.
 *
 * `key` is the public subpath (without "./"); `dir` is the folder under
 * dist/streamix. The flat ng-packagr bundles in fesm2022/ and types/ are moved
 * into these folders after the Angular build.
 */
export const entries = [
  {
    key: 'core',
    dir: '',
    bundle: 'epikodelabs-streamix.mjs',
    types: 'epikodelabs-streamix.d.ts',
  },
  {
    key: 'aggregates',
    dir: 'aggregates',
    bundle: 'epikodelabs-streamix-aggregates.mjs',
    types: 'epikodelabs-streamix-aggregates.d.ts',
  },
  {
    key: 'dom',
    dir: 'dom',
    bundle: 'epikodelabs-streamix-dom.mjs',
    types: 'epikodelabs-streamix-dom.d.ts',
  },
  {
    key: 'networking',
    dir: 'networking',
    bundle: 'epikodelabs-streamix-networking.mjs',
    types: 'epikodelabs-streamix-networking.d.ts',
  },
  {
    key: 'compiler',
    dir: 'compiler',
    bundle: 'epikodelabs-streamix-compiler.mjs',
    types: 'epikodelabs-streamix-compiler.d.ts',
    peerDependencies: {
      '@jridgewell/remapping': ranges.jridgewellRemapping,
      typescript: ranges.typescript,
    },
  },
  {
    key: 'introspection',
    dir: 'introspection',
    bundle: 'epikodelabs-streamix-introspection.mjs',
    types: 'epikodelabs-streamix-introspection.d.ts',
  },
  {
    key: 'introspection/activate',
    dir: 'introspection/activate',
    bundle: 'epikodelabs-streamix-introspection-activate.mjs',
    types: 'epikodelabs-streamix-introspection-activate.d.ts',
  },
  {
    key: 'angular',
    dir: 'angular',
    bundle: 'epikodelabs-streamix-angular.mjs',
    types: 'epikodelabs-streamix-angular.d.ts',
    peerDependencies: {
      '@angular/core': ranges.angularCore,
    },
  },
  {
    key: 'angular/compiler',
    dir: 'angular/compiler',
    bundle: 'epikodelabs-streamix-angular-compiler.mjs',
    types: 'epikodelabs-streamix-angular-compiler.d.ts',
    peerDependencies: {
      '@angular/compiler': ranges.angularCompiler,
      typescript: ranges.typescript,
    },
  },
  {
    key: 'angular/builder',
    dir: 'angular/builder',
    bundle: 'epikodelabs-streamix-angular-builder.mjs',
    types: 'epikodelabs-streamix-angular-builder.d.ts',
    builder: true,
    peerDependencies: {
      '@angular-devkit/architect': ranges.angularArchitect,
      '@angular-devkit/core': ranges.angularDevkitCore,
      rxjs: ranges.rxjs,
      typescript: ranges.typescript,
    },
  },
  {
    key: 'angular/editor',
    dir: 'angular/editor',
    bundle: 'epikodelabs-streamix-angular-editor.mjs',
    types: 'epikodelabs-streamix-angular-editor.d.ts',
    editor: true,
    peerDependencies: {
      '@angular/language-service': ranges.angularLanguageService,
      typescript: ranges.typescript,
    },
  },
  {
    key: 'react',
    dir: 'react',
    bundle: 'epikodelabs-streamix-react.mjs',
    types: 'epikodelabs-streamix-react.d.ts',
    peerDependencies: {
      react: ranges.react,
    },
  },
  {
    key: 'react/compiler',
    dir: 'react/compiler',
    bundle: 'epikodelabs-streamix-react-compiler.mjs',
    types: 'epikodelabs-streamix-react-compiler.d.ts',
    peerDependencies: {
      typescript: ranges.typescript,
    },
  },
  {
    key: 'react/builder',
    dir: 'react/builder',
    bundle: 'epikodelabs-streamix-react-builder.mjs',
    types: 'epikodelabs-streamix-react-builder.d.ts',
    builder: true,
    peerDependencies: {
      '@angular-devkit/architect': ranges.angularArchitect,
      '@angular-devkit/core': ranges.angularDevkitCore,
      rxjs: ranges.rxjs,
      typescript: ranges.typescript,
    },
  },
  {
    key: 'react/editor',
    dir: 'react/editor',
    bundle: 'epikodelabs-streamix-react-editor.mjs',
    types: 'epikodelabs-streamix-react-editor.d.ts',
    editor: true,
    peerDependencies: {
      typescript: ranges.typescript,
    },
  },
  {
    key: 'react/vite',
    dir: 'react/vite',
    bundle: 'epikodelabs-streamix-react-vite.mjs',
    types: 'epikodelabs-streamix-react-vite.d.ts',
    peerDependencies: {
      typescript: ranges.typescript,
      vite: ranges.vite,
    },
  },
  {
    key: 'vue',
    dir: 'vue',
    bundle: 'epikodelabs-streamix-vue.mjs',
    types: 'epikodelabs-streamix-vue.d.ts',
    peerDependencies: {
      vue: ranges.vue,
    },
  },
  {
    key: 'vue/compiler',
    dir: 'vue/compiler',
    bundle: 'epikodelabs-streamix-vue-compiler.mjs',
    types: 'epikodelabs-streamix-vue-compiler.d.ts',
    peerDependencies: {
      '@vue/compiler-sfc': ranges.vueCompilerSfc,
      entities: ranges.entities,
      typescript: ranges.typescript,
    },
  },
  {
    key: 'vue/builder',
    dir: 'vue/builder',
    bundle: 'epikodelabs-streamix-vue-builder.mjs',
    types: 'epikodelabs-streamix-vue-builder.d.ts',
    builder: true,
    peerDependencies: {
      '@angular-devkit/architect': ranges.angularArchitect,
      '@angular-devkit/core': ranges.angularDevkitCore,
      '@vitejs/plugin-vue': ranges.vitePluginVue,
      '@vue/compiler-sfc': ranges.vueCompilerSfc,
      rxjs: ranges.rxjs,
      typescript: ranges.typescript,
      vite: ranges.vite,
    },
  },
  {
    key: 'vue/editor',
    dir: 'vue/editor',
    bundle: 'epikodelabs-streamix-vue-editor.mjs',
    types: 'epikodelabs-streamix-vue-editor.d.ts',
    editor: true,
    peerDependencies: {
      typescript: ranges.typescript,
    },
  },
  {
    key: 'vue/vite',
    dir: 'vue/vite',
    bundle: 'epikodelabs-streamix-vue-vite.mjs',
    types: 'epikodelabs-streamix-vue-vite.d.ts',
    peerDependencies: {
      '@vue/compiler-sfc': ranges.vueCompilerSfc,
      vite: ranges.vite,
    },
  },
];

const coreEntry = entries.find((entry) => entry.key === 'core');

if (!coreEntry) {
  throw new Error('The core entry is missing from the package layout.');
}

function entryPath(entry, file) {
  return entry.dir ? `./${entry.dir}/${file}` : `./${file}`;
}

function entryExport(entry) {
  return {
    types: entryPath(entry, 'index.d.ts'),
    default: entryPath(entry, 'index.js'),
  };
}

function entryExports(entry) {
  const exportsMap = {
    '.': { types: './index.d.ts', default: './index.js' },
    './package.json': './package.json',
  };

  if (entry.editor) {
    exportsMap['./tsserver'] = './tsserver.cjs';
  }

  return exportsMap;
}

function entryManifest(entry, version) {
  const manifest = {
    private: true,
    version,
    type: 'module',
    main: './index.js',
    module: './index.js',
    types: './index.d.ts',
    typings: './index.d.ts',
    exports: entryExports(entry),
  };

  if (entry.builder) {
    manifest.builders = './builders.json';
  }

  if (entry.dependencies && Object.keys(entry.dependencies).length > 0) {
    manifest.dependencies = entry.dependencies;
  }

  if (entry.peerDependencies && Object.keys(entry.peerDependencies).length > 0) {
    manifest.peerDependencies = entry.peerDependencies;
  }

  return manifest;
}

function rewriteSourceMappingUrl(content, hasMap) {
  const cleaned = content.replace(/\n?\/\/# sourceMappingURL=.*$/g, '');
  return hasMap ? `${cleaned}\n//# sourceMappingURL=index.js.map` : cleaned;
}

function relocateSources(map, fromDir, toDir) {
  map.file = 'index.js';

  if (Array.isArray(map.sources)) {
    map.sources = map.sources.map((source) => {
      if (
        typeof source !== 'string' ||
        source.startsWith('data:') ||
        path.isAbsolute(source)
      ) {
        return source;
      }

      const absolute = path.resolve(fromDir, source);
      return path.relative(toDir, absolute).split(path.sep).join('/');
    });
  }

  return map;
}

async function moveFile(source, target) {
  await writeFile(target, await readFile(source));
  await rm(source, { force: true });
}

async function moveEntry(entry) {
  const targetDir = entry.dir ? path.join(distDir, entry.dir) : distDir;
  const bundleSource = path.join(fesmDir, entry.bundle);
  const mapSource = `${bundleSource}.map`;
  const bundleTarget = path.join(targetDir, 'index.js');
  const mapTarget = path.join(targetDir, 'index.js.map');

  await mkdir(targetDir, { recursive: true });

  if (existsSync(bundleSource)) {
    const hasMap = existsSync(mapSource);
    const source = await readFile(bundleSource, 'utf8');
    await writeFile(bundleTarget, rewriteSourceMappingUrl(source, hasMap));
    await rm(bundleSource, { force: true });

    if (hasMap) {
      const map = JSON.parse(await readFile(mapSource, 'utf8'));
      await writeFile(
        mapTarget,
        `${JSON.stringify(relocateSources(map, fesmDir, targetDir))}\n`,
      );
      await rm(mapSource, { force: true });
    }
  } else if (!existsSync(bundleTarget)) {
    throw new Error(
      `Missing build output for ${entry.key}: ${path.relative(root, bundleSource)} or ${path.relative(root, bundleTarget)}.`,
    );
  }

  const typesSource = path.join(typesDir, entry.types);
  const typesMapSource = `${typesSource}.map`;
  const typesTarget = path.join(targetDir, 'index.d.ts');
  const typesMapTarget = path.join(targetDir, 'index.d.ts.map');

  if (existsSync(typesSource)) {
    const hasMap = existsSync(typesMapSource);
    const source = await readFile(typesSource, 'utf8');
    const cleaned = source.replace(/\n?\/\/# sourceMappingURL=.*$/g, '');
    await writeFile(
      typesTarget,
      hasMap ? `${cleaned}\n//# sourceMappingURL=index.d.ts.map` : cleaned,
    );
    await rm(typesSource, { force: true });

    if (hasMap) {
      const map = JSON.parse(await readFile(typesMapSource, 'utf8'));
      map.file = 'index.d.ts';
      await writeFile(typesMapTarget, `${JSON.stringify(map)}\n`);
      await rm(typesMapSource, { force: true });
    }
  } else if (!existsSync(typesTarget)) {
    throw new Error(
      `Missing type output for ${entry.key}: ${path.relative(root, typesSource)} or ${path.relative(root, typesTarget)}.`,
    );
  }
}

async function assertNoUnexpectedFiles(dir, label) {
  if (!existsSync(dir)) {
    return;
  }

  const files = await readdir(dir);

  if (files.length > 0) {
    throw new Error(
      `Unexpected files left in ${label}: ${files.join(', ')}. Add them to the entry mapping.`,
    );
  }
}

function rootExports() {
  const exportsMap = {
    './package.json': './package.json',
    '.': entryExport(coreEntry),
  };

  for (const entry of entries) {
    if (entry.key === 'core') {
      continue;
    }

    exportsMap[`./${entry.key}`] = entryExport(entry);
    exportsMap[`./${entry.key}/package.json`] = `./${entry.dir}/package.json`;

    if (entry.editor) {
      exportsMap[`./${entry.key}/tsserver`] = `./${entry.dir}/tsserver.cjs`;
    }
  }

  return exportsMap;
}

function rootTopLevelDirs() {
  return [
    ...new Set(
      entries
        .filter((entry) => entry.dir)
        .map((entry) => entry.dir.split('/')[0]),
    ),
  ];
}

async function updateRootManifest() {
  const manifestPath = path.join(distDir, 'package.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));

  manifest.main = './index.js';
  manifest.module = './index.js';
  manifest.types = './index.d.ts';
  manifest.typings = './index.d.ts';
  manifest.files = [
    'index.js',
    'index.d.ts',
    'index.js.map',
    ...rootTopLevelDirs().map((dir) => `${dir}/`),
    'CHANGELOG.md',
  ];
  manifest.sideEffects = ['**/introspection/**'];
  manifest.exports = rootExports();

  // npm install reads the root manifest only. Keep every external integration
  // optional here so installing Streamix never pulls a framework by default.
  const rootPeers = {
    '@angular-devkit/architect': ranges.angularArchitect,
    '@angular-devkit/core': ranges.angularDevkitCore,
    '@angular/compiler': ranges.angularCompiler,
    '@angular/language-service': ranges.angularLanguageService,
    '@angular/core': ranges.angularCore,
    '@jridgewell/remapping': ranges.jridgewellRemapping,
    '@vitejs/plugin-vue': ranges.vitePluginVue,
    '@vue/compiler-sfc': ranges.vueCompilerSfc,
    entities: ranges.entities,
    react: ranges.react,
    rxjs: ranges.rxjs,
    typescript: ranges.typescript,
    vite: ranges.vite,
    vue: ranges.vue,
  };

  manifest.peerDependencies = {
    ...(manifest.peerDependencies ?? {}),
    ...rootPeers,
  };
  manifest.peerDependenciesMeta = {};

  for (const name of Object.keys(manifest.peerDependencies)) {
    manifest.peerDependenciesMeta[name] = { optional: true };
  }

  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

export async function restructureDist() {
  const rootManifestPath = path.join(distDir, 'package.json');

  if (!existsSync(rootManifestPath)) {
    throw new Error(
      'dist/streamix/package.json is missing. Run the Angular package build first.',
    );
  }

  const rootManifest = JSON.parse(await readFile(rootManifestPath, 'utf8'));

  for (const entry of entries) {
    await moveEntry(entry);

    if (entry.dir) {
      await writeFile(
        path.join(distDir, entry.dir, 'package.json'),
        `${JSON.stringify(entryManifest(entry, rootManifest.version), null, 2)}\n`,
      );
    }
  }

  await assertNoUnexpectedFiles(fesmDir, 'dist/streamix/fesm2022');
  await assertNoUnexpectedFiles(typesDir, 'dist/streamix/types');
  await rm(fesmDir, { recursive: true, force: true });
  await rm(typesDir, { recursive: true, force: true });

  await updateRootManifest();

  console.log(
    `Restructured package: ${entries.length} entries with per-entry folders and manifests.`,
  );
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await restructureDist();
}
