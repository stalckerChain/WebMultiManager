// Общая логика единичной проверки прокси (WMM-20261207-03): rotate (если
// заполнен proxy_rotation_url) → 3с sleep → check на примитивах src/proxy →
// персист результата (+ timezone/location для runtime-среза). Вынесена из
// дублей legacy src/api/proxies.js и src/services/proxy-distribute.js, чтобы
// runtime-адаптер check и distribute-воркер делили один production-контракт.
// Живой сети в тестах нет: примитивы берутся через свойство объекта на
// момент вызова, поэтому тесты подменяют их шпигунами на самом экспорте
// (тот же приём, что в tests/unit/proxy-distribution.test.js).
const proxyPrimitives = require('../proxy');

// Ошибка ротации помечается isRotationError=true — вызывающий слой (legacy,
// runtime-адаптер) мапит её в 502, а не в общий 503.
async function performProxyCheck(proxy) {
  if (proxy.proxy_rotation_url) {
    try {
      await proxyPrimitives.rotateProxy(proxy.proxy_rotation_url);
      await new Promise((resolve) => setTimeout(resolve, 3000));
    } catch (err) {
      err.isRotationError = true;
      throw err;
    }
  }

  return proxyPrimitives.checkProxy({
    type: proxy.type,
    host: proxy.host,
    port: proxy.port,
    username: proxy.username,
    password: proxy.password,
  });
}

// Персист результата одной проверки. withTimezone=true (runtime-срез check):
// при ok дополнительно резолвится timezone по ip и сохраняется location.
// distribute-воркер вызывает без timezone — поведение прежнее (только
// is_active/last_ip/type).
async function persistProxyCheckResult(proxy, result, queries, db, { withTimezone = false } = {}) {
  if (result && result.ok) {
    queries.updateLastIp(proxy.id, result.ip);
    queries.updateActive(proxy.id, true);
    if (result.detectedType && result.detectedType !== proxy.type) {
      db.prepare('UPDATE proxies SET type = ? WHERE id = ?').run(result.detectedType, proxy.id);
    }
    if (withTimezone) {
      const tzResult = await proxyPrimitives.getTimezoneByIp(result.ip);
      if (tzResult && tzResult.ok) {
        queries.updateLocation(proxy.id, tzResult.location || null);
      }
      return tzResult && tzResult.ok ? tzResult : null;
    }
  } else {
    queries.updateActive(proxy.id, false);
  }
  return null;
}

module.exports = {
  performProxyCheck,
  persistProxyCheckResult,
};
