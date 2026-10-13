'use strict';

/**
 * Distribute input validation (WMM-20261013-02 §4).
 *
 * Strict public input for the five /api/v1/proxies/distribute/* routes.
 * mode: used|all; operationId: canonical UUID; apply body bounded and
 * positive-integer id list. Validation performs no DNS or network I/O.
 */

const { z } = require('zod');

const MODE_SCHEMA = z.enum(['used', 'all']);

const previewSchema = z.object({
  mode: MODE_SCHEMA,
}).strict();

const OPERATION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// WMM-20261013-02 review E: единый источник UUID-валидации для CP-слоя
// (маппинг 409, парсинг пути, сериализатор).
function isOperationUuid(value) {
  return typeof value === 'string' && OPERATION_UUID_RE.test(value);
}

const applySchema = z.object({
  mode: MODE_SCHEMA,
  working_proxy_ids: z.array(z.number().int().positive()).max(10000, 'max 10000 ids'),
}).strict();

function invalidDistributeInput(message) {
  const err = new Error(message || 'Invalid distribute input');
  err.code = 'INVALID_PROXY_INPUT';
  return err;
}

function parseDistributeModeOrThrow(value) {
  const result = MODE_SCHEMA.safeParse(value);
  if (!result.success) throw invalidDistributeInput('mode must be used or all');
  return result.data;
}

function parseOperationIdOrThrow(value) {
  if (typeof value !== 'string' || !OPERATION_UUID_RE.test(value)) {
    throw invalidDistributeInput('operationId must be a UUID');
  }
  return value.toLowerCase();
}

function parseOrThrow(schema, body) {
  const result = schema.safeParse(body);
  if (!result.success) throw invalidDistributeInput('Invalid distribute input');
  return result.data;
}

module.exports = {
  previewSchema,
  applySchema,
  OPERATION_UUID_RE,
  isOperationUuid,
  invalidDistributeInput,
  parseDistributeModeOrThrow,
  parseOperationIdOrThrow,
  parseOrThrow,
};
