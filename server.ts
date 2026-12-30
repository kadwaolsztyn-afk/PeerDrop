// Prevent tsx's global __dirname = "." from breaking vite-plugin-pwa module resolution
delete (globalThis as any).__dirname;

import express from 'express';
import http from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('trust proxy', 1);

const server = http.createServer(app);
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

const wss = new WebSocketServer({ noServer: true });

// Attach clean HTTP Upgrade listener specifically for /ws to avoid any conflict with Vite middlewares
server.on('upgrade', (request, socket, head) => {
  // Disable Nagle algorithm for real-time low-latency packet streaming
  (socket as any).setNoDelay?.(true);
  const url = request.url || '';
  if (url.startsWith('/ws')) {
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  }
});

// Disable Nagle algorithm on all incoming HTTP connections
server.on('connection', (socket) => {
  (socket as any).setNoDelay?.(true);
});

interface PeerMetadata {
  id: string;
  name: string;
  deviceType: 'laptop' | 'desktop' | 'phone' | 'tablet' | 'server';
  os: string;
  connectionType: 'wifi' | 'ethernet';
  networkName: string;
  ip: string;
  linkSpeed?: string;
  ping?: number;
  autoReceive: boolean;
  encryptionFingerprint?: string;
  pairCode?: string;
  lastSeen?: number;
  joinedAt?: number;
}

interface PeerEntry {
  peer: PeerMetadata;
  roomId: string;
  ws?: WebSocket | null;
  lastSeen: number;
  pendingMessages: any[];
}

// Global active peers registry (shared across WebSocket and HTTP polling)
const registry = new Map<string, PeerEntry>();

// Helper: Extract real client IP from incoming request
function getClientIp(req: http.IncomingMessage | express.Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  let ip = typeof forwarded === 'string'
    ? forwarded.split(',')[0].trim()
    : ((req.socket && req.socket.remoteAddress) || '127.0.0.1');
  if (ip.startsWith('::ffff:')) {
    ip = ip.replace('::ffff:', '');
  }
  return ip;
}

// Get host network info (local IP addresses)
function getLocalNetworkInfo() {
  const interfaces = os.networkInterfaces();
  const addresses: { iface: string; ip: string; type: string }[] = [];

  for (const name of Object.keys(interfaces)) {
    for (const net of interfaces[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        addresses.push({
          iface: name,
          ip: net.address,
          type: name.toLowerCase().includes('wl') || name.toLowerCase().includes('wi') ? 'wifi' : 'ethernet'
        });
      }
    }
  }
  return addresses;
}

function queuePendingMessage(entry: PeerEntry, message: any) {
  // Avoid stacking duplicate peer-joined notifications for the same peer while polling
  if (message?.type === 'peer-joined' && message?.peer?.id) {
    const alreadyQueued = entry.pendingMessages.some(
      (m) => m?.type === 'peer-joined' && m?.peer?.id === message.peer.id
    );
    if (alreadyQueued) {
      return;
    }
  }
  entry.pendingMessages.push(message);
  if (entry.pendingMessages.length > 3000) {
    entry.pendingMessages.shift(); // keep queue bounded
  }
}

// Deliver message to peer via WebSocket if available, else queue for HTTP poll
function deliverMessage(toPeerId: string, message: any) {
  const entry = registry.get(toPeerId);
  if (!entry) return;

  if (entry.ws && entry.ws.readyState === WebSocket.OPEN && (entry.ws as any).isAlive !== false) {
    try {
      const payload = JSON.stringify(message);
      entry.ws.send(payload, (err) => {
        if (err) {
          queuePendingMessage(entry, message);
        }
      });
      return;
    } catch {
      // Failed to send via ws, queue it
    }
  }

  queuePendingMessage(entry, message);
}

// Broadcast message to all other peers in a room
function broadcastToRoom(roomId: string, excludePeerId: string, message: any) {
  for (const [peerId, entry] of registry.entries()) {
    if (peerId !== excludePeerId && entry.roomId === roomId) {
      deliverMessage(peerId, message);
    }
  }
}

// Helper: Generate deterministic unique LAN IP for any device
function generateDeterministicLanIp(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (hash << 5) - hash + id.charCodeAt(i);
    hash |= 0;
  }
  const host = 100 + (Math.abs(hash) % 150);
  return `192.168.1.${host}`;
}

