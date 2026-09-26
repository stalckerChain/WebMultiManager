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
  const { PROXY_ENC_VERSION, encryptProxyField, decryptProxyField } = require('./proxy-crypto');

  function invalidProxyInput(message) {
    const err = new Error(message || 'Invalid proxy input');
    err.code = 'INVALID_PROXY_INPUT';
    return err;
  }

  // Both-or-neither for credential pairs. undefined/undefined = no
  // credentials (create) or unchanged (update with allowUnchanged);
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

  function encryptPair(username, password) {
    // Throws INVALID_DATA_ENCRYPTION_KEY fail-closed when the deployment key
    // is missing/malformed/short. Never writes plaintext on failure.
    return {
      usernameEnc: encryptProxyField(username),
      passwordEnc: encryptProxyField(password),
    };
  }

  // Legacy desktop insert: plaintext credentials, rotation URL and location
  // pass through exactly as the inherited router/tests expect. This path is
  // desktop material only; the versioned server runtime uses insertSecure.
  const insertLegacy = db.prepare(`
    INSERT INTO proxies (type, host, port, username, password, proxy_rotation_url, location)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  // WMM-20260926-02 server insert: credentials are encrypted, plaintext
  // legacy columns stay NULL, rotation/location are never stored.
  const insertSecure = db.prepare(`
    INSERT INTO proxies (type, host, port, username, password, username_enc, password_enc, enc_version, proxy_rotation_url, location, is_active)
    VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, NULL, NULL, ?)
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
      const result = insertLegacy.run(
        data.type,
        data.host,
        data.port,
        data.username || null,
        data.password || null,
        data.proxy_rotation_url || null,
        data.location || null
      );
      return getById.get(result.lastInsertRowid);
    },

    createSecure(data) {
      const pair = normalizeCredentialPair(data.username, data.password, { allowUnchanged: false });
      let usernameEnc = null;
      let passwordEnc = null;
      let encVersion = null;
      if (pair.mode === 'none') {
        // No credentials: all four columns stay NULL via the INSERT.
      } else if (pair.mode === 'replace') {
        const enc = encryptPair(pair.username, pair.password);
        usernameEnc = enc.usernameEnc;
        passwordEnc = enc.passwordEnc;
        encVersion = PROXY_ENC_VERSION;
      }
      const result = insertSecure.run(
        data.type,
        data.host,
        data.port,
        usernameEnc,
        passwordEnc,
        encVersion,
        data.is_active === undefined || data.is_active === null ? 1 : (data.is_active ? 1 : 0)
      );
      return getById.get(result.lastInsertRowid);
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
        has_auth: !!(row.username_enc || row.password_enc || row.username || row.password),
        proxy_rotation_url: row.proxy_rotation_url,
        last_ip: row.last_ip,
        last_checked_at: row.last_checked_at,
        is_active: row.is_active,
        location: row.location,
        created_at: row.created_at,
        updated_at: row.updated_at,
      }));
    },

    hasProxyAuth(row) {
      if (!row || typeof row !== 'object') return false;
      return !!(row.username_enc || row.password_enc || row.username || row.password);
    },

    // Internal credential access only. Decrypts inside the trusted runtime
    // immediately before use. Fail-closed: encrypted rows need a usable data
    // key; legacy plaintext rows are never returned or launched (caller must
    // re-save credentials through an authenticated update, which encrypts).
    getProxyAuth(row) {
      if (!row || typeof row !== 'object') throw invalidProxyInput('Proxy not found');
      if (row.username_enc || row.password_enc) {
        try {
          return {
            username: row.username_enc ? decryptProxyField(row.username_enc) : null,
            password: row.password_enc ? decryptProxyField(row.password_enc) : null,
          };
        } catch (err) {
          if (err && err.code === 'INVALID_DATA_ENCRYPTION_KEY') throw err;
          const blocked = new Error('Proxy credentials are unavailable');
          blocked.code = 'PROXY_CRYPTO_ERROR';
          throw blocked;
        }
      }
      if (row.username || row.password) {
        const blocked = new Error('Legacy proxy credentials require explicit re-save before use');
        blocked.code = 'PROXY_LEGACY_AUTH_BLOCKED';
        throw blocked;
      }
      return { username: null, password: null };
    },

    // Credential-free server-computed proxy URL for browser argv and logs.
    proxyUrlWithoutAuth(row) {
      if (!row || typeof row !== 'object') throw invalidProxyInput('Proxy not found');
      return `${row.type}://${row.host}:${row.port}`;
    },

    toSafeRecord(row) {
      if (!row || typeof row !== 'object' || row.id === undefined || row.id === null) return null;
      if (typeof row.type !== 'string' || typeof row.host !== 'string') return null;
      if (!Number.isInteger(row.port)) return null;
      return {
        id: row.id,
        type: row.type,
        host: row.host,
        port: row.port,
        has_auth: !!(row.username_enc || row.password_enc || row.username || row.password),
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
      // allowed, rotation/location pass through. Server v1 uses updateSecure.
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

    updateSecure(id, data) {
      // WMM-20260926-02: three-state credential semantics run inside one
      // transaction with the row read. Explicit credential replacement
      // encrypts the new pair and clears legacy plaintext atomically; an
      // explicit clear nulls all four columns. Unrelated updates never touch
      // stored credentials and never bulk-migrate legacy rows.
      const tx = db.transaction((proxyId, patch) => {
        const current = getById.get(proxyId);
        if (!current) return null;
        const pair = normalizeCredentialPair(patch.username, patch.password, { allowUnchanged: true });
        let usernameEnc = current.username_enc || null;
        let passwordEnc = current.password_enc || null;
        let encVersion = current.enc_version === undefined ? null : current.enc_version;
        let legacyUsername = current.username === undefined ? null : current.username;
        let legacyPassword = current.password === undefined ? null : current.password;
        if (pair.mode === 'replace') {
          const enc = encryptPair(pair.username, pair.password);
          usernameEnc = enc.usernameEnc;
          passwordEnc = enc.passwordEnc;
          encVersion = PROXY_ENC_VERSION;
          legacyUsername = null;
          legacyPassword = null;
        } else if (pair.mode === 'clear') {
          usernameEnc = null;
          passwordEnc = null;
          encVersion = null;
          legacyUsername = null;
          legacyPassword = null;
        }
        db.prepare(`
          UPDATE proxies
          SET type = COALESCE(?, type),
              host = COALESCE(?, host),
              port = COALESCE(?, port),
              username = ?,
              password = ?,
              username_enc = ?,
              password_enc = ?,
              enc_version = ?,
              is_active = COALESCE(?, is_active)
          WHERE id = ?
        `).run(
          patch.type || null,
          patch.host || null,
          patch.port || null,
          legacyUsername,
          legacyPassword,
          usernameEnc,
          passwordEnc,
          encVersion,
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

function createProjectQueries(db) {
  const insert = db.prepare(`
    INSERT INTO projects (name, display_name, module_path, class_name, is_active, default_config)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const getByNameStmt = db.prepare('SELECT * FROM projects WHERE name = ?');
  const getAllStmt = db.prepare('SELECT * FROM projects ORDER BY name');
  const getActiveStmt = db.prepare('SELECT * FROM projects WHERE is_active = 1 ORDER BY name');
  const deleteByName = db.prepare('DELETE FROM projects WHERE name = ?');
  const updateStmt = db.prepare(`
    UPDATE projects SET
      display_name = COALESCE(?, display_name),
      module_path = COALESCE(?, module_path),
      class_name = COALESCE(?, class_name),
      is_active = COALESCE(?, is_active),
      default_config = COALESCE(?, default_config),
      updated_at = CURRENT_TIMESTAMP
    WHERE name = ?
  `);

  return {
    sync(projects) {
      const syncTx = db.transaction((items) => {
        const existing = getAllStmt.all().map(r => r.name);
        const incoming = items.map(i => i.name);

        // Деактивируем проекты, которых больше нет в файлах
        for (const name of existing) {
          if (!incoming.includes(name)) {
            updateStmt.run(null, null, null, 0, null, name);
          }
        }

        // Добавляем или обновляем новые проекты
        for (const item of items) {
          const existingRow = getByNameStmt.get(item.name);
          if (existingRow) {
            // Preserve is_active flag if not provided in sync data
            const isActive = item.is_active !== undefined ? (item.is_active ? 1 : 0) : existingRow.is_active;
            updateStmt.run(
              item.display_name || null,
              item.module_path || null,
              item.class_name || null,
              isActive,
              item.default_config || null,
              item.name
            );
          } else {
            const isActive = item.is_active !== undefined ? (item.is_active ? 1 : 0) : 1;
            insert.run(
              item.name,
              item.display_name || '',
              item.module_path || '',
              item.class_name || '',
              isActive,
              item.default_config || '{}'
            );
          }
        }
      });
      syncTx(projects);
    },

    getAll() {
      return getAllStmt.all();
    },

    getByName(name) {
      return getByNameStmt.get(name);
    },

    update(name, data) {
      updateStmt.run(
        data.display_name !== undefined ? data.display_name : null,
        data.module_path !== undefined ? data.module_path : null,
        data.class_name !== undefined ? data.class_name : null,
        data.is_active !== undefined ? (data.is_active ? 1 : 0) : null,
        data.default_config !== undefined ? data.default_config : null,
        name
      );
      return getByNameStmt.get(name);
    },

    getActive() {
      return getActiveStmt.all();
    },

    delete(name) {
      const deleteTx = db.transaction((projectName) => {
        db.prepare('DELETE FROM project_profile_config WHERE project_name = ?').run(projectName);
        db.prepare('DELETE FROM run_tasks WHERE project_name = ?').run(projectName);
        deleteByName.run(projectName);
      });
      deleteTx(name);
    },
  };
}

function createMatrixQueries(db) {
  const getAllStmt = db.prepare('SELECT * FROM project_profile_config ORDER BY project_name, profile_id');
  const getByProjectStmt = db.prepare('SELECT * FROM project_profile_config WHERE project_name = ?');
  const getByProfileStmt = db.prepare('SELECT * FROM project_profile_config WHERE profile_id = ?');
  const getEnabledStmt = db.prepare('SELECT * FROM project_profile_config WHERE is_enabled = 1');
  const upsert = db.prepare(`
    INSERT INTO project_profile_config (project_name, profile_id, is_enabled, config_override)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(project_name, profile_id) DO UPDATE SET
      is_enabled = excluded.is_enabled,
      config_override = COALESCE(excluded.config_override, project_profile_config.config_override)
  `);

  return {
    getAll() {
      return getAllStmt.all();
    },

    batchUpdate(entries) {
      const batchTx = db.transaction((items) => {
        for (const entry of items) {
          upsert.run(
            entry.project_name,
            entry.profile_id,
            entry.is_enabled !== undefined ? (entry.is_enabled ? 1 : 0) : 0,
            entry.config_override || '{}'
          );
        }
      });
      batchTx(entries);
    },

    getByProject(projectName) {
      return getByProjectStmt.all(projectName);
    },

    getByProfile(profileId) {
      return getByProfileStmt.all(profileId);
    },

    getEnabledPairs() {
      return getEnabledStmt.all();
    },
  };
}

function createRunQueries(db) {
  const insert = db.prepare(`
    INSERT INTO runs (id, name, status, parallel_limit, total_tasks, completed_tasks, success_tasks, failed_tasks, started_at, completed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const getByIdStmt = db.prepare('SELECT * FROM runs WHERE id = ?');
  const getAllStmt = db.prepare('SELECT * FROM runs ORDER BY created_at DESC LIMIT ? OFFSET ?');
  const countAll = db.prepare('SELECT COUNT(*) as total FROM runs');
  const updateStatusStmt = db.prepare('UPDATE runs SET status = ?, started_at = COALESCE(?, started_at), completed_at = COALESCE(?, completed_at) WHERE id = ?');
  const incrementCompletedStmt = db.prepare(`
    UPDATE runs SET
      completed_tasks = completed_tasks + 1,
      success_tasks = success_tasks + CASE WHEN ? THEN 1 ELSE 0 END,
      failed_tasks = failed_tasks + CASE WHEN ? THEN 0 ELSE 1 END
    WHERE id = ?
  `);
  const insertTaskStmt = db.prepare(`
    INSERT INTO run_tasks (run_id, project_name, profile_id, status, exit_code, log_file_path, attempts, started_at, completed_at)
    VALUES (?, ?, ?, 'pending', NULL, NULL, NULL, NULL, NULL)
  `);
  const updateParallelLimitStmt = db.prepare('UPDATE runs SET parallel_limit = ? WHERE id = ?');

  return {
    create(data) {
      const id = data.id || uuidv4();
      insert.run(
        id,
        data.name || '',
        data.status || 'pending',
        data.parallel_limit || 2,
        data.total_tasks || 0,
        data.completed_tasks || 0,
        data.success_tasks || 0,
        data.failed_tasks || 0,
        data.started_at || null,
        data.completed_at || null
      );
      return getByIdStmt.get(id);
    },

    getById(id) {
      return getByIdStmt.get(id);
    },

    getAll(page = 1, limit = 20) {
      const offset = (page - 1) * limit;
      const items = getAllStmt.all(limit, offset);
      const { total } = countAll.get();
      return { items, total, page, limit };
    },

    updateStatus(id, status, startedAt = null, completedAt = null) {
      updateStatusStmt.run(status, startedAt, completedAt, id);
      return getByIdStmt.get(id);
    },

    incrementCompleted(id, success) {
      incrementCompletedStmt.run(success ? 1 : 0, success ? 1 : 0, id);
    },

    updateParallelLimit(id, limit) {
      updateParallelLimitStmt.run(limit, id);
      return getByIdStmt.get(id);
    },

    createWithTasks(data, pairs) {
      const tx = db.transaction((runData, taskPairs) => {
        const id = runData.id || uuidv4();
        insert.run(
          id,
          runData.name || '',
          'pending',
          runData.parallel_limit || 1,
          taskPairs.length,
          0,
          0,
          0,
          null,
          null
        );
        for (const pair of taskPairs) {
          insertTaskStmt.run(id, pair.project_name, pair.profile_id);
        }
        return getByIdStmt.get(id);
      });
      return tx(data, pairs);
    },
  };
}

function createRunTaskQueries(db) {
  const insert = db.prepare(`
    INSERT INTO run_tasks (run_id, project_name, profile_id, status, exit_code, log_file_path, attempts, started_at, completed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const getByRunIdStmt = db.prepare(`
    SELECT run_tasks.*, profiles.name AS profile_name
    FROM run_tasks
    LEFT JOIN profiles ON run_tasks.profile_id = profiles.id
    WHERE run_tasks.run_id = ?
  `);
  const getByProfileStmt = db.prepare('SELECT * FROM run_tasks WHERE run_id = ? AND profile_id = ?');
  const updateStatusStmt = db.prepare(`
    UPDATE run_tasks SET status = ?, exit_code = ?, log_file_path = COALESCE(?, log_file_path), attempts = COALESCE(?, attempts), error_message = COALESCE(?, error_message), completed_at = CASE WHEN ? IS NOT NULL THEN CURRENT_TIMESTAMP ELSE completed_at END
    WHERE id = ?
  `);
  const getByIdStmt = db.prepare('SELECT * FROM run_tasks WHERE id = ?');
  const getRetryPairsStmt = db.prepare(`
    SELECT project_name, profile_id FROM run_tasks WHERE run_id = ? AND status != 'success'
  `);
  const getAllPairsStmt = db.prepare(`
    SELECT project_name, profile_id FROM run_tasks WHERE run_id = ?
  `);

  return {
    batchInsert(runId, pairs) {
      const ids = [];
      const batchTx = db.transaction((items) => {
        for (const pair of items) {
          const result = insert.run(
            runId,
            pair.project_name,
            pair.profile_id,
            'pending',
            null, null, null, null, null
          );
          ids.push(result.lastInsertRowid);
        }
        // Обновляем total_tasks в runs
        db.prepare('UPDATE runs SET total_tasks = (SELECT COUNT(*) FROM run_tasks WHERE run_id = ?) WHERE id = ?').run(runId, runId);
      });
      batchTx(pairs);
      return ids;
    },

    getByRunId(runId) {
      return getByRunIdStmt.all(runId);
    },

    getRetryPairs(runId) {
      return getRetryPairsStmt.all(runId);
    },

    getAllPairs(runId) {
      return getAllPairsStmt.all(runId);
    },

    updateStatus(id, status, exitCode = null, logPath = null, attempts = null, errorMessage = null) {
      updateStatusStmt.run(status, exitCode, logPath, attempts, errorMessage, status === 'success' || status === 'failed' ? 1 : null, id);
      return getByIdStmt.get(id);
    },

    getByProfile(runId, profileId) {
      return getByProfileStmt.all(runId, profileId);
    },
  };
}

function createScheduleQueries(db) {
  const insertSchedule = db.prepare(`
    INSERT INTO schedules (id, name, template_run_id, time_of_day, days_of_week, is_active)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const getByIdStmt = db.prepare('SELECT * FROM schedules WHERE id = ?');
  const getAllStmt = db.prepare('SELECT * FROM schedules ORDER BY created_at DESC');
  const getActiveStmt = db.prepare('SELECT * FROM schedules WHERE is_active = 1');
  const updateStmt = db.prepare(`
    UPDATE schedules SET
      name = COALESCE(?, name),
      time_of_day = COALESCE(?, time_of_day),
      days_of_week = COALESCE(?, days_of_week),
      is_active = COALESCE(?, is_active),
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `);
  const deleteById = db.prepare('DELETE FROM schedules WHERE id = ?');
  const getNextRunStmt = db.prepare(`
    SELECT * FROM scheduled_runs WHERE schedule_id = ? AND status = 'scheduled' ORDER BY planned_start_at ASC LIMIT 1
  `);

  function enrich(schedule) {
    if (!schedule) return null;
    const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(schedule.template_run_id);
    const parallel_limit = run ? run.parallel_limit : null;
    const total_tasks = run ? (run.total_tasks ?? 0) : 0;
    const next = getNextRunStmt.get(schedule.id);
    let daysParsed = [];
    try { daysParsed = JSON.parse(schedule.days_of_week); } catch (_e) { /* ignore */ }
    return {
      id: schedule.id,
      name: schedule.name,
      template_run_id: schedule.template_run_id,
      time_of_day: schedule.time_of_day,
      days_of_week: daysParsed,
      is_active: !!schedule.is_active,
      parallel_limit,
      total_tasks,
      next_scheduled_run: next ? {
        id: next.id,
        planned_start_at: next.planned_start_at,
        status: next.status,
      } : null,
      created_at: schedule.created_at,
      updated_at: schedule.updated_at,
    };
  }

  return {
    create(data) {
      const id = data.id || uuidv4();
      insertSchedule.run(id, data.name, data.template_run_id, data.time_of_day, JSON.stringify(data.days_of_week), data.is_active ? 1 : 0);
      return getByIdStmt.get(id);
    },

    createWithTemplate(data, pairs) {
      const tx = db.transaction((schedData, taskPairs) => {
        const templateId = uuidv4();
        // create template run
        db.prepare(`
          INSERT INTO runs (id, name, status, parallel_limit, total_tasks, completed_tasks, success_tasks, failed_tasks, started_at, completed_at)
          VALUES (?, ?, 'template', ?, ?, 0, 0, 0, NULL, NULL)
        `).run(templateId, schedData.name || 'Template', schedData.parallel_limit || 2, taskPairs.length);
        for (const pair of taskPairs) {
          db.prepare(`INSERT INTO run_tasks (run_id, project_name, profile_id, status) VALUES (?, ?, ?, 'pending')`).run(templateId, pair.project_name, pair.profile_id);
        }
        const schedId = schedData.id || uuidv4();
        insertSchedule.run(schedId, schedData.name, templateId, schedData.time_of_day, JSON.stringify(schedData.days_of_week), schedData.is_active ? 1 : 0);
        return { schedule: getByIdStmt.get(schedId), templateRunId: templateId };
      });
      return tx(data, pairs);
    },

    getById(id) {
      const row = getByIdStmt.get(id);
      return row ? enrich(row) : null;
    },

    getByIdRaw(id) {
      return getByIdStmt.get(id);
    },

    getAll() {
      return getAllStmt.all().map(enrich);
    },

    getActive() {
      return getActiveStmt.all().map(enrich);
    },

    update(id, data) {
      const existing = getByIdStmt.get(id);
      if (!existing) return null;
      let daysStr = null;
      if (data.days_of_week !== undefined) daysStr = JSON.stringify(data.days_of_week);
      updateStmt.run(
        data.name !== undefined ? data.name : null,
        data.time_of_day !== undefined ? data.time_of_day : null,
        daysStr,
        data.is_active !== undefined ? (data.is_active ? 1 : 0) : null,
        id
      );
      if (data.parallel_limit !== undefined) {
        db.prepare('UPDATE runs SET parallel_limit = ? WHERE id = ?').run(data.parallel_limit, existing.template_run_id);
      }
      // if time/days changed and active, caller handles future slot regeneration
      return this.getById(id);
    },

    delete(id) {
      const schedule = getByIdStmt.get(id);
      if (!schedule) return null;
      const tx = db.transaction(() => {
        // Check processing exists -> should be prevented by API layer, but double-check
        const processing = db.prepare("SELECT id FROM scheduled_runs WHERE schedule_id = ? AND status = 'processing' LIMIT 1").get(id);
        if (processing) throw new Error('processing exists');
        // Future scheduled -> delete
        db.prepare("DELETE FROM scheduled_runs WHERE schedule_id = ? AND status = 'scheduled'").run(id);
        // Historical missed -> dismissed
        db.prepare("UPDATE scheduled_runs SET status = 'dismissed' WHERE schedule_id = ? AND status = 'missed'").run(id);
        // Delete template run (cascades run_tasks)
        db.prepare('DELETE FROM runs WHERE id = ?').run(schedule.template_run_id);
        // Delete schedule (cascades remaining scheduled_runs except those with FK to runs? but scheduled_runs cascade)
        deleteById.run(id);
      });
      tx();
      return schedule;
    },

    replaceTemplateTasks(id, pairs) {
      const tx = db.transaction((scheduleId, taskPairs) => {
        const sched = getByIdStmt.get(scheduleId);
        if (!sched) throw new Error('Schedule not found');
        db.prepare('DELETE FROM run_tasks WHERE run_id = ?').run(sched.template_run_id);
        const ins = db.prepare(`INSERT INTO run_tasks (run_id, project_name, profile_id, status) VALUES (?, ?, ?, 'pending')`);
        for (const pair of taskPairs) {
          ins.run(sched.template_run_id, pair.project_name, pair.profile_id);
        }
        db.prepare('UPDATE runs SET total_tasks = ? WHERE id = ?').run(taskPairs.length, sched.template_run_id);
      });
      tx(id, pairs);
      const row = getByIdStmt.get(id);
      return row ? enrich(row) : null;
    },

    getAllRaw() {
      return getAllStmt.all();
    },
  };
}

function createScheduledRunQueries(db) {
  const insert = db.prepare(`
    INSERT INTO scheduled_runs (id, schedule_id, planned_start_at, status, actual_run_id, attempt_count, last_error, last_error_at, next_retry_at, claimed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const getByIdStmt = db.prepare('SELECT * FROM scheduled_runs WHERE id = ?');
  const getByScheduleStmt = db.prepare('SELECT * FROM scheduled_runs WHERE schedule_id = ? ORDER BY planned_start_at ASC');
  const getMissedStmt = db.prepare("SELECT * FROM scheduled_runs WHERE status = 'missed' ORDER BY planned_start_at DESC");
  const getByStatusStmt = db.prepare('SELECT * FROM scheduled_runs WHERE status = ? ORDER BY planned_start_at ASC');
  const countByScheduleAndPlanned = db.prepare('SELECT id FROM scheduled_runs WHERE schedule_id = ? AND planned_start_at = ?');
  const getProcessingStmt = db.prepare("SELECT * FROM scheduled_runs WHERE status = 'processing'");
  const getRunExistsStmt = db.prepare('SELECT id FROM runs WHERE id = ?');
  const updateExecutedStmt = db.prepare("UPDATE scheduled_runs SET status = 'executed' WHERE id = ?");
  const updateMissedInterruptedStmt = db.prepare("UPDATE scheduled_runs SET status = 'missed', last_error = 'interrupted by restart', last_error_at = ? WHERE id = ?");
  const getOverdueStmt = db.prepare("SELECT * FROM scheduled_runs WHERE status = 'scheduled' AND planned_start_at < ?");
  const updateMissedByIdStmt = db.prepare("UPDATE scheduled_runs SET status = 'missed' WHERE id = ?");
  const hasFutureSlotStmt = db.prepare("SELECT id FROM scheduled_runs WHERE schedule_id = ? AND status = 'scheduled' LIMIT 1");
  const hasProcessingStmt = db.prepare("SELECT id FROM scheduled_runs WHERE schedule_id = ? AND status = 'processing' LIMIT 1");
  const revertToMissedStmt = db.prepare("UPDATE scheduled_runs SET status='missed', last_error=?, last_error_at=? WHERE id=?");
  const getTemplateTasksStmt = db.prepare('SELECT project_name, profile_id FROM run_tasks WHERE run_id = ?');
  const getProjectActiveStmt = db.prepare('SELECT is_active FROM projects WHERE name = ?');
  const getProfileExistsForTemplateStmt = db.prepare('SELECT id FROM profiles WHERE id = ?');
  const updateFailedNoTasksStmt = db.prepare("UPDATE scheduled_runs SET status = 'failed', last_error = 'template has no valid tasks', last_error_at = ? WHERE id = ?");
  const getTemplateRunStmt = db.prepare('SELECT * FROM runs WHERE id = ?');
  const insertRunWithLimitStmt = db.prepare(`
    INSERT INTO runs (id, name, status, parallel_limit, total_tasks, completed_tasks, success_tasks, failed_tasks)
    VALUES (?, ?, 'pending', ?, ?, 0, 0, 0)
  `);
  const insertRunTaskPendingStmt = db.prepare(`INSERT INTO run_tasks (run_id, project_name, profile_id, status) VALUES (?, ?, ?, 'pending')`);
  const updateExecutedWithRunIdStmt = db.prepare("UPDATE scheduled_runs SET actual_run_id = ?, status = 'executed' WHERE id = ?");

  return {
    create(data) {
      const id = data.id || uuidv4();
      insert.run(
        id,
        data.schedule_id,
        data.planned_start_at,
        data.status || 'scheduled',
        data.actual_run_id || null,
        data.attempt_count || 0,
        data.last_error || null,
        data.last_error_at || null,
        data.next_retry_at || null,
        data.claimed_at || null
      );
      return getByIdStmt.get(id);
    },

    getById(id) {
      return getByIdStmt.get(id);
    },

    getByScheduleId(scheduleId) {
      return getByScheduleStmt.all(scheduleId);
    },

    getMissed() {
      return getMissedStmt.all();
    },

    getByStatus(status) {
      return getByStatusStmt.all(status);
    },

    getAll() {
      return db.prepare('SELECT * FROM scheduled_runs ORDER BY planned_start_at DESC').all();
    },

    exists(scheduleId, plannedStartAt) {
      return !!countByScheduleAndPlanned.get(scheduleId, plannedStartAt);
    },

    claim(id) {
      const now = new Date().toISOString();
      const res = db.prepare(`
        UPDATE scheduled_runs SET status = 'processing', claimed_at = ?, attempt_count = attempt_count
        WHERE id = ? AND status = 'scheduled'
      `).run(now, id);
      if (res.changes === 0) return null;
      return getByIdStmt.get(id);
    },

    claimDue(plannedBefore) {
      // Find due scheduled runs with next_retry handling
      const due = db.prepare(`
        SELECT * FROM scheduled_runs
        WHERE status = 'scheduled' AND planned_start_at <= ?
          AND (next_retry_at IS NULL OR next_retry_at <= ?)
        ORDER BY planned_start_at ASC
      `).all(plannedBefore, plannedBefore);
      const claimed = [];
      for (const row of due) {
        const c = this.claim(row.id);
        if (c) claimed.push(c);
      }
      // Also handle retry for processing with next_retry_at? Actually retry is processing->scheduled with next_retry_at, so same query covers scheduled retry
      return claimed;
    },

    markExecuted(id, actualRunId) {
      db.prepare(`
        UPDATE scheduled_runs SET status = 'executed', actual_run_id = ?, claimed_at = COALESCE(claimed_at, CURRENT_TIMESTAMP)
        WHERE id = ? AND status = 'processing'
      `).run(actualRunId, id);
      return getByIdStmt.get(id);
    },

    markFailed(id, error) {
      const now = new Date().toISOString();
      db.prepare(`
        UPDATE scheduled_runs SET status = 'failed', last_error = ?, last_error_at = ?
        WHERE id = ? AND status = 'processing'
      `).run(String(error).slice(0, 1000), now, id);
      return getByIdStmt.get(id);
    },

    markRetryOrFailed(id, error) {
      const row = getByIdStmt.get(id);
      if (!row) return null;
      const now = new Date().toISOString();
      const nextAttempt = (row.attempt_count || 0) + 1;
      if (nextAttempt >= 3) {
        return this.markFailed(id, error);
      }
      const delays = [1, 5, 15]; // minutes for attempts 1,2,3
      const delayMin = delays[nextAttempt - 1] || 15;
      const nextRetry = new Date(Date.now() + delayMin * 60 * 1000).toISOString();
      db.prepare(`
        UPDATE scheduled_runs SET status = 'scheduled', attempt_count = ?, last_error = ?, last_error_at = ?, next_retry_at = ?
        WHERE id = ?
      `).run(nextAttempt, String(error).slice(0, 1000), now, nextRetry, id);
      return getByIdStmt.get(id);
    },

    markMissed(id, error) {
      const now = new Date().toISOString();
      db.prepare(`
        UPDATE scheduled_runs SET status = 'missed', last_error = COALESCE(?, last_error), last_error_at = ?
        WHERE id = ?
      `).run(error ? String(error).slice(0, 1000) : null, now, id);
      return getByIdStmt.get(id);
    },

    dismiss(id) {
      const res = db.prepare(`
        UPDATE scheduled_runs SET status = 'dismissed' WHERE id = ? AND status = 'missed'
      `).run(id);
      if (res.changes === 0) return null;
      return getByIdStmt.get(id);
    },

    executeMissedToProcessing(id) {
      const res = db.prepare(`
        UPDATE scheduled_runs SET status = 'processing', claimed_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status = 'missed'
      `).run(id);
      if (res.changes === 0) return null;
      return getByIdStmt.get(id);
    },

    updatePlannedAsMissed(scheduleId, plannedStartAt) {
      // used at startup to create missed slots that didn't exist
      const id = uuidv4();
      try {
        insert.run(id, scheduleId, plannedStartAt, 'missed', null, 0, null, null, null, null);
        return getByIdStmt.get(id);
      } catch (e) {
        if (String(e.message).includes('UNIQUE')) return null;
        throw e;
      }
    },

    createFutureSlot(scheduleId, plannedStartAt) {
      if (this.exists(scheduleId, plannedStartAt)) return null;
      return this.create({ schedule_id: scheduleId, planned_start_at: plannedStartAt, status: 'scheduled' });
    },

    deleteFutureSlots(scheduleId) {
      return db.prepare("DELETE FROM scheduled_runs WHERE schedule_id = ? AND status = 'scheduled'").run(scheduleId);
    },

    markScheduledAsMissedIfOverdue(nowIso) {
      const overdue = getOverdueStmt.all(nowIso);
      for (const row of overdue) {
        updateMissedByIdStmt.run(row.id);
      }
      return overdue.length;
    },

    hasFutureSlot(scheduleId) {
      return !!hasFutureSlotStmt.get(scheduleId);
    },

    hasProcessing(scheduleId) {
      return !!hasProcessingStmt.get(scheduleId);
    },

    revertToMissed(id, error) {
      const now = new Date().toISOString();
      revertToMissedStmt.run(String(error).slice(0, 1000), now, id);
      return getByIdStmt.get(id);
    },

    recoverProcessing() {
      const processing = getProcessingStmt.all();
      const results = [];
      for (const row of processing) {
        if (row.actual_run_id) {
          const runExists = getRunExistsStmt.get(row.actual_run_id);
          if (runExists) {
            updateExecutedStmt.run(row.id);
            results.push({ id: row.id, to: 'executed' });
            continue;
          }
        }
        const now = new Date().toISOString();
        updateMissedInterruptedStmt.run(now, row.id);
        results.push({ id: row.id, to: 'missed' });
      }
      return results;
    },

    createRunFromTemplateAtomically(scheduledRunId, templateRunId) {
      const tx = db.transaction(() => {
        const scheduled = getByIdStmt.get(scheduledRunId);
        if (!scheduled || scheduled.status !== 'processing') throw new Error('scheduled_run not in processing');
        const templateTasks = getTemplateTasksStmt.all(templateRunId);
        const validPairs = [];
        for (const t of templateTasks) {
          const proj = getProjectActiveStmt.get(t.project_name);
          const prof = getProfileExistsForTemplateStmt.get(t.profile_id);
          if (proj && prof) {
            validPairs.push(t);
          }
        }
        if (validPairs.length === 0) {
          const now = new Date().toISOString();
          updateFailedNoTasksStmt.run(now, scheduledRunId);
          throw new Error('template has no valid tasks');
        }
        const newRunId = uuidv4();
        const templateRun = getTemplateRunStmt.get(templateRunId);
        const runName = templateRun ? `${templateRun.name} #${new Date().toISOString().slice(0,10)}` : `Run ${new Date().toISOString()}`;
        insertRunWithLimitStmt.run(newRunId, runName, templateRun ? templateRun.parallel_limit : 2, validPairs.length);
        for (const pair of validPairs) {
          insertRunTaskPendingStmt.run(newRunId, pair.project_name, pair.profile_id);
        }
        updateExecutedWithRunIdStmt.run(newRunId, scheduledRunId);
        return { runId: newRunId, scheduledRun: getByIdStmt.get(scheduledRunId) };
      });
      return tx();
    },

  };
}

module.exports = {
  createProfileQueries,
  createProxyQueries,
  createCookieQueries,
  createLogQueries,
  createSystemConfigQueries,
  createProjectQueries,
  createMatrixQueries,
  createRunQueries,
  createRunTaskQueries,
  createScheduleQueries,
  createScheduledRunQueries,
};
