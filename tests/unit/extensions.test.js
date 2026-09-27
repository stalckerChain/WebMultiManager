const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const AdmZip = require('adm-zip');
const { createTables } = require('../../src/db/schema');
const { ExtensionCatalogue } = require('../../src/services/extension-catalogue');

describe('extension catalogue', () => {
  let root; let db; let catalogue;
  beforeEach(async () => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'webmm-ext-')); db = new Database(':memory:'); createTables(db); catalogue = new ExtensionCatalogue({ db, root }); await catalogue.init(); });
  afterEach(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  function archive(entries = { 'manifest.json': JSON.stringify({ name: 'Safe extension', version: '1.0.0', manifest_version: 3 }), 'worker.js': 'ok' }) { const zip = new AdmZip(); Object.entries(entries).forEach(([name, value]) => zip.addFile(name, Buffer.from(value))); return zip.toBuffer(); }
  it('publishes a valid ZIP atomically with a safe DTO', async () => { const item = await catalogue.upload(archive()); expect(item).toMatchObject({ name: 'Safe extension', enabled: false, state: 'valid', manifestVersion: 3 }); expect(item).not.toHaveProperty('path'); expect(fs.existsSync(path.join(root, item.id, 'manifest.json'))).toBe(true); });
  it('rejects an invalid manifest and leaves no final package', async () => { await expect(catalogue.upload(archive({ 'manifest.json': JSON.stringify({ name: 'x' }) }))).rejects.toMatchObject({ code: 'INVALID_EXTENSION_INPUT' }); expect(catalogue.list()).toEqual([]); });
  it('does not delete an extension assigned to a profile', async () => { const item = await catalogue.upload(archive()); db.prepare("INSERT INTO profiles (id,number,name,fingerprint_seed,platform,user_agent,screen_resolution,hardware_cores,hardware_memory,extensions) VALUES ('00000000-0000-4000-8000-000000000001',1,'P','x','linux','x','1x1',1,1,?)").run(JSON.stringify([item.id])); expect(() => catalogue.delete(item.id)).toThrow(/EXTENSION_IN_USE/); });
});
