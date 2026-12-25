import net from 'net';
import fs from 'fs';
import path from 'path';
import { CONFIG } from '../utils/ArgConfig';
import { GetCabinetByPCBID } from '../utils/EamuseIO';
import { Logger } from '../utils/Logger';
import { BplMatchSniffer, BplMatchPlayer, BplMatchSong, BplMatchPhase, BplBattle } from './BplMatchSniffer';

export const BPL_FRAME_MAX = 64 * 1024;
export const BPL_IDLE_TIMEOUT_MS = 25 * 1000;
const BPL_UDP_TAG_MAGIC = 0xb910;
const BPL_CACHEABLE_UDP_PORTS = new Set([5854, 5924]);

export const BplFrameType = {
  HELLO: 0x01,
  HELLO_ACK: 0x02,
  UDP_BCAST: 0x03,
  TCP_OPEN: 0x04,
  TCP_OPEN_ACK: 0x05,
  TCP_DATA: 0x06,
  TCP_CLOSE: 0x07,
  PING: 0x08,
  PONG: 0x09,
  STATE_REPORT: 0x0a,
} as const;

// Scene values are the ARK entry-flow enum returned by
// arkmdxbio2.dll!arkEntryFlowGetCurrentScene, calibrated live 2026-12-24
// (user walk-through) — NOT gamemdx TransitionSequence ids. The enum
// collapses every in-game screen (song select, play, song/final results)
// into 27; online in-match phases come from the sniffer instead. Unmapped
// values (e.g. boot intermediates 11/16/18) fall back to "Pantalla #N".
export const BPL_SCENE_LABELS: Record<number, string> = {
  0: 'Atracción / idioma',
  1: 'Insertar tarjeta',
  2: 'PIN',
  3: 'PIN',
  10: 'PIN',
  13: 'Comunicando',
  22: 'Sesión iniciada',
  23: 'Precaución',
  27: 'En partida',
};

// ARK entry-flow value meaning "inside a game session" (calibrated live
// 2026-12-24; song select, play and results all report this value).
const BPL_SCENE_IN_GAME = 27;
// Backstop for cabinets that never send scene reports: drop match state
// after this much LibComm silence when no cabinet is in-game. Songs stay
// silent mid-play but run <5 min, and an in-game cabinet keeps the match
// alive regardless of silence.
const BPL_MATCH_STALE_MS = 300000;
// Completed battles kept for the /bpl history panel (newest first), persisted
// to disk so they survive service restarts and deploys.
const BPL_HISTORY_MAX = 10;
const BPL_HISTORY_FILE = 'bpl-history.json';

export interface BplPeerScene {
  p1: number;
  p2: number;
  updatedAt: number;
}

export interface BplPeer {
  peerId: number;
  pcbid: string;
  cabName: string;
  room: string;
  side: number;
  connectedAt: number;
  lastActivityAt: number;
  socket: net.Socket;
  lastBeacons?: Map<number, Buffer>;
  scene?: BplPeerScene;
}

export interface BplRoomStatus {
  room: string;
  match?: {
    song: BplMatchSong | null;
    phase: BplMatchPhase | null;
    updatedAt: number;
  };
  cabinets: Array<{
    cabName: string;
    pcbid?: string;
    room: string;
    side: number;
    connectedAt: number;
    players?: BplMatchPlayer[];
    scene?: BplPeerScene;
    sceneLabel?: string;
  }>;
}

interface BplStream {
  room: string;
  openerPeerId: number;
  openerStreamId: number;
  targetPeerId: number;
  hostStreamId: number;
}

interface SocketState {
  buffer: Buffer;
  chain: Promise<void>;
  lastActivityAt: number;
  helloInFlight: boolean;
}

type CabinetLookup = (pcbid: string) => Promise<any | null>;

export function encodeBplFrame(type: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  if (payload.length > BPL_FRAME_MAX) {
    throw new Error(`BPL frame payload exceeds ${BPL_FRAME_MAX} bytes`);
  }
  const frame = Buffer.allocUnsafe(5 + payload.length);
  frame.writeUInt8(type, 0);
  frame.writeUInt32BE(payload.length, 1);
  payload.copy(frame, 5);
  return frame;
}

function safeWrite(socket: net.Socket, buf: Buffer): void {
  if (!socket.destroyed && socket.writable) {
    socket.write(buf);
  }
}