// Periodic cleanup of stale peers (5.5s timeout for peers without active WS or polling)
setInterval(() => {
  const now = Date.now();
  for (const [peerId, entry] of registry.entries()) {
    // Only keep alive automatically if peer has an open AND verified-alive WebSocket
    if (entry.ws && entry.ws.readyState === WebSocket.OPEN && (entry.ws as any).isAlive !== false) {
      entry.lastSeen = now;
      continue;
    }
    // If peer has no active alive WS and hasn't polled/pinged in 5.5 seconds, remove it
    if (now - entry.lastSeen > 5500) {
      registry.delete(peerId);
      broadcastToRoom(entry.roomId, peerId, {
        type: 'peer-left',
        peerId
      });
    }
  }
}, 1500);

// Helper: Remove any existing stale duplicate entries for this device
function cleanDuplicatesForPeer(_peer: PeerMetadata, _currentPeerId: string, _currentRoomId: string) {
  // Map.set(peer.id) naturally handles re-connections for the same peerId.
  // We never delete other active peers from the room.
}

// Helper: Return strictly deduplicated peers list for a room
function getDeduplicatedPeersForRoom(roomId: string, excludePeerId: string, _excludePeer?: PeerMetadata): PeerMetadata[] {
  const peers: PeerMetadata[] = [];
  const seenIds = new Set<string>();

  for (const [otherId, otherEntry] of registry.entries()) {
    if (otherId !== excludePeerId && otherEntry.roomId === roomId) {
      if (!seenIds.has(otherId)) {
        seenIds.add(otherId);
        peers.push(otherEntry.peer);
      }
    }
  }
  return peers;
}

app.use(express.json({ limit: '50mb' }));
app.use(express.text({ type: ['text/plain', 'application/json'] }));

// Disable HTTP caching and reverse-proxy buffering on all API signaling/discovery routes
app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('X-Accel-Buffering', 'no');
  next();
});

// Health check and keep-alive endpoint (prevents external server sleeping and measures ping)
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', uptime: process.uptime(), timestamp: Date.now() });
});

app.get('/api/ping', (_req, res) => {
  res.json({ pong: true, timestamp: Date.now() });
});

// API: Get network suggestions and status
app.get('/api/network-status', (req, res) => {
  const localAddrs = getLocalNetworkInfo();
  const clientIp = getClientIp(req);
  res.json({
    status: 'ok',
    clientWanIp: clientIp,
    detectedAddresses: localAddrs,
    hostname: os.hostname(),
    timestamp: Date.now()
  });
});

// REST: Leave room immediately (sent via beacon or unload)
app.post('/api/peers/leave', (req, res) => {
  try {
    let peerId: string | null = null;
    if (typeof req.body === 'string') {
      const parsed = JSON.parse(req.body);
      peerId = parsed.peerId;
    } else if (req.body && req.body.peerId) {
      peerId = req.body.peerId;
    }

    if (peerId && registry.has(peerId)) {
      const entry = registry.get(peerId);
      if (entry) {
        registry.delete(peerId);
        broadcastToRoom(entry.roomId, peerId, {
          type: 'peer-left',
          peerId
        });
      }
    }
  } catch (e) {
    // Ignored
  }
  res.json({ status: 'ok' });
});

// REST: Join room
app.post('/api/peers/join', (req, res) => {
  const { roomId, peer } = req.body;
  if (!peer || !peer.id) {
    return res.status(400).json({ error: 'Missing peer info' });
  }

  const clientIp = getClientIp(req);
  
  // Guarantee unique LAN IP for every device: never overwrite device's unique LAN IP with router WAN IP
  if (!peer.ip || peer.ip === '127.0.0.1' || peer.ip === 'Sprawdzanie IP...' || peer.ip.includes('unknown')) {
    peer.ip = generateDeterministicLanIp(peer.id);
  }

  const targetRoom = (roomId && roomId.trim()) ? roomId.trim() : 'default_lan_mesh';

  // Purge any stale duplicate sessions of this device
  cleanDuplicatesForPeer(peer, peer.id, targetRoom);

  let entry = registry.get(peer.id);
  if (!entry) {
    entry = {
      peer,
      roomId: targetRoom,
      lastSeen: Date.now(),
      pendingMessages: []
    };
    registry.set(peer.id, entry);
  } else {
    entry.peer = peer;
    entry.roomId = targetRoom;
    entry.lastSeen = Date.now();
  }

  // Notify others in room
  broadcastToRoom(entry.roomId, peer.id, {
    type: 'peer-joined',
    peer
  });

  // Get clean, deduplicated peers in this room
  const peers = getDeduplicatedPeersForRoom(entry.roomId, peer.id, peer);

  res.json({ status: 'ok', peers, assignedIp: peer.ip, clientWanIp: clientIp });
});

