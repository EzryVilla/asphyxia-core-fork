# Plan: BPL Online Relay (Built into `asphyxia-core-fork` + `bpl_relay.dll`)

> Status: **Ready for handoff / implementation by another agent**  
> Goal: Allow two DDR WORLD (`MDX-003`) PCs over the internet (behind any NAT/CGNAT, with zero VPN and zero port forwarding) to discover and play **In-Shop Battle Mode (BPL)** through the existing `asphyxia-core` VPS server (`eamuse mx`).

---

## 1. Background & Existing Workspace Context

- **Server repo**: `d:\code\New folder\asphyxia-core-fork` (GitHub: `EzryVilla/asphyxia-core-fork`, branch `master`)
  - Already has an unused CLI/config option `matching_port` (default `5700`) in `src/utils/ArgConfig.ts` (`CONFIG.matching_port`).
  - Runs on Linux x64 Ubuntu (`GLIBC 2.35`). Cross-compiled from Windows via `@yao-pkg/pkg` targeting `node22-linux-x64` with **`--no-bytecode --public-packages "*" --public`** and `--options "no-warnings,experimental-sqlite"` (plus `@napi-rs/canvas-linux-x64-gnu@1.0.3` in `node_modules/`).
  - Deploy bundle lives in `d:\code\New folder\linux-server-deploy\`.
- **Game build**: `D:\MDX-003-2026032400` (`modules\gamemdx.dll` has `Enable BPL Battle Mode P4IO JFA White Cab` already baked in).
- **BPL Research doc**: `d:\code\New folder\ddr-world-universal-modpack-main\docs\bpl_battle_mode_research.md`
  - BPL Battle uses Konami's `LibComm` on **Port `6198`** (`0x1836`):
    1. **Discovery (UDP `6198`)**: Both cabinets send local UDP broadcasts on port `6198` announcing `matching_group` and `matching_side` (`1` = Host, `2` = Guest).
    2. **Game Sync (TCP `6198`)**: Guest connects via TCP to Host's IP on port `6198` for `PlayerInfo`, `DecidedMusic`, `MusicStartSync`, `StageResult`, and `KeepAlive`.
    3. **Latency note**: Local arrow timing is NOT lockstepped over the network; 50–150 ms VPS relay latency has zero impact on local gameplay.

---

## 2. High-Level Architecture

Do **not** patch `gamemdx.dll`'s `LibComm` internals (brittle across game updates). Instead:
1. **Server (`asphyxia-core-fork`)**: Listen on `CONFIG.matching_port` (e.g., `5700` or `6199`) as a lightweight **BPL Room Relay** that authenticates cabinets via `GetCabinetByPCBID()`, fans out raw UDP `6198` discovery packets to peers in the same room, and bridges multiplexed TCP `6198` streams between Guest and Host.
2. **Client (`bpl_relay.dll` + `bpl_relay.ini`)**: A tiny 64-bit DLL injected via Spice2x (`-i bpl_relay.dll`) that hooks **Winsock (`ws2_32.dll`) strictly for port `6198`**. Because it hooks Winsock rather than `gamemdx.dll`, it is **100% version-independent** across future DDR WORLD updates.

```text
  Cabinet A (Host, Side 1)                  VPS (asphyxia-core)                   Cabinet B (Guest, Side 2)
  ┌─────────────────────────┐              ┌──────────────────────┐              ┌─────────────────────────┐
  │ gamemdx.dll (LibComm)   │              │ BplRelayServer       │              │ gamemdx.dll (LibComm)   │
  │  UDP/TCP :6198          │              │  TCP :matching_port  │              │  UDP/TCP :6198          │
  │         ↕               │              │  (default 5700)      │              │         ↕               │
  │ bpl_relay.dll (Winsock) │◄── 1 TCP ───►│  Room router +       │◄── 1 TCP ───►│ bpl_relay.dll (Winsock) │
  │  virtual peer 127.0.0.2 │  multiplexed │  PCBID auth +        │  multiplexed │  virtual peer 127.0.0.2 │
  └─────────────────────────┘   tunnel     │  WebUI lobby status  │   tunnel     └─────────────────────────┘
                                           └──────────────────────┘
