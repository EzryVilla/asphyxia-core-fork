const net = require('net');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { CONFIG } = require('../dist/utils/ArgConfig.js');
const {
  BplRelayServer,
  BplFrameType,
  encodeBplFrame,
} = require('../dist/bpl/BplRelayServer.js');
const { BplMatchSniffer } = require('../dist/bpl/BplMatchSniffer.js');

// Synthetic LibComm frame using the u16be size-first framing candidate.
function libcommFrame(type, payload) {
  const f = Buffer.allocUnsafe(4 + payload.length);
  f.writeUInt16BE(payload.length, 0);
  f.writeUInt16BE(type, 2);
  payload.copy(f, 4);
  return f;
}

// Real LibComm wire frame: "MDX\0" + u32 type + u16BE totalLen + u16BE crc16.
function mdxFrame(type, payload, typeBE = true) {
  const f = Buffer.allocUnsafe(12 + payload.length);
  f.write('MDX\0', 0, 4, 'latin1');
  if (typeBE) f.writeUInt32BE(type, 4); else f.writeUInt32LE(type, 4);
  f.writeUInt16BE(12 + payload.length, 8);
  f.writeUInt16BE(0, 10); // crc16 placeholder; the sniffer does not validate it
  payload.copy(f, 12);
  return f;
}

function playerRecord(index, ddrcode, name, team) {
  const r = Buffer.alloc(28);
  r.writeInt32LE(index, 0);
  r.writeInt32LE(ddrcode, 4);
  r.write(name, 8, 16, 'latin1');
  r.writeInt32LE(team, 24);
  return r;
}

function songRecord(mcode, difficulty) {
  const r = Buffer.alloc(16);
  r.writeUInt32LE(mcode, 0);
  r.writeUInt32LE(difficulty, 4);
  return r;
}

function u32le(v) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v >>> 0, 0);
  return b;
}

// One 60-byte StageResult record: [0]=level [1]=difficulty [2]=score [3]=EX score.
function stageResultRecord(level, difficulty, score, exScore) {
  const r = Buffer.alloc(60);
  r.writeUInt32LE(level, 0);
  r.writeUInt32LE(difficulty, 4);
  r.writeUInt32LE(score, 8);
  r.writeUInt32LE(exScore, 12);
  return r;
}

// A real player who hit NO notes: score/EX 0 but Miss judgments + trailing
// level copy present, so the seat counts as occupied (played=true).
function noNoteRecord(level, difficulty) {
  const r = stageResultRecord(level, difficulty, 0, 0);
  r.writeUInt32LE(120, 4 * 4);   // rec[4] = a judgment count (Misses)
  r.writeUInt32LE(level, 12 * 4); // rec[12] = trailing level copy
  r.writeUInt32LE(difficulty, 13 * 4);
  return r;
}

function streamData(streamId, bytes) {
  const p = Buffer.allocUnsafe(4 + bytes.length);
  p.writeUInt32BE(streamId, 0);
  bytes.copy(p, 4);
  return encodeBplFrame(BplFrameType.TCP_DATA, p);
}

const port = 45700;

function connectClient() {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const frames = [];
    let buffer = Buffer.alloc(0);

    socket.on('connect', () => resolve({ socket, frames, takeFrame }));
    socket.on('error', reject);
    socket.on('data', data => {
      buffer = Buffer.concat([buffer, data]);
      while (buffer.length >= 5) {
        const length = buffer.readUInt32BE(1);
        if (buffer.length < 5 + length) break;
        frames.push({
          type: buffer.readUInt8(0),
          payload: Buffer.from(buffer.subarray(5, 5 + length)),
        });
        buffer = buffer.subarray(5 + length);
      }
    });

    function takeFrame(type, timeoutMs = 1500) {
      const existing = frames.findIndex(frame => frame.type === type);
      if (existing >= 0) return Promise.resolve(frames.splice(existing, 1)[0]);
      return new Promise((resolveFrame, rejectFrame) => {
        const started = Date.now();
        const timer = setInterval(() => {
          const index = frames.findIndex(frame => frame.type === type);
          if (index >= 0) {
            clearInterval(timer);
            resolveFrame(frames.splice(index, 1)[0]);
          } else if (Date.now() - started >= timeoutMs) {
            clearInterval(timer);
            rejectFrame(new Error(`Timed out waiting for frame type 0x${type.toString(16)}`));
          }
        }, 5);
      });
    }
  });
}

