import fs from 'fs';
import path from 'path';
import { CONFIG } from '../utils/ArgConfig';
import { Logger } from '../utils/Logger';

/**
 * Passive observer of relayed LibComm TCP traffic (port 6198 game sync).
 * Never modifies forwarded bytes; extracts players, songs, phase, and results
 * for /bpl. Full RE notes (dispatch table @ 0x383900, wire formats): docs/bpl-relay.md.
 */

export interface BplMatchPlayer {
  name: string;
  ddrcode: number;
  team: number;
}

export interface BplMatchSong {
  mcode: number;
  difficulty: number;
}

export type BplMatchPhase = 'matched' | 'song-decided' | 'playing' | 'results';

// 60-byte StageResult record: u32s [0]=level [1]=diff [2]=score [3]=EX, [4..10]=judgments, [12]=trailing level.
export interface BplStageResult {
  score: number;
  exScore: number;
  level: number;
  difficulty: number;
  played: boolean;
}

// One player's per-song result, ranked by EX score (0-score players share last).
export interface BplSongPlayer {
  name: string;
  ddrcode: number;
  cabName: string;
  side: number;
  globalSlot: number;
  score: number;
  exScore: number;
  grade: string | null;
  rank: number;
}

export interface BplBattleSong {
  mcode: number;
  difficulty: number;
  players: BplSongPlayer[];
}

export interface BplBattle {
  room: string;
  endedAt: number;
  playStyle: string;
  ruleByte: number | null;
  songs: BplBattleSong[];
}

export interface BplRoomMatch {
  song: BplMatchSong | null;
  phase: BplMatchPhase | null;
  playersByPeer: Map<number, BplMatchPlayer[]>;
  playersBySlot: Map<number, BplMatchPlayer>;
  updatedAt: number;
  songs: BplMatchSong[];
  musicStarts: number;
  results: Map<number, Map<number, BplStageResult>>;
  hostPeerId: number | null;
  guestPeerId: number | null;
  cabNameByPeer: Map<number, string>;
  rule: number | null;
  finalized: boolean;
}

interface KnownMessage {
  name: string;
  size: number;
}

const KNOWN_MESSAGES: Record<number, KnownMessage> = {
  0: { name: 'PlayerInfoReport', size: 0x38 },
  1: { name: 'PlayerInfoNotice', size: 0x78 },
  2: { name: 'MatchingSearchFinishNotice', size: 0x01 },
  3: { name: 'MatchingSearchFinishNoticeRequest', size: 0x01 },
  4: { name: 'KeepAliveRequest', size: 0x01 },
  5: { name: 'KeepaliveReply', size: 0x01 },
  6: { name: 'SceneSkipReport', size: 0x0c },
  7: { name: 'SceneSkipNotice', size: 0x08 },
  8: { name: 'DecidedRuleNotice', size: 0x02 },
  9: { name: 'DecidedMusicReport', size: 0x10 },
  10: { name: 'DecidedMusicNotice', size: 0x20 },
  11: { name: 'DecidedMusicNoticeRequest', size: 0x01 },
  12: { name: 'MusicStartSyncNoticePrepare', size: 0x10 },
  13: { name: 'MusicStartSyncNoticeForced', size: 0x04 },
  14: { name: 'StageResultReport', size: 0x7c },
  15: { name: 'StageResultNotice', size: 0xf4 },
  16: { name: 'StageResultNoticeRequest', size: 0x04 },
};

interface Framing {
  id: string;
  magic?: Buffer;
  headerLen: number;
  sizeOff: number;
  sizeLen: 2 | 4;
  sizeBE: boolean;
  typeOff: number;
  typeLen: 2 | 4;
  typeBE: boolean;
  sizeIncludesHeader: boolean;
}

function readInt(buf: Buffer, off: number, len: 2 | 4, be: boolean): number {
  if (len === 2) return be ? buf.readUInt16BE(off) : buf.readUInt16LE(off);
  return be ? buf.readUInt32BE(off) : buf.readUInt32LE(off);
}