```

---

## 3. Step 0 — Quick Packet Verification (Do This First!)

Before coding the UDP/TCP rewrite, capture one local `LibComm` UDP `6198` broadcast packet from `gamemdx.dll` (e.g., with a 10-line Python UDP listener on port `6198` while entering BPL Battle mode on `D:\MDX-003-2026032400`):
- **Confirm**: Does `LibComm` obtain the Host's TCP IP from `recvfrom()`'s `sockaddr_in.sin_addr`, OR is the Host's IPv4 address also embedded inside the UDP `6198` payload bytes?
  - If taken from `recvfrom()` `sin_addr`: injecting received broadcasts from `127.0.0.2` (or rewriting `from->sin_addr` to `127.0.0.2`) is all that's needed.
  - If embedded inside the UDP payload: replace the sender's 4-byte IPv4 (or ASCII IP) in the payload with `127.0.0.2` (or intercept `connect()` on **any** non-loopback IP with `port == 6198` and redirect it to the local proxy `127.0.0.2:6198` — redirecting `connect()` for any `port == 6198` handles **both** cases automatically!).

---

## 4. Wire Protocol Specification (Client DLL ↔ `asphyxia-core` Relay)

Single persistent TCP connection per cabinet to `<vps_host>:<matching_port>`.  
Every frame uses a 5-byte header: `[u8 type][u32be length][payload...]` (max frame 64 KB).

| Type | Name | Direction | Payload |
| :--- | :--- | :--- | :--- |
| `0x01` | `HELLO` | C → S | JSON: `{"pcbid":"01...","room":"default","side":1,"name":"Ezry Home"}` |
| `0x02` | `HELLO_ACK` | S → C | JSON: `{"ok":true,"peerId":2,"cabName":"Ezry Home","error":""}` |
| `0x03` | `UDP_BCAST` | Both | `[u8 srcPeerId][raw UDP 6198 datagram bytes]` (S fills `srcPeerId` before forwarding to other peers in the same `room`) |
| `0x04` | `TCP_OPEN` | C → S → C | `[u32be streamId][u8 targetPeerId]` (Guest opens stream to Host `targetPeerId`; S forwards to Host with `srcPeerId`) |
| `0x05` | `TCP_OPEN_ACK` | C → S → C | `[u32be streamId][u8 ok]` (Host connects to its local `127.0.0.1:6198` and replies `ok=1` or `0`) |
| `0x06` | `TCP_DATA` | Both | `[u32be streamId][raw TCP payload bytes]` |
| `0x07` | `TCP_CLOSE` | Both | `[u32be streamId]` |
| `0x08` | `PING` / `PONG` | Both | Empty (heartbeat every 15s; disconnect dead peers after 45s) |

**Virtual Peer IP Mapping**:
- Each connected peer in a room gets a small `peerId` (`2..254`).
- Its virtual loopback IP on every other peer's PC is **`127.0.0.<peerId>`** (Windows natively routes all `127.0.0.0/8` traffic on loopback!).
- When Peer B receives `UDP_BCAST` from `peerId=2`, Peer B injects it as coming from `127.0.0.2:6198`.
- When Peer B's `gamemdx.dll` calls `connect()` to `127.0.0.2:6198` (or any remote IP on port `6198`), `bpl_relay.dll` connects it to the local proxy socket which sends `TCP_OPEN(streamId, targetPeerId=2)` over the VPS tunnel.

---

## 5. Part 1 — Server Implementation (`asphyxia-core-fork`)

### Files to create / modify
1. **New file `src/bpl/BplRelayServer.ts`**:
   - Uses Node's built-in `net.createServer()` (zero extra npm dependencies).
   - Listens on `CONFIG.matching_port` (only if `CONFIG.matching_port > 0`, default `5700`).
   - On `HELLO`:
     - If `CONFIG.require_pcbid_auth` is true, validate `pcbid` via `GetCabinetByPCBID(pcbid)` from `src/utils/EamuseIO.ts`; reject with `HELLO_ACK { ok: false, error: "Unregistered PCBID" }` if not found.
     - Attach friendly `cabName` from `cabinet.name` (fallback to client-provided `name` or `pcbid`).
     - Join `room` (normalized lowercase string, default `"default"`) and assign unique `peerId` in `2..254`.
   - On `UDP_BCAST`: broadcast to all *other* authenticated peers in the same `room` with sender's `peerId`.
   - On `TCP_OPEN` / `TCP_OPEN_ACK` / `TCP_DATA` / `TCP_CLOSE`: route strictly between the two peers in the same `room` using `(room, peerId, streamId)`.
   - Clean up all open `streamId`s and send `TCP_CLOSE` to the opposite peer on socket disconnect.
   - Export `getBplRelayStatus()` returning active rooms and connected cabinets (`cabName`, `pcbid`, `room`, `side`, `connectedAt`) for the WebUI.
2. **Modify `src/index.ts`**:
   - Start `BplRelayServer` alongside the HTTP/e-amuse server on `CONFIG.matching_port` and log `[BPL Relay] Listening on port <port>`.
3. **Optional WebUI Lobby (`src/webui/routes/...` + Pug view)**:
   - Add a `GET /api/bpl/rooms` endpoint (authenticated users) and an optional **BPL Online** page in the sidebar showing currently online cabinets & rooms so players can see who is waiting.
   - Note: Keep Spanish UI consistency (`eamuse mx` branding).

---

## 6. Part 2 — Client Hook DLL (`bpl_relay.dll` + `bpl_relay.ini`)

### Config file (`bpl_relay.ini`, placed next to `spice64.exe`)
```ini
[bpl_relay]
enabled=1
host=eamuse-mx.ddnsfree.com
port=5700
room=default
; Optional: leave blank to auto-read PCBID from Spice2x -p / ea3-config.xml
pcbid=
; 1 = also allow normal local LAN UDP broadcasts alongside VPS relay
allow_lan=1
log=1
```

### Implementation details (C/C++ x64 DLL with MinHook)
- **Toolchain**: MinGW-w64 (`x86_64-w64-mingw32-g++`) or MSVC x64 + MinHook (static link `libstdc++`/`libgcc` or pure Win32 C so zero runtime DLL dependencies).
- **Auto-detect PCBID**: If `pcbid=` is empty in `bpl_relay.ini`, parse `-p <pcbid>` from `GetCommandLineA()` or fall back to reading `<pcbid>` from `prop/ea3-config.xml`.
- **Background Relay Thread**:
  - Maintains persistent TCP connection to `host:port` with auto-reconnect (backoff 2s–10s) and 15s `PING` keepalive.
  - Sends `HELLO` on connect.
  - Runs a local TCP listener on `127.0.0.2:6198` (or `127.0.0.1:<local_proxy_port>`) for outgoing Guest TCP `6198` connections.
  - On `UDP_BCAST` from VPS: injects the raw datagram into `gamemdx.dll`'s local UDP `6198` socket (either via loopback `sendto` from `127.0.0.<srcPeerId>` to `127.0.0.1:6198` if `gamemdx` binds `0.0.0.0:6198`, or via a thread-safe queue drained by hooked `recvfrom`/`WSARecvFrom`).
  - On `TCP_OPEN` from VPS (Host side): opens a local TCP connection to `127.0.0.1:6198` (Host's `gamemdx.dll` listener), replies `TCP_OPEN_ACK(ok=1)`, and pumps `TCP_DATA` bidirectionally.
- **Winsock Hooks (`ws2_32.dll`, strictly filtered to port `6198` / `htons(6198)`)**:
  1. `sendto` / `WSASendTo`: If destination port is `6198` and destination is broadcast (`255.255.255.255` or `*.255`), send `UDP_BCAST` to VPS relay. If `allow_lan=1`, also call original `sendto`.
  2. `connect` / `WSAConnect`: If destination port is `6198` and destination is `127.0.0.<peerId>` (or a non-local IP matched to a relay peer), redirect the `sockaddr_in` to the local relay TCP proxy port and tag the socket with `targetPeerId` so the proxy opens `TCP_OPEN(streamId, targetPeerId)`.
  3. `bind`: Observe local UDP/TCP `6198` bind address (handle both `INADDR_ANY` and specific adapter IP bindings).
  4. *(If `gamemdx.dll` binds UDP `6198` to a specific LAN IP instead of `0.0.0.0`)*: Hook `recvfrom` / `WSARecvFrom` (and `select` / `WSAPoll` if non-blocking) on that UDP `6198` socket to deliver queued `UDP_BCAST` packets directly with `from->sin_addr = 127.0.0.<srcPeerId>`.

---

## 7. Verification & Deployment Checklist

- [ ] **Step 0 capture**: Verify `LibComm` UDP `6198` packet format and whether Host IP is read from `sockaddr_in` or embedded in payload.
- [ ] **Server unit/integration test**: Connect two mock Node.js clients to `BplRelayServer` on port `5700`, verify `HELLO` + PCBID auth, verify `UDP_BCAST` fanout between peers in the same room (and isolation between different rooms), verify bidirectional `TCP_OPEN`/`TCP_DATA`/`TCP_CLOSE` stream bridging.
- [ ] **Local 2-PC / 2-instance test**: Run `bpl_relay.dll` on two DDR WORLD instances (`matching_group=1`, `matching_side=1` vs `2`) pointing at VPS `eamuse-mx.ddnsfree.com:5700`, confirm "In-shop battle mode" becomes selectable, players match, pick songs, sync start, and complete a full BPL Battle round.
- [ ] **Firewall**: Open TCP `5700` (or configured `matching_port`) on the VPS firewall (`ufw allow 5700/tcp`).
- [ ] **Linux build**: Cross-compile `asphyxia-core-fork` to Linux x64 (`node22-linux-x64` with `--no-bytecode --public-packages "*" --public`), update `d:\code\New folder\linux-server-deploy\`, and commit/push `asphyxia-core-fork`.
