'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const { v4: uuid } = require('uuid');
const { getDatabase } = require('../db');
const { getExtensionsDir } = require('../core/extensions-path');

const MAX_ARCHIVE = 20 * 1024 * 1024;
const MAX_ENTRIES = 500;
const MAX_TOTAL = 100 * 1024 * 1024;
const MAX_FILE = 50 * 1024 * 1024;
const ID_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9_-]{1,128})$/i;

function error(code) { const err = new Error(code); err.code = code; return err; }
function dto(row) { return { id: row.id, name: row.name, version: row.version, description: row.description, manifestVersion: row.manifest_version, enabled: !!row.enabled, state: row.state, createdAt: row.created_at, updatedAt: row.updated_at }; }
function contained(root, target) { const rel = path.relative(root, target); return !!rel && !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel); }
function safeEntry(name) {
  if (!name || name.includes('\0') || /[\x00-\x1f]/.test(name) || /^[/\\]|^[A-Za-z]:/.test(name)) return false;
  const parts = name.replace(/\\/g, '/').split('/');
  return !parts.some((part) => !part || part === '.' || part === '..');
}
function metadata(manifest) {
  if (!manifest || typeof manifest !== 'object' || ![2, 3].includes(manifest.manifest_version)) throw error('INVALID_EXTENSION_INPUT');
  const fields = ['name', 'version'];
  if (fields.some((key) => typeof manifest[key] !== 'string' || !manifest[key].trim() || manifest[key].length > 256)) throw error('INVALID_EXTENSION_INPUT');
  const description = typeof manifest.description === 'string' ? manifest.description.slice(0, 1024) : '';
  if (/[\x00-\x1f]/.test(manifest.name + manifest.version + description)) throw error('INVALID_EXTENSION_INPUT');
  return { name: manifest.name.trim(), version: manifest.version.trim(), description, manifestVersion: manifest.manifest_version };
}
async function resolveRuntimeId(extPath, profilePath) {
  try {
    if (profilePath) {
      const prefs = JSON.parse(await fs.promises.readFile(path.join(profilePath, 'Default', 'Secure Preferences'), 'utf8'));
      for (const [id, config] of Object.entries(prefs?.extensions?.settings || {})) if (config.path === extPath) return id;
    }
    const manifest = JSON.parse(await fs.promises.readFile(path.join(extPath, 'manifest.json'), 'utf8'));
    if (!manifest.key) return null;
    const hash = crypto.createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest().subarray(0, 16);
    return [...hash].map((byte) => String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15))).join('');
  } catch { return null; }
}

