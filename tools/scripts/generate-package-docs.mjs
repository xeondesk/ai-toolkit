#!/usr/bin/env node

/**
 * Generates package reference docs from authoritative package metadata.
 *
 * Reads every workspace `package.json` (`name`, `description`, `version`,
 * `stability`, `owners`, `private`, `publishConfig`) plus the generated
 * `build/capability-matrix.json` for provider capabilities and conformance
 * pilot coverage, then writes:
 *
 * - architecture/PACKAGE_REFERENCE.md
 * - content/docs/07-reference/06-package-catalog.mdx
 *
 * Output is deterministic (sorted, no timestamps). Run with `--check` in CI
 * to fail when committed docs are stale.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const MATRIX_FILE = path.join(ROOT, 'build', 'capability-matrix.json');
const ARCH_FILE = path.join(ROOT, 'architecture', 'PACKAGE_REFERENCE.md');
const DOCS_FILE = path.join(
  ROOT,
  'content',
  'docs',
  '07-reference',
  '06-package-catalog.mdx',
);

const SCAN_ROOTS = [
  { dir: 'packages', depth: 3 },
  { dir: 'apps', depth: 2 },
  { dir: 'services', depth: 2 },
  { dir: 'workers', depth: 2 },
  { dir: 'integrations', depth: 2 },
];

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'coverage',
  '.next',
  '.turbo',
  '.git',
]);

const LAYER_LABELS = [
  ['packages/foundation/', 'Foundation'],
  ['packages/ai/', 'AI Core'],
  ['packages/gateway/', 'Gateway'],
  ['packages/providers/', 'Providers'],
  ['packages/mcp/', 'Protocol'],
  ['packages/integrations/', 'Integrations'],
  ['packages/ui/', 'Experience / UI'],
  ['packages/tooling/', 'Tooling'],
  ['packages/platform/', 'Platform'],
  ['packages/agents/', 'Agents'],
  ['packages/workflow/', 'Workflow'],
  ['packages/memory/', 'Memory'],
  ['packages/context/', 'Context'],
  ['packages/evals/', 'Evals'],
  ['packages/observability/', 'Observability'],
  ['packages/security/', 'Security'],
  ['packages/sandbox/', 'Sandbox'],
  ['packages/retrieval/', 'Retrieval'],
  ['packages/tools/', 'Tools'],
  ['packages/testing/', 'Testing'],
  ['apps/', 'Apps'],
  ['services/', 'Services'],
  ['workers/', 'Workers'],
  ['integrations/', 'Integrations'],
];

const LAYER_ORDER = LAYER_LABELS.map(([, label]) => label);

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function toPosix(file) {
  return file.split(path.sep).join('/');
}

function collectPackageDirs(dir, depth, out) {
  if (!fs.existsSync(dir)) return;
  if (fs.existsSync(path.join(dir, 'package.json'))) {
    out.push(dir);
    return;
  }
  if (depth <= 0) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
    collectPackageDirs(path.join(dir, entry.name), depth - 1, out);
  }
}

function classifyLayer(dir) {
  const rel = `${toPosix(path.relative(ROOT, dir))}/`;
  for (const [prefix, label] of LAYER_LABELS) {
    if (rel.startsWith(prefix)) return label;
  }
  const domain = rel.split('/')[1];
  return `packages/${domain}`;
}

function describeAccess(manifest) {
  if (manifest.private) return 'private';
  return manifest.publishConfig?.access ?? 'public';
}

function loadWorkspacePackages() {
  const dirs = [];
  for (const { dir, depth } of SCAN_ROOTS) {
    collectPackageDirs(path.join(ROOT, dir), depth, dirs);
  }

  const matrix = fs.existsSync(MATRIX_FILE) ? readJson(MATRIX_FILE) : null;
  const capabilitiesByDir = new Map(
    (matrix?.providers ?? []).map(provider => [
      provider.dir,
      provider.capabilities ?? [],
    ]),
  );

  const packages = [];
  for (const dir of dirs) {
    const manifest = readJson(path.join(dir, 'package.json'));
    if (!manifest?.name) continue;
    const relFromPackages = toPosix(
      path.relative(path.join(ROOT, 'packages'), dir),
    );
    const capabilities = capabilitiesByDir.get(relFromPackages);
    const isConformancePilot = fs.existsSync(
      path.join(dir, 'src', 'conformance.test.ts'),
    );
    packages.push({
      name: manifest.name,
      description: manifest.description ?? '',
      version: manifest.version ?? '',
      stability: manifest.stability ?? 'unset',
      access: describeAccess(manifest),
      layer: classifyLayer(dir),
      owners: Array.isArray(manifest.owners) ? manifest.owners : [],
      capabilities: capabilities ?? null,
      conformancePilot: isConformancePilot,
    });
  }
  const layerRank = layer => {
    const index = LAYER_ORDER.indexOf(layer);
    return index === -1 ? LAYER_ORDER.length : index;
  };
  return packages.sort(
    (a, b) =>
      layerRank(a.layer) - layerRank(b.layer) || a.name.localeCompare(b.name),
  );
}

function countBy(items, key) {
  const counts = new Map();
  for (const item of items) {
    const value = item[key];
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts.entries()].sort(([a], [b]) => a.localeCompare(b));
}

function renderBody(packages) {
  const lines = [];
  lines.push('## Summary');
  lines.push('');
  lines.push(`- Workspace packages: ${packages.length}`);
  const publicCount = packages.filter(p => p.access === 'public').length;
  lines.push(
    `- Public: ${publicCount}, private: ${packages.length - publicCount}`,
  );
  lines.push(
    `- By stability: ${countBy(packages, 'stability')
      .map(([label, count]) => `${label} ${count}`)
      .join(', ')}`,
  );
  const layerCounts = countBy(packages, 'layer').sort(
    ([a], [b]) =>
      LAYER_ORDER.indexOf(a) - LAYER_ORDER.indexOf(b) || a.localeCompare(b),
  );
  lines.push(
    `- By layer: ${layerCounts
      .map(([label, count]) => `${label} ${count}`)
      .join(', ')}`,
  );
  const withCapabilities = packages.filter(p => p.capabilities !== null);
  lines.push(
    `- Providers with generated capability metadata: ${withCapabilities.length}`,
  );
  const pilots = packages.filter(p => p.conformancePilot);
  lines.push(
    `- Conformance pilot packages: ${pilots.length} (${pilots
      .map(p => `\`${p.name}\``)
      .join(', ')})`,
  );
  lines.push('');

  let currentLayer = null;
  for (const pkg of packages) {
    if (pkg.layer !== currentLayer) {
      currentLayer = pkg.layer;
      lines.push(`## ${currentLayer}`);
      lines.push('');
    }
    lines.push(`### \`${pkg.name}\``);
    lines.push('');
    if (pkg.description) {
      lines.push(pkg.description);
      lines.push('');
    }
    lines.push(`- Version: \`${pkg.version}\``);
    lines.push(`- Stability: \`${pkg.stability}\``);
    lines.push(`- Access: \`${pkg.access}\``);
    lines.push(
      `- Owners: ${pkg.owners.length > 0 ? pkg.owners.map(o => `\`${o}\``).join(', ') : 'unset'}`,
    );
    if (pkg.capabilities !== null) {
      lines.push(
        `- Capabilities: ${pkg.capabilities.length > 0 ? pkg.capabilities.join(', ') : 'none detected'}`,
      );
    }
    if (pkg.conformancePilot) {
      lines.push('- Conformance pilot: yes');
    }
    lines.push('');
  }
  return lines.join('\n').replace(/\n+$/, '\n');
}

function renderArchitectureDoc(packages) {
  const header = [
    '# Package Reference',
    '',
    '<!-- Generated by tools/scripts/generate-package-docs.mjs. Do not edit by hand. Run `pnpm docs:packages` to regenerate. -->',
    '',
    'Authoritative catalog of workspace packages generated from each package',
    'manifest (`name`, `description`, `version`, `stability`, `owners`, `private`,',
    '`publishConfig`) plus `build/capability-matrix.json` for provider capability',
    'coverage. Conformance pilot coverage is derived from the presence of a',
    '`src/conformance.test.ts` suite; see `architecture/PROVIDER_CONFORMANCE.md`',
    'for results and deviations.',
    '',
  ].join('\n');
  return `${header}\n${renderBody(packages)}`;
}

function renderDocsPage(packages) {
  const frontmatter = [
    '---',
    'title: Package Catalog',
    'description: Generated catalog of workspace packages with stability, ownership, capabilities, and conformance status.',
    '---',
    '',
    '{/* Generated by tools/scripts/generate-package-docs.mjs. Do not edit by hand. Run `pnpm docs:packages` to regenerate. */}',
    '',
    '# Package Catalog',
    '',
    'This page is generated from package manifests and the capability matrix so it',
    'stays in sync with the workspace metadata.',
    '',
  ].join('\n');
  return `${frontmatter}\n${renderBody(packages)}`;
}