async function run() {
  const prevAuth = CONFIG.require_pcbid_auth;
  const prevCapture = CONFIG.bpl_capture;
  CONFIG.require_pcbid_auth = true;
  CONFIG.bpl_capture = false; // keep integration runs from writing capture files

  const allowed = new Set(['HOST-PCB', 'GUEST-PCB', 'OTHER-PCB']);
  const histDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bpl-hist-'));
  const histFile = path.join(histDir, 'bpl-history.json');
  const relay = new BplRelayServer(async pcbid => {
    if (!allowed.has(pcbid)) return null;
    return { pcbid, name: `Cabinet ${pcbid}` };
  }, undefined, histFile);

  await relay.start(port, '127.0.0.1');

  try {
    // 1. Unregistered PCBID rejection
    const bad = await connectClient();
    bad.socket.write(encodeBplFrame(BplFrameType.HELLO,
      Buffer.from(JSON.stringify({ pcbid: 'unknown-pcb', room: 'default', side: 1 }))));
    const badAck = JSON.parse((await bad.takeFrame(BplFrameType.HELLO_ACK)).payload.toString('utf8'));
    assert.strictEqual(badAck.ok, false);
    assert.strictEqual(badAck.error, 'Unregistered PCBID');
    bad.socket.destroy();

    // 2. Normal HELLO (with lowercase pcbid normalized to uppercase) + room isolation
    const host = await connectClient();
    const guest = await connectClient();
    const isolated = await connectClient();

    host.socket.write(encodeBplFrame(BplFrameType.HELLO,
      Buffer.from(JSON.stringify({ pcbid: 'host-pcb', room: 'default', side: 1, name: 'Host' }))));
    guest.socket.write(encodeBplFrame(BplFrameType.HELLO,
      Buffer.from(JSON.stringify({ pcbid: 'GUEST-PCB', room: 'default', side: 2, name: 'Guest' }))));
    isolated.socket.write(encodeBplFrame(BplFrameType.HELLO,
      Buffer.from(JSON.stringify({ pcbid: 'OTHER-PCB', room: 'other', side: 1, name: 'Other' }))));

    const hostInfo = JSON.parse((await host.takeFrame(BplFrameType.HELLO_ACK)).payload.toString('utf8'));
    const guestInfo = JSON.parse((await guest.takeFrame(BplFrameType.HELLO_ACK)).payload.toString('utf8'));
    const isolatedInfo = JSON.parse((await isolated.takeFrame(BplFrameType.HELLO_ACK)).payload.toString('utf8'));

    assert.strictEqual(hostInfo.ok, true);
    assert.strictEqual(hostInfo.cabName, 'Cabinet HOST-PCB');
    assert.strictEqual(guestInfo.ok, true);
    assert.strictEqual(isolatedInfo.ok, true);

    // 3. Duplicate HELLO must be rejected without leaking ghost peers
    host.socket.write(encodeBplFrame(BplFrameType.HELLO,
      Buffer.from(JSON.stringify({ pcbid: 'HOST-PCB', room: 'default', side: 1 }))));
    const dupAck = JSON.parse((await host.takeFrame(BplFrameType.HELLO_ACK)).payload.toString('utf8'));
    assert.strictEqual(dupAck.ok, false);
    assert.strictEqual(relay.getStatus(true).find(r => r.room === 'default').cabinets.length, 2);

    // 4. PING -> PONG (not PING!)
    host.socket.write(encodeBplFrame(BplFrameType.PING));
    const pong = await host.takeFrame(BplFrameType.PONG);
    assert.strictEqual(pong.payload.length, 0);

    // 5. UDP broadcast fanout + room isolation
    host.socket.write(encodeBplFrame(BplFrameType.UDP_BCAST, Buffer.from([0x01, 0x02, 0x03])));
    const udp = await guest.takeFrame(BplFrameType.UDP_BCAST);
    assert.strictEqual(udp.payload.readUInt8(0), hostInfo.peerId);
    assert.deepStrictEqual(udp.payload.subarray(1), Buffer.from([0x01, 0x02, 0x03]));

    await new Promise(resolve => setTimeout(resolve, 25));
    assert.strictEqual(isolated.frames.find(f => f.type === BplFrameType.UDP_BCAST), undefined);

    // 6. TCP_OPEN / ACK / DATA / CLOSE with server-side hostStreamId translation
    const guestStreamId = 1;
    const openPayload = Buffer.allocUnsafe(5);
    openPayload.writeUInt32BE(guestStreamId, 0);
    openPayload.writeUInt8(hostInfo.peerId, 4);
    guest.socket.write(encodeBplFrame(BplFrameType.TCP_OPEN, openPayload));

    const hostOpen = await host.takeFrame(BplFrameType.TCP_OPEN);
    const hostStreamId = hostOpen.payload.readUInt32BE(0);
    assert.strictEqual(hostOpen.payload.readUInt8(4), guestInfo.peerId);

    const ackPayload = Buffer.allocUnsafe(5);
    ackPayload.writeUInt32BE(hostStreamId, 0);
    ackPayload.writeUInt8(1, 4);
    host.socket.write(encodeBplFrame(BplFrameType.TCP_OPEN_ACK, ackPayload));

    const guestAck = await guest.takeFrame(BplFrameType.TCP_OPEN_ACK);
    assert.strictEqual(guestAck.payload.readUInt32BE(0), guestStreamId);
    assert.strictEqual(guestAck.payload.readUInt8(4), 1);

    const g2hData = Buffer.allocUnsafe(8);
    g2hData.writeUInt32BE(guestStreamId, 0);
    Buffer.from('PING').copy(g2hData, 4);
    guest.socket.write(encodeBplFrame(BplFrameType.TCP_DATA, g2hData));

    const hostData = await host.takeFrame(BplFrameType.TCP_DATA);
    assert.strictEqual(hostData.payload.readUInt32BE(0), hostStreamId);
    assert.strictEqual(hostData.payload.subarray(4).toString('utf8'), 'PING');

    // 10. Match sniffer: PlayerInfo + DecidedMusic parsing, split reassembly,
    //     host->guest direction, and passive forwarding of unknown bytes.
    const piPayload = Buffer.concat([
      playerRecord(0, 79944316, 'STAC', 100001),
      playerRecord(1, 46825395, 'EL-BUNNY', 0),
    ]);
    guest.socket.write(streamData(guestStreamId, libcommFrame(0, piPayload)));
    const piFwd = await host.takeFrame(BplFrameType.TCP_DATA);
    assert.deepStrictEqual(piFwd.payload.subarray(4), libcommFrame(0, piPayload));

    const dmPayload = songRecord(38534, 3);
    guest.socket.write(streamData(guestStreamId, libcommFrame(9, dmPayload)));
    await host.takeFrame(BplFrameType.TCP_DATA);

    let defStatus = relay.getStatus(false).find(r => r.room === 'default');
    assert.deepStrictEqual(defStatus.match.song, { mcode: 38534, difficulty: 3 });
    const guestCab = defStatus.cabinets.find(c => c.side === 2);
    assert.deepStrictEqual(guestCab.players.map(p => p.name), ['STAC', 'EL-BUNNY']);
    assert.strictEqual(guestCab.players[0].ddrcode, 79944316);
    assert.strictEqual(guestCab.players[0].team, 100001);

    // Split a DecidedMusicReport across two TCP_DATA frames (reassembly).
    const dmFrame2 = libcommFrame(9, songRecord(38842, 4));
    guest.socket.write(streamData(guestStreamId, dmFrame2.subarray(0, 6)));
    guest.socket.write(streamData(guestStreamId, dmFrame2.subarray(6)));
    await host.takeFrame(BplFrameType.TCP_DATA);
    await host.takeFrame(BplFrameType.TCP_DATA);
    defStatus = relay.getStatus(false).find(r => r.room === 'default');
    assert.deepStrictEqual(defStatus.match.song, { mcode: 38842, difficulty: 4 });

    // Host -> guest DecidedMusicNotice (two records; first wins).
    const noticePayload = Buffer.concat([songRecord(38842, 4), songRecord(38843, 2)]);
    host.socket.write(streamData(hostStreamId, libcommFrame(10, noticePayload)));
    const noticeFwd = await guest.takeFrame(BplFrameType.TCP_DATA);
    assert.deepStrictEqual(noticeFwd.payload.subarray(4), libcommFrame(10, noticePayload));
    defStatus = relay.getStatus(false).find(r => r.room === 'default');
    assert.deepStrictEqual(defStatus.match.song, { mcode: 38842, difficulty: 4 });

    // Unknown bytes must still forward and must not corrupt match state.
    const garbage = Buffer.alloc(8, 0xff);
    guest.socket.write(streamData(guestStreamId, garbage));
    const garbageFwd = await host.takeFrame(BplFrameType.TCP_DATA);
    assert.deepStrictEqual(garbageFwd.payload.subarray(4), garbage);
    defStatus = relay.getStatus(false).find(r => r.room === 'default');
    assert.deepStrictEqual(defStatus.match.song, { mcode: 38842, difficulty: 4 });

    // 7. Peer disconnect must send TCP_CLOSE to opposite peer
    guest.socket.destroy();
    const closeOnHost = await host.takeFrame(BplFrameType.TCP_CLOSE);
    assert.strictEqual(closeOnHost.payload.readUInt32BE(0), hostStreamId);

    // 8. Non-admin status hides raw pcbid
    const nonAdminStatus = relay.getStatus(false);
    const defRoom = nonAdminStatus.find(r => r.room === 'default');
    assert.strictEqual(defRoom.cabinets.length, 1);
    assert.strictEqual(defRoom.cabinets[0].pcbid, undefined);

    // 9. Beacon caching/replay + round-robin peerId when a new PC joins a pre-used room
    const beacon5854 = Buffer.from([0xb9, 0x10, 0x16, 0xde, 0xaa, 0xbb]);
    host.socket.write(encodeBplFrame(BplFrameType.UDP_BCAST, beacon5854));
    await new Promise(resolve => setTimeout(resolve, 25));

    const newGuest = await connectClient();
    newGuest.socket.write(encodeBplFrame(BplFrameType.HELLO,
      Buffer.from(JSON.stringify({ pcbid: 'GUEST-PCB', room: 'default', side: 2, name: 'NewGuest' }))));
    const newGuestInfo = JSON.parse((await newGuest.takeFrame(BplFrameType.HELLO_ACK)).payload.toString('utf8'));
    assert.strictEqual(newGuestInfo.ok, true);
    assert.notStrictEqual(newGuestInfo.peerId, guestInfo.peerId); // Fresh virtual IP, no stale collision
    const replayed = await newGuest.takeFrame(BplFrameType.UDP_BCAST);
    assert.strictEqual(replayed.payload.readUInt8(0), hostInfo.peerId);
    assert.deepStrictEqual(replayed.payload.subarray(1), beacon5854);

    newGuest.socket.destroy();
    host.socket.destroy();
    isolated.socket.destroy();

    // 11. Capture mode records raw payloads and still parses match state.
    // Framing locks only after 2 consecutive valid frames, so each capture
    // stream sends a keepalive (type 4) as the confirming second frame.
    const capPath = path.join(os.tmpdir(), `bpl-cap-test-${Date.now()}.log`);
    const snif = new BplMatchSniffer(true, capPath);
    const capPayload = songRecord(38534, 3);
    const capObs = { room: 'cap', streamKey: '1', dir: 'g2h', peerId: 2, cabName: 'TestCab' };
    snif.observe(capObs, libcommFrame(9, capPayload));
    snif.observe(capObs, libcommFrame(4, Buffer.from([0])));
    const capContent = fs.readFileSync(capPath, 'utf8');
    assert.ok(capContent.includes('stream 1 g2h'));
    assert.ok(capContent.includes(capPayload.toString('hex')));
    assert.deepStrictEqual(snif.getMatch('cap').song, { mcode: 38534, difficulty: 3 });
    snif.clearRoom('cap');
    assert.strictEqual(snif.getMatch('cap'), undefined);
    fs.unlinkSync(capPath);

    // Lazy config-driven capture: CONFIG.bpl_capture is resolved on first
    // observe (CONFIG is not populated at module-import time).
    CONFIG.bpl_capture = true;
    const capPath2 = path.join(os.tmpdir(), `bpl-cap-lazy-${Date.now()}.log`);
    const lazy = new BplMatchSniffer(undefined, capPath2);
    const lazyObs = { room: 'lazy', streamKey: '1', dir: 'g2h', peerId: 2, cabName: 'LazyCab' };
    lazy.observe(lazyObs, libcommFrame(9, songRecord(38000, 1)));
    lazy.observe(lazyObs, libcommFrame(4, Buffer.from([0])));
    assert.ok(fs.existsSync(capPath2));
    assert.deepStrictEqual(lazy.getMatch('lazy').song, { mcode: 38000, difficulty: 1 });
    fs.unlinkSync(capPath2);
    CONFIG.bpl_capture = false;

    // 12. Phase progression from message types alone + BPL loop-back.
    const phaseHost = await connectClient();
    const phaseGuest = await connectClient();
    phaseHost.socket.write(encodeBplFrame(BplFrameType.HELLO,
      Buffer.from(JSON.stringify({ pcbid: 'HOST-PCB', room: 'phase', side: 1 }))));
    phaseGuest.socket.write(encodeBplFrame(BplFrameType.HELLO,
      Buffer.from(JSON.stringify({ pcbid: 'GUEST-PCB', room: 'phase', side: 2 }))));
    const phHostInfo = JSON.parse((await phaseHost.takeFrame(BplFrameType.HELLO_ACK)).payload.toString('utf8'));
    const phGuestInfo = JSON.parse((await phaseGuest.takeFrame(BplFrameType.HELLO_ACK)).payload.toString('utf8'));
    assert.strictEqual(phHostInfo.ok, true);
    assert.strictEqual(phGuestInfo.ok, true);

    const phOpen = Buffer.allocUnsafe(5);
    phOpen.writeUInt32BE(1, 0);
    phOpen.writeUInt8(phHostInfo.peerId, 4);
    phaseGuest.socket.write(encodeBplFrame(BplFrameType.TCP_OPEN, phOpen));
    const phHostOpen = await phaseHost.takeFrame(BplFrameType.TCP_OPEN);
    const phHostStreamId = phHostOpen.payload.readUInt32BE(0);
    const phAck = Buffer.allocUnsafe(5);
    phAck.writeUInt32BE(phHostStreamId, 0);
    phAck.writeUInt8(1, 4);
    phaseHost.socket.write(encodeBplFrame(BplFrameType.TCP_OPEN_ACK, phAck));
    await phaseGuest.takeFrame(BplFrameType.TCP_OPEN_ACK);

    const phaseOf = () => {
      const r = relay.getStatus(false).find(x => x.room === 'phase');
      return r && r.match ? r.match.phase : null;
    };
    const sendPhase = async (type, payload) => {
      phaseGuest.socket.write(streamData(1, libcommFrame(type, payload)));
      await phaseHost.takeFrame(BplFrameType.TCP_DATA);
    };

    await sendPhase(2, Buffer.from([1])); // MatchingSearchFinishNotice (probation)
    await sendPhase(4, Buffer.from([0])); // keepalive confirms framing, commits both
    assert.strictEqual(phaseOf(), 'matched');
    await sendPhase(8, Buffer.from([0, 0])); // DecidedRuleNotice keeps matched
    assert.strictEqual(phaseOf(), 'matched');
    await sendPhase(9, songRecord(38534, 3));
    assert.strictEqual(phaseOf(), 'song-decided');
    await sendPhase(12, Buffer.alloc(0x10)); // MusicStartSyncNoticePrepare
    assert.strictEqual(phaseOf(), 'playing');
    await sendPhase(14, Buffer.alloc(0x7c)); // StageResultReport
    assert.strictEqual(phaseOf(), 'results');
    await sendPhase(6, Buffer.alloc(0x0c)); // SceneSkipReport: touch only
    assert.strictEqual(phaseOf(), 'results');
    await sendPhase(4, Buffer.from([0])); // KeepAlive: touch only
    assert.strictEqual(phaseOf(), 'results');
    await sendPhase(9, songRecord(38842, 4)); // BPL loop-back
    assert.strictEqual(phaseOf(), 'song-decided');
    const phaseRoom = relay.getStatus(false).find(x => x.room === 'phase');
    assert.deepStrictEqual(phaseRoom.match.song, { mcode: 38842, difficulty: 4 });

    // 13. Two-frame framing lock: a single valid frame commits nothing.
    const lockSnif = new BplMatchSniffer(false);
    const lockObs = { room: 'lock', streamKey: '1', dir: 'g2h', peerId: 2, cabName: 'LockCab' };
    lockSnif.observe(lockObs, libcommFrame(2, Buffer.from([1])));
    assert.strictEqual(lockSnif.getMatch('lock'), undefined);
    lockSnif.observe(lockObs, libcommFrame(9, songRecord(38534, 3)));
    assert.strictEqual(lockSnif.getMatch('lock').phase, 'song-decided');
    assert.deepStrictEqual(lockSnif.getMatch('lock').song, { mcode: 38534, difficulty: 3 });

    // 14. Garbage resync with the extended table (0xFF bytes match no type).
    const resyncSnif = new BplMatchSniffer(false);
    const resyncObs = { room: 'resync', streamKey: '1', dir: 'g2h', peerId: 2, cabName: 'ResyncCab' };
    resyncSnif.observe(resyncObs, Buffer.concat([
      Buffer.alloc(5, 0xff),
      libcommFrame(9, songRecord(38000, 1)),
      libcommFrame(4, Buffer.from([0])),
    ]));
    assert.deepStrictEqual(resyncSnif.getMatch('resync').song, { mcode: 38000, difficulty: 1 });

    // 15. Split 0xF4 StageResultNotice reassembly + phase commit.
    const splitSnif = new BplMatchSniffer(false);
    const splitObs = { room: 'split', streamKey: '1', dir: 'h2g', peerId: 3, cabName: 'SplitCab' };
    const bigFrame = libcommFrame(15, Buffer.alloc(0xf4, 0xab));
    splitSnif.observe(splitObs, bigFrame.subarray(0, 100));
    assert.strictEqual(splitSnif.getMatch('split'), undefined);
    splitSnif.observe(splitObs, bigFrame.subarray(100));
    assert.strictEqual(splitSnif.getMatch('split'), undefined); // probation, not committed
    splitSnif.observe(splitObs, libcommFrame(4, Buffer.from([0])));
    assert.strictEqual(splitSnif.getMatch('split').phase, 'results');

    // 16. STATE_REPORT ingestion, label mapping, malformed rejection, cleanup.
    const scenePayload = Buffer.allocUnsafe(8);
    scenePayload.writeInt32LE(27, 0);
    scenePayload.writeInt32LE(27, 4);
    phaseGuest.socket.write(encodeBplFrame(BplFrameType.STATE_REPORT, scenePayload));
    await new Promise(resolve => setTimeout(resolve, 25));
    let phRoom = relay.getStatus(false).find(x => x.room === 'phase');
    let phGuestCab = phRoom.cabinets.find(c => c.side === 2);
    assert.strictEqual(phGuestCab.scene.p1, 27);
    assert.strictEqual(phGuestCab.scene.p2, 27);
    assert.strictEqual(phGuestCab.sceneLabel, 'En partida');

    phaseGuest.socket.write(encodeBplFrame(BplFrameType.STATE_REPORT, Buffer.alloc(7))); // malformed
    const unknownScene = Buffer.allocUnsafe(8);
    unknownScene.writeInt32LE(999, 0);
    unknownScene.writeInt32LE(-1, 4);
    phaseGuest.socket.write(encodeBplFrame(BplFrameType.STATE_REPORT, unknownScene));
    await new Promise(resolve => setTimeout(resolve, 25));
    phRoom = relay.getStatus(false).find(x => x.room === 'phase');
    phGuestCab = phRoom.cabinets.find(c => c.side === 2);
    assert.strictEqual(phGuestCab.scene.p1, 999); // malformed 7B frame ignored, 999 accepted
    assert.strictEqual(phGuestCab.sceneLabel, 'Pantalla #999');

    phaseGuest.socket.destroy();
    phaseHost.socket.destroy();
    await new Promise(resolve => setTimeout(resolve, 25));
    phRoom = relay.getStatus(false).find(x => x.room === 'phase');
    assert.strictEqual(phRoom, undefined); // room empty -> gone, scene state with it

    // 17. Real MDX\0 wire framing (big-endian type): players, song, phases.
    const mdxSnif = new BplMatchSniffer(false);
    const mdxObs = { room: 'mdx', streamKey: '1', dir: 'g2h', peerId: 2, cabName: 'MdxCab' };
    const mdxPlayers = Buffer.concat([
      playerRecord(0, 1111, 'ALICE', 1),
      playerRecord(1, 2222, 'BOB', 2),
    ]);
    mdxSnif.observe(mdxObs, mdxFrame(0, mdxPlayers));
    assert.strictEqual(mdxSnif.getMatch('mdx'), undefined); // single frame = probation
    mdxSnif.observe(mdxObs, mdxFrame(4, Buffer.from([0]))); // second frame locks
    assert.deepStrictEqual(
      mdxSnif.getMatch('mdx').playersByPeer.get(2).map(p => p.name), ['ALICE', 'BOB']);
    mdxSnif.observe(mdxObs, mdxFrame(9, songRecord(38534, 3)));
    assert.strictEqual(mdxSnif.getMatch('mdx').phase, 'song-decided');
    mdxSnif.observe(mdxObs, mdxFrame(12, Buffer.alloc(0x10)));
    assert.strictEqual(mdxSnif.getMatch('mdx').phase, 'playing');
    mdxSnif.observe(mdxObs, mdxFrame(14, Buffer.alloc(0x7c)));
    assert.strictEqual(mdxSnif.getMatch('mdx').phase, 'results');
    assert.deepStrictEqual(mdxSnif.getMatch('mdx').song, { mcode: 38534, difficulty: 3 });

    // 18. MDX\0 little-endian type: BE candidate rejected by the table, LE locks.
    const mdxLeSnif = new BplMatchSniffer(false);
    const mdxLeObs = { room: 'mdxle', streamKey: '1', dir: 'g2h', peerId: 3, cabName: 'MdxLeCab' };
    mdxLeSnif.observe(mdxLeObs, mdxFrame(2, Buffer.from([1]), false));
    mdxLeSnif.observe(mdxLeObs, mdxFrame(9, songRecord(38000, 1), false));
    const leMatch = mdxLeSnif.getMatch('mdxle');
    assert.strictEqual(leMatch.phase, 'song-decided');
    assert.deepStrictEqual(leMatch.song, { mcode: 38000, difficulty: 1 });

    // 19. Cabinet drop resets the match: room stays for the remaining peer,
    //     but song/phase must not linger as if still in a match.
    const dropHost = await connectClient();
    const dropGuest = await connectClient();
    dropHost.socket.write(encodeBplFrame(BplFrameType.HELLO,
      Buffer.from(JSON.stringify({ pcbid: 'HOST-PCB', room: 'drop', side: 1 }))));
    dropGuest.socket.write(encodeBplFrame(BplFrameType.HELLO,
      Buffer.from(JSON.stringify({ pcbid: 'GUEST-PCB', room: 'drop', side: 2 }))));
    const drHostInfo = JSON.parse((await dropHost.takeFrame(BplFrameType.HELLO_ACK)).payload.toString('utf8'));
    await dropGuest.takeFrame(BplFrameType.HELLO_ACK);
    const drOpen = Buffer.allocUnsafe(5);
    drOpen.writeUInt32BE(1, 0);
    drOpen.writeUInt8(drHostInfo.peerId, 4);
    dropGuest.socket.write(encodeBplFrame(BplFrameType.TCP_OPEN, drOpen));
    const drHostOpen = await dropHost.takeFrame(BplFrameType.TCP_OPEN);
    const drAck = Buffer.allocUnsafe(5);
    drAck.writeUInt32BE(drHostOpen.payload.readUInt32BE(0), 0);
    drAck.writeUInt8(1, 4);
    dropHost.socket.write(encodeBplFrame(BplFrameType.TCP_OPEN_ACK, drAck));
    await dropGuest.takeFrame(BplFrameType.TCP_OPEN_ACK);
    dropGuest.socket.write(streamData(1, libcommFrame(9, songRecord(38799, 0))));
    await dropHost.takeFrame(BplFrameType.TCP_DATA);
    dropGuest.socket.write(streamData(1, libcommFrame(4, Buffer.from([0]))));
    await dropHost.takeFrame(BplFrameType.TCP_DATA);
    let drRoom = relay.getStatus(false).find(x => x.room === 'drop');
    assert.deepStrictEqual(drRoom.match.song, { mcode: 38799, difficulty: 0 });
    assert.strictEqual(drRoom.match.phase, 'song-decided');
    dropGuest.socket.destroy();
    await new Promise(resolve => setTimeout(resolve, 50));
    drRoom = relay.getStatus(false).find(x => x.room === 'drop');
    assert.ok(drRoom, 'room must survive for the remaining cabinet');
    assert.strictEqual(drRoom.cabinets.length, 1);
    assert.strictEqual(drRoom.match, undefined);
    dropHost.socket.destroy();

    // 20. PlayerInfoNotice real layout (live-capture confirmed): 8-byte IP
    //     header + 4×0x1C records; slots 0/1 -> host cabinet, 2/3 -> guest.
    const ntHost = await connectClient();
    const ntGuest = await connectClient();
    ntHost.socket.write(encodeBplFrame(BplFrameType.HELLO,
      Buffer.from(JSON.stringify({ pcbid: 'HOST-PCB', room: 'notice', side: 1 }))));
    ntGuest.socket.write(encodeBplFrame(BplFrameType.HELLO,
      Buffer.from(JSON.stringify({ pcbid: 'GUEST-PCB', room: 'notice', side: 2 }))));
    const ntHostInfo = JSON.parse((await ntHost.takeFrame(BplFrameType.HELLO_ACK)).payload.toString('utf8'));
    const ntGuestInfo = JSON.parse((await ntGuest.takeFrame(BplFrameType.HELLO_ACK)).payload.toString('utf8'));
    const ntOpen = Buffer.allocUnsafe(5);
    ntOpen.writeUInt32BE(1, 0);
    ntOpen.writeUInt8(ntHostInfo.peerId, 4);
    ntGuest.socket.write(encodeBplFrame(BplFrameType.TCP_OPEN, ntOpen));
    const ntHostOpen = await ntHost.takeFrame(BplFrameType.TCP_OPEN);
    const ntHostStreamId = ntHostOpen.payload.readUInt32BE(0);
    const ntAck = Buffer.allocUnsafe(5);
    ntAck.writeUInt32BE(ntHostStreamId, 0);
    ntAck.writeUInt8(1, 4);
    ntHost.socket.write(encodeBplFrame(BplFrameType.TCP_OPEN_ACK, ntAck));
    await ntGuest.takeFrame(BplFrameType.TCP_OPEN_ACK);

    const noticePlayers = Buffer.concat([
      Buffer.alloc(8), // 2×u32 IPs (sender LAN IP + target virtual IP)
      playerRecord(0, 79944316, 'STAC', 20),
      playerRecord(1, 0, 'PLAYER2', 1),
      playerRecord(2, 0, 'PLAYER1', 1),
      playerRecord(3, 46825395, 'EL-BUNNY', 0),
    ]);
    ntHost.socket.write(streamData(ntHostStreamId, libcommFrame(1, noticePlayers)));
    await ntGuest.takeFrame(BplFrameType.TCP_DATA);
    ntHost.socket.write(streamData(ntHostStreamId, libcommFrame(4, Buffer.from([0]))));
    await ntGuest.takeFrame(BplFrameType.TCP_DATA);
    const ntRoom = relay.getStatus(false).find(x => x.room === 'notice');
    const ntHostCab = ntRoom.cabinets.find(c => c.side === 1);
    const ntGuestCab = ntRoom.cabinets.find(c => c.side === 2);
    assert.deepStrictEqual(ntHostCab.players.map(p => p.name), ['STAC', 'PLAYER2']);
    assert.deepStrictEqual(ntGuestCab.players.map(p => p.name), ['PLAYER1', 'EL-BUNNY']);
    assert.strictEqual(ntHostCab.players[0].ddrcode, 79944316);
    ntHost.socket.destroy();
    ntGuest.socket.destroy();

    // Same Notice sent guest->host (dir g2h): attribution must flip.
    const ntSnif = new BplMatchSniffer(false);
    const ntObs = { room: 'notice2', streamKey: '1', dir: 'g2h', peerId: ntGuestInfo.peerId, cabName: 'GuestCab', oppositePeerId: ntHostInfo.peerId };
    ntSnif.observe(ntObs, libcommFrame(1, noticePlayers));
    ntSnif.observe(ntObs, libcommFrame(4, Buffer.from([0])));
    const ntMatch = ntSnif.getMatch('notice2');
    assert.deepStrictEqual(ntMatch.playersByPeer.get(ntHostInfo.peerId).map(p => p.name), ['STAC', 'PLAYER2']);
    assert.deepStrictEqual(ntMatch.playersByPeer.get(ntGuestInfo.peerId).map(p => p.name), ['PLAYER1', 'EL-BUNNY']);

    // 21. Session-end cleanup: match clears once no cabinet is in-game (27),
    //     plus the silence backstop for rooms without scene reports.
    const endHost = await connectClient();
    const endGuest = await connectClient();
    endHost.socket.write(encodeBplFrame(BplFrameType.HELLO,
      Buffer.from(JSON.stringify({ pcbid: 'HOST-PCB', room: 'end', side: 1 }))));
    endGuest.socket.write(encodeBplFrame(BplFrameType.HELLO,
      Buffer.from(JSON.stringify({ pcbid: 'GUEST-PCB', room: 'end', side: 2 }))));
    const endHostInfo = JSON.parse((await endHost.takeFrame(BplFrameType.HELLO_ACK)).payload.toString('utf8'));
    await endGuest.takeFrame(BplFrameType.HELLO_ACK);
    const endOpen = Buffer.allocUnsafe(5);
    endOpen.writeUInt32BE(1, 0);
    endOpen.writeUInt8(endHostInfo.peerId, 4);
    endGuest.socket.write(encodeBplFrame(BplFrameType.TCP_OPEN, endOpen));
    const endHostOpen = await endHost.takeFrame(BplFrameType.TCP_OPEN);
    const endAck = Buffer.allocUnsafe(5);
    endAck.writeUInt32BE(endHostOpen.payload.readUInt32BE(0), 0);
    endAck.writeUInt8(1, 4);
    endHost.socket.write(encodeBplFrame(BplFrameType.TCP_OPEN_ACK, endAck));
    await endGuest.takeFrame(BplFrameType.TCP_OPEN_ACK);
    const sendEnd = async (type, payload) => {
      endGuest.socket.write(streamData(1, libcommFrame(type, payload)));
      await endHost.takeFrame(BplFrameType.TCP_DATA);
    };
    await sendEnd(9, songRecord(38799, 0));
    await sendEnd(4, Buffer.from([0]));
    const sceneOf = v => {
      const b = Buffer.allocUnsafe(8);
      b.writeInt32LE(v, 0);
      b.writeInt32LE(-1, 4);
      return b;
    };
    const endMatch = () => relay.getStatus(false).find(x => x.room === 'end').match;
    endGuest.socket.write(encodeBplFrame(BplFrameType.STATE_REPORT, sceneOf(27)));
    endHost.socket.write(encodeBplFrame(BplFrameType.STATE_REPORT, sceneOf(27)));
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.ok(endMatch(), 'both in-game: match must survive');
    endGuest.socket.write(encodeBplFrame(BplFrameType.STATE_REPORT, sceneOf(0)));
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.ok(endMatch(), 'host still in-game: match must survive');
    endHost.socket.write(encodeBplFrame(BplFrameType.STATE_REPORT, sceneOf(22)));
    await new Promise(resolve => setTimeout(resolve, 25));
    const endRoom = relay.getStatus(false).find(x => x.room === 'end');
    assert.strictEqual(endRoom.cabinets.length, 2);
    assert.strictEqual(endRoom.match, undefined, 'session over: match must be cleared');
    // Silence backstop: re-establish a match, age it past 5 min with no
    // cabinet in-game -> getStatus prunes it.
    await sendEnd(9, songRecord(38799, 0));
    assert.ok(endMatch());
    relay.sniffer.getMatch('end').updatedAt = Date.now() - 300001;
    assert.strictEqual(relay.getStatus(false).find(x => x.room === 'end').match, undefined);
    endHost.socket.destroy();
    endGuest.socket.destroy();

    // 22. Two-stage song queue: the Notice decides BOTH stage songs at once;
    //     each MusicStartSyncPrepare advances to the next (no new decision).
    const stHost = await connectClient();
    const stGuest = await connectClient();
    stHost.socket.write(encodeBplFrame(BplFrameType.HELLO,
      Buffer.from(JSON.stringify({ pcbid: 'HOST-PCB', room: 'stages', side: 1 }))));
    stGuest.socket.write(encodeBplFrame(BplFrameType.HELLO,
      Buffer.from(JSON.stringify({ pcbid: 'GUEST-PCB', room: 'stages', side: 2 }))));
    const stHostInfo = JSON.parse((await stHost.takeFrame(BplFrameType.HELLO_ACK)).payload.toString('utf8'));
    await stGuest.takeFrame(BplFrameType.HELLO_ACK);
    const stOpen = Buffer.allocUnsafe(5);
    stOpen.writeUInt32BE(1, 0);
    stOpen.writeUInt8(stHostInfo.peerId, 4);
    stGuest.socket.write(encodeBplFrame(BplFrameType.TCP_OPEN, stOpen));
    const stHostOpen = await stHost.takeFrame(BplFrameType.TCP_OPEN);
    const stAck = Buffer.allocUnsafe(5);
    stAck.writeUInt32BE(stHostOpen.payload.readUInt32BE(0), 0);
    stAck.writeUInt8(1, 4);
    stHost.socket.write(encodeBplFrame(BplFrameType.TCP_OPEN_ACK, stAck));
    await stGuest.takeFrame(BplFrameType.TCP_OPEN_ACK);
    const sendSt = async (type, payload) => {
      stGuest.socket.write(streamData(1, libcommFrame(type, payload)));
      await stHost.takeFrame(BplFrameType.TCP_DATA);
    };
    const stSong = () => relay.sniffer.getMatch('stages').song;
    const twoSongs = Buffer.concat([songRecord(38799, 0), songRecord(38698, 2)]);
    await sendSt(10, twoSongs);              // probation
    await sendSt(4, Buffer.from([0]));       // lock -> commits the Notice
    assert.deepStrictEqual(stSong(), { mcode: 38799, difficulty: 0 });
    assert.strictEqual(relay.sniffer.getMatch('stages').phase, 'song-decided');
    await sendSt(12, Buffer.alloc(0x10));    // stage 1 start
    assert.deepStrictEqual(stSong(), { mcode: 38799, difficulty: 0 });
    assert.strictEqual(relay.sniffer.getMatch('stages').phase, 'playing');
    await sendSt(13, Buffer.alloc(0x04));    // forced, same stage
    await sendSt(14, Buffer.alloc(0x7c));    // stage 1 result
    assert.strictEqual(relay.sniffer.getMatch('stages').phase, 'results');
    await sendSt(12, Buffer.alloc(0x10));    // stage 2 start -> advance
    assert.deepStrictEqual(stSong(), { mcode: 38698, difficulty: 2 });
    assert.strictEqual(relay.sniffer.getMatch('stages').phase, 'playing');
    await sendSt(13, Buffer.alloc(0x04));
    assert.deepStrictEqual(stSong(), { mcode: 38698, difficulty: 2 });
    // Loop-back to a new round resets the queue.
    await sendSt(10, Buffer.concat([songRecord(38000, 1), songRecord(38001, 3)]));
    assert.deepStrictEqual(stSong(), { mcode: 38000, difficulty: 1 });
    await sendSt(12, Buffer.alloc(0x10));
    assert.deepStrictEqual(stSong(), { mcode: 38000, difficulty: 1 });
    stHost.socket.destroy();
    stGuest.socket.destroy();

    // 23. StageResult parsing + attribution: Report (14) = u32 stage + 2×60B
    //     (sender's locals), Notice (15) = u32 stage + 4×60B (global slots).
    const srNoticePlayers = Buffer.concat([
      Buffer.alloc(8),
      playerRecord(0, 79944316, 'STAC', 0),
      playerRecord(1, 0, 'PLAYER2', 0),
      playerRecord(2, 0, 'PLAYER1', 0),
      playerRecord(3, 46825395, 'EL-BUNNY', 0),
    ]);
    const srReport0 = Buffer.concat([
      u32le(0), stageResultRecord(14, 2, 518760, 409), stageResultRecord(14, 2, 0, 0),
    ]);
    const srNotice0 = Buffer.concat([
      u32le(0),
      stageResultRecord(14, 2, 433110, 373), stageResultRecord(14, 2, 0, 0),
      stageResultRecord(14, 2, 518760, 409), stageResultRecord(14, 2, 0, 0),
    ]);
    const srSnif = new BplMatchSniffer(false);
    const srHostObs = { room: 'sr', streamKey: '1', dir: 'h2g', peerId: 2, cabName: 'HostCab', oppositePeerId: 3 };
    const srGuestObs = { room: 'sr', streamKey: '1', dir: 'g2h', peerId: 3, cabName: 'GuestCab', oppositePeerId: 2 };
    srSnif.observe(srHostObs, libcommFrame(1, srNoticePlayers));
    srSnif.observe(srHostObs, libcommFrame(15, srNotice0));
    srSnif.observe(srGuestObs, libcommFrame(14, srReport0));
    srSnif.observe(srGuestObs, libcommFrame(4, Buffer.from([0])));
    const srMatch = srSnif.getMatch('sr');
    assert.strictEqual(srMatch.phase, 'results');
    assert.strictEqual(srMatch.hostPeerId, 2);
    assert.strictEqual(srMatch.guestPeerId, 3);
    assert.strictEqual(srMatch.results.get(0).get(0).score, 433110);
    assert.strictEqual(srMatch.results.get(0).get(0).exScore, 373);
    assert.strictEqual(srMatch.results.get(0).get(2).score, 518760);
    assert.strictEqual(srMatch.results.get(0).get(3).score, 0);

    // 24. Full two-stage round, then loop-back finalizes the battle: both
    //     songs, per-stage scores, totals, rank (idle slots excluded).
    const battles24 = [];
    const b24Snif = new BplMatchSniffer(false);
    b24Snif.onBattle = b => battles24.push(b);
    const b24Host = { room: 'b24', streamKey: '1', dir: 'h2g', peerId: 2, cabName: 'HostCab', oppositePeerId: 3 };
    b24Snif.observe(b24Host, libcommFrame(1, srNoticePlayers));
    b24Snif.observe(b24Host, libcommFrame(4, Buffer.from([0])));
    b24Snif.observe(b24Host, libcommFrame(10, Buffer.concat([songRecord(38799, 0), songRecord(38698, 2)])));
    b24Snif.observe(b24Host, libcommFrame(12, Buffer.alloc(0x10)));
    const b24Res0 = Buffer.concat([
      u32le(0),
      stageResultRecord(14, 0, 433110, 373), stageResultRecord(14, 0, 0, 0),
      stageResultRecord(14, 0, 518760, 409), stageResultRecord(14, 0, 0, 0),
    ]);
    b24Snif.observe(b24Host, libcommFrame(15, b24Res0));
    b24Snif.observe(b24Host, libcommFrame(12, Buffer.alloc(0x10)));
    const b24Res1 = Buffer.concat([
      u32le(1),
      stageResultRecord(14, 2, 600000, 500), stageResultRecord(14, 2, 0, 0),
      stageResultRecord(14, 2, 400000, 350), stageResultRecord(14, 2, 0, 0),
    ]);
    b24Snif.observe(b24Host, libcommFrame(15, b24Res1));
    b24Snif.observe(b24Host, libcommFrame(10, Buffer.concat([songRecord(38000, 1), songRecord(38001, 3)])));
    assert.strictEqual(battles24.length, 1, 'loop-back must finalize exactly one battle');
    const b24 = battles24[0];
    assert.strictEqual(b24.playStyle, '1vs1', 'one occupied seat per side = 1vs1');
    assert.strictEqual(b24.ruleByte, null, 'no rule notice sent in this scenario');
    assert.strictEqual(b24.songs.length, 2, 'both stage songs present');
    assert.strictEqual(b24.songs[0].mcode, 38799);
    assert.strictEqual(b24.songs[0].difficulty, 0);
    assert.strictEqual(b24.songs[1].mcode, 38698);
    assert.strictEqual(b24.songs[1].difficulty, 2);
    // Each song ranks its own players by EX; idle seats excluded (2 players).
    // song0: PLAYER1 ex409 beats STAC ex373.
    assert.deepStrictEqual(b24.songs[0].players.map(p => p.name), ['PLAYER1', 'STAC']);
    assert.deepStrictEqual(b24.songs[0].players.map(p => p.rank), [1, 2]);
    assert.deepStrictEqual(b24.songs[0].players.map(p => p.exScore), [409, 373]);
    assert.deepStrictEqual(b24.songs[0].players.map(p => p.score), [518760, 433110]);
    // song1: STAC ex500 beats PLAYER1 ex350 (order flips vs song0).
    assert.deepStrictEqual(b24.songs[1].players.map(p => p.name), ['STAC', 'PLAYER1']);
    assert.deepStrictEqual(b24.songs[1].players.map(p => p.rank), [1, 2]);
    assert.strictEqual(b24.songs[0].players[1].cabName, 'HostCab');
    assert.strictEqual(b24.songs[0].players[1].side, 1);
    assert.strictEqual(b24.songs[0].players[0].side, 2);
    // Grades per song from score: 518760->D, 433110->null, 600000->C, 400000->null.
    assert.strictEqual(b24.songs[0].players[0].grade, 'D');
    assert.strictEqual(b24.songs[0].players[1].grade, null);
    assert.strictEqual(b24.songs[1].players[0].grade, 'C');
    assert.strictEqual(b24.songs[1].players[1].grade, null);

    // 24b. Grade letter from score (best-effort DDR WORLD thresholds),
    //      computed per song; failed (<500000) -> null.
    const grSnif = new BplMatchSniffer(false);
    const grBattles = [];
    grSnif.onBattle = b => grBattles.push(b);
    const grHost = { room: 'gr', streamKey: '1', dir: 'h2g', peerId: 2, cabName: 'HostCab', oppositePeerId: 3 };
    grSnif.observe(grHost, libcommFrame(1, srNoticePlayers));
    grSnif.observe(grHost, libcommFrame(4, Buffer.from([0])));
    grSnif.observe(grHost, libcommFrame(10, Buffer.concat([songRecord(38799, 0), songRecord(38698, 2)])));
    grSnif.observe(grHost, libcommFrame(12, Buffer.alloc(0x10)));
    // slot0: song0 AAA (995000), song1 AA+ (960000)
    // slot2: song0 AA (920000), song1 A+ (870000)
    grSnif.observe(grHost, libcommFrame(15, Buffer.concat([
      u32le(0),
      stageResultRecord(14, 0, 995000, 600), stageResultRecord(14, 0, 0, 0),
      stageResultRecord(14, 0, 920000, 550), stageResultRecord(14, 0, 0, 0),
    ])));
    grSnif.observe(grHost, libcommFrame(12, Buffer.alloc(0x10)));
    grSnif.observe(grHost, libcommFrame(15, Buffer.concat([
      u32le(1),
      stageResultRecord(14, 2, 960000, 580), stageResultRecord(14, 2, 0, 0),
      stageResultRecord(14, 2, 870000, 500), stageResultRecord(14, 2, 0, 0),
    ])));
    grSnif.resetMatch('gr');
    assert.strictEqual(grBattles.length, 1);
    // Per-song grades: song0 slot0 AAA / slot2 AA; song1 slot0 AA+ / slot2 A+.
    assert.strictEqual(grBattles[0].songs[0].players[0].grade, 'AAA');
    assert.strictEqual(grBattles[0].songs[0].players[1].grade, 'AA');
    assert.strictEqual(grBattles[0].songs[1].players[0].grade, 'AA+');
    assert.strictEqual(grBattles[0].songs[1].players[1].grade, 'A+');

    // 24c. 2v2 (4 players): one participant hit no notes (score 0) but must
    //      still appear (last place); each song ranks its players by EX.
    const fourPlayers = Buffer.concat([
      Buffer.alloc(8),
      playerRecord(0, 79944316, 'STAC', 20),
      playerRecord(1, 11111111, 'AIDA', 20),
      playerRecord(2, 46825395, 'EL-BUNNY', 30),
      playerRecord(3, 22222222, 'NOVA', 30),
    ]);
    const b24cSnif = new BplMatchSniffer(false);
    const b24cBattles = [];
    b24cSnif.onBattle = b => b24cBattles.push(b);
    const b24cHost = { room: 'b24c', streamKey: '1', dir: 'h2g', peerId: 2, cabName: 'HostCab', oppositePeerId: 3 };
    b24cSnif.observe(b24cHost, libcommFrame(1, fourPlayers));
    b24cSnif.observe(b24cHost, libcommFrame(4, Buffer.from([0])));
    b24cSnif.observe(b24cHost, libcommFrame(8, Buffer.from([0x02, 0x00])));
    b24cSnif.observe(b24cHost, libcommFrame(10, Buffer.concat([songRecord(38799, 0), songRecord(38698, 2)])));
    b24cSnif.observe(b24cHost, libcommFrame(12, Buffer.alloc(0x10)));
    // EX ordering deliberately differs from raw-score ordering for slot1 vs
    // slot2 so the test proves rank follows EX. slot3 = no-note player.
    b24cSnif.observe(b24cHost, libcommFrame(15, Buffer.concat([
      u32le(0),
      stageResultRecord(14, 0, 900000, 500),  // slot0 STAC
      stageResultRecord(14, 0, 950000, 300),  // slot1 AIDA: higher score, lower EX
      stageResultRecord(14, 0, 800000, 450),  // slot2 EL-BUNNY: lower score, higher EX
      noNoteRecord(14, 0),                    // slot3 NOVA: hit nothing
    ])));
    b24cSnif.observe(b24cHost, libcommFrame(12, Buffer.alloc(0x10)));
    b24cSnif.observe(b24cHost, libcommFrame(15, Buffer.concat([
      u32le(1),
      stageResultRecord(14, 2, 900000, 500),
      stageResultRecord(14, 2, 950000, 300),
      stageResultRecord(14, 2, 800000, 450),
      noNoteRecord(14, 2),
    ])));
    b24cSnif.resetMatch('b24c');
    assert.strictEqual(b24cBattles.length, 1);
    const b24c = b24cBattles[0];
    assert.strictEqual(b24c.playStyle, 'DUO 2vs2', 'two occupied seats per side = DUO 2vs2');
    assert.strictEqual(b24c.ruleByte, 0x02, 'rule-notice first byte captured');
    assert.strictEqual(b24c.songs.length, 2);
    for (const s of b24c.songs) {
      assert.strictEqual(s.players.length, 4, 'all 4 occupied seats must appear, incl. the no-note player');
      // Per-song rank by EX: STAC 500 (1), EL-BUNNY 450 (2), AIDA 300 (3),
      // NOVA 0-score -> last (4). AIDA has higher raw score than EL-BUNNY but
      // lower EX, proving rank follows EX not score.
      assert.deepStrictEqual(s.players.map(p => p.name), ['STAC', 'EL-BUNNY', 'AIDA', 'NOVA']);
      assert.deepStrictEqual(s.players.map(p => p.rank), [1, 2, 3, 4]);
      assert.deepStrictEqual(s.players.map(p => p.exScore), [500, 450, 300, 0]);
    }
    const nova = b24c.songs[0].players[3];
    assert.strictEqual(nova.score, 0);
    assert.strictEqual(nova.grade, null);
    assert.strictEqual(nova.side, 2);

    // 25. Session-end finalization feeds the relay history; cap 10, newest first.
    const hHost = { room: 'hist', streamKey: '1', dir: 'h2g', peerId: 2, cabName: 'HostCab', oppositePeerId: 3 };
    relay.sniffer.observe(hHost, libcommFrame(1, srNoticePlayers));
    relay.sniffer.observe(hHost, libcommFrame(4, Buffer.from([0])));
    relay.sniffer.observe(hHost, libcommFrame(10, Buffer.concat([songRecord(38799, 0), songRecord(38698, 2)])));
    relay.sniffer.observe(hHost, libcommFrame(12, Buffer.alloc(0x10)));
    relay.sniffer.observe(hHost, libcommFrame(15, b24Res0));
    relay.sniffer.observe(hHost, libcommFrame(12, Buffer.alloc(0x10)));
    relay.sniffer.observe(hHost, libcommFrame(15, b24Res1));
    relay.sniffer.resetMatch('hist'); // session end -> finalize
    assert.strictEqual(relay.getHistory()[0].room, 'hist');
    for (let i = 0; i < 12; i++) {
      const room = `cap${i}`;
      const obs = { room, streamKey: '1', dir: 'h2g', peerId: 2, cabName: 'HostCab', oppositePeerId: 3 };
      relay.sniffer.observe(obs, libcommFrame(1, srNoticePlayers));
      relay.sniffer.observe(obs, libcommFrame(4, Buffer.from([0])));
      relay.sniffer.observe(obs, libcommFrame(10, Buffer.concat([songRecord(38799, 0), songRecord(38698, 2)])));
      relay.sniffer.observe(obs, libcommFrame(12, Buffer.alloc(0x10)));
      relay.sniffer.observe(obs, libcommFrame(15, b24Res0));
      relay.sniffer.resetMatch(room);
    }
    const hist = relay.getHistory();
    assert.strictEqual(hist.length, 10, 'history must cap at 10');
    assert.strictEqual(hist[0].room, 'cap11', 'newest first');
    assert.strictEqual(hist[9].room, 'cap2');

    // 26. Persistence round-trip: history is written to disk and reloaded.
    assert.ok(fs.existsSync(histFile), 'history file must exist');
    const persisted = JSON.parse(fs.readFileSync(histFile, 'utf8'));
    assert.strictEqual(persisted.length, 10);
    assert.strictEqual(persisted[0].room, 'cap11');
    const relay2 = new BplRelayServer(async () => null, undefined, histFile);
    assert.strictEqual(relay2.getHistory().length, 10);
    assert.strictEqual(relay2.getHistory()[0].room, 'cap11');
    await relay2.stop();
  } finally {
    CONFIG.require_pcbid_auth = prevAuth;
    CONFIG.bpl_capture = prevCapture;
    await relay.stop();
    fs.rmSync(histDir, { recursive: true, force: true });
  }

  console.log('BPL relay integration test passed (all 28 scenarios)');
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