class ExtensionCatalogue {
  constructor({ db = getDatabase(), root = getExtensionsDir() } = {}) { this.db = db; this.root = root; }
  async init() { await fs.promises.mkdir(this.root, { recursive: true }); await fs.promises.mkdir(path.join(this.root, '.staging'), { recursive: true }); await this.reconcile(); }
  list() { return this.db.prepare('SELECT * FROM extensions ORDER BY created_at DESC').all().map(dto); }
  async reconcile() {
    await this.initRoots();
    const root = await fs.promises.realpath(this.root);
    for (const row of this.db.prepare('SELECT * FROM extensions').all()) {
      const target = path.join(root, row.id);
      let valid = false;
      try { const real = await fs.promises.realpath(target); valid = contained(root, real) && (await fs.promises.lstat(real)).isDirectory() && (await fs.promises.lstat(path.join(real, 'manifest.json'))).isFile(); } catch { /* invalid below */ }
      if (!valid) this.db.prepare("UPDATE extensions SET state='invalid', enabled=0 WHERE id=?").run(row.id);
    }
  }
  async initRoots() { await fs.promises.mkdir(this.root, { recursive: true }); await fs.promises.mkdir(path.join(this.root, '.staging'), { recursive: true }); }
  async upload(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_ARCHIVE) throw error('INVALID_EXTENSION_INPUT');
    await this.initRoots();
    const id = uuid(); const stage = path.join(this.root, '.staging', uuid()); const final = path.join(this.root, id);
    try {
      await fs.promises.mkdir(stage, { recursive: true });
      const zip = new AdmZip(buffer); const entries = zip.getEntries();
      if (entries.length === 0 || entries.length > MAX_ENTRIES) throw error('INVALID_EXTENSION_INPUT');
      let total = 0;
      for (const entry of entries) {
        const name = entry.entryName;
        if (!safeEntry(name) || entry.isSymlink || (entry.header && (entry.header.attr >>> 16 & 0o170000) !== 0 && (entry.header.attr >>> 16 & 0o170000) !== 0o100000 && (entry.header.attr >>> 16 & 0o170000) !== 0o40000)) throw error('INVALID_EXTENSION_INPUT');
        const out = path.join(stage, name); if (!contained(stage, out)) throw error('INVALID_EXTENSION_INPUT');
        if (entry.isDirectory) { await fs.promises.mkdir(out, { recursive: true }); continue; }
        const data = entry.getData(); total += data.length;
        if (data.length > MAX_FILE || total > MAX_TOTAL) throw error('INVALID_EXTENSION_INPUT');
        await fs.promises.mkdir(path.dirname(out), { recursive: true }); await fs.promises.writeFile(out, data, { flag: 'wx' });
      }
      const children = await fs.promises.readdir(stage); const base = children.length === 1 && (await fs.promises.lstat(path.join(stage, children[0]))).isDirectory() ? path.join(stage, children[0]) : stage;
      const manifest = metadata(JSON.parse(await fs.promises.readFile(path.join(base, 'manifest.json'), 'utf8')));
      if (base !== stage) await fs.promises.rename(base, final); else await fs.promises.rename(stage, final);
      const hash = crypto.createHash('sha256').update(buffer).digest('hex');
      this.db.prepare('INSERT INTO extensions (id,name,version,description,manifest_version,archive_sha256,archive_size) VALUES (?,?,?,?,?,?,?)').run(id, manifest.name, manifest.version, manifest.description, manifest.manifestVersion, hash, buffer.length);
      return dto(this.db.prepare('SELECT * FROM extensions WHERE id=?').get(id));
    } catch (err) { await fs.promises.rm(stage, { recursive: true, force: true }); await fs.promises.rm(final, { recursive: true, force: true }); throw err.code ? err : error('INVALID_EXTENSION_INPUT'); }
  }
  setEnabled(id, enabled) { const row = this.row(id); if (row.state !== 'valid') throw error('EXTENSION_INVALID'); this.db.prepare('UPDATE extensions SET enabled=? WHERE id=?').run(enabled ? 1 : 0, id); const marker = path.join(this.root, id, '.enabled'); if (enabled) fs.writeFileSync(marker, 'true', { flag: 'w' }); else fs.rmSync(marker, { force: true }); return dto(this.db.prepare('SELECT * FROM extensions WHERE id=?').get(id)); }
  delete(id) { this.row(id); for (const profile of this.db.prepare('SELECT extensions FROM profiles').all()) { try { if (JSON.parse(profile.extensions || '[]').includes(id)) throw error('EXTENSION_IN_USE'); } catch (err) { if (err.code) throw err; } } fs.rmSync(path.join(this.root, id), { recursive: true, force: true }); this.db.prepare('DELETE FROM extensions WHERE id=?').run(id); }
  row(id) { if (!ID_RE.test(String(id))) throw error('INVALID_EXTENSION_INPUT'); const row = this.db.prepare('SELECT * FROM extensions WHERE id=?').get(id); if (!row) throw error('EXTENSION_NOT_FOUND'); return row; }
  async resolve(ids) { await this.reconcile(); const root = await fs.promises.realpath(this.root); const out = []; for (const id of Array.isArray(ids) ? ids : []) { const row = this.db.prepare("SELECT * FROM extensions WHERE id=? AND state='valid' AND enabled=1").get(id); if (!row) continue; try { const real = await fs.promises.realpath(path.join(root, row.id)); if (contained(root, real)) out.push({ id: row.id, path: real }); } catch { /* skipped */ } } return out; }
}
module.exports = { ExtensionCatalogue, ID_RE, MAX_ARCHIVE, resolveRuntimeId };