const FRAMINGS: Framing[] = [];
// Real wire format first: "MDX\0" + u32 type + u16BE totalLen + u16BE crc16.
const MDX_MAGIC = Buffer.from('MDX\0', 'latin1');
for (const typeBE of [true, false]) {
  FRAMINGS.push({
    id: `mdx0-u32type${typeBE ? 'be' : 'le'}-u16be-inclhdr`,
    magic: MDX_MAGIC,
    headerLen: 12,
    sizeOff: 8,
    sizeLen: 2,
    sizeBE: true,
    typeOff: 4,
    typeLen: 4,
    typeBE,
    sizeIncludesHeader: true,
  });
}
for (const be of [true, false]) {
  for (const sizeFirst of [true, false]) {
    for (const len of [2, 4] as const) {
      for (const incl of [false, true]) {
        const suffix = `${len === 2 ? 'u16' : 'u32'}${be ? 'be' : 'le'}-${sizeFirst ? 'size-first' : 'type-first'}${incl ? '-inclhdr' : ''}`;
        FRAMINGS.push({
          id: suffix,
          headerLen: len * 2,
          sizeOff: sizeFirst ? 0 : len,
          sizeLen: len,
          sizeBE: be,
          typeOff: sizeFirst ? len : 0,
          typeLen: len,
          typeBE: be,
          sizeIncludesHeader: incl,
        });
      }
    }
  }
}

const CAPTURE_FILE = 'bpl-capture.log';
const CAPTURE_MAX_BYTES = 8 * 1024 * 1024;

// pkg small-ICU lacks shift_jis; guard with latin1 fallback.
const decodeName: (buf: Buffer) => string = (() => {
  try {
    const dec = new TextDecoder('shift_jis', { fatal: false });
    return b => dec.decode(b);
  } catch {
    return b => b.toString('latin1');
  }
})();

interface ParsedFrame {
  type: number;
  payload: Buffer;
}

interface StreamBuf {
  buffer: Buffer;
  framing: Framing | null;
  // Candidate framing that parsed one frame; commits only after a second
  // consecutive valid frame (both frames are then delivered in order).
  probation: { f: Framing; frame: ParsedFrame } | null;
  parseFailed: boolean;
}

export interface SnifferObservation {
  room: string;
  streamKey: string;
  dir: 'g2h' | 'h2g';
  peerId: number;
  cabName: string;
  oppositePeerId?: number;
}

export class BplMatchSniffer {
  // Set by the relay server to collect finalized battles into history.
  onBattle?: (battle: BplBattle) => void;
  private streams = new Map<string, StreamBuf>();
  private matches = new Map<string, BplRoomMatch>();
  private captureEnabled: boolean;
  private captureFromConfig: boolean;
  private captureBytes = 0;
  private capturePath: string;
  private firstDataLogged = false;

  constructor(captureEnabled?: boolean, capturePath?: string) {
    // CONFIG is not populated yet at module-import time (the relay singleton
    // is constructed early), so config-driven capture is resolved lazily on
    // the first observed data instead of here.
    this.captureFromConfig = captureEnabled === undefined;
    this.captureEnabled = captureEnabled ?? false;
    this.capturePath = capturePath || path.join(process.cwd(), CAPTURE_FILE);
    if (this.captureEnabled) this.initCaptureFile();
  }

  private initCaptureFile(): void {
    try {
      this.captureBytes = fs.existsSync(this.capturePath) ? fs.statSync(this.capturePath).size : 0;
    } catch {
      this.captureBytes = 0;
    }
    Logger.info(`[BPL Sniffer] Capture mode ON -> ${this.capturePath} (cap ${CAPTURE_MAX_BYTES} B)`);
  }

