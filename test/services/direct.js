// Direct connect: the C# TestDirectCrypto vectors, STUN, ROOM_READY, and two players through the attempt
// and the mesh over loopback (offline); then the network report against the server.
const setup = require('../lib/setup')
const { testModule, asyncTest, resolveTest, skipTest, ok } = require('../lib/harness')
const BC = require('@braincloud/client')

const D = BC.BrainCloudClient.direct
const HMAC = 'hmac-sha256'
const CHACHA = 'chacha20-poly1305'
const EPOCH = Buffer.from('1011121314151617', 'hex')
const KEY_0_TO_1 = '2204a6dd79af04b43d319cab844520fd9406438526448b81e075b7198e9e45c1'
const KEY_1_TO_0 = '4ffdc8cbd25c2fd112b06daae019d3871bab182bbd2d35562ed4304483feb29f'
const KEY_3_TO_7 = '2ccba3754420ea1da0c41b9b6bf6525dc83c3852878cfc6f0f8e9ff8ff791773'
const KEY_0_TO_1_OTHER_EPOCH = 'c13baac947ab539a2a24c90ab1522c86f9112d6e40e35310d193df201d7fff75'
const KEY_HMAC_0_TO_1 = '0c3cf0a6686f46f4848d36128969a1bc1ca024809751e8ba972b2d4f42552732'
const PUNCH_DATAGRAM = 'b100011011121314151617000000000000000519918d80a24f673f459f5f353173c9685a6e6e2e40'
const PUNCH_DATAGRAM_HMAC = 'b100011011121314151617000000000000000510000000018b81b3f2d111c7a9e48463375ac28c13'
const PUNCH = Buffer.from([16, 0, 0, 0, 1])

function H (hex) {
    return Buffer.from(hex, 'hex')
}

function seq (start, n) {
    const b = Buffer.alloc(n)
    for (let i = 0; i < n; i++) b[i] = (start + i) & 0xff
    return b
}

// Each test collects its own checks and reports them as one
function checks () {
    const errors = []
    const expect = (cond, msg) => { if (!cond) errors.push(msg) }
    expect.eq = (actual, wanted, msg) => expect(actual === wanted, (msg || '') + ' got ' + actual + ', wanted ' + wanted)
    expect.done = () => { ok(errors.length === 0, errors.join('; ') || 'all checks'); resolveTest() }
    return expect
}

