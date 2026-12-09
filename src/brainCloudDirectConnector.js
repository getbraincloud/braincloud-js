// Direct connect (Node only): this player's part in a lobby's direct connect attempt, as the C#
// DirectConnector: gather addresses, exchange them, punch every peer, report which were reached.
// Polled by update().

function BCDirectConnector (client, probe) {
  var P = BCDirectPacket()
  var C = BCDirectConnector
  var self = this

  this.client = client
  this.probe = probe
  this.state = C.NONE
  this.attempt = 0
  this.lobbyId = null
  this.ownerCxId = null
  this.lobbyOwnerCxId = null
  this.peers = {}
  this.peersByNetId = {}
  this.peerCount = 0
  this.unusablePeers = []
  this.session = null
  this.udp = null
  this.deadlineMs = 0
  this.connectedAtMs = 0
  this.lastPunchMs = 0
  this.lastKeepMappingMs = 0
  this.reported = false
  this.roomReady = false
  this.keepAliveRateSecs = 0
  this.handedOverLobbyId = null
  this.handedOverOwner = null
  this.lastNote = null
  // May trigger iOS's local network permission prompt; Node never runs there
  this.includeLocalAddresses = true
  // Tests: replacements for the clock, requests, local addresses and timings
  this.sendForTests = null
  this.nowForTests = null
  this.localAddressesForTests = null
  this.punchBudgetMsForTests = null

  var early = {}
  var earlyCount = 0
  var punches = {}
  var nextPunchId = 0
  var gathering = null

  function nowMs () {
    return self.nowForTests ? self.nowForTests() : BCDirectNatProbe.nowMs()
  }
  this.nowMs = nowMs

  function log (msg) {
    self.lastNote = msg
    BCDirectNatProbe.log(self.client, 'Direct connect: ' + msg)
  }

  this.msLeft = function () {
    if (self.state !== C.GATHERING && self.state !== C.PUNCHING) return -1
    return Math.max(0, Math.floor(self.deadlineMs - nowMs()))
  }

  // True while there is anything to pump
  this.isBusy = function () {
    return self.state === C.GATHERING || self.state === C.PUNCHING || self.state === C.CONNECTED
  }

  // Takes an RTT message before the game's callbacks; true means the library keeps it.
  // A DIRECT_CONNECT passed on loses its pair keys.
  this.filterEvent = function (msg) {
    if (!msg || msg.service !== 'lobby' || typeof msg.operation !== 'string') return false
    var op = msg.operation.toUpperCase()
    var data = msg.data && typeof msg.data === 'object' ? msg.data : null
    if (op === 'ROOM_READY') {
      self.onRoomReady(data)
      return false
    }
    var direct = C.isDirectConnectEvent(op)
    if ((self.handedOverOwner || self.state === C.CONNECTED) && !direct) {
      noteLobbyOwner(data)
      return false
    }
    if (!direct) return false
    if (self.onLobbyEvent(op, data)) return true
    if (op === 'DIRECT_CONNECT' && data && Array.isArray(data.peers)) {
      data.peers.forEach(function (peer) {
        if (peer && typeof peer === 'object') delete peer.pairKey
      })
    }
    return false
  }

  this.onLobbyEvent = function (op, data) {
    if (!data) return false
    if (op === 'DIRECT_CONNECT') {
      onDirectConnect(data)
    } else if (op === 'DIRECT_CONNECT_CANDIDATES') {
      onCandidates(data)
      return true
    } else if (op === 'DIRECT_CONNECT_FAILED') {
      if (str(data, 'lobbyId') === self.lobbyId && self.state !== C.NONE) {
        log('brainCloud gave the attempt up (' + str(data, 'reason') + '); the lobby will use its server')
        self.reported = true
        failAttempt()
      }
    }
    return false
  }

  this.onRttDisconnected = function () {
    if (self.isBusy()) failAttempt()
    early = {}
    earlyCount = 0
  }

  // A direct ROOM_READY for the reached attempt allows takeover; one naming a server closes the socket
  this.onRoomReady = function (data) {
    if (!data || self.state !== C.CONNECTED || str(data, 'lobbyId') !== self.lobbyId) return
    var cd = data.connectData && typeof data.connectData === 'object' ? data.connectData : null
    if (cd && cd.type === 'direct') {
      self.roomReady = true
      self.keepAliveRateSecs = Math.max(0, integer(cd, 'keepAliveRateSecs', 0))
      self.connectedAtMs = nowMs()
    } else {
      log("the lobby is using a server after all; closing the attempt's socket")
      failAttempt()
    }
  }

  // Hands over a reached attempt for lobbyId once its direct ROOM_READY has arrived; null otherwise
  this.takeConnection = function (lobbyId) {
    if (self.state !== C.CONNECTED || !self.roomReady || lobbyId !== self.lobbyId) return null
    var owner = { cxId: self.lobbyOwnerCxId || self.ownerCxId }
    var connection = {
      lobbyId: self.lobbyId,
      udp: self.udp,
      session: self.session,
      ownerCxId: self.ownerCxId,
      peers: Object.keys(self.peers).map(function (k) {
        return self.peers[k]
      }),
      keepAliveRateSecs: self.keepAliveRateSecs,
      lobbyOwner: owner
    }
    self.handedOverLobbyId = self.lobbyId
    self.handedOverOwner = owner
    self.udp = null
    self.session = null
    punches = {}
    self.state = C.NONE
    self.attempt++
    return connection
  }

  function noteLobbyOwner (data) {
    var lobbyId = str(data, 'lobbyId')
    var owner = str(data && data.lobby, 'ownerCxId')
    if (!lobbyId || !owner) return
    if (self.handedOverOwner && lobbyId === self.handedOverLobbyId) self.handedOverOwner.cxId = owner
    if (self.state === C.CONNECTED && lobbyId === self.lobbyId) self.lobbyOwnerCxId = owner
  }

  // ── DIRECT_CONNECT ──

  function onDirectConnect (data) {
    close()
    self.attempt++
    self.peers = {}
    self.peersByNetId = {}
    self.peerCount = 0
    punches = {}
    self.reported = false
    self.roomReady = false
    self.keepAliveRateSecs = 0
    self.lobbyId = str(data, 'lobbyId')
    self.ownerCxId = str(data, 'ownerCxId')
    self.lobbyOwnerCxId = null
    var cipher = str(data, 'cipher')
    var timeoutSecs = integer(data, 'timeoutSecs', 0)
    var myNetId = integer(data, 'netId', -1)

    var pairKeys = {}
    var everyPeerHasAKey = true
    self.unusablePeers = []
    ;(Array.isArray(data.peers) ? data.peers : []).forEach(function (entry) {
      var cxId = str(entry, 'cxId')
      var netId = integer(entry, 'netId', -1)
      if (!cxId || netId < 0 || netId >= C.MAX_PLAYERS || self.peers[cxId] || self.peersByNetId[netId]) {
        if (cxId && !self.peers[cxId] && self.unusablePeers.indexOf(cxId) < 0) self.unusablePeers.push(cxId)
        return
      }
      var peer = C.newPeer(cxId, netId)
      self.peers[cxId] = peer
      self.peersByNetId[netId] = peer
      self.peerCount++
      var key = P.available ? P.Buffer.from(str(entry, 'pairKey') || '', 'base64') : null
      if (key && key.length === P.PAIR_KEY_LENGTH) pairKeys[netId] = key
      else everyPeerHasAKey = false
    })
    self.state = C.GATHERING

    var refusal = BCDirectNatProbe.unsupportedReason()
    if (!refusal && (!self.probe || !self.probe.enabled)) refusal = 'direct connect is turned off'
    if (!refusal && !self.lobbyId) refusal = 'DIRECT_CONNECT named no lobby'
    if (!refusal && self.peerCount === 0) refusal = 'DIRECT_CONNECT named no peers'
    if (!refusal && !P.isSupported(cipher)) refusal = 'this library does not support the cipher ' + (cipher || '(none)')
    if (!refusal && !everyPeerHasAKey) refusal = 'a peer came without a usable pairKey'
    if (!refusal && (myNetId < 0 || myNetId >= C.MAX_PLAYERS)) refusal = "this player's net id is not usable: " + myNetId
    if (!refusal && self.unusablePeers.length > 0) refusal = "a peer's net id is not usable"
    if (!refusal) {
      try {
        self.session = new P.Session(cipher, myNetId, pairKeys)
      } catch (e) {
        refusal = "the attempt's details are not usable: " + e.message
      }
    }
    if (refusal) {
      log(refusal + ', so every peer is reported as not reached')
      report()
      failAttempt()
      return
    }

    var budgetMs = self.punchBudgetMsForTests !== null ? self.punchBudgetMsForTests : Math.max(C.MIN_PUNCH_BUDGET_MS, timeoutSecs * 1000 - C.REPORT_MARGIN_MS)
    self.deadlineMs = nowMs() + budgetMs
    log('lobby ' + self.lobbyId + ': net id ' + myNetId + ', ' + self.peerCount + ' peer(s), cipher ' + cipher + ', ' + budgetMs + ' ms to connect')

    self.udp = new P.Udp()
    gather()
    BrainCloudClient.direct.ensurePump(self.client)
  }

  // STUN for this socket's public address (the network test's was another socket's)
  function gather () {
    gathering = { probe: null, servers: [] }
    var servers = self.probe ? self.probe.stunServers() : []
    if (servers.length > 0) {
      // One address is enough here: the mapping was classified by the network test
      gathering.servers = servers
      gathering.probe = BCDirectStun().newProbe(self.udp, [servers[0]], self.probe.stunToken, 2, 300)
    }
  }

  function finishGathering () {
    if (self.udp.error) {
      log('could not open a UDP socket (' + (self.udp.error.code || self.udp.error.message) + '), so every peer is reported as not reached')
      report()
      failAttempt()
      return
    }
    // The port is known once bound
    if (!self.udp.ready) return
    var g = gathering
    if (g.probe && !g.probe.update(nowMs())) return
    var pub = null
    var detail = null
    if (g.probe) {
      var r = g.probe.getResults()[0]
      if (r && r.ip) pub = r
      else detail = r && r.error
    }
    var locals = []
    if (self.includeLocalAddresses) {
      try {
        locals = self.localAddressesForTests ? self.localAddressesForTests() : C.localAddresses()
      } catch (e) {
        detail = (detail ? detail + '; ' : '') + 'local addresses: ' + e.message
      }
    }
    gathering = null

    var port = self.udp.port
    var mine = []
    if (pub) mine.push({ type: C.CANDIDATE_SRFLX, ip: pub.ip, port: pub.port })
    locals.forEach(function (ip) {
      if (mine.length >= C.MAX_CANDIDATES) return
      if (!(pub && ip === pub.ip && port === pub.port)) mine.push({ type: C.CANDIDATE_HOST, ip: ip, port: port })
    })
    if (!pub) log('STUN gave no public address for the socket' + (detail ? ' (' + detail + ')' : '') + '; offering local addresses only')
    if (mine.length === 0) {
      log('no address to offer, so every peer is reported as not reached')
      report()
      failAttempt()
      return
    }
    post('SEND_DIRECT_CONNECT_CANDIDATES', { lobbyId: self.lobbyId, candidates: mine }, "sending this player's addresses failed: ")
    log('sent ' + mine.length + ' address(es); punching')

    for (var from in early) {
      if (early[from].lobbyId === self.lobbyId && self.peers[from]) addCandidates(self.peers[from], early[from].addresses)
    }
    early = {}
    earlyCount = 0
    self.state = C.PUNCHING
    self.lastPunchMs = nowMs() - C.PUNCH_INTERVAL_MS
  }

  // ── DIRECT_CONNECT_CANDIDATES ──

  function onCandidates (data) {
    var from = str(data, 'cxId')
    if (!from) return
    var addresses = []
    var entries = Array.isArray(data.candidates) ? data.candidates : []
    for (var i = 0; i < entries.length && addresses.length < C.MAX_CANDIDATES; i++) {
      var ip = str(entries[i], 'ip')
      var port = integer(entries[i], 'port', 0)
      // IPv4 only, for now; the socket is IPv4
      if (C.isIpv4(ip) && port > 0 && port <= 65535) addresses.push(C.addr(ip, port))
    }
    var lobbyId = str(data, 'lobbyId')
    var thisAttempt = !!lobbyId && lobbyId === self.lobbyId
    if (thisAttempt && self.state === C.PUNCHING) {
      if (self.peers[from]) addCandidates(self.peers[from], addresses)
    } else if (thisAttempt && self.state === C.CONNECTED) {
      // Every peer is reached already
    } else if (lobbyId && (earlyCount < C.MAX_EARLY_PEERS || early[from])) {
      // Can overtake DIRECT_CONNECT or arrive while gathering: kept until ours are sent
      if (!early[from]) earlyCount++
      early[from] = { lobbyId: lobbyId, addresses: addresses }
    }
  }

  function addCandidates (peer, addresses) {
    addresses.forEach(function (a) {
      if (peer.candidates.length < C.MAX_CANDIDATES && !C.hasCandidate(peer, a)) peer.candidates.push(a)
    })
  }

  // ── Update ──

  this.update = function () {
    var s = self.state
    if (s === C.GATHERING) {
      if (self.udp && gathering) {
        receive()
        if (self.state === C.GATHERING) finishGathering()
      }
      if (self.state === C.GATHERING && pastDeadline()) {
        log('still gathering addresses at the deadline')
        report()
        failAttempt()
      }
    } else if (s === C.PUNCHING) {
      if (self.probe && !self.probe.enabled) {
        log('direct connect was turned off during the attempt')
        report()
        failAttempt()
        return
      }
      receive()
      if (self.state !== C.PUNCHING) return
      var all = allReached()
      if (all || pastDeadline()) {
        report()
        if (all) {
          self.state = C.CONNECTED
          self.connectedAtMs = nowMs()
          self.lastKeepMappingMs = self.connectedAtMs
        } else {
          failAttempt()
        }
        return
      }
      punch()
    } else if (s === C.CONNECTED) {
      // Peers may still be punching: keep answering until the connection takes over
      receive()
      if (self.state === C.CONNECTED && nowMs() - self.connectedAtMs > C.CONNECTED_IDLE_MS) {
        log('nothing took the connection over; closing it')
        failAttempt()
        return
      }
      if (self.state === C.CONNECTED) keepMappings()
    }
  }

  function keepMappings () {
    var now = nowMs()
    if (now - self.lastKeepMappingMs < C.KEEP_MAPPING_MS) return
    self.lastKeepMappingMs = now
    prunePunches(now)
    eachPeer(function (peer) {
      if (peer.address) punchAt(peer, peer.address, now)
    })
  }

  function pastDeadline () {
    return nowMs() >= self.deadlineMs
  }

  function eachPeer (fn) {
    Object.keys(self.peers).forEach(function (k) {
      fn(self.peers[k])
    })
  }

  function allReached () {
    for (var k in self.peers) if (!self.peers[k].reached) return false
    return true
  }

  function punch () {
    var now = nowMs()
    if (now - self.lastPunchMs < C.PUNCH_INTERVAL_MS) return
    self.lastPunchMs = now
    prunePunches(now)
    eachPeer(function (peer) {
      if (peer.reached) return
      peer.candidates.forEach(function (a) {
        punchAt(peer, a, now)
      })
      // Addresses still owed punches; paid-up ones, and ones now candidates, are dropped
      Object.keys(peer.triggered).forEach(function (key) {
        var t = peer.triggered[key]
        var isCandidate = C.hasCandidate(peer, t.addr)
        var owed = t.owed
        if (owed <= 1 || isCandidate) {
          delete peer.triggered[key]
          peer.triggeredCount--
        } else {
          t.owed = owed - 1
        }
        if (owed >= 1 && !isCandidate) punchAt(peer, t.addr, now)
      })
    })
  }

  function punchAt (peer, a, now) {
    nextPunchId = (nextPunchId + 1) % 4294967296
    var id = nextPunchId
    punches[id] = { peer: peer, sentAtMs: now }
    sendTo(peer, C.PUNCH, id, a)
  }

  function prunePunches (now) {
    for (var id in punches) if (now - punches[id].sentAtMs > C.PUNCH_RECORD_MS) delete punches[id]
  }

  function sendTo (peer, type, id, a) {
    var datagram
    try {
      var packet = P.Buffer.alloc(5)
      packet[0] = type
      packet.writeUInt32BE(id >>> 0, 1)
      datagram = self.session.senderFor(peer.netId).seal(packet)
    } catch (e) {
      return
    }
    // An address this network can't route to fails here, harmlessly
    self.udp.sendTo(datagram, a.ip, a.port)
  }

  function receive () {
    for (var n = 0; n < C.MAX_RECEIVES_PER_UPDATE && self.udp; n++) {
      var m = self.udp.receive()
      if (!m) return
      if (gathering) {
        // Nothing but STUN is read while gathering
        if (gathering.probe) gathering.probe.onDatagram(m.data)
      } else {
        handle(m.data, C.addr(m.ip, m.port))
      }
    }
  }

  function handle (datagram, from) {
    // Only punches are exchanged here: anything else is dropped before any key is used
    if (datagram.length !== C.PUNCH_DATAGRAM_LENGTH) return
    var h = P.readHeader(datagram)
    var peer = h && self.peersByNetId[h.sender]
    if (!peer) return
    var packet = self.session.receiverFor(h.sender).open(datagram)
    if (!packet || packet.length !== 5) return
    var t = packet[0]
    if (t !== C.PUNCH && t !== C.PUNCH_ACK) return
    // Authenticated, so from the peer: send there from now on, unless a newer datagram moved it
    C.moveAddress(peer, from, h.epoch, h.sequence)
    var id = packet.readUInt32BE(1)
    if (t === C.PUNCH) {
      sendTo(peer, C.PUNCH_ACK, id, from)
      // A punch from a non-candidate address earns it a few punches (like ICE triggered checks)
      if (!peer.reached && !C.hasCandidate(peer, from)) {
        var existing = peer.triggered[from.key]
        if (existing) {
          existing.owed = C.TRIGGERED_PUNCHES - 1
        } else if (peer.triggeredCount < C.MAX_CANDIDATES) {
          peer.triggered[from.key] = { addr: from, owed: C.TRIGGERED_PUNCHES - 1 }
          peer.triggeredCount++
          punchAt(peer, from, nowMs())
        }
      }
    } else if (!peer.reached) {
      var sent = punches[id]
      if (!sent || sent.peer !== peer) return
      peer.reached = true
      peer.roundTripMs = Math.round(nowMs() - sent.sentAtMs)
      log('reached net id ' + peer.netId + ', round trip ' + peer.roundTripMs + ' ms')
    }
  }

  // ── Reporting ──

  function report () {
    if (self.reported || !self.lobbyId || (self.peerCount === 0 && self.unusablePeers.length === 0)) return
    self.reported = true
    var peers = {}
    eachPeer(function (peer) {
      peers[peer.cxId] = peer.reached
    })
    self.unusablePeers.forEach(function (cxId) {
      peers[cxId] = false
    })
    post('DIRECT_CONNECT_RESULT', { lobbyId: self.lobbyId, peers: peers }, 'reporting the result failed: ')
  }

  function post (operation, data, failureLog) {
    BCDirectNatProbe.request(self.client, self.sendForTests, 'lobby', operation, data, function (result) {
      if (!result || result.status !== 200) log(failureLog + (result && result.status) + ' ' + (result && result.reason_code) + ' ' + (result && result.status_message))
    })
  }

  function failAttempt () {
    close()
    punches = {}
    self.state = C.FAILED
  }

  function close () {
    if (self.session) {
      self.session.clear()
      self.session = null
    }
    if (self.udp) {
      self.udp.close()
      self.udp = null
    }
    gathering = null
  }

  function str (t, k) {
    var v = t && typeof t === 'object' ? t[k] : undefined
    return typeof v === 'string' && v !== '' ? v : null
  }

  function integer (t, k, d) {
    var v = t && typeof t === 'object' ? t[k] : undefined
    return typeof v === 'number' && Math.floor(v) === v ? v : d
  }
}