  observe(obs: SnifferObservation, data: Buffer): void {
    if (data.length === 0) return;
    if (!this.firstDataLogged) {
      this.firstDataLogged = true;
      Logger.info(`[BPL Sniffer] Observing relay stream data (room "${obs.room}")`);
    }
    if (this.captureFromConfig && !this.captureEnabled && Boolean((CONFIG as any).bpl_capture)) {
      this.captureEnabled = true;
      this.initCaptureFile();
    }
    this.capture(obs, data);

    const key = `${obs.room}|${obs.streamKey}|${obs.dir}`;
    let sb = this.streams.get(key);
    if (!sb) {
      sb = { buffer: Buffer.alloc(0), framing: null, probation: null, parseFailed: false };
      this.streams.set(key, sb);
    }
    sb.buffer = sb.buffer.length > 0 ? Buffer.concat([sb.buffer, data]) : Buffer.from(data);

    // Bound reassembly memory against garbage/unsplittable streams.
    if (sb.buffer.length > 256 * 1024) {
      sb.buffer = Buffer.alloc(0);
      sb.parseFailed = true;
      return;
    }
    if (sb.parseFailed) return;

    while (sb.buffer.length > 0) {
      const res = this.tryFrames(sb);
      if (!res) break;
      sb.buffer = sb.buffer.subarray(res.consumed);
      for (const frame of res.frames) {
        this.handleMessage(obs, frame.type, frame.payload);
      }
    }
  }

  closeStream(room: string, streamKey: string): void {
    for (const dir of ['g2h', 'h2g']) {
      this.streams.delete(`${room}|${streamKey}|${dir}`);
    }
  }

  removePeer(room: string, peerId: number): void {
    const match = this.matches.get(room);
    if (!match) return;
    match.playersByPeer.delete(peerId);
    if (match.playersByPeer.size === 0 && !match.song && !match.phase) {
      this.matches.delete(room);
    }
  }

  clearRoom(room: string): void {
    this.finalizeBattle(room);
    this.matches.delete(room);
    for (const key of Array.from(this.streams.keys())) {
      if (key.startsWith(`${room}|`)) this.streams.delete(key);
    }
  }

  // A cabinet dropping ends the match; keep live stream buffers so a
  // rejoin/new match re-locks without re-probing from scratch.
  resetMatch(room: string): void {
    this.finalizeBattle(room);
    this.matches.delete(room);
  }

  getMatch(room: string): BplRoomMatch | undefined {
    return this.matches.get(room);
  }

  private matchAt(
    sb: StreamBuf,
    off: number,
    candidates: Framing[]
  ): { f: Framing; type: number; total: number } | 'wait' | null {
    let wait = false;
    for (const f of candidates) {
      if (sb.buffer.length - off < f.headerLen) continue;
      if (f.magic && !sb.buffer.subarray(off, off + f.magic.length).equals(f.magic)) continue;
      const type = readInt(sb.buffer, off + f.typeOff, f.typeLen, f.typeBE);
      const known = KNOWN_MESSAGES[type];
      if (!known) continue;
      const size = readInt(sb.buffer, off + f.sizeOff, f.sizeLen, f.sizeBE);
      const payloadLen = f.sizeIncludesHeader ? size - f.headerLen : size;
      if (payloadLen !== known.size) continue;
      const total = f.headerLen + payloadLen;
      if (sb.buffer.length - off < total) {
        wait = true; // header valid, payload still arriving
        continue;
      }
      return { f, type, total };
    }
    return wait ? 'wait' : null;
  }