function throws (fn) {
    try { fn() } catch (e) { return true }
    return false
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function testDirectOffline () {
    if (!testModule('DirectConnect', null, null)) return
    const P = D.packet()
    // Both ciphers, whatever the environment says
    P.setChaCha20Poly1305(true)

    await asyncTest('crypto known answers', () => {
        const e = checks()
        e.eq(P.sha256(Buffer.from('abc')).toString('hex'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
        e.eq(P.hmac(Buffer.alloc(20, 0x0b), Buffer.from('Hi There')).toString('hex'), 'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7')
        e.eq(P.hkdf(H('000102030405060708090a0b0c'), Buffer.alloc(22, 0x0b), H('f0f1f2f3f4f5f6f7f8f9'), 42).toString('hex'),
            '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865')
        e.eq(P.hkdf(Buffer.alloc(0), Buffer.alloc(22, 0x0b), Buffer.alloc(0), 42).toString('hex'),
            '8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8')
        e.done()
    })

    await asyncTest('packet fixed values', () => {
        const e = checks()
        const pairKey = seq(0, 16)
        e.eq(P.deriveKey(pairKey, CHACHA, 0, 1, EPOCH).toString('hex'), KEY_0_TO_1, '0 to 1')
        e.eq(P.deriveKey(pairKey, CHACHA, 1, 0, EPOCH).toString('hex'), KEY_1_TO_0, '1 to 0')
        e.eq(P.deriveKey(pairKey, CHACHA, 3, 7, EPOCH).toString('hex'), KEY_3_TO_7, '3 to 7')
        e.eq(P.deriveKey(pairKey, CHACHA, 0, 1, seq(0x20, 8)).toString('hex'), KEY_0_TO_1_OTHER_EPOCH, 'other epoch')
        e.eq(P.deriveKey(pairKey, HMAC, 0, 1, EPOCH).toString('hex'), KEY_HMAC_0_TO_1, 'hmac key')
        e.eq(P.seal(CHACHA, H(KEY_0_TO_1), 0, 1, EPOCH, 5, PUNCH).toString('hex'), PUNCH_DATAGRAM, 'chacha punch')
        e.eq(P.seal(HMAC, H(KEY_HMAC_0_TO_1), 0, 1, EPOCH, 5, PUNCH).toString('hex'), PUNCH_DATAGRAM_HMAC, 'hmac punch')
        e(PUNCH.equals(P.open(HMAC, H(KEY_HMAC_0_TO_1), 0, 1, H(PUNCH_DATAGRAM_HMAC))), 'hmac opens')
        e(PUNCH.equals(P.open(CHACHA, H(KEY_0_TO_1), 0, 1, H(PUNCH_DATAGRAM))), 'chacha opens')
        const d = P.seal(HMAC, H(KEY_HMAC_0_TO_1), 0, 1, EPOCH, 0x0102030405060708n, Buffer.alloc(0))
        e.eq(d.subarray(0, 19).toString('hex'), 'b10001' + '1011121314151617' + '0102030405060708', 'big-endian sequence')

        const packet = Buffer.concat([Buffer.from([2, 0xd1, 0x23, 0x40, 0, 0, 0, 0, 0]), Buffer.from(Array.from({ length: 1024 }, (_, i) => i % 256))])
        for (const [cipher, hash, tag] of [
            [HMAC, '92f1d6b388acb8089b2bc4875aae5d1e805a59a85311f88d4c2fc11acefccae9', 'e6be093c0d74a1aa68484a5b009c2279'],
            [CHACHA, '6e7704334254948a33fc33d70fce8ff6e9f6da23bbe812ee28b0d05012b5e1dc', 'af8efa21e96fc8e5d60c9bf5d1974461']
        ]) {
            const key = P.deriveKey(pairKey, cipher, 0, 1, EPOCH)
            const full = P.seal(cipher, key, 0, 1, EPOCH, 0x0102030405060708n, packet)
            e.eq(full.length, 1068, cipher + ' length')
            e.eq(P.sha256(full).toString('hex'), hash, cipher + ' full datagram')
            e.eq(full.subarray(full.length - 16).toString('hex'), tag, cipher + ' tag')
            e(packet.equals(P.open(cipher, key, 0, 1, full)), cipher + ' opens')
        }
        e.done()
    })

    await asyncTest('packet refuses other ids, keys and any change', () => {
        const e = checks()
        const pairKey = seq(0, 16)
        for (const cipher of [HMAC, CHACHA]) {
            const k01 = P.deriveKey(pairKey, cipher, 0, 1, EPOCH)
            const d = P.seal(cipher, k01, 0, 1, EPOCH, 5, PUNCH)
            e(P.open(cipher, k01, 0, 2, d) === null, cipher + ' other receiver')
            e(P.open(cipher, k01, 3, 1, d) === null, cipher + ' other sender')
            e(P.open(cipher, P.deriveKey(pairKey, cipher, 1, 0, EPOCH), 0, 1, d) === null, cipher + ' other key')
            for (let i = 0; i < d.length; i++) {
                const changed = Buffer.from(d)
                changed[i] ^= 1
                if (P.open(cipher, k01, 0, 1, changed) !== null) e(false, cipher + ' byte ' + i)
            }
        }
        e(throws(() => P.deriveKey(pairKey, 'aes-128-gcm', 0, 1, EPOCH)), 'unknown cipher')
        e(throws(() => P.deriveKey(seq(0, 4), HMAC, 0, 1, EPOCH)), 'short pair key')
        e(throws(() => P.deriveKey(pairKey, HMAC, 0, 256, EPOCH)), 'net id 256')
        const most = P.MAX_DATAGRAM_LENGTH - P.OVERHEAD
        e.eq(P.seal(HMAC, H(KEY_HMAC_0_TO_1), 0, 1, EPOCH, 0, Buffer.alloc(most)).length, P.MAX_DATAGRAM_LENGTH, 'longest')
        e(throws(() => P.seal(HMAC, H(KEY_HMAC_0_TO_1), 0, 1, EPOCH, 0, Buffer.alloc(most + 1))), 'too long')
        e(throws(() => new P.Session(HMAC, 0, { 1: pairKey, 2: pairKey })), 'a shared pair key')
        e(throws(() => new P.Session(HMAC, 0, { 0: pairKey })), 'itself')
        e(throws(() => new P.Session(HMAC, 0, {})), 'no peers')
        e.done()
    })

    await asyncTest('sender and receiver: each once, only forward', () => {
        const e = checks()
        const pairKey = seq(0, 16)
        for (const cipher of [HMAC, CHACHA]) {
            const prefix = seq(0xa0, 4)
            const r = new P.Receiver(pairKey, cipher, 0, 1)
            const s1 = new P.Sender(pairKey, cipher, 0, 1, P.makeEpoch(prefix, 1))
            const a = s1.seal(PUNCH)
            const b = s1.seal(PUNCH)
            e(PUNCH.equals(r.open(b)), 'out of order is fine')
            e(PUNCH.equals(r.open(a)), 'the earlier one')
            e(r.open(a) === null, 'a repeat')
            const s2 = new P.Sender(pairKey, cipher, 0, 1, P.makeEpoch(prefix, 2))
            e(PUNCH.equals(r.open(s2.seal(PUNCH))), 'a later epoch')
            e(r.open(s1.seal(PUNCH)) === null, 'an earlier epoch')
            e(r.open(new P.Sender(pairKey, cipher, 0, 1, P.makeEpoch(seq(0xb0, 4), 9)).seal(PUNCH)) === null, 'another prefix')
        }
        const w = new P.ReplayWindow()
        w.accept(0); w.accept(10); w.accept(100)
        e(!w.isNew(100 - 64) && w.isNew(100 - 63), 'replay window edges')
        e.done()
    })

    await asyncTest('STUN request and response', () => {
        const e = checks()
        const S = D.stun()
        const tx = seq(1, 12)
        const req = S.buildRequest(tx, Buffer.from('abcde'))
        e.eq(req.subarray(0, 4).toString('hex'), '0001000c', 'header')
        const port = 40000 ^ 0x2112
        const attrs = Buffer.from([0x00, 0x20, 0x00, 0x08, 0, 1, port >> 8, port & 0xff, 203 ^ 0x21, 0 ^ 0x12, 113 ^ 0xa4, 5 ^ 0x42])
        const head = Buffer.alloc(8)
        head.writeUInt16BE(0x0101, 0); head.writeUInt16BE(attrs.length + 8, 2); head.writeUInt32BE(0x2112a442, 4)
        const msg = Buffer.concat([head, tx, attrs, Buffer.from([0x80, 0x28, 0, 4, 0, 0, 0, 0])])
        const at = msg.length - 8
        msg.writeUInt32BE(S.fingerprint(msg, at), at + 4)
        const r = S.parseResponse(msg, tx)
        e.eq(r.ip, '203.0.113.5', 'ip')
        e.eq(r.port, 40000, 'port')
        msg[msg.length - 1] ^= 1
        e(!!S.parseResponse(msg, tx).error, 'a bad FINGERPRINT is refused')
        e(!!S.parseResponse(msg, seq(2, 12)).error, 'another transaction is refused')
        e.eq(S.classifyMapping([{ ip: '1.2.3.4', port: 5 }, { ip: '1.2.3.4', port: 5 }]), 'eim')
        e.eq(S.classifyMapping([{ ip: '1.2.3.4', port: 5 }, { ip: '1.2.3.4', port: 6 }]), 'apdm')
        e.eq(S.classifyMapping([{ ip: '1.2.3.4', port: 5 }, { error: 'x' }]), 'unknown')
        e(!JSON.stringify(D.NatProbe.natInfo({ mapping: 'eim', udp: true, public: { ip: '1.2.3.4' } })).includes('1.2.3.4'), 'natInfo never holds an address')
        e.done()
    })

    await asyncTest('ROOM_READY resolve', () => {
        const e = checks()
        const relay = setup.bc.relay
        const direct = { operation: 'ROOM_READY', data: { lobbyId: 'L1', connectData: { type: 'direct' } } }
        let r = relay.tryGetConnectOptionsFromRoomReady('WEBSOCKET', false, direct)
        e(r.ok && r.connectionType === 'DIRECT' && r.options.lobbyId === 'L1', 'direct')
        const relayRoom = { lobbyId: 'L2', passcode: 'pc', connectData: { address: '1.2.3.4', ports: { ws: 9100, tcp: 9101, udp: 9102 }, secureUrl: 'wss://relay.example/x' } }
        r = relay.tryGetConnectOptionsFromRoomReady('WEBSOCKET', false, relayRoom)
        e(r.ok && r.options.port === 9100 && r.options.host === '1.2.3.4', 'ws port')
        r = relay.tryGetConnectOptionsFromRoomReady('WEBSOCKET', true, relayRoom)
        e(r.ok && r.options.host === 'wss://relay.example/x' && r.options.port === 0, 'wss uses secureUrl')
        r = relay.tryGetConnectOptionsFromRoomReady('WEBSOCKET', false, { lobbyId: 'L', passcode: 'p', connectData: { address: 'h', ports: { gamelift: 7777 } } })
        e(r.ok && r.options.port === 7777, 'gamelift')
        e(!relay.tryGetConnectOptionsFromRoomReady('WEBSOCKET', false, { operation: 'MEMBER_JOIN', data: {} }).ok, 'another event')
        e(!relay.tryGetConnectOptionsFromRoomReady('WEBSOCKET', false, { lobbyId: 'L' }).ok, 'no connectData')
        e(!relay.tryGetConnectOptionsFromRoomReady('WEBSOCKET', false, { lobbyId: 'L', connectData: { address: 'h', ports: { ws: 1 } } }).ok, 'no passcode')
        e(!relay.tryGetConnectOptionsFromRoomReady('UDP', false, relayRoom).ok, 'UDP is not a transport here')
        e(relay.tryGetConnectOptionsFromRoomReady('WEBSOCKET', false, JSON.stringify(direct)).ok, 'JSON text')
        e.done()
    })

    await asyncTest('player mask and reliable channel', () => {
        const e = checks()
        const M = D.Mesh
        e.eq(M.encodePlayerMask(1).toString('hex'), '800000000000', 'net id 0')
        e.eq(M.encodePlayerMask(Math.pow(2, 39)).toString('hex'), '000000000100', 'net id 39')
        const all = M.encodePlayerMask(0xffffffffff)
        e.eq(all.toString('hex'), 'ffffffffff00', 'everyone')
        e(M.maskHas(all, 0) && M.maskHas(all, 39) && !M.maskHas(M.encodePlayerMask(8), 4), 'maskHas')
        e.eq(M.profileIdOf('app:profile-1:conn'), 'profile-1', 'profile id')
        const ch = new D.ReliableChannel()
        const got = []
        const mask = M.encodePlayerMask(1)
        mask[5] = 2
        const mk = (id, v) => Buffer.concat([Buffer.from([2, (0xc000 | id) >> 8, id & 0xff]), mask, Buffer.from([v])])
        for (const [id, v] of [[1, 11], [0, 10], [0, 10], [2, 12]]) ch.receive(mk(id, v), (n, p) => got.push(p[9]))
        e.eq(got.join(','), '10,11,12', 'in order, once')
        e(D.ReliableChannel.packetLE(0xfff, 0), 'wraps')
        e.done()
    })

    for (const cipher of [HMAC, CHACHA]) {
        await asyncTest('two players over loopback, ' + cipher, async () => {
            const e = checks()
            await twoPlayers(cipher, e)
            e.done()
        })
    }
    P.setChaCha20Poly1305(undefined)
}

function player (cxId) {
    const p = { cxId, system: [], relay: [], requests: [] }
    p.probe = new D.NatProbe(null)
    p.probe.enabled = true
    p.connector = new D.Connector(null, p.probe)
    p.connector.localAddressesForTests = () => ['127.0.0.1']
    p.connector.sendForTests = (service, op, data, cb) => { p.requests.push({ service, op, data }); cb({ status: 200, data: {} }) }
    return p
}

async function pump (players, done, ms) {
    const until = Date.now() + ms
    while (Date.now() < until) {
        for (const p of players) {
            p.connector.update()
            if (p.mesh) p.mesh.update(D.NatProbe.nowMs())
        }
        if (done()) return true
        await sleep(2)
    }
    return false
}

async function twoPlayers (cipher, e) {
    const a = player('app:pa:ca')
    const b = player('app:pb:cb')
    const pairKey = seq(7, 16).toString('base64')
    for (const p of [a, b]) {
        const me = p === a ? 0 : 1
        const other = p === a ? b : a
        const msg = { service: 'lobby', operation: 'DIRECT_CONNECT', data: {
            lobbyId: 'L1', ownerCxId: a.cxId, cipher, timeoutSecs: 10, netId: me,
            peers: [{ cxId: other.cxId, netId: 1 - me, pairKey }] } }
        e(!p.connector.filterEvent(msg), 'DIRECT_CONNECT goes on to the game')
        e(!('pairKey' in msg.data.peers[0]), 'without its pair key')
    }
    // Each player's addresses reach the other, as the server relays them
    const reached = await pump([a, b], () => {
        for (const p of [a, b]) {
            const other = p === a ? b : a
            for (const r of p.requests) {
                if (r.op === 'SEND_DIRECT_CONNECT_CANDIDATES' && !r.sent) {
                    r.sent = true
                    e(other.connector.filterEvent({ service: 'lobby', operation: 'DIRECT_CONNECT_CANDIDATES',
                        data: { lobbyId: 'L1', cxId: p.cxId, candidates: r.data.candidates } }), 'candidates stay in the library')
                }
            }
        }
        return a.connector.state === 'Connected' && b.connector.state === 'Connected'
    }, 5000)
    e(reached, 'both reach each other (A ' + a.connector.state + ', B ' + b.connector.state + ')')
    if (!reached) return
    const result = a.requests.find(r => r.op === 'DIRECT_CONNECT_RESULT')
    e(result && result.data.peers[b.cxId] === true, 'A reports B reached')

    for (const p of [a, b]) {
        p.connector.filterEvent({ service: 'lobby', operation: 'ROOM_READY', data: { lobbyId: 'L1', connectData: { type: 'direct' } } })
        const connection = p.connector.takeConnection('L1')
        e(!!connection, 'takes the connection')
        p.mesh = new D.Mesh(connection, p.cxId, {
            onSystem: m => p.system.push(m),
            onRelay: (n, packet) => p.relay.push(packet.subarray(9).toString())
        }, null)
        p.mesh.sendForTests = (s, o, d, cb) => cb({ status: 200 })
        p.mesh.start(D.NatProbe.nowMs())
    }
    const connects = p => p.system.filter(m => m.op === 'CONNECT').length
    e(await pump([a, b], () => connects(a) === 2 && connects(b) === 2, 3000), 'each sees both CONNECTs')
    for (let i = 0; i < 20; i++) {
        a.mesh.sendRelay(Buffer.from('from A ' + i), 2, true, true, 0, D.NatProbe.nowMs())
        b.mesh.sendRelay(Buffer.from('from B ' + i), 0xffffffffff, i % 2 === 0, false, 2, D.NatProbe.nowMs())
    }
    await pump([a, b], () => a.relay.length >= 10 && b.relay.length >= 30, 3000)
    const fromA = b.relay.filter(s => s.startsWith('from A'))
    e.eq(fromA.length, 20, 'B got all of A\'s')
    e.eq(fromA[19], 'from A 19', 'in order')
    e.eq(b.relay.filter(s => s.startsWith('from B')).length, 20, "B's own echo")
    await pump([a, b], () => a.mesh.roundTripMs() >= 0, 2000)
    e(a.mesh.roundTripMs() >= 0, 'A measured a round trip')
    e.eq(b.mesh.endMatch({ op: 'END_MATCH' }, D.NatProbe.nowMs()), 'only the owner may end the match')
    e.eq(a.mesh.endMatch({ op: 'END_MATCH', reason: 'done' }, D.NatProbe.nowMs()), null, 'owner ends it')
    e(await pump([a, b], () => b.system.some(m => m.op === 'END_MATCH'), 2000), 'END_MATCH reaches B')
    a.mesh.closeNow()
    b.mesh.closeNow()
}

// Mirrors C# TestDirectConnectReport. Skipped where the server sends no stun section.
async function testDirectReport () {
    if (!testModule('DirectConnectReport', () => setup.setUpWithAuthenticate(), () => setup.tearDownLogout())) return

    await asyncTest('report after RTT connects, withdrawn when turned off', async () => {
        const e = checks()
        const bc = setup.bc
        // Direct connect is only deployed on internal for now
        if (!/\/\/api\.internal\.braincloudservers\.com/.test(bc.brainCloudClient.brainCloudManager._serverUrl)) {
            return skipTest('direct connect is only on internal for now')
        }
        const probe = bc.brainCloudClient.directProbe
        bc.relay.enableDirectConnect(true)
        e(bc.relay.isDirectConnectEnabled(), 'enabled')
        const rtt = await new Promise(res => bc.rttService.enableRTT(() => res(true), () => res(false)))
        if (!rtt) {
            e(false, 'enableRTT failed')
            bc.relay.enableDirectConnect(false)
            return e.done()
        }
        if (!probe.stunSectionReceived) {
            bc.relay.enableDirectConnect(false)
            bc.rttService.disableRTT()
            return skipTest('the server sent no stun section: no STUN service here, or the app\'s plan has no direct connect')
        }
        const settled = async get => {
            const until = Date.now() + 10000
            while (Date.now() < until && get() !== 'Accepted' && get() !== 'Failed') await sleep(20)
            return get()
        }
        e.eq(await settled(() => probe.state), 'Accepted', 'network report')
        if (probe.lastReport) console.log('    Network test: ' + probe.lastReport.mapping + ', UDP ' + probe.lastReport.udp + ' (' + probe.lastReport.detail + ')')
        bc.relay.enableDirectConnect(false)
        e(!bc.relay.isDirectConnectEnabled() && probe.state === 'None' && !probe.lastReport, 'off')
        e.eq(probe.withdrawalState, 'Sent', 'turning it off sends a withdrawal')
        e.eq(await settled(() => probe.withdrawalState), 'Accepted', 'withdrawal')
        bc.rttService.disableRTT()
        e.done()
    })
}

module.exports = async function () {
    await testDirectOffline()
    await testDirectReport()
}
