#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const PLUGINS_DIR = path.join(ROOT, 'plugins');
const REGISTRY_PATH = path.join(ROOT, 'melune-registry.json');
// Allow building a registry for a fork / personal repo via env vars:
//   MELUNE_REPO=owner/repo  or  MELUNE_RAW_BASE=https://raw.githubusercontent.com/owner/repo/main
// Defaults to the official upstream repo so official builds stay unchanged.
const REPO_SLUG = process.env.MELUNE_REPO || 'xhd2005/melune-plugins';
const RAW_BASE =
  process.env.MELUNE_RAW_BASE ||
  `https://raw.githubusercontent.com/${REPO_SLUG}/main`;
const checkOnly = process.argv.includes('--check');

function sha256Utf8(content) {
  return crypto.createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex').toLowerCase();
}

const dirs = fs
  .readdirSync(PLUGINS_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

const plugins = [];
let hasMismatch = false;

for (const dir of dirs) {
  const pluginDir = path.join(PLUGINS_DIR, dir);
  const manifestPath = path.join(pluginDir, 'melune-plugin.json');
  if (!fs.existsSync(manifestPath)) continue;

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const entry = manifest.entry || 'index.js';
  const entryPath = path.join(pluginDir, entry);
  if (!fs.existsSync(entryPath)) {
    throw new Error(`Missing entry file for ${dir}: ${entryPath}`);
  }

  const code = fs.readFileSync(entryPath, 'utf8');
  const digest = sha256Utf8(code);

  if (manifest.sha256 !== digest) {
    if (checkOnly) {
      console.error(`[SHA MISMATCH] ${manifest.id}: manifest=${manifest.sha256} actual=${digest}`);
      hasMismatch = true;
    } else {
      manifest.sha256 = digest;
      fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    }
  }

  plugins.push({
    ...manifest,
    sha256: digest,
    downloadUrl: `${RAW_BASE}/plugins/${dir}/${entry}`,
  });
}

const isOfficial = REPO_SLUG.toLowerCase() === 'xhd2005/melune-plugins';
const registry = {
  protocol: 'melune-registry/v1',
  id: isOfficial ? 'xhd2005-melune-plugins' : `custom-${REPO_SLUG.replace(/[^\w.-]+/g, '-')}`,
  name: isOfficial ? '弥音 · MELUNE 官方社区扩展源' : `弥音扩展源 · ${REPO_SLUG}`,
  maintainer: isOfficial ? 'Hayden Xue (@xhd2005)' : REPO_SLUG.split('/')[0],
  description: '面向 MELUNE v2.5.0+（melune-ext/v1）的扩展仓库，全部插件均附带强制 SHA-256 校验。',
  homepage: `https://github.com/${REPO_SLUG}`,
  updatedAt: new Date().toISOString().slice(0, 10),
  plugins,
};

const serialized = `${JSON.stringify(registry, null, 2)}\n`;

if (checkOnly) {
  const existing = fs.existsSync(REGISTRY_PATH) ? fs.readFileSync(REGISTRY_PATH, 'utf8') : '';
  const parsedExisting = existing ? JSON.parse(existing) : null;
  if (!parsedExisting || JSON.stringify(parsedExisting.plugins) !== JSON.stringify(registry.plugins)) {
    console.error('[REGISTRY MISMATCH] melune-registry.json is out of sync with plugin bundles');
    hasMismatch = true;
  }
  if (hasMismatch) process.exit(1);
  console.log(`Verified ${plugins.length} melune-ext/v1 plugin(s) cleanly.`);
} else {
  fs.writeFileSync(REGISTRY_PATH, serialized, 'utf8');
  console.log(`Built melune-registry.json with ${plugins.length} plugin(s):`);
  for (const p of plugins) {
    console.log(`  - ${p.id}@${p.version} sha256=${p.sha256.slice(0, 16)}…`);
  }
}