  private tryFrames(sb: StreamBuf): { consumed: number; frames: ParsedFrame[] } | null {
    if (sb.framing) {
      const at0 = this.matchAt(sb, 0, [sb.framing]);
      if (at0 === 'wait') return null;
      if (at0) return { consumed: at0.total, frames: [this.payloadOf(sb, at0, 0)] };

      // Resync over leading garbage with the locked framing.
      const maxSkip = Math.min(64, sb.buffer.length - 8);
      for (let skip = 1; skip <= maxSkip; skip++) {
        const m = this.matchAt(sb, skip, [sb.framing]);
        if (m === 'wait') return null;
        if (m) {
          sb.buffer = Buffer.from(sb.buffer.subarray(skip));
          return { consumed: m.total, frames: [this.payloadOf(sb, m, 0)] };
        }
      }
      if (sb.buffer.length > 4096) sb.parseFailed = true;
      return null;
    }

    if (sb.probation) {
      const m = this.matchAt(sb, 0, [sb.probation.f]);
      if (m === 'wait') return null;
      if (m) {
        const first = sb.probation.frame;
        sb.framing = sb.probation.f;
        sb.probation = null;
        Logger.info(`[BPL Sniffer] LibComm framing locked: ${sb.framing.id} (2-frame confirm)`);
        return { consumed: m.total, frames: [first, this.payloadOf(sb, m, 0)] };
      }
      // Candidate invalidated by the following bytes: drop it (and its
      // uncommitted frame) and probe all framings again from the same spot.
      sb.probation = null;
    }

    const at0 = this.matchAt(sb, 0, FRAMINGS);
    if (at0 === 'wait') return null;
    if (at0) return this.startProbation(sb, at0, 0);

    // Resync: skip leading garbage (e.g. non-LibComm bytes sent before the
    // first game packet) and look for a validating frame within 64 bytes.
    const maxSkip = Math.min(64, sb.buffer.length - 8);
    for (let skip = 1; skip <= maxSkip; skip++) {
      const m = this.matchAt(sb, skip, FRAMINGS);
      if (m === 'wait') return null;
      if (m) {
        sb.buffer = Buffer.from(sb.buffer.subarray(skip));
        return this.startProbation(sb, m, 0);
      }
    }
    if (sb.buffer.length > 4096) {
      // Nothing resembling a known LibComm frame; stop parsing this stream
      // (capture still records everything for offline decoding).
      sb.parseFailed = true;
    }
    return null;
  }

  private payloadOf(
    sb: StreamBuf,
    m: { f: Framing; type: number; total: number },
    off: number
  ): ParsedFrame {
    return {
      type: m.type,
      payload: Buffer.from(sb.buffer.subarray(off + m.f.headerLen, off + m.total)),
    };
  }

  private startProbation(
    sb: StreamBuf,
    m: { f: Framing; type: number; total: number },
    off: number
  ): { consumed: number; frames: ParsedFrame[] } {
    sb.probation = { f: m.f, frame: this.payloadOf(sb, m, off) };
    return { consumed: off + m.total, frames: [] };
  }