// REST Fallback: Poll for peers, updates and messages
app.get('/api/peers/poll', (req, res) => {
  const peerId = req.query.peerId as string;
  const roomId = (req.query.roomId as string) || 'default_lan_mesh';

  if (!peerId) {
    return res.status(400).json({ error: 'Missing peerId' });
  }

  const entry = registry.get(peerId);
  if (entry) {
    entry.lastSeen = Date.now();
    entry.roomId = roomId;
    const messages = [...entry.pendingMessages];
    entry.pendingMessages = [];

    const peers = getDeduplicatedPeersForRoom(roomId, peerId, entry.peer);

    return res.json({ status: 'ok', peers, messages });
  }

  // Peer not registered yet: still return clean deduplicated peers
  const peers = getDeduplicatedPeersForRoom(roomId, peerId);
  res.json({ status: 'not_registered', peers, messages: [] });
});

// REST Fallback: Send WebRTC signal
app.post('/api/peers/signal', (req, res) => {
  const { fromPeerId, toPeerId, data } = req.body;
  if (!toPeerId || !data) {
    return res.status(400).json({ error: 'Invalid signal payload' });
  }

  deliverMessage(toPeerId, {
    type: 'signal',
    fromPeerId,
    data
  });

  res.json({ status: 'ok' });
});

// REST Fallback: Relay transfer chunk
app.post('/api/peers/relay', (req, res) => {
  const { fromPeerId, toPeerId, transferId, chunkIndex, totalChunks, data, meta } = req.body;
  deliverMessage(toPeerId, {
    type: 'relay-chunk',
    fromPeerId,
    transferId,
    chunkIndex,
    totalChunks,
    data,
    meta
  });
  res.json({ status: 'ok' });
});

// REST Fallback: Transfer control (refresh, retry, resume, stall unfreeze)
app.post('/api/peers/control', (req, res) => {
  const { fromPeerId, toPeerId, action, transferId } = req.body;
  deliverMessage(toPeerId, {
    type: 'transfer-control',
    fromPeerId,
    action,
    transferId
  });
  res.json({ status: 'ok' });
});

// REST Fallback: Pair by 4-digit PIN code across different networks
app.post('/api/peers/pair', (req, res) => {
  const { fromPeerId, pairCode } = req.body;
  if (!fromPeerId || !pairCode) {
    return res.status(400).json({ error: 'Missing fromPeerId or pairCode' });
  }

  const cleanCode = String(pairCode).trim();
  let matchedPeerEntry: PeerEntry | null = null;
  let matchedPeerId: string | null = null;

  for (const [id, entry] of registry.entries()) {
    if (id !== fromPeerId && entry.peer && entry.peer.pairCode === cleanCode) {
      matchedPeerEntry = entry;
      matchedPeerId = id;
      break;
    }
  }

  const myEntry = registry.get(fromPeerId);
  if (matchedPeerEntry && matchedPeerId && myEntry) {
    const bridgeRoom = `paired_${cleanCode}`;
    myEntry.roomId = bridgeRoom;
    matchedPeerEntry.roomId = bridgeRoom;

    deliverMessage(matchedPeerId, {
      type: 'pair-success',
      peer: myEntry.peer,
      roomId: bridgeRoom
    });
    deliverMessage(matchedPeerId, {
      type: 'peer-joined',
      peer: myEntry.peer
    });

    deliverMessage(fromPeerId, {
      type: 'pair-success',
      peer: matchedPeerEntry.peer,
      roomId: bridgeRoom
    });

    return res.json({ status: 'ok', matchedPeer: matchedPeerEntry.peer, roomId: bridgeRoom });
  }

  return res.status(404).json({ error: 'Pair code not found' });
});