BCDirectConnector.NONE = 'None'
BCDirectConnector.GATHERING = 'Gathering'
BCDirectConnector.PUNCHING = 'Punching'
BCDirectConnector.CONNECTED = 'Connected'
BCDirectConnector.FAILED = 'Failed'

BCDirectConnector.PUNCH = 16
BCDirectConnector.PUNCH_ACK = 17
BCDirectConnector.CANDIDATE_HOST = 'host'
BCDirectConnector.CANDIDATE_SRFLX = 'srflx'
BCDirectConnector.PUNCH_INTERVAL_MS = 100
BCDirectConnector.REPORT_MARGIN_MS = 1000
BCDirectConnector.MIN_PUNCH_BUDGET_MS = 1000
BCDirectConnector.MAX_CANDIDATES = 16
BCDirectConnector.CONNECTED_IDLE_MS = 60000
BCDirectConnector.PUNCH_RECORD_MS = 5000
BCDirectConnector.TRIGGERED_PUNCHES = 5
BCDirectConnector.KEEP_MAPPING_MS = 5000
BCDirectConnector.MAX_PLAYERS = 40
BCDirectConnector.PUNCH_DATAGRAM_LENGTH = 35 + 5
BCDirectConnector.MAX_EARLY_PEERS = 64
BCDirectConnector.MAX_RECEIVES_PER_UPDATE = 256

