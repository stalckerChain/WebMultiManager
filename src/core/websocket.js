const { WebSocketServer } = require('ws');
const { logger } = require('../logger');

let wss = null;
const clients = new Set();

function getToken() {
  return require('../api/auth').getToken();
}

function setupWebSocket(server) {
  // `ws` with `{ server, path }` aborts *every* unmatched upgrade with 400.
  // Use explicit noServer dispatch instead so the private lifecycle bridge
  // can own its literal `/api/browser-lifecycle/.../stream-bridge/...` path.
  wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    let pathname = null;
    try { pathname = new URL(req.url, 'http://127.0.0.1').pathname; } catch { /* ignore */ }
    if (pathname !== '/ws') return;
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws, req) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const token = url.searchParams.get('token') || '';
    const expectedToken = getToken();

    if (!expectedToken || token !== expectedToken) {
      ws.close(4401, 'Unauthorized');
      return;
    }

    clients.add(ws);
    logger.info({ total: clients.size }, 'WebSocket client connected');

    ws.on('close', () => {
      clients.delete(ws);
      logger.info({ total: clients.size }, 'WebSocket client disconnected');
    });

    ws.on('error', () => {
      clients.delete(ws);
    });
  });

  return wss;
}

function broadcast(data) {
  const msg = JSON.stringify(data);
  for (const client of clients) {
    if (client.readyState === 1) {
      client.send(msg);
    }
  }
}

function closeAllWebSocketClients() {
  for (const client of clients) {
    try {
      client.close(4401, 'Token rotated');
    } catch (e) {
      // ignore
    }
  }
  clients.clear();
}

function broadcastStatus(profileId, status, pid = null) {
  broadcast({ type: 'status', profileId, status, pid });
}

function broadcastLog(profileId, level, message) {
  broadcast({ type: 'log', profileId, level, message, timestamp: Date.now() });
}

module.exports = { setupWebSocket, broadcast, broadcastStatus, broadcastLog, closeAllWebSocketClients };
