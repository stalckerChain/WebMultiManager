'use strict';
const express = require('express');
const { ExtensionCatalogue, ID_RE, MAX_ARCHIVE } = require('../services/extension-catalogue');
const router = express.Router();
function send(res, err) { const code = err && err.code; const status = code === 'EXTENSION_NOT_FOUND' ? 404 : code === 'EXTENSION_IN_USE' || code === 'EXTENSION_INVALID' ? 409 : 400; return res.status(status).json({ error: { code: code || 'INVALID_EXTENSION_INPUT', message: 'Extension operation failed' } }); }
function catalogue() { return new ExtensionCatalogue(); }
function noQuery(req) { if (Object.keys(req.query || {}).length) throw Object.assign(new Error(), { code: 'INVALID_EXTENSION_INPUT' }); }
router.get('/', async (req, res) => { try { noQuery(req); const c = catalogue(); await c.init(); res.json(c.list()); } catch (err) { send(res, err); } });
router.post('/', express.raw({ type: 'application/zip', limit: MAX_ARCHIVE }), async (req, res) => { try { noQuery(req); if (req.get('content-type') !== 'application/zip') throw Object.assign(new Error(), { code: 'INVALID_EXTENSION_INPUT' }); const c = catalogue(); await c.init(); res.status(201).json(await c.upload(req.body)); } catch (err) { send(res, err); } });
router.patch('/:id', async (req, res) => { try { noQuery(req); if (!ID_RE.test(req.params.id) || !req.body || Object.keys(req.body).length !== 1 || typeof req.body.enabled !== 'boolean') throw Object.assign(new Error(), { code: 'INVALID_EXTENSION_INPUT' }); res.json(catalogue().setEnabled(req.params.id, req.body.enabled)); } catch (err) { send(res, err); } });
router.delete('/:id', async (req, res) => { try { noQuery(req); catalogue().delete(req.params.id); res.status(204).send(); } catch (err) { send(res, err); } });
module.exports = router;
module.exports.getExtensionsDir = require('../core/extensions-path').getExtensionsDir;
module.exports.resolveRuntimeId = require('../services/extension-catalogue').resolveRuntimeId;