export class BplRelayServer {
  private server: net.Server | null = null;
  private peers = new Map<net.Socket, BplPeer>();
  private rooms = new Map<string, Set<BplPeer>>();
  private roomNextPeerId = new Map<string, number>();
  private streams = new Set<BplStream>();
  private socketStates = new Map<net.Socket, SocketState>();
  private nextHostStreamId = 1;
  private reaperTimer: NodeJS.Timeout | null = null;
  private sniffer = new BplMatchSniffer();
  private history: BplBattle[] = [];
  private historyPath: string;

  constructor(
    private cabinetLookup: CabinetLookup = GetCabinetByPCBID,
    private idleTimeoutMs: number = BPL_IDLE_TIMEOUT_MS,
    historyPath?: string
  ) {
    this.historyPath = historyPath || path.join(process.cwd(), BPL_HISTORY_FILE);
    this.loadHistory();
    this.sniffer.onBattle = battle => this.recordBattle(battle);
  }

  getHistory(): BplBattle[] {
    return this.history;
  }

  private loadHistory(): void {
    try {
      if (!fs.existsSync(this.historyPath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.historyPath, 'utf8'));
      if (Array.isArray(parsed)) {
        this.history = parsed.filter(b => b && Array.isArray(b.songs)).slice(0, BPL_HISTORY_MAX);
      }
    } catch (err: any) {
      Logger.warn(`[BPL Relay] Could not load battle history: ${err?.message || err}`);
    }
  }

  private recordBattle(battle: BplBattle): void {
    this.history.unshift(battle);
    if (this.history.length > BPL_HISTORY_MAX) this.history.length = BPL_HISTORY_MAX;
    this.persistHistory();
  }