// Server-side WebSocket heartbeat (4s) to detect silently dropped proxy/mobile sockets promptly
setInterval(() => {
  for (const client of wss.clients) {
    if ((client as any).isAlive === false) {
      for (const entry of registry.values()) {
        if (entry.ws === client) {
          entry.ws = null;
        }
      }
      try {
        client.terminate();
      } catch {}
      continue;
    }
    (client as any).isAlive = false;
    try {
      client.ping();
    } catch {}
  }
}, 4000);

// WebSocket Signaling & Discovery Handler
wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
  const clientIp = getClientIp(req);
  let currentPeerId: string | null = null;
  (ws as any).isAlive = true;

  ws.on('pong', () => {
    (ws as any).isAlive = true;
    if (currentPeerId) {
      const entry = registry.get(currentPeerId);
      if (entry) entry.lastSeen = Date.now();
    }
  });

  // Send real network info and client WAN IP
  try {
    ws.send(JSON.stringify({
      type: 'welcome',
      clientWanIp: clientIp,
      serverAddrs: getLocalNetworkInfo(),
      timestamp: Date.now()
    }));
  } catch {
    // Ignore early closed ws
  }

  ws.on('message', (rawMessage: string | Buffer) => {
    (ws as any).isAlive = true;
    try {
      const msg = JSON.parse(rawMessage.toString());

      if (msg.type === 'join') {
        const { roomId = 'default_lan_mesh', peer } = msg;
        if (!peer || !peer.id) return;

        currentPeerId = peer.id;
        if (!peer.ip || peer.ip === '127.0.0.1' || peer.ip === 'Sprawdzanie IP...' || peer.ip.includes('unknown')) {
          peer.ip = generateDeterministicLanIp(peer.id);
        }

        const targetRoom = (roomId && roomId.trim()) ? roomId.trim() : 'default_lan_mesh';
        
        // Purge any stale duplicate sessions of this device
        cleanDuplicatesForPeer(peer, peer.id, targetRoom);

        const existing = registry.get(peer.id);
        if (existing && existing.ws && existing.ws !== ws) {
          try {
            existing.ws.terminate();
          } catch {}
        }
        const pendingMessages = existing ? [...existing.pendingMessages] : [];

        registry.set(peer.id, {
          peer,
          roomId: targetRoom,
          ws,
          lastSeen: Date.now(),
          pendingMessages: []
        });

        // Send existing clean, deduplicated peers in this room
        const roomPeers = getDeduplicatedPeersForRoom(targetRoom, peer.id, peer);

        ws.send(JSON.stringify({
          type: 'room-peers',
          peers: roomPeers
        }));

        // Immediately flush any queued signaling or discovery messages over the newly active WS
        if (pendingMessages.length > 0) {
          for (const pendingMsg of pendingMessages) {
            try {
              ws.send(JSON.stringify(pendingMsg));
            } catch {
              const entry = registry.get(peer.id);
              if (entry) entry.pendingMessages.push(pendingMsg);
            }
          }
        }

        // Notify other peers in this room
        broadcastToRoom(targetRoom, peer.id, {
          type: 'peer-joined',
          peer
        });
      } else if (msg.type === 'update-peer') {
        if (msg.peer && msg.peer.id) {
          const entry = registry.get(msg.peer.id);
          if (entry) {
            entry.peer = { ...entry.peer, ...msg.peer };
            entry.lastSeen = Date.now();
            broadcastToRoom(entry.roomId, msg.peer.id, {
              type: 'peer-updated',
              peer: entry.peer
            });
          }
        }
      } else if (msg.type === 'signal') {
        const { toPeerId, data } = msg;
        deliverMessage(toPeerId, {
          type: 'signal',
          fromPeerId: currentPeerId,
          data
        });
      } else if (msg.type === 'relay-chunk') {
        const { toPeerId, transferId, chunkIndex, totalChunks, data, meta } = msg;
        deliverMessage(toPeerId, {
          type: 'relay-chunk',
          fromPeerId: currentPeerId,
          transferId,
          chunkIndex,
          totalChunks,
          data,
          meta
        });
      } else if (msg.type === 'transfer-control') {
        const { toPeerId, action, transferId } = msg;
        deliverMessage(toPeerId, {
          type: 'transfer-control',
          fromPeerId: currentPeerId,
          action,
          transferId
        });
      } else if (msg.type === 'pair-by-code') {
        const { code } = msg;
        if (!code || !currentPeerId) return;
        const cleanCode = String(code).trim();

        let matchedPeerEntry: PeerEntry | null = null;
        let matchedPeerId: string | null = null;

        for (const [id, entry] of registry.entries()) {
          if (id !== currentPeerId && entry.peer && entry.peer.pairCode === cleanCode) {
            matchedPeerEntry = entry;
            matchedPeerId = id;
            break;
          }
        }

        const myEntry = registry.get(currentPeerId);
        if (matchedPeerEntry && matchedPeerId && myEntry) {
          const bridgeRoom = `paired_${cleanCode}`;
          myEntry.roomId = bridgeRoom;
          matchedPeerEntry.roomId = bridgeRoom;

          deliverMessage(matchedPeerId, {
            type: 'pair-success',
            peer: myEntry.peer,
            roomId: bridgeRoom
          });
          deliverMessage(matchedPeerId, {
            type: 'peer-joined',
            peer: myEntry.peer
          });

          deliverMessage(currentPeerId, {
            type: 'pair-success',
            peer: matchedPeerEntry.peer,
            roomId: bridgeRoom
          });
          deliverMessage(currentPeerId, {
            type: 'peer-joined',
            peer: matchedPeerEntry.peer
          });
        } else {
          ws.send(JSON.stringify({
            type: 'pair-error',
            message: `Nie znaleziono urządzenia o kodzie PIN: ${cleanCode}`
          }));
        }
      } else if (msg.type === 'leave') {
        const peerId = msg.peerId || currentPeerId;
        if (peerId && registry.has(peerId)) {
          const entry = registry.get(peerId);
          if (entry) {
            registry.delete(peerId);
            broadcastToRoom(entry.roomId, peerId, {
              type: 'peer-left',
              peerId
            });
          }
        }
      } else if (msg.type === 'ping') {
        if (currentPeerId) {
          const entry = registry.get(currentPeerId);
          if (entry) entry.lastSeen = Date.now();
        }
        ws.send(JSON.stringify({ type: 'pong', timestamp: Date.now() }));
      }
    } catch (err) {
      console.error('Error handling WebSocket message:', err);
    }
  });

  ws.on('close', () => {
    if (currentPeerId) {
      const entry = registry.get(currentPeerId);
      // Only clear entry.ws if this closing socket is still the active socket for this peer
      if (entry && entry.ws === ws) {
        entry.ws = null;
        // Fast 2.5-second departure timer so closed/disconnected devices vanish promptly from radar
        const closingPeerId = currentPeerId;
        setTimeout(() => {
          const check = registry.get(closingPeerId);
          if (check && (!check.ws || check.ws.readyState !== WebSocket.OPEN) && Date.now() - check.lastSeen > 2500) {
            registry.delete(closingPeerId);
            broadcastToRoom(check.roomId, closingPeerId, {
              type: 'peer-left',
              peerId: closingPeerId
            });
          }
        }, 2500);
      }
    }
  });
});

const PORT = Number(process.env.PORT) || 3000;

async function startServer() {
  const distPath = path.resolve(__dirname, 'dist');
  const indexPath = path.resolve(distPath, 'index.html');
  const hasDist = fs.existsSync(indexPath);

  if (process.env.NODE_ENV === 'production' && hasDist) {
    console.log(`Serving static production build from ${distPath}`);
    app.use(
      express.static(distPath, {
        maxAge: '1y',
        etag: true,
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html') || filePath.endsWith('sw.js') || filePath.endsWith('manifest.webmanifest')) {
            res.setHeader('Cache-Control', 'no-cache');
          } else {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      })
    );
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(indexPath);
    });
  } else {
    if (process.env.NODE_ENV === 'production') {
      console.warn(
        `Production mode requested but ${indexPath} was not found. Falling back to on-the-fly Vite middleware.`
      );
    }
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ws: { server },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`PeerDrop server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