  private handleMessage(obs: SnifferObservation, type: number, payload: Buffer): void {
    const match = this.touchMatch(obs.room);
    match.cabNameByPeer.set(obs.peerId, obs.cabName);
    // Phase derives from message type alone; latest message wins so the BPL
    // loop-back (results -> song-decided) needs no explicit state machine.
    switch (type) {
      case 0: {
        const players = this.parsePlayerRecords(payload, 2, 0x1c).map(r => r.player);
        if (players.length > 0) match.playersByPeer.set(obs.peerId, players);
        break;
      }
      case 1: {
        // 8B header (2×u32 IPs) + 4×0x1C records; slots 0/1=host, 2/3=guest.
        const recs = this.parsePlayerRecords(payload, 4, 0x1c, 8);
        if (recs.length === 0) break;
        const senderIsHost = obs.dir === 'h2g';
        const hostId = senderIsHost ? obs.peerId : obs.oppositePeerId ?? obs.peerId;
        const guestId = senderIsHost ? obs.oppositePeerId ?? obs.peerId : obs.peerId;
        match.hostPeerId = hostId;
        match.guestPeerId = guestId;
        const bySide = new Map<number, BplMatchPlayer[]>();
        for (const r of recs) {
          if (r.index >= 0 && r.index <= 3) {
            match.playersBySlot.set(r.index, r.player);
          }
          const pid =
            r.index === 0 || r.index === 1 ? hostId :
            r.index === 2 || r.index === 3 ? guestId :
            obs.peerId;
          const list = bySide.get(pid) || [];
          list.push(r.player);
          bySide.set(pid, list);
        }
        for (const [pid, players] of bySide) match.playersByPeer.set(pid, players);
        break;
      }
      case 2:
      case 3:
        match.phase = 'matched';
        break;
      case 8:
        // DecidedRuleNotice (2 B): first byte carries the battle rule / play
        // style. Stored raw; Single/Double mapping confirmed against live play.
        if (payload.length >= 1) match.rule = payload.readUInt8(0);
        match.phase = 'matched';
        break;
      case 9: {
        // Guest's proposed song; provisional until the host's Notice lands.
        const song = this.parseSongRecord(payload, 0);
        if (song && match.songs.length === 0) match.song = song;
        match.phase = 'song-decided';
        break;
      }
      case 10: {
        // A new round's decision: bank the previous round's battle (if any)
        // before its songs/results are replaced, then start a fresh round.
        this.finalizeBattle(obs.room);
        match.results = new Map();
        match.finalized = false;
        // Authoritative: both stage songs at once (entry0 = stage1, entry1 =
        // stage2). Reset the music-start counter for the new round.
        const s0 = this.parseSongRecord(payload, 0);
        const s1 = this.parseSongRecord(payload, 0x10);
        const songs = [s0, s1].filter((s): s is BplMatchSong => s !== null);
        if (songs.length > 0) {
          match.songs = songs;
          match.musicStarts = 0;
          match.song = songs[0];
        }
        match.phase = 'song-decided';
        break;
      }
      case 11:
        match.phase = 'song-decided';
        break;
      case 12:
        // A new stage is starting: advance to the next decided song.
        match.musicStarts++;
        if (match.songs.length > 0) {
          match.song = match.songs[Math.min(match.musicStarts - 1, match.songs.length - 1)];
        }
        match.phase = 'playing';
        break;
      case 13:
        // Forced start of the SAME stage as the preceding Prepare; no advance.
        match.phase = 'playing';
        break;
      case 14: {
        // Report: u32 stage + 2×60B for the sender's local players. Host
        // (h2g sender) owns global slots 0/1, guest (g2h) owns 2/3.
        const stage = payload.length >= 4 ? payload.readUInt32LE(0) : 0;
        if (stage <= 1) {
          const baseSlot = obs.dir === 'h2g' ? 0 : 2;
          for (let i = 0; i < 2; i++) {
            const rec = this.parseStageResult(payload, 4 + i * 60);
            if (rec) this.storeResult(match, stage, baseSlot + i, rec);
          }
        }
        match.phase = 'results';
        break;
      }
      case 15: {
        // Notice: u32 stage + 4×60B in global slot order (0..3).
        const stage = payload.length >= 4 ? payload.readUInt32LE(0) : 0;
        if (stage <= 1) {
          for (let i = 0; i < 4; i++) {
            const rec = this.parseStageResult(payload, 4 + i * 60);
            if (rec) this.storeResult(match, stage, i, rec);
          }
        }
        match.phase = 'results';
        break;
      }
      case 16:
        match.phase = 'results';
        break;
      case 4:
      case 5:
      case 6:
      case 7:
        // KeepAlive / SceneSkip: liveness + updatedAt only; SceneSkip payload
        // layout stays unparsed until a live capture confirms it.
        break;
      default:
        return;
    }
    match.updatedAt = Date.now();
  }

  private touchMatch(room: string): BplRoomMatch {
    let match = this.matches.get(room);
    if (!match) {
      match = {
        song: null, phase: null, playersByPeer: new Map(), playersBySlot: new Map(), updatedAt: Date.now(),
        songs: [], musicStarts: 0, results: new Map(),
        hostPeerId: null, guestPeerId: null, cabNameByPeer: new Map(), rule: null, finalized: false,
      };
      this.matches.set(room, match);
    }
    return match;
  }

