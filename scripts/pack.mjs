#!/usr/bin/env node
// Cross-platform build, verification, and packaging script for SaveX.
// Validates manifest.json, syntax-checks every JS file, runs the test suite, and writes SaveX.zip
// (manifest.json, icons/, src/, vendor/) using Node's built-in zlib (zero external dependencies).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHECK_ONLY = process.argv.includes('--check-only');
const SKIP_TESTS = process.argv.includes('--skip-tests');

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

// 1. Validate manifest.json
const manifestPath = path.join(ROOT, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
if (!manifest.manifest_version || !manifest.name || !manifest.version) {
  throw new Error('manifest.json is missing required fields');
}
console.log(`Manifest OK: ${manifest.name} v${manifest.version}`);

// 2. Syntax-check every JS file in src/ and store-assets/
for (const dir of ['src', 'store-assets']) {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) continue;
  for (const file of walkFiles(abs)) {
    if (!file.endsWith('.js')) continue;
    execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  }
}
console.log('Syntax checks OK');

// 3. Run automated test suite
if (!SKIP_TESTS) {
  const testDir = path.join(ROOT, 'test');
  if (fs.existsSync(testDir)) {
    const tests = walkFiles(testDir).filter(f => f.endsWith('.test.mjs'));
    if (tests.length) {
      execFileSync(process.execPath, ['--test', ...tests], { stdio: 'inherit', cwd: ROOT });
    }
  }
}

if (CHECK_ONLY) process.exit(0);

// 4. Build standard ZIP archive (Deflate + CRC32, forward-slash POSIX paths)
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const comp = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;

    // Local file header (30 bytes + name)
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);        // version needed: 2.0
    lh.writeUInt16LE(0x0800, 6);    // UTF-8 filename flag
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10);        // time
    lh.writeUInt16LE(0x5421, 12);   // deterministic date
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBuf, comp);

    // Central directory header (46 bytes + name)
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);        // version made by
    ch.writeUInt16LE(20, 6);        // version needed
    ch.writeUInt16LE(0x0800, 8);    // UTF-8
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0x5421, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + comp.length;
  }

  const centralSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

const packageFiles = [
  manifestPath,
  ...walkFiles(path.join(ROOT, 'icons')),
  ...walkFiles(path.join(ROOT, 'src')),
  ...walkFiles(path.join(ROOT, 'vendor')),
];
const entries = packageFiles.map((full) => ({
  name: path.relative(ROOT, full).replace(/\\/g, '/'),
  data: fs.readFileSync(full),
}));

const outZip = path.join(ROOT, 'SaveX.zip');
const buf = buildZip(entries);
fs.writeFileSync(outZip, buf);
console.log(`Packed ${entries.length} files into SaveX.zip (${(buf.length / 1024 / 1024).toFixed(2)} MB)`);