function main() {
  if (!fs.existsSync(MATRIX_FILE)) {
    console.error(
      'Missing build/capability-matrix.json; run `pnpm arch:capabilities` first.',
    );
    process.exit(1);
  }
  const packages = loadWorkspacePackages();
  const outputs = [
    { file: ARCH_FILE, content: renderArchitectureDoc(packages) },
    { file: DOCS_FILE, content: renderDocsPage(packages) },
  ];

  if (process.argv.includes('--check')) {
    let stale = false;
    for (const { file, content } of outputs) {
      if (!fs.existsSync(file)) {
        console.error(
          `Missing generated doc ${toPosix(path.relative(ROOT, file))}; run \`pnpm docs:packages\`.`,
        );
        stale = true;
        continue;
      }
      if (fs.readFileSync(file, 'utf8') !== content) {
        console.error(
          `Stale generated doc ${toPosix(path.relative(ROOT, file))}; run \`pnpm docs:packages\` and commit.`,
        );
        stale = true;
      }
    }
    if (stale) process.exit(1);
    console.log(
      `Package docs are fresh (${packages.length} packages across ${outputs.length} generated files).`,
    );
    return;
  }

  for (const { file, content } of outputs) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    console.log(`Wrote ${toPosix(path.relative(ROOT, file))}`);
  }
  console.log(`Packages documented: ${packages.length}`);
}

main();