  private storeResult(match: BplRoomMatch, stage: number, slot: number, rec: BplStageResult): void {
    let bySlot = match.results.get(stage);
    if (!bySlot) {
      bySlot = new Map();
      match.results.set(stage, bySlot);
    }
    bySlot.set(slot, rec);
  }

  private parseStageResult(payload: Buffer, off: number): BplStageResult | null {
    if (off + 60 > payload.length) return null;
    const level = payload.readUInt32LE(off);
    const difficulty = payload.readUInt32LE(off + 4);
    const score = payload.readUInt32LE(off + 8);
    const exScore = payload.readUInt32LE(off + 12);
    if (level < 1 || level > 20) return null;
    if (difficulty > 4) return null;
    if (score > 1000000 || exScore > 1000000) return null;
    // A seat is occupied if the player scored, earned EX, registered any
    // judgment (a no-note player still accrues Misses), or has the trailing
    // level copy. Empty seats have all of these zero.
    let judgments = 0;
    for (let i = 4; i <= 10; i++) judgments += payload.readUInt32LE(off + i * 4);
    const trailingLevel = payload.readUInt32LE(off + 12 * 4);
    const played = score > 0 || exScore > 0 || judgments > 0 || trailingLevel > 0;
    return { score, exScore, level, difficulty, played };
  }

  // Standard DDR WORLD score thresholds (grade is not transmitted on the wire).
  private scoreToGrade(score: number): string | null {
    if (score >= 990000) return 'AAA';
    if (score >= 950000) return 'AA+';
    if (score >= 900000) return 'AA';
    if (score >= 890000) return 'AA-';
    if (score >= 850000) return 'A+';
    if (score >= 800000) return 'A';
    if (score >= 790000) return 'A-';
    if (score >= 750000) return 'B+';
    if (score >= 700000) return 'B';
    if (score >= 690000) return 'B-';
    if (score >= 650000) return 'C+';
    if (score >= 600000) return 'C';
    if (score >= 590000) return 'C-';
    if (score >= 550000) return 'D+';
    if (score >= 500000) return 'D';
    return null; // below D+ = failed; no grade letter shown
  }

  // Bank completed round once per loop-back / session end / drop / stale prune.
  private finalizeBattle(room: string): void {
    const match = this.matches.get(room);
    if (!match || match.finalized) return;
    match.finalized = true;
    if (match.results.size === 0) return;

    const stages = Array.from(match.results.keys()).sort((a, b) => a - b);
    const songs: BplBattleSong[] = [];
    for (const stage of stages) {
      const bySlot = match.results.get(stage);
      if (!bySlot) continue;
      const players: BplSongPlayer[] = [];
      for (let slot = 0; slot < 4; slot++) {
        const rec = bySlot.get(slot);
        // Keep occupied seats (incl. a 0-score player who hit no notes); drop
        // truly empty seats.
        if (!rec || !rec.played) continue;
        const peerId = slot < 2 ? match.hostPeerId : match.guestPeerId;
        if (peerId == null) continue;
        const local = match.playersBySlot.get(slot) ?? match.playersByPeer.get(peerId)?.[slot % 2];
        players.push({
          name: local?.name || `PLAYER${slot + 1}`,
          ddrcode: local?.ddrcode ?? 0,
          cabName: match.cabNameByPeer.get(peerId) || '',
          side: slot < 2 ? 1 : 2,
          globalSlot: slot,
          score: rec.score,
          exScore: rec.exScore,
          grade: this.scoreToGrade(rec.score),
          rank: 0,
        });
      }
      if (players.length === 0) continue;

      // Per-song rank by EX score; 0-score players default to last place.
      const scoring = players.filter(p => p.score > 0);
      const zeroed = players.filter(p => p.score <= 0);
      for (const p of scoring) {
        p.rank = 1 + scoring.filter(o => o.exScore > p.exScore).length;
      }
      const lastRank = scoring.length + 1;
      for (const p of zeroed) p.rank = lastRank;
      players.sort((a, b) => a.rank - b.rank || b.exScore - a.exScore);

      const song = match.songs[stage];
      songs.push({
        mcode: song?.mcode ?? 0,
        difficulty: song?.difficulty ?? 0,
        players,
      });
    }
    if (songs.length === 0) return;

    // Play style from occupied seats per cabinet (a seat counts if it played
    // in any stage). 2 per side = DUO 2vs2; 1 per side = 1vs1. Single vs Double
    // (both 1-per-side) is distinguished by the rule-notice play-style byte,
    // captured in ruleByte and applied once confirmed against a live battle.
    const occupied = [false, false, false, false];
    for (const stage of stages) {
      const bySlot = match.results.get(stage);
      if (!bySlot) continue;
      for (const [slot, rec] of bySlot) {
        if (rec.played && slot >= 0 && slot < 4) occupied[slot] = true;
      }
    }
    const hostCount = (occupied[0] ? 1 : 0) + (occupied[1] ? 1 : 0);
    const guestCount = (occupied[2] ? 1 : 0) + (occupied[3] ? 1 : 0);
    let playStyle: string;
    if (hostCount >= 2 && guestCount >= 2) playStyle = 'DUO 2vs2';
    else if (hostCount === 1 && guestCount === 1) playStyle = '1vs1';
    else playStyle = `${hostCount}vs${guestCount}`;

    const battle: BplBattle = { room, endedAt: Date.now(), playStyle, ruleByte: match.rule, songs };
    if (this.onBattle) {
      try {
        this.onBattle(battle);
      } catch {
        // History collection must never disturb relay forwarding.
      }
    }
  }

