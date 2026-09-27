const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const AdmZip = require('adm-zip');
const { createTables, migrateTables } = require('../../src/db/schema');
const { ExtensionCatalogue } = require('../../src/services/extension-catalogue');

const MANIFEST = { name: 'Safe extension', version: '1.0.0', manifest_version: 3 };
const LEGACY_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('extension catalogue', () => {
  let root; let db; let catalogue;
  beforeEach(async () => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'webmm-ext-')); db = new Database(':memory:'); createTables(db); catalogue = new ExtensionCatalogue({ db, root }); await catalogue.init(); });
  afterEach(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  function archive(entries = { 'manifest.json': JSON.stringify(MANIFEST), 'worker.js': 'ok' }) { const zip = new AdmZip(); Object.entries(entries).forEach(([name, value]) => zip.addFile(name, Buffer.from(value))); return zip.toBuffer(); }
  // Minimal stored-method ZIP writer for exact wire bytes: adm-zip
  // normalizes malicious entry names client-side, while a real attacker
  // crafts raw archives. Used only to test server-side rejection.
  function crc32Bytes(buf) {
    let table = crc32Bytes.table;
    if (!table) {
      table = crc32Bytes.table = new Int32Array(256);
      for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c; }
    }
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  }
  function rawZip(files) {
    const locals = []; const centrals = []; let offset = 0;
    for (const file of files) {
      const name = Buffer.from(file.name, 'utf8');
      const data = file.isDir ? Buffer.alloc(0) : Buffer.from(file.data);
      const crc = crc32Bytes(data);
      const mode = file.mode || (file.isDir ? 0o40755 : 0o100644);
      const local = Buffer.alloc(30 + name.length);
      local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 8);
      local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(name.length, 26); name.copy(local, 30);
      locals.push(local, data);
      const central = Buffer.alloc(46 + name.length);
      central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
      central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24);
      central.writeUInt16LE(name.length, 28); central.writeUInt32LE((mode * 65536) >>> 0, 38); central.writeUInt32LE(offset, 42);
      name.copy(central, 46);
      centrals.push(central);
      offset += local.length + data.length;
    }
    const cd = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(centrals.length, 8); end.writeUInt16LE(centrals.length, 10);
    end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cd, end]);
  }
  function manifestFile() { return { name: 'manifest.json', data: Buffer.from(JSON.stringify(MANIFEST)) }; }
  function publishedTopLevel() { return fs.readdirSync(root).filter((name) => name !== '.staging'); }
  function expectNoResidue() {
    expect(catalogue.list()).toEqual([]);
    expect(publishedTopLevel()).toEqual([]);
    expect(fs.readdirSync(path.join(root, '.staging'))).toEqual([]);
  }

  it('publishes a valid ZIP atomically with a safe DTO', async () => { const item = await catalogue.upload(archive()); expect(item).toMatchObject({ name: 'Safe extension', enabled: false, state: 'valid', manifestVersion: 3 }); expect(item).not.toHaveProperty('path'); expect(fs.existsSync(path.join(root, item.id, 'manifest.json'))).toBe(true); });
  it('rejects an invalid manifest and leaves no final package', async () => { await expect(catalogue.upload(archive({ 'manifest.json': JSON.stringify({ name: 'x' }) }))).rejects.toMatchObject({ code: 'INVALID_EXTENSION_INPUT' }); expect(catalogue.list()).toEqual([]); });
  it('does not delete an extension assigned to a profile', async () => { const item = await catalogue.upload(archive()); db.prepare("INSERT INTO profiles (id,number,name,fingerprint_seed,platform,user_agent,screen_resolution,hardware_cores,hardware_memory,extensions) VALUES ('00000000-0000-4000-8000-000000000001',1,'P','x','linux','x','1x1',1,1,?)").run(JSON.stringify([item.id])); expect(() => catalogue.delete(item.id)).toThrow(/EXTENSION_IN_USE/); });

  it('accepts explicit directory entries and a single enclosing directory', async () => {
    const zip = new AdmZip();
    zip.addFile('pkg/', Buffer.alloc(0));
    zip.addFile('pkg/manifest.json', Buffer.from(JSON.stringify(MANIFEST)));
    zip.addFile('pkg/bg/worker.js', Buffer.from('ok'));
    const item = await catalogue.upload(zip.toBuffer());
    expect(item.state).toBe('valid');
    expect(fs.existsSync(path.join(root, item.id, 'manifest.json'))).toBe(true);
    expect(fs.existsSync(path.join(root, item.id, 'bg', 'worker.js'))).toBe(true);
    const row = db.prepare('SELECT content_sha256, archive_sha256 FROM extensions WHERE id=?').get(item.id);
    expect(row.content_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(row.archive_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(row.content_sha256).not.toBe(row.archive_sha256);
  });

  it.each([
    ['traversal', '../evil.js'],
    ['absolute path', '/abs.js'],
    ['drive path', 'C:/win.js'],
    ['dot segment', 'a/./b.js'],
    ['parent segment', 'a/../b.js'],
    ['empty middle segment', 'a//b.js'],
    ['control chars', 'a\x01b.js'],
    ['NUL byte', 'a\0b.js'],
  ])('rejects wire %s without publishing or staging residue', async (_label, evil) => {
    const buffer = rawZip([manifestFile(), { name: evil, data: Buffer.from('x') }]);
    await expect(catalogue.upload(buffer)).rejects.toMatchObject({ code: 'INVALID_EXTENSION_INPUT' });
    expectNoResidue();
  });

  it.each([
    ['malformed manifest version', { name: 'x', version: '1', manifest_version: 9 }],
    ['missing manifest name', { version: '1', manifest_version: 3 }],
  ])('rejects %s without publishing or staging residue', async (_label, bad) => {
    await expect(catalogue.upload(archive({ 'manifest.json': JSON.stringify(bad) }))).rejects.toMatchObject({ code: 'INVALID_EXTENSION_INPUT' });
    expectNoResidue();
  });

  it('rejects symlink wire entries without residue', async () => {
    const buffer = rawZip([manifestFile(), { name: 'link', data: Buffer.from('manifest.json'), mode: 0o120777 }]);
    await expect(catalogue.upload(buffer)).rejects.toMatchObject({ code: 'INVALID_EXTENSION_INPUT' });
    expectNoResidue();
  });

  it('rejects over-limit archives without residue', async () => {
    const many = new AdmZip();
    for (let i = 0; i < 501; i += 1) many.addFile(`f${i}.js`, Buffer.from('x'));
    await expect(catalogue.upload(many.toBuffer())).rejects.toMatchObject({ code: 'INVALID_EXTENSION_INPUT' });
    expectNoResidue();
    const big = new AdmZip();
    big.addFile('manifest.json', Buffer.from(JSON.stringify(MANIFEST)));
    big.addFile('big.bin', Buffer.alloc(51 * 1024 * 1024));
    await expect(catalogue.upload(big.toBuffer())).rejects.toMatchObject({ code: 'INVALID_EXTENSION_INPUT' });
    expectNoResidue();
  }, 120000);

  it('rejects over-limit total uncompressed size without residue', async () => {
    const zip = new AdmZip();
    zip.addFile('manifest.json', Buffer.from(JSON.stringify(MANIFEST)));
    for (let i = 0; i < 11; i += 1) zip.addFile(`blob${i}.bin`, Buffer.alloc(10 * 1024 * 1024));
    await expect(catalogue.upload(zip.toBuffer())).rejects.toMatchObject({ code: 'INVALID_EXTENSION_INPUT' });
    expectNoResidue();
  }, 120000);

  it('adopts a valid legacy directory idempotently, preserving enabled and profile refs', async () => {
    const dir = path.join(root, LEGACY_ID);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(MANIFEST));
    fs.writeFileSync(path.join(dir, 'worker.js'), 'ok');
    fs.writeFileSync(path.join(dir, '.enabled'), 'true');
    db.prepare("INSERT INTO profiles (id,number,name,fingerprint_seed,platform,user_agent,screen_resolution,hardware_cores,hardware_memory,extensions) VALUES ('00000000-0000-4000-8000-000000000002',1,'P','x','linux','x','1x1',1,1,?)").run(JSON.stringify([LEGACY_ID]));
    await catalogue.init();
    await catalogue.init();
    const list = catalogue.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: LEGACY_ID, name: 'Safe extension', enabled: true, state: 'valid' });
    expect(list[0]).not.toHaveProperty('path');
    const profile = db.prepare('SELECT extensions FROM profiles WHERE id=?').get('00000000-0000-4000-8000-000000000002');
    expect(JSON.parse(profile.extensions)).toEqual([LEGACY_ID]);
    const resolved = await catalogue.resolve([LEGACY_ID]);
    expect(resolved).toHaveLength(1);
    expect(resolved[0].path).toBe(await fs.promises.realpath(dir));
  });

  it('leaves invalid or unsafe legacy directories untouched and unlisted', async () => {
    const bad = path.join(root, 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff');
    fs.mkdirSync(bad, { recursive: true });
    fs.writeFileSync(path.join(bad, 'worker.js'), 'no manifest here');
    const tricky = path.join(root, 'cccccccc-dddd-4eee-8fff-000000000000');
    fs.mkdirSync(tricky, { recursive: true });
    fs.writeFileSync(path.join(tricky, 'manifest.json'), JSON.stringify(MANIFEST));
    fs.symlinkSync(path.join(tricky, 'manifest.json'), path.join(tricky, 'link.js'));
    await catalogue.init();
    expect(catalogue.list()).toEqual([]);
    expect(fs.existsSync(bad)).toBe(true);
    expect(fs.existsSync(tricky)).toBe(true);
  });

  it('fails closed on content mutation: invalid+disabled and excluded from launch', async () => {
    const item = await catalogue.upload(archive());
    catalogue.setEnabled(item.id, true);
    expect(await catalogue.resolve([item.id])).toHaveLength(1);
    fs.writeFileSync(path.join(root, item.id, 'worker.js'), 'tampered');
    expect(await catalogue.resolve([item.id])).toEqual([]);
    const row = db.prepare('SELECT state, enabled FROM extensions WHERE id=?').get(item.id);
    expect(row).toMatchObject({ state: 'invalid', enabled: 0 });
    expect(() => catalogue.setEnabled(item.id, true)).toThrow(/EXTENSION_INVALID/);
    expect(await catalogue.resolve([item.id])).toEqual([]);
  });

  it('keeps an unchanged package valid across reconcile and detects a missing manifest', async () => {
    const item = await catalogue.upload(archive());
    catalogue.setEnabled(item.id, true);
    await catalogue.reconcile();
    expect(db.prepare('SELECT state, enabled FROM extensions WHERE id=?').get(item.id)).toMatchObject({ state: 'valid', enabled: 1 });
    expect(await catalogue.resolve([item.id])).toHaveLength(1);
    fs.rmSync(path.join(root, item.id, 'manifest.json'));
    expect(await catalogue.resolve([item.id])).toEqual([]);
    expect(db.prepare('SELECT state, enabled FROM extensions WHERE id=?').get(item.id)).toMatchObject({ state: 'invalid', enabled: 0 });
  });

  it('backfills pre-hardening rows and fails closed on unverifiable ones', async () => {
    const item = await catalogue.upload(archive());
    db.prepare('UPDATE extensions SET content_sha256=NULL WHERE id=?').run(item.id);
    await catalogue.reconcile();
    const backfilled = db.prepare('SELECT content_sha256, state FROM extensions WHERE id=?').get(item.id);
    expect(backfilled.content_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(backfilled.state).toBe('valid');
    // An unverifiable pre-hardening row (manifest gone) fails closed
    // instead of receiving a digest.
    fs.rmSync(path.join(root, item.id, 'manifest.json'));
    db.prepare('UPDATE extensions SET content_sha256=NULL WHERE id=?').run(item.id);
    await catalogue.reconcile();
    expect(db.prepare('SELECT state, enabled FROM extensions WHERE id=?').get(item.id))
      .toMatchObject({ state: 'invalid', enabled: 0 });
    expect(await catalogue.resolve([item.id])).toEqual([]);
  });

  it('computes deterministic digests that ignore the enabled marker', async () => {
    const first = await catalogue.upload(archive());
    const second = await catalogue.upload(archive());
    const digestOf = (id) => db.prepare('SELECT content_sha256 FROM extensions WHERE id=?').get(id).content_sha256;
    expect(digestOf(first.id)).toBe(digestOf(second.id));
    catalogue.setEnabled(first.id, true);
    expect(digestOf(first.id)).toBe(digestOf(second.id));
    catalogue.setEnabled(first.id, false);
    await catalogue.reconcile();
    expect(db.prepare('SELECT state FROM extensions WHERE id=?').get(first.id).state).toBe('valid');
  });

  it('never leaks paths, checksums, archive content or raw errors through the DTO', async () => {
    const item = await catalogue.upload(archive());
    const text = JSON.stringify(item);
    expect(text).not.toContain(root);
    expect(text).not.toContain('sha256');
    expect(text).not.toContain('archive');
    expect(text).not.toContain('content');
    expect(text).not.toContain('checksum');
    expect(text).not.toContain('worker');
    const failure = await catalogue.upload(archive({ 'manifest.json': '{}' })).catch((err) => err);
    expect(failure.code).toBe('INVALID_EXTENSION_INPUT');
    expect(String(failure.message)).not.toContain(root);
  });

  it('migrates the content digest column additively and idempotently', () => {
    expect(db.pragma('table_info(extensions)').map((r) => r.name)).toContain('content_sha256');
    const legacy = new Database(':memory:');
    try {
      createTables(legacy);
      legacy.exec('ALTER TABLE extensions DROP COLUMN content_sha256');
      expect(legacy.pragma('table_info(extensions)').map((r) => r.name)).not.toContain('content_sha256');
      migrateTables(legacy);
      expect(legacy.pragma('table_info(extensions)').map((r) => r.name)).toContain('content_sha256');
      migrateTables(legacy);
      expect(legacy.prepare('PRAGMA integrity_check').pluck().get()).toBe('ok');
      expect(legacy.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { legacy.close(); }
  });
});
