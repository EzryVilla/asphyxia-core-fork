const net = require('net');
const assert = require('assert');

const { CONFIG } = require('../dist/utils/ArgConfig.js');
const {
  BplRelayServer,
  BplFrameType,
  encodeBplFrame,
} = require('../dist/bpl/BplRelayServer.js');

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
  CONFIG.require_pcbid_auth = true;

  const allowed = new Set(['HOST-PCB', 'GUEST-PCB', 'OTHER-PCB']);
  const relay = new BplRelayServer(async pcbid => {
    if (!allowed.has(pcbid)) return null;
    return { pcbid, name: `Cabinet ${pcbid}` };
  });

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
  } finally {
    CONFIG.require_pcbid_auth = prevAuth;
    await relay.stop();
  }

  console.log('BPL relay integration test passed (all 9 scenarios)');
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
