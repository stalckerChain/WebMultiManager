const { v4: uuidv4 } = require('uuid');

function createProfileQueries(db) {
  const normalizeEmail = (email) => {
    if (typeof email !== 'string') return null;
    const normalized = email.trim().toLowerCase();
    return normalized || null;
  };
  const insert = db.prepare(`
    INSERT INTO profiles (id, number, name, proxy_id, fingerprint_seed, platform, user_agent, screen_resolution, hardware_cores, hardware_memory, extensions, tags, notes, timezone, email, email_password, twitter_username, twitter_password, twitter_auth_token, twitter_email, discord_username, discord_password, discord_token, discord_email, wallet_evm_address, wallet_sol_address, wallet_password, profile_path)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const getById = db.prepare('SELECT * FROM profiles WHERE id = ?');
  const getAll = db.prepare('SELECT * FROM profiles ORDER BY number');
  const getByStatus = db.prepare('SELECT * FROM profiles WHERE status = ?');
  const updateStatus = db.prepare('UPDATE profiles SET status = ? WHERE id = ?');
  const updatePid = db.prepare('UPDATE profiles SET pid = ? WHERE id = ?');
  const updateProxyId = db.prepare('UPDATE profiles SET proxy_id = ? WHERE id = ?');
  const deleteById = db.prepare('DELETE FROM profiles WHERE id = ?');
  const count = db.prepare('SELECT COUNT(*) as count FROM profiles');
  const findEmailOwner = db.prepare(`
    SELECT id, name FROM profiles
    WHERE email IS NOT NULL AND LOWER(TRIM(email)) = ?
    ORDER BY number, id LIMIT 1
  `);
  // WMM-20261011-07: canonical auto_NNN name max — GLOB pins the exact
  // 3-digit format so non-canonical names never inflate the counter.
  const maxAutoNumber = db.prepare(`
    SELECT max(CAST(substr(name, 6) AS INT)) AS max_num
    FROM profiles
    WHERE name GLOB 'auto_[0-9][0-9][0-9]'
  `);
  const assignEmail = db.prepare('UPDATE profiles SET email = ? WHERE id = ? AND (email IS NULL OR TRIM(email) = \'\')');

  const update = db.prepare(`
    UPDATE profiles SET
      name = COALESCE(?, name),
      proxy_id = ?,
      platform = COALESCE(?, platform),
      user_agent = COALESCE(?, user_agent),
      screen_resolution = COALESCE(?, screen_resolution),
      hardware_cores = COALESCE(?, hardware_cores),
      hardware_memory = COALESCE(?, hardware_memory),
      fingerprint_seed = COALESCE(?, fingerprint_seed),
      extensions = COALESCE(?, extensions),
      tags = COALESCE(?, tags),
      notes = COALESCE(?, notes),
      timezone = ?,
      email = ?,
      email_password = ?,
      twitter_username = ?,
      twitter_password = ?,
      twitter_auth_token = ?,
      twitter_email = ?,
      discord_username = ?,
      discord_password = ?,
      discord_token = ?,
      discord_email = ?,
      wallet_evm_address = ?,
      wallet_sol_address = ?,
      wallet_password = ?,
      profile_path = ?
    WHERE id = ?
  `);

  return {
    create(data) {
      const email = normalizeEmail(data.email);
      if (email) {
        const owner = findEmailOwner.get(email);
        if (owner) throw emailConflict(email, owner);
      }
      const id = uuidv4();
      const num = count.get().count + 1;
      insert.run(
        id,
        num,
        data.name,
        data.proxy_id || null,
        data.fingerprint_seed,
        data.platform,
        data.user_agent,
        data.screen_resolution,
        data.hardware_cores,
        data.hardware_memory,
        JSON.stringify(data.extensions || []),
        JSON.stringify(data.tags || []),
        data.notes || '',
        data.timezone || null,
        email,
        data.email_password || null,
        data.twitter_username || null,
        data.twitter_password || null,
        data.twitter_auth_token || null,
        data.twitter_email || null,
        data.discord_username || null,
        data.discord_password || null,
        data.discord_token || null,
        data.discord_email || null,
        data.wallet_evm_address || null,
        data.wallet_sol_address || null,
        data.wallet_password || null,
        data.profile_path || null
      );
      return getById.get(id);
    },

    // WMM-20261011-07 §7.1: batch-create N profiles with canonical
    // auto_%03d names allocated from the current max, inside ONE
    // transaction. Allocation + inserts are atomic, so concurrent runs
    // cannot produce duplicate names — a UNIQUE violation aborts the
    // transaction instead of silently renaming. Names continue from the
    // max canonical auto number; gaps are never backfilled.
    createBatchAuto(items) {
      if (!Array.isArray(items) || items.length === 0) throw new Error('createBatchAuto requires at least one item');
      const tx = db.transaction((batch) => {
        const row = maxAutoNumber.get();
        let next = (row && Number.isInteger(row.max_num) ? row.max_num : 0) + 1;
        let num = count.get().count + 1;
        const created = [];
        for (const data of batch) {
          const id = uuidv4();
          const name = `auto_${String(next).padStart(3, '0')}`;
          insert.run(
            id,
            num,
            name,
            data.proxy_id || null,
            data.fingerprint_seed,
            data.platform,
            data.user_agent,
            data.screen_resolution,
            data.hardware_cores,
            data.hardware_memory,
            JSON.stringify(data.extensions || []),
            JSON.stringify(data.tags || []),
            data.notes || '',
            data.timezone || null,
            null, // email — out of scope for this wizard (WMM-20261011-07)
            null,
            null, null, null, null, null, null, null, null,
            data.wallet_evm_address || null,
            data.wallet_sol_address || null,
            data.wallet_password || null,
            data.profile_path || null
          );
          created.push(getById.get(id));
          next += 1;
          num += 1;
        }
        return created;
      });
      return tx(items);
    },

    getById(id) {
      return getById.get(id);
    },

    getAll() {
      return getAll.all();
    },

    getByStatus(status) {
      return getByStatus.all(status);
    },

    updateStatus(id, status) {
      updateStatus.run(status, id);
      return getById.get(id);
    },

    updateProxyAssignments(assignments) {
      const tx = db.transaction((items) => {
        for (const item of items) {
          updateProxyId.run(item.proxy_id, item.id);
        }
      });
      tx(assignments);
    },

    updatePid(id, pid) {
      updatePid.run(pid, id);
      return getById.get(id);
    },

    delete(id) {
      return deleteById.run(id);
    },

    update(id, data) {
      // WMM-20260922-02 §5.2/§7: three-state update. `undefined` retains the
      // stored value, `null` clears a clearable column, any other value sets
      // it. COALESCE columns (name/platform/fingerprint/extensions/tags/
      // notes) already retain on null; `= ?` columns need the current value
      // merged in explicitly when the key is absent.
      const current = getById.get(id);
      if (!current) return null;
      const email = data.email === undefined ? current.email : normalizeEmail(data.email);
      if (email) {
        const owner = findEmailOwner.get(email);
        if (owner && owner.id !== id) throw emailConflict(email, owner);
      }
      const keep = (v, cur) => (v === undefined ? cur : v);
      update.run(
        data.name || null,
        data.proxy_id !== undefined ? data.proxy_id : current.proxy_id,
        data.platform || null,
        data.user_agent !== undefined ? data.user_agent : null,
        data.screen_resolution !== undefined ? data.screen_resolution : null,
        data.hardware_cores !== undefined ? data.hardware_cores : null,
        data.hardware_memory !== undefined ? data.hardware_memory : null,
        data.fingerprint_seed !== undefined ? data.fingerprint_seed : null,
        data.extensions ? JSON.stringify(data.extensions) : null,
        data.tags ? JSON.stringify(data.tags) : null,
        data.notes || null,
        data.timezone === undefined ? current.timezone : (data.timezone || null),
        email,
        keep(data.email_password !== undefined ? data.email_password : undefined, current.email_password),
        keep(data.twitter_username !== undefined ? data.twitter_username : undefined, current.twitter_username),
        keep(data.twitter_password !== undefined ? data.twitter_password : undefined, current.twitter_password),
        keep(data.twitter_auth_token !== undefined ? data.twitter_auth_token : undefined, current.twitter_auth_token),
        keep(data.twitter_email !== undefined ? data.twitter_email : undefined, current.twitter_email),
        keep(data.discord_username !== undefined ? data.discord_username : undefined, current.discord_username),
        keep(data.discord_password !== undefined ? data.discord_password : undefined, current.discord_password),
        keep(data.discord_token !== undefined ? data.discord_token : undefined, current.discord_token),
        keep(data.discord_email !== undefined ? data.discord_email : undefined, current.discord_email),
        keep(data.wallet_evm_address !== undefined ? data.wallet_evm_address : undefined, current.wallet_evm_address),
        keep(data.wallet_sol_address !== undefined ? data.wallet_sol_address : undefined, current.wallet_sol_address),
        keep(data.wallet_password !== undefined ? data.wallet_password : undefined, current.wallet_password),
        data.profile_path !== undefined ? data.profile_path : current.profile_path,
        id
      );
      return getById.get(id);
    },

    assignEmail(id, value) {
      const email = normalizeEmail(value);
      if (!email) throw new Error('Email обязателен');
      return db.transaction(() => {
        const profile = getById.get(id);
        if (!profile) return null;
        const current = normalizeEmail(profile.email);
        if (current === email) return profile;
        if (current) {
          const error = new Error('Email уже задан для профиля');
          error.code = 'PROFILE_EMAIL_ALREADY_SET';
          throw error;
        }
        const owner = findEmailOwner.get(email);
        if (owner && owner.id !== id) throw emailConflict(email, owner);
        assignEmail.run(email, id);
        return getById.get(id);
      })();
    },

    getEmailOwner(email) {
      const normalized = normalizeEmail(email);
      return normalized ? findEmailOwner.get(normalized) : null;
    },
  };
}

function emailConflict(email, owner) {
  const error = new Error('Email уже назначен другому профилю');
  error.code = 'EMAIL_ALREADY_ASSIGNED';
  error.details = { email, owner: { id: owner.id, name: owner.name } };
  return error;
}

function createProxyQueries(db) {
  function invalidProxyInput(message) {
    const err = new Error(message || 'Invalid proxy input');
    err.code = 'INVALID_PROXY_INPUT';
    return err;
  }

  // Both-or-neither for credential pairs (WMM-20260926-02 rev3 plaintext
  // model). undefined/undefined = absent (create) or unchanged (updateV1);
  // null/null = explicit clear; non-empty string pair = replace. Empty
  // strings are rejected (never treated as unchanged).
  function normalizeCredentialPair(username, password, { allowUnchanged }) {
    const uUndef = username === undefined;
    const pUndef = password === undefined;
    if (uUndef && pUndef) {
      return { mode: allowUnchanged ? 'unchanged' : 'none' };
    }
    if (username === null && password === null) return { mode: 'clear' };
    if (typeof username === 'string' && typeof password === 'string'
      && username.length > 0 && password.length > 0) {
      return { mode: 'replace', username, password };
    }
    throw invalidProxyInput('Username and password must both be present or absent');
  }

  const insert = db.prepare(`
    INSERT INTO proxies (type, host, port, username, password, proxy_rotation_url, location)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const getById = db.prepare('SELECT * FROM proxies WHERE id = ?');
  const getAll = db.prepare('SELECT * FROM proxies ORDER BY created_at');
  const updateLastIp = db.prepare('UPDATE proxies SET last_ip = ?, last_checked_at = CURRENT_TIMESTAMP WHERE id = ?');
  const updateActive = db.prepare('UPDATE proxies SET is_active = ? WHERE id = ?');
  const deleteById = db.prepare('DELETE FROM proxies WHERE id = ?');
  const findByHostPort = db.prepare('SELECT * FROM proxies WHERE LOWER(TRIM(host)) = ? AND port = ?');
  const getUsedIds = db.prepare('SELECT DISTINCT proxy_id FROM profiles WHERE proxy_id IS NOT NULL');
  const countRefs = db.prepare('SELECT COUNT(*) AS n FROM profiles WHERE proxy_id = ?');

  return {
    create(data) {
      const result = insert.run(
        data.type,
        data.host,
        data.port,
        data.username || null,
        data.password || null,
        data.proxy_rotation_url || null,
        data.location || null
      );
      const created = getById.get(result.lastInsertRowid);
      // v1 callers may request is_active=false at create time; legacy
      // callers never pass it and keep the schema default.
      if (data.is_active !== undefined && data.is_active !== null && !data.is_active) {
        updateActive.run(0, created.id);
        return getById.get(created.id);
      }
      return created;
    },

    getById(id) {
      return getById.get(id);
    },

    getAll() {
      return getAll.all();
    },

    getAllSafe() {
      return getAll.all().map(row => ({
        id: row.id,
        type: row.type,
        host: row.host,
        port: row.port,
        has_auth: !!(row.username || row.password),
        proxy_rotation_url: row.proxy_rotation_url,
        last_ip: row.last_ip,
        last_checked_at: row.last_checked_at,
        is_active: row.is_active,
        location: row.location,
        created_at: row.created_at,
        updated_at: row.updated_at,
      }));
    },

    // Owner DTO (WMM-20260926-02 rev3 §3.1): the authenticated owner of the
    // runtime receives their complete record including username/password.
    // This serializer is used only for the owner-scoped v1 responses, never
    // for logs, errors, events or cross-user output.
    toOwnerRecord(row) {
      if (!row || typeof row !== 'object' || row.id === undefined || row.id === null) return null;
      if (typeof row.type !== 'string' || typeof row.host !== 'string') return null;
      if (!Number.isInteger(row.port)) return null;
      return {
        id: row.id,
        type: row.type,
        host: row.host,
        port: row.port,
        username: typeof row.username === 'string' ? row.username : null,
        password: typeof row.password === 'string' ? row.password : null,
        has_auth: !!(row.username || row.password),
        is_active: row.is_active === 0 || row.is_active === false ? false : true,
        created_at: typeof row.created_at === 'string' ? row.created_at : null,
        updated_at: typeof row.updated_at === 'string' ? row.updated_at : null,
      };
    },

    countReferences(proxyId) {
      const row = countRefs.get(proxyId);
      return row ? row.n : 0;
    },

    updateLastIp(id, ip) {
      updateLastIp.run(ip, id);
      return getById.get(id);
    },

    updateActive(id, isActive) {
      updateActive.run(isActive ? 1 : 0, id);
      return getById.get(id);
    },

    updateLocation(id, location) {
      db.prepare('UPDATE proxies SET location = ? WHERE id = ?').run(location, id);
      return getById.get(id);
    },

    delete(id) {
      return deleteById.run(id);
    },

    findByHostPort(host, port) {
      return findByHostPort.get(host, port);
    },

    getUsedIds() {
      return getUsedIds.all().map(row => row.proxy_id);
    },

    update(id, data) {
      // Legacy desktop update: COALESCE semantics, one-sided credentials
      // allowed, rotation/location pass through. Server v1 uses updateV1.
      db.prepare(`
        UPDATE proxies
        SET type = COALESCE(?, type),
            host = COALESCE(?, host),
            port = COALESCE(?, port),
            username = COALESCE(?, username),
            password = COALESCE(?, password),
            proxy_rotation_url = COALESCE(?, proxy_rotation_url),
            is_active = COALESCE(?, is_active),
            location = COALESCE(?, location)
        WHERE id = ?
      `).run(
        data.type || null,
        data.host || null,
        data.port || null,
        data.username !== undefined ? data.username : null,
        data.password !== undefined ? data.password : null,
        data.proxy_rotation_url !== undefined ? data.proxy_rotation_url : null,
        data.is_active !== undefined ? (data.is_active ? 1 : 0) : null,
        data.location !== undefined ? data.location : null,
        id
      );
      return getById.get(id);
    },

    updateV1(id, data) {
      // WMM-20260926-02 rev3: server v1 update with plaintext pair
      // three-state semantics inside one transaction. Omitted credentials
      // keep stored values; an explicit non-empty pair replaces; explicit
      // null/null clears. One-sided or empty-string input rejects.
      const tx = db.transaction((proxyId, patch) => {
        const current = getById.get(proxyId);
        if (!current) return null;
        const pair = normalizeCredentialPair(patch.username, patch.password, { allowUnchanged: true });
        let username = current.username === undefined ? null : current.username;
        let password = current.password === undefined ? null : current.password;
        if (pair.mode === 'replace') {
          username = pair.username;
          password = pair.password;
        } else if (pair.mode === 'clear') {
          username = null;
          password = null;
        }
        db.prepare(`
          UPDATE proxies
          SET type = COALESCE(?, type),
              host = COALESCE(?, host),
              port = COALESCE(?, port),
              username = ?,
              password = ?,
              is_active = COALESCE(?, is_active)
          WHERE id = ?
        `).run(
          patch.type || null,
          patch.host || null,
          patch.port || null,
          username,
          password,
          patch.is_active !== undefined ? (patch.is_active ? 1 : 0) : null,
          proxyId
        );
        return getById.get(proxyId);
      });
      return tx(id, data);
    },
  };
}

function createCookieQueries(db) {
  const insert = db.prepare(`
    INSERT INTO cookies (profile_id, name, value, domain, path, expires, http_only, secure, same_site)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const getByProfileId = db.prepare('SELECT * FROM cookies WHERE profile_id = ?');
  const deleteByProfileId = db.prepare('DELETE FROM cookies WHERE profile_id = ?');
  const deleteById = db.prepare('DELETE FROM cookies WHERE profile_id = ? AND id = ?');

  return {
    import(profileId, cookies) {
      const insertMany = db.transaction((items) => {
        for (const cookie of items) {
          insert.run(
            profileId,
            cookie.name,
            cookie.value,
            cookie.domain,
            cookie.path || '/',
            cookie.expires || -1,
            cookie.httpOnly ? 1 : 0,
            cookie.secure ? 1 : 0,
            cookie.sameSite || 'Lax'
          );
        }
      });
      insertMany(cookies);
    },

    // WMM-20260928-02: atomic pending-queue replacement for the v1 import
    // path. The caller validates/normalizes every record before calling, so
    // a valid import swaps the whole queue in one transaction while an
    // invalid import never reaches this method and leaves the old queue
    // untouched.
    replaceQueue(profileId, cookies) {
      const swap = db.transaction((items) => {
        deleteByProfileId.run(profileId);
        for (const cookie of items) {
          insert.run(
            profileId,
            cookie.name,
            cookie.value,
            cookie.domain,
            cookie.path || '/',
            cookie.expires || -1,
            cookie.httpOnly ? 1 : 0,
            cookie.secure ? 1 : 0,
            cookie.sameSite || 'Lax'
          );
        }
      });
      swap(cookies || []);
      return { count: (cookies || []).length };
    },

    getByProfileId(profileId) {
      return getByProfileId.all(profileId);
    },

    deleteByProfileId(profileId) {
      return deleteByProfileId.run(profileId);
    },

    deleteByIds(profileId, ids) {
      if (!Array.isArray(ids) || ids.length === 0) return { changes: 0 };
      const tx = db.transaction((items) => {
        for (const id of items) {
          deleteById.run(profileId, id);
        }
      });
      tx(ids);
      return { changes: ids.length };
    },
  };
}

function createLogQueries(db) {
  const insert = db.prepare(`
    INSERT INTO profile_logs (profile_id, level, message, metadata)
    VALUES (?, ?, ?, ?)
  `);

  const getByProfileId = db.prepare(
    'SELECT * FROM profile_logs WHERE profile_id = ? ORDER BY created_at DESC LIMIT ?'
  );

  return {
    add(profileId, level, message, metadata = {}) {
      return insert.run(profileId, level, message, JSON.stringify(metadata));
    },

    getByProfileId(profileId, limit = 100) {
      return getByProfileId.all(profileId, limit);
    },
  };
}

function createSystemConfigQueries(db) {
  const get = db.prepare('SELECT value FROM system_config WHERE key = ?');
  const set = db.prepare('INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)');
  const del = db.prepare('DELETE FROM system_config WHERE key = ?');

  return {
    get(key) {
      const row = get.get(key);
      return row ? row.value : null;
    },

    set(key, value) {
      set.run(key, String(value));
    },

    delete(key) {
      del.run(key);
    },
  };
}


module.exports = {
  createProfileQueries,
  createProxyQueries,
  createCookieQueries,
  createLogQueries,
  createSystemConfigQueries,
};