  private persistHistory(): void {
    try {
      const tmp = `${this.historyPath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.history));
      fs.renameSync(tmp, this.historyPath);
    } catch (err: any) {
      Logger.warn(`[BPL Relay] Could not persist battle history: ${err?.message || err}`);
    }
  }

  getStatus(includePcbid: boolean = true): BplRoomStatus[] {
    return Array.from(this.rooms.entries())
      .filter(([, peers]) => peers.size > 0)
      .map(([room, peers]) => {
        const existing = this.sniffer.getMatch(room);
        if (existing && Date.now() - existing.updatedAt > BPL_MATCH_STALE_MS && !this.anyPeerInGame(peers)) {
          this.sniffer.resetMatch(room);
        }
        const match = this.sniffer.getMatch(room);
        const status: BplRoomStatus = {
          room,
          cabinets: Array.from(peers).map(peer => {
            const entry: BplRoomStatus['cabinets'][number] = {
              cabName: peer.cabName,
              room: peer.room,
              side: peer.side,
              connectedAt: peer.connectedAt,
            };
            if (includePcbid) entry.pcbid = peer.pcbid;
            const players = match?.playersByPeer.get(peer.peerId);
            if (players && players.length > 0) entry.players = players;
            if (peer.scene) {
              entry.scene = peer.scene;
              const primary = peer.scene.p1 >= 0 ? peer.scene.p1 : peer.scene.p2;
              if (primary >= 0) {
                entry.sceneLabel = BPL_SCENE_LABELS[primary] || `Pantalla #${primary}`;
              }
            }
            return entry;
          }),
        };
        if (match && (match.song || match.phase || match.playersByPeer.size > 0)) {
          status.match = { song: match.song, phase: match.phase, updatedAt: match.updatedAt };
        }
        return status;
      })
      .sort((a, b) => a.room.localeCompare(b.room));
  }

  async start(port: number = Number(CONFIG.matching_port || 5700), host: string = '0.0.0.0'): Promise<void> {
    if (port <= 0) return;
    if (this.server?.listening) return;

    this.server = net.createServer(socket => this.handleConnection(socket));
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      this.server!.once('error', onError);
      this.server!.listen(port, host, () => {
        this.server!.off('error', onError);
        resolve();
      });
    });

    if (this.idleTimeoutMs > 0) {
      const interval = Math.max(1000, Math.min(15000, Math.floor(this.idleTimeoutMs / 3)));
      this.reaperTimer = setInterval(() => this.reapIdleSockets(), interval);
      this.reaperTimer.unref?.();
    }

    Logger.info(`[BPL Relay] Listening on ${host}:${port}`);
  }

  async stop(): Promise<void> {
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
    for (const socket of Array.from(this.socketStates.keys())) {
      socket.destroy();
    }
    this.peers.clear();
    this.rooms.clear();
    this.streams.clear();
    this.socketStates.clear();
    if (!this.server) return;
    await new Promise<void>(resolve => this.server!.close(() => resolve()));
    this.server = null;
  }

  private reapIdleSockets(): void {
    const now = Date.now();
    for (const [socket, state] of Array.from(this.socketStates.entries())) {
      if (now - state.lastActivityAt > this.idleTimeoutMs) {
        const peer = this.peers.get(socket);
        Logger.warn(`[BPL Relay] Disconnecting idle socket${peer ? ` (${peer.cabName})` : ''}`);
        socket.destroy();
      }
    }
  }

  private handleConnection(socket: net.Socket): void {
    this.socketStates.set(socket, {
      buffer: Buffer.alloc(0),
      chain: Promise.resolve(),
      lastActivityAt: Date.now(),
      helloInFlight: false,
    });
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 15000);
    socket.on('data', data => this.onSocketData(socket, data));
    socket.on('end', () => this.removePeer(socket));
    socket.on('close', () => this.removePeer(socket));
    socket.on('error', err => Logger.warn(`[BPL Relay] Socket error: ${err.message}`));
  }

  private onSocketData(socket: net.Socket, data: Buffer): void {
    const state = this.socketStates.get(socket);
    if (!state) return;

    state.lastActivityAt = Date.now();
    const peer = this.peers.get(socket);
    if (peer) peer.lastActivityAt = state.lastActivityAt;

    let buffer = state.buffer.length > 0 ? Buffer.concat([state.buffer, data]) : data;
    const frames: Array<{ type: number; payload: Buffer }> = [];

    while (buffer.length >= 5) {
      const length = buffer.readUInt32BE(1);
      if (length > BPL_FRAME_MAX) {
        Logger.warn(`[BPL Relay] Rejecting oversized frame (${length} bytes)`);
        socket.destroy();
        return;
      }
      if (buffer.length < 5 + length) break;

      const type = buffer.readUInt8(0);
      const payload = Buffer.from(buffer.subarray(5, 5 + length));
      buffer = buffer.subarray(5 + length);
      frames.push({ type, payload });
    }
    state.buffer = buffer;

    if (frames.length === 0) return;

    // Serialize frame handling per socket so HELLO completes before subsequent frames
    state.chain = state.chain.then(async () => {
      for (const frame of frames) {
        if (socket.destroyed) return;
        await this.handleFrame(socket, frame.type, frame.payload);
      }
    }).catch(err => {
      Logger.error(`[BPL Relay] Frame handler error: ${err?.message || err}`);
      socket.destroy();
    });
  }

  private async handleFrame(socket: net.Socket, type: number, payload: Buffer): Promise<void> {
    if (type === BplFrameType.HELLO) {
      await this.handleHello(socket, payload);
      return;
    }

    const peer = this.peers.get(socket);
    if (!peer) {
      socket.destroy();
      return;
    }

    switch (type) {
      case BplFrameType.UDP_BCAST:
        this.handleUdpBroadcast(peer, payload);
        break;
      case BplFrameType.TCP_OPEN:
        this.handleTcpOpen(peer, payload);
        break;
      case BplFrameType.TCP_OPEN_ACK:
        this.handleTcpOpenAck(peer, payload);
        break;
      case BplFrameType.TCP_DATA:
        this.handleTcpData(peer, payload);
        break;
      case BplFrameType.TCP_CLOSE:
        this.handleTcpClose(peer, payload);
        break;
      case BplFrameType.PING:
        safeWrite(socket, encodeBplFrame(BplFrameType.PONG));
        break;
      case BplFrameType.PONG:
        // Activity timestamp already updated on data arrival
        break;
      case BplFrameType.STATE_REPORT:
        this.handleStateReport(peer, payload);
        break;
      default:
        Logger.warn(`[BPL Relay] Unknown frame type 0x${type.toString(16)} from ${peer.cabName}`);
        break;
    }
  }

  private sendHelloError(socket: net.Socket, error: string): void {
    safeWrite(
      socket,
      encodeBplFrame(
        BplFrameType.HELLO_ACK,
        Buffer.from(JSON.stringify({ ok: false, peerId: 0, cabName: '', error }))
      )
    );
  }

  private async handleHello(socket: net.Socket, payload: Buffer): Promise<void> {
    if (this.peers.has(socket)) {
      this.sendHelloError(socket, 'Already authenticated');
      return;
    }

    const state = this.socketStates.get(socket);
    if (!state || state.helloInFlight) {
      this.sendHelloError(socket, 'HELLO already in progress');
      return;
    }

    let hello: any;
    try {
      hello = JSON.parse(payload.toString('utf8'));
    } catch {
      this.sendHelloError(socket, 'Invalid HELLO JSON');
      return;
    }

    if (!hello || typeof hello !== 'object') {
      this.sendHelloError(socket, 'Invalid HELLO payload');
      return;
    }

    const pcbid = String(hello.pcbid || '').trim().toUpperCase();
    const room = (String(hello.room || 'default')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '-')
      .slice(0, 32)) || 'default';
    const side = Number(hello.side) === 2 ? 2 : 1;

    if (!pcbid || pcbid.length > 32) {
      this.sendHelloError(socket, 'Missing or invalid PCBID');
      return;
    }

    state.helloInFlight = true;
    let cabinet: any = null;
    try {
      cabinet = await this.cabinetLookup(pcbid);
    } catch (err: any) {
      Logger.error(`[BPL Relay] PCBID lookup failed: ${err?.message || err}`);
    } finally {
      state.helloInFlight = false;
    }

    if (socket.destroyed || !this.socketStates.has(socket)) return;

    if (CONFIG.require_pcbid_auth && !cabinet) {
      this.sendHelloError(socket, 'Unregistered PCBID');
      return;
    }

    let roomPeers = this.rooms.get(room);
    if (!roomPeers) {
      roomPeers = new Set<BplPeer>();
      this.rooms.set(room, roomPeers);
    }
    const peerId = this.allocatePeerId(room, roomPeers);
    if (!peerId) {
      this.sendHelloError(socket, 'Room is full');
      return;
    }

    const cabName = String(cabinet?.name || hello.name || pcbid).trim() || pcbid;
    const now = Date.now();
    const peer: BplPeer = {
      peerId,
      pcbid,
      cabName,
      room,
      side,
      connectedAt: now,
      lastActivityAt: now,
      socket,
      lastBeacons: new Map(),
    };
    this.peers.set(socket, peer);
    roomPeers.add(peer);

    safeWrite(
      socket,
      encodeBplFrame(
        BplFrameType.HELLO_ACK,
        Buffer.from(JSON.stringify({ ok: true, peerId, cabName, error: '' }))
      )
    );
    Logger.info(`[BPL Relay] ${cabName} joined room "${room}" as peer ${peerId}`);

    // Immediately replay cached AVS2 pairing beacons (5854/5924) from existing room peers
    for (const existing of roomPeers) {
      if (existing === peer || !existing.lastBeacons) continue;
      for (const cachedFrame of existing.lastBeacons.values()) {
        safeWrite(socket, cachedFrame);
      }
    }
  }

  private allocatePeerId(room: string, peers: Set<BplPeer>): number | null {
    const used = new Set(Array.from(peers, peer => peer.peerId));
    let cur = this.roomNextPeerId.get(room) ?? 2;
    for (let i = 0; i < 253; i++) {
      if (!used.has(cur)) {
        this.roomNextPeerId.set(room, cur >= 254 ? 2 : cur + 1);
        return cur;
      }
      cur = cur >= 254 ? 2 : cur + 1;
    }
    return null;
  }

  private allocateHostStreamId(): number {
    const id = this.nextHostStreamId;
    this.nextHostStreamId = (this.nextHostStreamId >= 0x7fffffff) ? 1 : this.nextHostStreamId + 1;
    return id;
  }

  private handleUdpBroadcast(peer: BplPeer, payload: Buffer): void {
    if (payload.length === 0 || payload.length + 1 > BPL_FRAME_MAX) return;
    const forward = Buffer.allocUnsafe(1 + payload.length);
    forward.writeUInt8(peer.peerId, 0);
    payload.copy(forward, 1);
    const frame = encodeBplFrame(BplFrameType.UDP_BCAST, forward);

    // Cache latest AVS2 pairing beacons (5854/5924) so newly joined peers get instant PAIRING: OK
    if (payload.length > 4 && payload.readUInt16BE(0) === BPL_UDP_TAG_MAGIC) {
      const udpPort = payload.readUInt16BE(2);
      if (BPL_CACHEABLE_UDP_PORTS.has(udpPort)) {
        if (!peer.lastBeacons) peer.lastBeacons = new Map();
        peer.lastBeacons.set(udpPort, frame);
      }
    }

    for (const target of this.rooms.get(peer.room) || []) {
      if (target.socket !== peer.socket) {
        safeWrite(target.socket, frame);
      }
    }
  }

  private findStreamForPeer(peer: BplPeer, streamId: number): { stream: BplStream; isOpener: boolean } | null {
    for (const stream of this.streams) {
      if (stream.room !== peer.room) continue;
      if (stream.openerPeerId === peer.peerId && stream.openerStreamId === streamId) {
        return { stream, isOpener: true };
      }
      if (stream.targetPeerId === peer.peerId && stream.hostStreamId === streamId) {
        return { stream, isOpener: false };
      }
    }
    return null;
  }

  private handleTcpOpen(peer: BplPeer, payload: Buffer): void {
    if (payload.length < 5) return;
    const openerStreamId = payload.readUInt32BE(0);
    const targetPeerId = payload.readUInt8(4);

    if (targetPeerId === peer.peerId) {
      this.sendOpenAckFail(peer.socket, openerStreamId);
      return;
    }

    const target = this.findPeer(peer.room, targetPeerId);
    if (!target) {
      this.sendOpenAckFail(peer.socket, openerStreamId);
      return;
    }

    // Prevent duplicate streamId from same opener
    if (this.findStreamForPeer(peer, openerStreamId)) {
      this.sendOpenAckFail(peer.socket, openerStreamId);
      return;
    }

    const hostStreamId = this.allocateHostStreamId();
    const stream: BplStream = {
      room: peer.room,
      openerPeerId: peer.peerId,
      openerStreamId,
      targetPeerId,
      hostStreamId,
    };
    this.streams.add(stream);

    const forwarded = Buffer.allocUnsafe(5);
    forwarded.writeUInt32BE(hostStreamId, 0);
    forwarded.writeUInt8(peer.peerId, 4);
    safeWrite(target.socket, encodeBplFrame(BplFrameType.TCP_OPEN, forwarded));
  }

  private sendOpenAckFail(socket: net.Socket, streamId: number): void {
    const ack = Buffer.allocUnsafe(5);
    ack.writeUInt32BE(streamId, 0);
    ack.writeUInt8(0, 4);
    safeWrite(socket, encodeBplFrame(BplFrameType.TCP_OPEN_ACK, ack));
  }

  private handleTcpOpenAck(peer: BplPeer, payload: Buffer): void {
    if (payload.length < 5) return;
    const hostStreamId = payload.readUInt32BE(0);
    const ok = payload.readUInt8(4);
    const found = this.findStreamForPeer(peer, hostStreamId);
    if (!found || found.isOpener) return; // Only target (host) may ACK

    const { stream } = found;
    const opener = this.findPeer(peer.room, stream.openerPeerId);
    if (opener) {
      const ack = Buffer.allocUnsafe(5);
      ack.writeUInt32BE(stream.openerStreamId, 0);
      ack.writeUInt8(ok, 4);
      safeWrite(opener.socket, encodeBplFrame(BplFrameType.TCP_OPEN_ACK, ack));
    }
    if (ok === 0) {
      this.streams.delete(stream);
    }
  }

  private handleStateReport(peer: BplPeer, payload: Buffer): void {
    if (payload.length !== 8) return;
    const p1 = payload.readInt32LE(0);
    const p2 = payload.readInt32LE(4);
    if (p1 < -1 || p1 > 999 || p2 < -1 || p2 > 999) return;
    peer.scene = { p1, p2, updatedAt: Date.now() };
    // The match is over once no cabinet in the room is in a game session;
    // clear song/phase/players so the room returns to its clean state.
    const roomPeers = this.rooms.get(peer.room);
    if (roomPeers && this.sniffer.getMatch(peer.room) && !this.anyPeerInGame(roomPeers)) {
      this.sniffer.resetMatch(peer.room);
    }
  }

  private anyPeerInGame(peers: Set<BplPeer>): boolean {
    for (const p of peers) {
      if (p.scene && (p.scene.p1 === BPL_SCENE_IN_GAME || p.scene.p2 === BPL_SCENE_IN_GAME)) return true;
    }
    return false;
  }

  private handleTcpData(peer: BplPeer, payload: Buffer): void {
    if (payload.length < 4) return;
    const streamId = payload.readUInt32BE(0);
    const found = this.findStreamForPeer(peer, streamId);
    if (!found) return;

    const { stream, isOpener } = found;
    const destPeerId = isOpener ? stream.targetPeerId : stream.openerPeerId;
    const destStreamId = isOpener ? stream.hostStreamId : stream.openerStreamId;
    const target = this.findPeer(peer.room, destPeerId);
    if (!target) return;

    const forwarded = Buffer.allocUnsafe(payload.length);
    forwarded.writeUInt32BE(destStreamId, 0);
    payload.copy(forwarded, 4, 4);
    safeWrite(target.socket, encodeBplFrame(BplFrameType.TCP_DATA, forwarded));

    // Passive match-state observation; never affects forwarding.
    try {
      this.sniffer.observe(
        {
          room: peer.room,
          streamKey: String(stream.hostStreamId),
          dir: isOpener ? 'g2h' : 'h2g',
          peerId: peer.peerId,
          cabName: peer.cabName,
          oppositePeerId: destPeerId,
        },
        payload.subarray(4)
      );
    } catch (err: any) {
      Logger.warn(`[BPL Sniffer] observe error: ${err?.message || err}`);
    }
  }

  private handleTcpClose(peer: BplPeer, payload: Buffer): void {
    if (payload.length < 4) return;
    const streamId = payload.readUInt32BE(0);
    const found = this.findStreamForPeer(peer, streamId);
    if (!found) return;

    const { stream, isOpener } = found;
    const destPeerId = isOpener ? stream.targetPeerId : stream.openerPeerId;
    const destStreamId = isOpener ? stream.hostStreamId : stream.openerStreamId;
    const target = this.findPeer(peer.room, destPeerId);
    if (target) {
      const closeBuf = Buffer.allocUnsafe(4);
      closeBuf.writeUInt32BE(destStreamId, 0);
      safeWrite(target.socket, encodeBplFrame(BplFrameType.TCP_CLOSE, closeBuf));
    }
    this.streams.delete(stream);
    this.sniffer.closeStream(peer.room, String(stream.hostStreamId));
  }

  private findPeer(room: string, peerId: number): BplPeer | null {
    for (const peer of this.rooms.get(room) || []) {
      if (peer.peerId === peerId) return peer;
    }
    return null;
  }

  private removePeer(socket: net.Socket): void {
    this.socketStates.delete(socket);
    const peer = this.peers.get(socket);
    if (!peer) return;

    this.peers.delete(socket);
    const roomPeers = this.rooms.get(peer.room);
    roomPeers?.delete(peer);
    if (roomPeers?.size === 0) {
      this.rooms.delete(peer.room);
      this.sniffer.clearRoom(peer.room);
    } else {
      this.sniffer.removePeer(peer.room, peer.peerId);
      // An online match needs both cabinets; one dropping ends it, so the
      // room must not keep showing the last song/phase as if still playing.
      if ((roomPeers?.size ?? 0) < 2) this.sniffer.resetMatch(peer.room);
    }

    for (const stream of Array.from(this.streams)) {
      if (stream.room !== peer.room) continue;
      if (stream.openerPeerId !== peer.peerId && stream.targetPeerId !== peer.peerId) continue;

      const isOpener = stream.openerPeerId === peer.peerId;
      const oppositePeerId = isOpener ? stream.targetPeerId : stream.openerPeerId;
      const oppositeStreamId = isOpener ? stream.hostStreamId : stream.openerStreamId;
      const opposite = this.findPeer(peer.room, oppositePeerId);
      if (opposite) {
        const closeBuf = Buffer.allocUnsafe(4);
        closeBuf.writeUInt32BE(oppositeStreamId, 0);
        safeWrite(opposite.socket, encodeBplFrame(BplFrameType.TCP_CLOSE, closeBuf));
      }
      this.streams.delete(stream);
    }
    Logger.info(`[BPL Relay] ${peer.cabName} disconnected from room "${peer.room}"`);
  }
}

const singleton = new BplRelayServer();

export function startBplRelay(): Promise<void> {
  const port = Number(CONFIG.matching_port || 5700);
  if (port <= 0) return Promise.resolve();
  return singleton.start(port);
}

export function stopBplRelay(): Promise<void> {
  return singleton.stop();
}

export function getBplRelayStatus(includePcbid: boolean = true): BplRoomStatus[] {
  return singleton.getStatus(includePcbid);
}

export function getBplHistory(): BplBattle[] {
  return singleton.getHistory();
}
