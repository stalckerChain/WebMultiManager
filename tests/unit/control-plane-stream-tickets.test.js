import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const cpDb = require('../../src/control-plane/db.js');
const users = require('../../src/control-plane/users.js');
const sessions = require('../../src/control-plane/sessions.js');
const tickets = require('../../src/control-plane/stream-tickets.js');

const PROFILE_UUID = '11111111-1111-4111-8111-111111111111';
const INSTANCE_UUID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';

let tmpDir;
let database;
let alice;
let session;
let sessionHash;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-stream-'));
  process.env.WEBMM_CP_DB_PATH = path.join(tmpDir, 'cp.db');
  database = cpDb.initControlPlaneDb();
  users.ensureBootstrapAdmin(database, {
    WEBMM_BOOTSTRAP_ADMIN_LOGIN: 'admin',
    WEBMM_BOOTSTRAP_ADMIN_PASSWORD: 'supersecure-password-1',
  });
  alice = users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
  session = sessions.createSession(database, { userId: alice.userId });
  sessionHash = sessions.sha256Hex(session.rawId);
});

afterEach(() => {
  try { cpDb.closeControlPlaneDb(); } catch { /* ignore */ }
  delete process.env.WEBMM_CP_DB_PATH;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

function makeTicket(overrides = {}) {
  return tickets.createStreamTicket(database, {
    userId: alice.userId,
    sessionHash,
    profileId: PROFILE_UUID,
    browserInstanceId: INSTANCE_UUID,
    ...overrides,
  });
}

function consume(token, overrides = {}) {
  return tickets.consumeStreamTicket(database, {
    token,
    userId: alice.userId,
    sessionHash,
    profileId: PROFILE_UUID,
    browserInstanceId: INSTANCE_UUID,
    ...overrides,
  });
}

describe('stream ticket tokens', () => {
  it('generates 32-byte base64url tokens without padding, unique per ticket', () => {
    const seen = new Set();
    for (let i = 0; i < 25; i += 1) {
      const token = tickets.generateTicketToken();
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(token).not.toContain('=');
      seen.add(token);
    }
    expect(seen.size).toBe(25);
  });

  it('formats and parses exactly one protocol value', () => {
    const token = tickets.generateTicketToken();
    expect(tickets.protocolForToken(token)).toBe(`webmm.stream.${token}`);
    expect(tickets.tokenFromProtocolHeader(`webmm.stream.${token}`)).toBe(token);
    expect(tickets.tokenFromProtocolHeader('')).toBeNull();
    expect(tickets.tokenFromProtocolHeader(`webmm.stream.${token}, webmm.stream.${token}`)).toBeNull();
    expect(tickets.tokenFromProtocolHeader('binary')).toBeNull();
    expect(tickets.tokenFromProtocolHeader('webmm.stream.short')).toBeNull();
    expect(tickets.tokenFromProtocolHeader(null)).toBeNull();
  });
});

describe('stream ticket repository', () => {
  it('stores only the token hash with an exact 60 s TTL', () => {
    const before = Date.now();
    const created = makeTicket({ nowMs: before });
    const row = database.prepare('SELECT * FROM cp_stream_tickets WHERE ticket_id = ?').get(created.ticketId);
    expect(row).toBeTruthy();
    // Hash-only: no plaintext token anywhere in the row.
    const dumped = JSON.stringify(row);
    expect(dumped).not.toContain(created.token);
    expect(row.token_hash).toBe(tickets.sha256Hex(created.token));
    expect(row.used_at).toBeNull();
    expect(row.revoked_at).toBeNull();
    expect(Date.parse(row.expires_at) - Date.parse(row.created_at)).toBe(tickets.STREAM_TICKET_TTL_MS);
    expect(tickets.STREAM_TICKET_TTL_MS).toBe(60 * 1000);
    expect(row.expires_at).toBe(created.expiresAt);
  });

  it('consumes exactly once: the first concurrent upgrade wins', () => {
    const created = makeTicket();
    const first = consume(created.token);
    expect(first).not.toBeNull();
    expect(first.ticketId).toBe(created.ticketId);
    expect(first.userId).toBe(alice.userId);
    // Replay of the same token is rejected even with identical binding.
    expect(consume(created.token)).toBeNull();
    expect(tickets.consumeStreamTicket(database, {
      token: created.token,
      userId: alice.userId,
      sessionHash,
      profileId: PROFILE_UUID,
      browserInstanceId: INSTANCE_UUID,
    })).toBeNull();
  });

  it('rejects unknown, expired and binding-mismatched tickets identically', () => {
    expect(consume('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')).toBeNull();
    const created = makeTicket();
    expect(consume(created.token, { userId: 'deadbeefdeadbeef' })).toBeNull();
    expect(consume(created.token, { sessionHash: '00'.repeat(32) })).toBeNull();
    expect(consume(created.token, { profileId: '33333333-3333-4333-8333-333333333333' })).toBeNull();
    expect(consume(created.token, { browserInstanceId: 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb' })).toBeNull();
    // The ticket is still unused after failed bindings.
    expect(consume(created.token)).not.toBeNull();
  });

  it('rejects expired tickets', () => {
    const created = makeTicket({ nowMs: Date.now() - 61 * 1000 });
    expect(consume(created.token)).toBeNull();
  });

  it('revokes session tickets on logout without touching other sessions', () => {
    const other = sessions.createSession(database, { userId: alice.userId });
    const otherHash = sessions.sha256Hex(other.rawId);
    const t1 = makeTicket();
    const t2 = tickets.createStreamTicket(database, {
      userId: alice.userId,
      sessionHash: otherHash,
      profileId: PROFILE_UUID,
      browserInstanceId: INSTANCE_UUID,
    });
    expect(tickets.revokeSessionTickets(database, sessionHash)).toBe(1);
    expect(consume(t1.token)).toBeNull();
    expect(tickets.consumeStreamTicket(database, {
      token: t2.token,
      userId: alice.userId,
      sessionHash: otherHash,
      profileId: PROFILE_UUID,
      browserInstanceId: INSTANCE_UUID,
    })).not.toBeNull();
  });

  it('revokes only the stopped instance tickets', () => {
    const otherInstance = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
    const t1 = makeTicket();
    const t2 = tickets.createStreamTicket(database, {
      userId: alice.userId,
      sessionHash,
      profileId: PROFILE_UUID,
      browserInstanceId: otherInstance,
    });
    expect(tickets.revokeInstanceTickets(database, { userId: alice.userId, browserInstanceId: INSTANCE_UUID })).toBe(1);
    expect(consume(t1.token)).toBeNull();
    expect(tickets.consumeStreamTicket(database, {
      token: t2.token,
      userId: alice.userId,
      sessionHash,
      profileId: PROFILE_UUID,
      browserInstanceId: otherInstance,
    })).not.toBeNull();
  });

  it('gateway consumption binds user+session and tolerates a same-session retry', () => {
    const now = Date.now();
    const created = makeTicket({ nowMs: now });
    const first = tickets.consumeStreamTicketForSession(database, {
      token: created.token,
      userId: alice.userId,
      sessionHash,
      nowMs: now,
    });
    expect(first).not.toBeNull();
    expect(first.ticketId).toBe(created.ticketId);
    expect(first.profileId).toBe(PROFILE_UUID);
    expect(first.browserInstanceId).toBe(INSTANCE_UUID);
    // Transparent retry of the identical upgrade by the same session within
    // the grace window succeeds instead of stranding the viewer.
    const retry = tickets.consumeStreamTicketForSession(database, {
      token: created.token,
      userId: alice.userId,
      sessionHash,
      nowMs: now + 5 * 1000,
    });
    expect(retry).not.toBeNull();
    expect(retry.ticketId).toBe(created.ticketId);
    // Past the grace window the consumed ticket is single-use again.
    expect(tickets.consumeStreamTicketForSession(database, {
      token: created.token,
      userId: alice.userId,
      sessionHash,
      nowMs: now + 30 * 1000,
    })).toBeNull();
    const other = makeTicket();
    expect(tickets.consumeStreamTicketForSession(database, {
      token: other.token,
      userId: alice.userId,
      sessionHash: '00'.repeat(32),
    })).toBeNull();
    expect(tickets.consumeStreamTicketForSession(database, {
      token: other.token,
      userId: 'deadbeefdeadbeef',
      sessionHash,
    })).toBeNull();
    // Still consumable by the rightful session after failed bindings.
    expect(tickets.consumeStreamTicketForSession(database, {
      token: other.token,
      userId: alice.userId,
      sessionHash,
    })).not.toBeNull();
  });

  it('cleans up only rows beyond the 24 h retention bound', () => {    const now = Date.now();
    const fresh = makeTicket({ nowMs: now });
    const recentExpired = makeTicket({ nowMs: now - 61 * 1000 });
    const ancient = makeTicket({ nowMs: now - 25 * 60 * 60 * 1000 });
    const removed = tickets.cleanupStreamTickets(database, now);
    expect(removed).toBe(1);
    expect(database.prepare('SELECT 1 FROM cp_stream_tickets WHERE ticket_id = ?').get(ancient.ticketId)).toBeUndefined();
    expect(database.prepare('SELECT 1 FROM cp_stream_tickets WHERE ticket_id = ?').get(fresh.ticketId)).toBeTruthy();
    expect(database.prepare('SELECT 1 FROM cp_stream_tickets WHERE ticket_id = ?').get(recentExpired.ticketId)).toBeTruthy();
    expect(tickets.STREAM_TICKET_RETENTION_MS).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
  });
});