  private parsePlayerRecords(
    payload: Buffer,
    count: number,
    stride: number,
    off0: number = 0
  ): Array<{ index: number; player: BplMatchPlayer }> {
    const out: Array<{ index: number; player: BplMatchPlayer }> = [];
    for (let i = 0; i < count; i++) {
      const off = off0 + i * stride;
      if (off + 0x1c > payload.length) break;
      const index = payload.readInt32LE(off);
      const ddrcode = payload.readInt32LE(off + 4);
      const team = payload.readInt32LE(off + 24);
      if (index < -1 || index > 3) continue;
      if (ddrcode !== -1 && (ddrcode < 0 || ddrcode > 99999999)) continue;
      const nameRaw = payload.subarray(off + 8, off + 24);
      const nul = nameRaw.indexOf(0);
      const name = decodeName(nul >= 0 ? nameRaw.subarray(0, nul) : nameRaw).trim();
      if (index === -1 && name.length === 0) continue; // empty slot
      if (!/^[\x20-\x7e\u3000-\u9fff\uff00-\uffef]+$/.test(name)) continue;
      out.push({ index, player: { name, ddrcode, team } });
    }
    return out;
  }

  private parseSongRecord(payload: Buffer, off: number): BplMatchSong | null {
    if (off + 8 > payload.length) return null;
    const mcode = payload.readUInt32LE(off);
    const difficulty = payload.readUInt32LE(off + 4);
    if (mcode < 1000 || mcode > 999999) return null;
    if (difficulty > 4) return null;
    return { mcode, difficulty };
  }

  private capture(obs: SnifferObservation, data: Buffer): void {
    if (!this.captureEnabled || this.captureBytes >= CAPTURE_MAX_BYTES) return;
    const line = `${new Date().toISOString()} | ${obs.room} | peer ${obs.peerId} (${obs.cabName}) | stream ${obs.streamKey} ${obs.dir} | ${data.length} B | ${data.toString('hex')}\n`;
    try {
      fs.appendFileSync(this.capturePath, line);
      this.captureBytes += Buffer.byteLength(line);
    } catch (err: any) {
      Logger.warn(`[BPL Sniffer] Capture write failed: ${err?.message || err}`);
      this.captureEnabled = false;
    }
  }
}