BCDirectConnector.isIpv4 = function (ip) {
  if (typeof ip !== 'string') return false
  var m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip)
  return !!m && m.slice(1).every(function (o) {
    return Number(o) <= 255
  })
}

BCDirectConnector.addr = function (ip, port) {
  return { ip: ip, port: port, key: ip + ':' + port }
}

BCDirectConnector.newPeer = function (cxId, netId) {
  return { cxId: cxId, netId: netId, candidates: [], triggered: {}, triggeredCount: 0, reached: false, roundTripMs: -1 }
}

BCDirectConnector.hasCandidate = function (peer, a) {
  return peer.candidates.some(function (c) {
    return c.key === a.key
  })
}

BCDirectConnector.isDirectConnectEvent = function (operation) {
  return typeof operation === 'string' && operation.toUpperCase().indexOf('DIRECT_CONNECT') === 0
}

// Moves a peer's address only for a datagram later than the one it came from
BCDirectConnector.moveAddress = function (peer, from, epoch, sequence) {
  var count = BCDirectPacket().epochCount(epoch)
  if (peer.addressFromDatagram && (count < peer.addressEpochCount || (count === peer.addressEpochCount && sequence <= peer.addressSequence))) return
  peer.address = from
  peer.addressFromDatagram = true
  peer.addressEpochCount = count
  peer.addressSequence = sequence
}

// This machine's LAN-usable IPv4 addresses
BCDirectConnector.localAddresses = function () {
  var os = bcDirectNodeModule('os')
  var found = []
  var interfaces = os ? os.networkInterfaces() : {}
  Object.keys(interfaces).forEach(function (name) {
    ;(interfaces[name] || []).forEach(function (a) {
      var v4 = a.family === 'IPv4' || a.family === 4
      if (v4 && !a.internal && !/^169\.254\./.test(a.address) && found.indexOf(a.address) < 0) found.push(a.address)
    })
  })
  return found
}

// An RTT message safe to log: pair keys and other players' addresses redacted
BCDirectConnector.redactForLog = function (text) {
  if (typeof text !== 'string') return text
  return text
    .replace(/"pairKey"\s*:\s*"[^"]*"/g, '"pairKey":"(redacted)"')
    .replace(/"candidates"\s*:\s*\[[^\]]*\]/g, '"candidates":"(redacted)"')
}
