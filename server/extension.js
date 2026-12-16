// extensions/ klasöründeki Chrome eklentisini Hyperbeam'e yüklenecek hale getirir.
// Desteklenenler: açılmış eklenti klasörü (manifest.json içeren), .zip veya .crx dosyası.
// Hyperbeam sınırı: tek eklenti, en fazla 1 MB, manifest.json zip'in kökünde olmalı.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../extensions');
const MAX = 1024 * 1024;

// Klasörde (en fazla 2 seviye derinde) manifest.json'ın bulunduğu yeri bul
function findManifestDir(dir, depth = 0) {
  if (fs.existsSync(path.join(dir, 'manifest.json'))) return dir;
  if (depth >= 2) return null;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory() && !e.name.startsWith('.') && e.name !== '_metadata') {
      const found = findManifestDir(path.join(dir, e.name), depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function readTree(root) {
  const files = {};
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (e.isDirectory()) { if (e.name !== '_metadata') walk(full); } // _metadata: Web Store imzası, gereksiz
      else files[rel] = fs.readFileSync(full);
    }
  };
  walk(root);
  return files;
}

/** @returns {{ name, data: Buffer, type, filename } | null} */
export function loadExtension() {
  if (!fs.existsSync(DIR)) return null;
  const want = process.env.HB_EXTENSION; // birden fazla varsa hangisi
  const entries = fs.readdirSync(DIR, { withFileTypes: true })
    .filter((e) => !e.name.startsWith('.') && e.name !== 'README.md')
    .filter((e) => !want || e.name === want);
  if (entries.length === 0) return null;
  if (entries.length > 1 && !want) {
    console.warn(`[eklenti] extensions/ içinde birden fazla öğe var, ilki kullanılıyor: ${entries[0].name} (HB_EXTENSION ile seçebilirsin)`);
  }
  const e = entries[0];
  const full = path.join(DIR, e.name);
  let data, type, filename;
  if (e.isDirectory()) {
    const root = findManifestDir(full);
    if (!root) throw new Error(`extensions/${e.name} içinde manifest.json bulunamadı`);
    data = Buffer.from(zipSync(readTree(root), { level: 9 }));
    type = 'application/zip';
    filename = 'ext.zip';
  } else if (/\.zip$/i.test(e.name)) {
    data = fs.readFileSync(full); type = 'application/zip'; filename = 'ext.zip';
  } else if (/\.crx$/i.test(e.name)) {
    data = fs.readFileSync(full); type = 'application/x-chrome-extension'; filename = 'ext.crx';
  } else {
    return null;
  }
  if (data.length > MAX) {
    throw new Error(`Eklenti ${(data.length / 1024 / 1024).toFixed(2)} MB; Hyperbeam sınırı 1 MB (extensions/${e.name})`);
  }
  return { name: e.name, data, type, filename };
}
