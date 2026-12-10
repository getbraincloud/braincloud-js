// Direct connect (Node only): stands in for the relay server in a direct-connected lobby, as the C#
// DirectMeshTransport: one UDP socket for all peers, one reliable channel per peer, and the relay's system
// messages raised locally. Datagrams are sealed with the attempt's Session; only one that opens can move
// a peer's address. listener: onSystem(msg), onRelay(netId, packet). Polled by update().

// connection: from the connector's takeConnection, or a resume ticket
function BCDirectMesh (connection, myCxId, listener, client) {
  var M = BCDirectMesh
  var self = this

  this.client = client
  this.listener = listener
  this.udp = connection.udp
  this.session = connection.session
  this.lobbyId = connection.lobbyId
  this.ownerCxId = connection.ownerCxId
  this.lobbyOwner = connection.lobbyOwner || { cxId: connection.ownerCxId }
  this.keepAliveMs = Math.max(0, connection.keepAliveRateSecs || 0) * 1000
  this.myCxId = myCxId
  this.myNetId = this.session.netId
  this.version = client && client.version
  this.peers = []
  this.peersByNetId = {}
  this.controls = []
  this.nextControlId = 0
  this.lingerUntilMs = 0
  this.ownershipConfirmed = true
  this.pingIntervalMs = 1000
  this.resumed = connection.resumed === true
  this.lastNote = null
  // Tests: request replacement and drop filter(netId, packet)
  this.sendForTests = null
  this.dropForTests = null

  connection.peers
    .slice()
    .sort(function (a, b) {
      return a.netId - b.netId
    })
    .forEach(function (src) {
      var peer = {
        cxId: src.cxId,
        netId: src.netId,
        // Keep the address's provenance across the handover, so only a later datagram moves it
        address: src.address || null,
        addressFromDatagram: !!src.addressFromDatagram,
        addressEpochCount: src.addressEpochCount || 0,
        addressSequence: src.addressSequence || 0,
        connected: false,
        lost: false,
        roundTripMs: -1,
        lastHeardMs: 0,
        channel: new BCDirectReliableChannel(),
        controlsSeen: [],
        resumed: self.resumed
      }
      peer.resend = function (packet) {
        self._sendTo(peer, packet)
      }
      self.peers.push(peer)
      self.peersByNetId[peer.netId] = peer
      // New epoch, so peers take this player back
      if (self.resumed) self.session.restartSender(peer.netId)
    })
  if (this.resumed) this.ownerElected = true
}

BCDirectMesh.RELAY = 2
BCDirectMesh.ACK = 3
BCDirectMesh.PING = 20
BCDirectMesh.PONG = 21
BCDirectMesh.DISCONNECT = 22
BCDirectMesh.END_MATCH = 23
BCDirectMesh.OWNER = 24
BCDirectMesh.CONTROL_ACK = 25

BCDirectMesh.PEER_TIMEOUT_MS = 10000
BCDirectMesh.CONNECT_TIMEOUT_MS = 60000
BCDirectMesh.RESUME_WINDOW_MS = 60000
BCDirectMesh.CONTROL_RESEND_MS = 200
BCDirectMesh.CONTROL_GIVE_UP_MS = 5000
BCDirectMesh.LEAVE_LINGER_MS = 1000
BCDirectMesh.END_MATCH_LINGER_MS = 1000
BCDirectMesh.DISCONNECT_COPIES = 3
BCDirectMesh.END_MATCH_TOO_BIG = 'the END_MATCH payload is too big: '
BCDirectMesh.MAX_PACKET_LENGTH = 1232 - 35
// Silence before a peer shows as quiet; lost at PEER_TIMEOUT_MS
BCDirectMesh.QUIET_AFTER_MS = 2000
BCDirectMesh.RELAY_HEADER_LENGTH = 9
BCDirectMesh.MAX_RECEIVES_PER_UPDATE = 256
BCDirectMesh.MAX_CONTROLS_SEEN = 32
BCDirectMesh.MAX_PLAYERS = 40

function bcDirectMaskBit (mask, n) {
  return Math.floor(mask / Math.pow(2, n)) % 2 === 1
}

// The relay header's 6 mask bytes: player n at bit 47 - n, the low byte left for the sender
BCDirectMesh.encodePlayerMask = function (playerMask) {
  var bytes = BCDirectPacket().Buffer.alloc(6)
  for (var n = 0; n < BCDirectMesh.MAX_PLAYERS; n++) {
    if (bcDirectMaskBit(playerMask, n)) {
      var b = 47 - n
      bytes[5 - Math.floor(b / 8)] |= 1 << (b % 8)
    }
  }
  return bytes
}

// Whether net id n is in the 6 mask bytes
BCDirectMesh.maskHas = function (maskBytes, n) {
  var b = 47 - n
  return ((maskBytes[5 - Math.floor(b / 8)] >> (b % 8)) & 1) === 1
}

BCDirectMesh.profileIdOf = function (cxId) {
  if (typeof cxId !== 'string') return null
  var parts = cxId.split(':')
  return parts.length === 3 ? parts[1] : null
}

function bcDirectAddProfileId (msg, key, cxId) {
  var p = BCDirectMesh.profileIdOf(cxId)
  if (p) msg[key] = p
}

BCDirectMesh.prototype._log = function (msg) {
  this.lastNote = msg
  BCDirectNatProbe.log(this.client, 'Direct mesh: ' + msg)
}

BCDirectMesh.prototype._isOwner = function () {
  return this.ownerCxId === this.myCxId
}

BCDirectMesh.prototype._isLobbyOwner = function () {
  return this.lobbyOwner.cxId === this.myCxId
}

// The longest round trip to a connected peer, ms, or -1
BCDirectMesh.prototype.roundTripMs = function () {
  var longest = -1
  this.peers.forEach(function (p) {
    if (p.connected && !p.lost && p.roundTripMs > longest) longest = p.roundTripMs
  })
  return longest
}

// Per-peer state for DIRECT_STATUS
BCDirectMesh.prototype.peerStatuses = function (nowMs) {
  return this.peers.map(function (p) {
    var state
    if (p.lost) state = p.leftGracefully ? 'left' : 'lost'
    else if (!p.connected) state = 'waiting'
    else if (nowMs - p.lastHeardMs > BCDirectMesh.QUIET_AFTER_MS) state = 'quiet'
    else state = 'connected'
    return {
      cxId: p.cxId,
      netId: p.netId,
      state: state,
      rttMs: p.roundTripMs,
      silentMs: p.connected && !p.lost ? Math.floor(nowMs - p.lastHeardMs) : -1
    }
  })
}

// Raises this player's CONNECT and pings every peer
BCDirectMesh.prototype.start = function (nowMs) {
  if (this.started) return
  this.started = true
  this.startMs = nowMs
  if (this.resumed) this._discardBuffered()
  this.lastPingMs = nowMs
  this._log('lobby ' + this.lobbyId + ': net id ' + this.myNetId + ', ' + this.peers.length + ' peer(s)')
  var connect = { op: 'CONNECT', cxId: this.myCxId, ownerCxId: this.ownerCxId, netId: this.myNetId, version: this.version }
  bcDirectAddProfileId(connect, 'profileId', this.myCxId)
  bcDirectAddProfileId(connect, 'ownerId', this.ownerCxId)
  this.listener.onSystem(connect)
  this._ping(nowMs)
  if (this.keepAliveMs > 0 && (this._isOwner() || this._isLobbyOwner())) this._keepAlive(nowMs)
}

// ── Sending ──

BCDirectMesh.prototype._relayPacket = function (flagsAndId, mask, data) {
  var Buffer = BCDirectPacket().Buffer
  var head = Buffer.alloc(BCDirectMesh.RELAY_HEADER_LENGTH)
  head[0] = BCDirectMesh.RELAY
  head.writeUInt16BE(flagsAndId, 1)
  mask.copy(head, 3, 0, 5)
  head[8] = this.myNetId
  return Buffer.concat([head, data])
}

// One copy, with its own packet id, to each connected peer in playerMask; echoes to this player if its bit is set
BCDirectMesh.prototype.sendRelay = function (data, playerMask, reliable, ordered, channel, nowMs) {
  var self = this
  if (this.closing) return
  channel = channel || 0
  var flags = (reliable ? 0x8000 : 0) + (ordered ? 0x4000 : 0) + (channel % 4) * 4096
  var mask = BCDirectMesh.encodePlayerMask(playerMask)
  var stream = BCDirectPacket().Buffer.concat([BCDirectPacket().Buffer.from([flags >> 8, flags & 0xff]), mask])
  this.peers.forEach(function (peer) {
    if (!bcDirectMaskBit(playerMask, peer.netId) || !peer.connected || peer.lost) return
    var packet = self._relayPacket(flags + peer.channel.nextPacketId(stream), mask, data)
    self._sendTo(peer, packet)
    // Keyed by the header as sent, which the peer's ACK echoes
    if (reliable) peer.channel.trackReliable(packet.subarray(1, 9), packet, channel, nowMs)
  })
  if (bcDirectMaskBit(playerMask, this.myNetId)) this.listener.onRelay(this.myNetId, this._relayPacket(flags, mask, data))
}

// Owner only: END_MATCH to every peer until acknowledged, ROOM_STOPPED, and END_MATCH locally.
// Returns an error message, or null.
BCDirectMesh.prototype.endMatch = function (payload, nowMs) {
  if (this.closing || this.leaving) return 'the connection is closing'
  if (this.endMatchSent || this.matchEnded) return null
  if (!this._isOwner()) return 'only the owner may end the match'
  payload = payload || {}
  var body = BCDirectPacket().Buffer.from(JSON.stringify(payload))
  if (3 + body.length > BCDirectMesh.MAX_PACKET_LENGTH) {
    return BCDirectMesh.END_MATCH_TOO_BIG + body.length + ' bytes, at most ' + (BCDirectMesh.MAX_PACKET_LENGTH - 3)
  }
  // Unconnected peers too, as the relay ends it for everyone
  this._sendControl(BCDirectMesh.END_MATCH, body, nowMs, true)
  this.endMatchSent = true
  // Not if this player may be the one cut off
  if (this.ownershipConfirmed && (!this._everyPeerLost() || this.lastLossGraceful)) this._roomStopped()
  this._raiseEndMatch(payload, nowMs, false)
  return null
}

BCDirectMesh.prototype._roomStopped = function () {
  if (this.keepAliveMs <= 0 || this.stoppedSent) return
  this.stoppedSent = true
  this._postLobby('ROOM_STOPPED', 'telling brainCloud the match stopped failed: ')
}

// Tells every peer this player is leaving (several copies); close follows
BCDirectMesh.prototype.sendDisconnect = function () {
  var self = this
  if (this.closing || this.endMatchSent || this.matchEnded) return
  this.leaving = true
  this.peers.forEach(function (peer) {
    if (!peer.lost) self._sendDisconnect(peer)
  })
  if (this.started && this._everyPeerLost()) this._stopIfLastToLeave()
}

BCDirectMesh.prototype._sendDisconnect = function (peer) {
  for (var i = 0; i < BCDirectMesh.DISCONNECT_COPIES; i++) this._sendTo(peer, BCDirectPacket().Buffer.from([BCDirectMesh.DISCONNECT]))
}

BCDirectMesh.prototype._ping = function (nowMs) {
  var self = this
  var packet = BCDirectPacket().Buffer.alloc(5)
  packet[0] = BCDirectMesh.PING
  packet.writeUInt32BE(Math.floor(nowMs) % 4294967296, 1)
  // Unconnected peers too: tells them this player has connected, and keeps the path open
  this.peers.forEach(function (peer) {
    if (!peer.lost) self._sendTo(peer, packet)
  })
}

BCDirectMesh.prototype._sendControl = function (type, body, nowMs, toUnconnected) {
  var self = this
  var Buffer = BCDirectPacket().Buffer
  this.nextControlId = (this.nextControlId + 1) % 65536
  var head = Buffer.from([type, this.nextControlId >> 8, this.nextControlId & 0xff])
  var control = { packet: Buffer.concat([head, body]), awaiting: [], firstMs: nowMs, lastMs: nowMs }
  this.peers.forEach(function (peer) {
    if (!peer.lost && (peer.connected || toUnconnected)) {
      control.awaiting.push(peer)
      self._sendTo(peer, control.packet)
    }
  })
  if (control.awaiting.length > 0) this.controls.push(control)
}

BCDirectMesh.prototype._processControls = function (nowMs) {
  var self = this
  for (var i = this.controls.length - 1; i >= 0; i--) {
    var c = this.controls[i]
    c.awaiting = c.awaiting.filter(function (p) {
      return !p.lost
    })
    if (c.awaiting.length === 0 || nowMs - c.firstMs > BCDirectMesh.CONTROL_GIVE_UP_MS) {
      if (c.awaiting.length > 0) this._log('gave up waiting for ' + c.awaiting.length + ' peer(s) to acknowledge packet type ' + c.packet[0])
      this.controls.splice(i, 1)
    } else if (nowMs - c.lastMs >= BCDirectMesh.CONTROL_RESEND_MS) {
      c.lastMs = nowMs
      c.awaiting.forEach(function (peer) {
        self._sendTo(peer, c.packet)
      })
    }
  }
}

BCDirectMesh.prototype._sendTo = function (peer, packet) {
  var self = this
  if (this.closed || !peer.address || packet.length > BCDirectMesh.MAX_PACKET_LENGTH) return false
  var datagram
  try {
    datagram = this.session.senderFor(peer.netId).seal(packet)
  } catch (e) {
    return false
  }
  if (this.dropForTests && this.dropForTests(peer.netId, packet)) return true
  // Lost by UDP anyway; a peer that stays unreachable times out
  this.udp.sendTo(datagram, peer.address.ip, peer.address.port, function (err) {
    self._log('send to net id ' + peer.netId + ' failed: ' + err)
  })
  return true
}

BCDirectMesh.prototype._keepAlive = function (nowMs) {
  var self = this
  this.lastKeepAliveMs = nowMs
  this._postLobby('ROOM_KEEP_ALIVE', 'keeping the lobby alive failed: ', function (reasonCode) {
    // The match stopped, the lobby is gone, or this player left: further keep-alives would be refused, and billed
    if (reasonCode === 40001 || reasonCode === 40613 || reasonCode === 40607) self.keepAliveRefused = true
  })
}

BCDirectMesh.prototype._postLobby = function (operation, failureLog, onFailure) {
  var self = this
  if (!this.lobbyId || (!this.client && !this.sendForTests)) return
  BCDirectNatProbe.request(this.client, this.sendForTests, 'lobby', operation, { lobbyId: this.lobbyId }, function (result) {
    if (result && result.status === 200) return
    self._log(failureLog + (result && result.status) + ' ' + (result && result.reason_code))
    if (onFailure) onFailure(result && result.reason_code)
  })
}

// ── Update ──

BCDirectMesh.prototype.update = function (nowMs) {
  var self = this
  if (!this.started || this.closing) return
  this._receive(nowMs)
  if (this.closing) return
  this.peers.forEach(function (peer) {
    if (peer.lost) return
    if (peer.connected && nowMs - peer.lastHeardMs > BCDirectMesh.PEER_TIMEOUT_MS) {
      self._lose(peer, 'nothing heard for ' + BCDirectMesh.PEER_TIMEOUT_MS / 1000 + ' seconds', false, nowMs)
    } else if (!peer.connected && nowMs - self.startMs > BCDirectMesh.CONNECT_TIMEOUT_MS) {
      self._lose(peer, 'it never connected', false, nowMs)
    } else if (peer.connected && !peer.channel.processResends(nowMs, peer.resend)) {
      self._lose(peer, 'a reliable packet went unacknowledged for ' + BCDirectReliableChannel.RELIABLE_GIVE_UP_MS / 1000 + ' seconds', false, nowMs)
    }
  })
  if (nowMs - this.lastPingMs >= this.pingIntervalMs) {
    this.lastPingMs = nowMs
    this._ping(nowMs)
  }
  this._processControls(nowMs)
  this._keepLostMappings(nowMs)
  // brainCloud takes keep-alives from any member; none after leaving or stopping (refused, and billed)
  if (this.keepAliveMs > 0 && (this._isOwner() || this._isLobbyOwner()) && !this.matchEnded && !this.keepAliveRefused &&
      !this.leaving && !this.stoppedSent && nowMs - (this.lastKeepAliveMs || 0) >= this.keepAliveMs) {
    this._keepAlive(nowMs)
  }
}

// Routers can drop an idle UDP mapping in ~30s: keep the path to lost peers open while they can resume
BCDirectMesh.prototype._keepLostMappings = function (nowMs) {
  var self = this
  if (this.matchEnded || nowMs - (this.lastKeepMappingMs || 0) < BCDirectConnector.KEEP_MAPPING_MS) return
  this.lastKeepMappingMs = nowMs
  this.peers.forEach(function (peer) {
    if (peer.lost && peer.connected && nowMs - peer.lostAtMs < BCDirectMesh.RESUME_WINDOW_MS) BCDirectMesh.sendKeepMapping(self.udp, peer.address)
  })
}

// Too short to be a packet, so peers drop it unread
BCDirectMesh.sendKeepMapping = function (udp, address) {
  if (udp && address) udp.sendTo(BCDirectPacket().Buffer.from([0]), address.ip, address.port)
}

BCDirectMesh.prototype._everyPeerLost = function () {
  return this.peers.every(function (peer) {
    return peer.lost
  })
}

// Retries peers lost to silence (not ones that left) in a new epoch. False if none, or the match ended.
BCDirectMesh.prototype.resume = function (nowMs) {
  var self = this
  if (!this.started || this.closing || this.endMatchSent || this.matchEnded) return false
  var any = false
  this.peers.forEach(function (peer) {
    // A quiet peer may already have dropped this player: drop it too, then retry
    if (!peer.lost && peer.connected && nowMs - peer.lastHeardMs > BCDirectMesh.QUIET_AFTER_MS) {
      self._lose(peer, 'resuming after ' + Math.floor(nowMs - peer.lastHeardMs) + ' ms of silence', false, nowMs)
    }
    if (peer.lost && !peer.leftGracefully && peer.address) {
      self.session.restartSender(peer.netId)
      self._resumePeer(peer)
      any = true
    }
  })
  if (!any) return false
  this.startMs = nowMs
  this.ownerElected = true
  this._ping(nowMs)
  return true
}

// True if updateClosing must still run to finish delivering END_MATCH; otherwise the socket is closed
BCDirectMesh.prototype.close = function (nowMs, keepForResume) {
  this.keepForResume = keepForResume === true
  if (this.closed) return false
  // The last player leaving reports the room stopped, but only if the last peer said it was leaving
  if (!this.closing && this.started) {
    if (this._everyPeerLost()) {
      this._stopIfLastToLeave()
    } else if (this.leaving && this.keepAliveMs > 0 && !this.stoppedSent) {
      // Others may be leaving now: listen briefly so the last reports
      this.lingerForLeavers = true
      this.lingerUntilMs = Math.max(this.lingerUntilMs, nowMs + BCDirectMesh.LEAVE_LINGER_MS)
    }
  }
  this.closing = true
  if (this.controls.length === 0 && nowMs >= this.lingerUntilMs) {
    this._closeSocket()
    return false
  }
  return true
}

BCDirectMesh.prototype.updateClosing = function (nowMs) {
  if (this.closed) return false
  this._receive(nowMs)
  this._processControls(nowMs)
  if (this.controls.length === 0 && nowMs >= this.lingerUntilMs) {
    this._closeSocket()
    return false
  }
  return true
}

BCDirectMesh.prototype.closeNow = function () {
  this.closing = true
  this.keepForResume = false
  this._closeSocket()
}

BCDirectMesh.prototype._closeSocket = function () {
  if (this.closed) return
  this.closed = true
  this.controls = []
  // Not once ROOM_STOPPED is sent: the server has ended the match
  if (this.keepForResume && this.started && !this.matchEnded && !this.endMatchSent && !this.stoppedSent) {
    var peers = this.peers.map(function (p) {
      return {
        cxId: p.cxId,
        netId: p.netId,
        address: p.address,
        addressFromDatagram: p.addressFromDatagram,
        addressEpochCount: p.addressEpochCount,
        addressSequence: p.addressSequence
      }
    })
    // An owner that leaves hands over to whoever the others elect, so returns as a player
    var owner = this._isOwner() ? this._successorCxId() || this.ownerCxId : this.ownerCxId
    this.resumeTicket = {
      lobbyId: this.lobbyId,
      udp: this.udp,
      session: this.session,
      ownerCxId: owner,
      peers: peers,
      keepAliveRateSecs: this.keepAliveMs / 1000,
      lobbyOwner: this.lobbyOwner,
      resumed: true
    }
    this._log('kept for resuming the match')
    return
  }
  this.session.clear()
  this.udp.close()
}

// ── Receiving ──

BCDirectMesh.prototype._discardBuffered = function () {
  var n = 0
  while (this.udp.receive()) n++
  if (n > 0) this._log('discarded ' + n + ' datagram(s) buffered while away')
}

BCDirectMesh.prototype._receive = function (nowMs) {
  for (var n = 0; n < BCDirectMesh.MAX_RECEIVES_PER_UPDATE && !this.closed; n++) {
    var m = this.udp.receive()
    if (!m) return
    this._handle(m.data, BCDirectConnector.addr(m.ip, m.port), nowMs)
  }
}

BCDirectMesh.wellFormed = function (t, n) {
  var C = BCDirectConnector
  var M = BCDirectMesh
  switch (t) {
    case C.PUNCH: case C.PUNCH_ACK: case M.PING: case M.PONG: return n === 5
    case M.RELAY: return n >= M.RELAY_HEADER_LENGTH
    case M.ACK: return n === M.RELAY_HEADER_LENGTH
    case M.DISCONNECT: return n === 1
    case M.END_MATCH: return n >= 3
    case M.OWNER: return n === 4
    case M.CONTROL_ACK: return n === 3
  }
  return false
}

BCDirectMesh.prototype._handle = function (datagram, from, nowMs) {
  var M = BCDirectMesh
  var C = BCDirectConnector
  var P = BCDirectPacket()
  var n = datagram.length
  if (n > P.MAX_DATAGRAM_LENGTH || n <= P.OVERHEAD) return
  var h = P.readHeader(datagram)
  if (!h || h.receiver !== this.myNetId) return
  var peer = this.peersByNetId[h.sender]
  if (!peer) return
  var epochCount = P.epochCount(h.epoch)
  // Lost peers come back only from a later epoch, not a delayed datagram
  if (peer.lost && (this.closing || this.matchEnded || epochCount <= (peer.epochAtLoss || 0))) return
  var packet = this.session.receiverFor(h.sender).open(datagram)
  if (!packet || packet.length === 0) return
  var t = packet[0]
  if (!M.wellFormed(t, packet.length)) return

  // A later epoch from a connected peer: it resumed before it was lost here
  var restarted = !peer.lost && peer.connected && !this.closing && !this.matchEnded && peer.addressFromDatagram && epochCount > peer.addressEpochCount
  if (peer.lost || restarted) {
    if (t === M.DISCONNECT) return
    this._resumePeer(peer)
  }

  C.moveAddress(peer, from, h.epoch, h.sequence)
  peer.lastHeardMs = nowMs

  if (this.closing || this.matchEnded) {
    // Only finishing END_MATCH
    if (t === M.CONTROL_ACK) this._onControlAck(peer, packet)
    else if (t === M.END_MATCH) this._acknowledge(peer, packet)
    else if (t === M.DISCONNECT && this.lingerForLeavers && !this.stoppedSent) this._onLeftTogether(peer, nowMs)
    return
  }

  if (t === C.PUNCH) {
    // The peer's punches may still be arriving: answer as the attempt did
    var ack = P.Buffer.from(packet)
    ack[0] = C.PUNCH_ACK
    this._sendTo(peer, ack)
    return
  } else if (t === C.PUNCH_ACK) {
    return
  } else if (t === M.DISCONNECT) {
    this._lose(peer, peer.connected ? 'it left' : 'it left before connecting', true, nowMs)
    return
  }

  // Anything else means it has taken the connection over too
  if (!peer.connected) this._connectPeer(peer, nowMs)

  if (t === M.RELAY) {
    this._onRelay(peer, packet, nowMs)
  } else if (t === M.ACK) {
    peer.channel.acknowledge(packet.subarray(1, 9))
  } else if (t === M.PING) {
    var pong = P.Buffer.from(packet)
    pong[0] = M.PONG
    this._sendTo(peer, pong)
  } else if (t === M.PONG) {
    var rt = (Math.floor(nowMs) - packet.readUInt32BE(1) + 4294967296) % 4294967296
    if (rt <= M.PEER_TIMEOUT_MS) peer.roundTripMs = rt
  } else if (t === M.END_MATCH) {
    this._onEndMatch(peer, packet)
  } else if (t === M.OWNER) {
    this._onOwner(peer, packet)
  } else if (t === M.CONTROL_ACK) {
    this._onControlAck(peer, packet)
  }
}

BCDirectMesh.prototype._resumePeer = function (peer) {
  this._log('net id ' + peer.netId + ' resumed')
  peer.lost = false
  peer.connected = false
  peer.leftGracefully = false
  peer.leftWithThisPlayer = false
  peer.roundTripMs = -1
  peer.controlsSeen = []
  peer.channel.reset()
  peer.resumed = true
}

BCDirectMesh.prototype._connectPeer = function (peer, nowMs) {
  peer.connected = true
  peer.lastHeardMs = nowMs
  this._log('net id ' + peer.netId + ' connected')
  var connect = { op: 'CONNECT', cxId: peer.cxId, ownerCxId: this.ownerCxId, netId: peer.netId }
  bcDirectAddProfileId(connect, 'profileId', peer.cxId)
  bcDirectAddProfileId(connect, 'ownerId', this.ownerCxId)
  this.listener.onSystem(connect)
  // The elected owner is the lowest connected net id; a returning player doesn't take ownership back
  if (peer.resumed) {
    if (this._isOwner()) this._sendControl(BCDirectMesh.OWNER, BCDirectPacket().Buffer.from([this.myNetId]), nowMs)
  } else if (this.ownerElected && this._electedCxId() !== this.ownerCxId) {
    this._electOwner(nowMs)
  }
}

BCDirectMesh.prototype._onRelay = function (peer, packet, nowMs) {
  var self = this
  // The mask's low byte names the sender, and must be the peer whose key opened it
  if (packet[8] !== peer.netId) return
  // Only what's addressed to this player, as the relay delivers
  if (!BCDirectMesh.maskHas(packet.subarray(3, 9), this.myNetId)) return
  if (packet[1] >= 128) {
    // Always, even for a repeat: an earlier ACK may have been lost
    var ack = BCDirectPacket().Buffer.from(packet.subarray(0, 9))
    ack[0] = BCDirectMesh.ACK
    this._sendTo(peer, ack)
  }
  var ok = peer.channel.receive(packet, function (netId, p) {
    self.listener.onRelay(netId, p)
  })
  if (!ok) {
    this._sendDisconnect(peer)
    this._lose(peer, 'too many packets arrived out of order', false, nowMs)
  }
}

BCDirectMesh.prototype._onEndMatch = function (peer, packet) {
  if (!this._acknowledge(peer, packet)) return
  var payload
  try {
    payload = JSON.parse(packet.subarray(3).toString('utf8'))
  } catch (e) {}
  // As the relay: a bad payload still ends the match, with empty data
  if (!payload || typeof payload !== 'object') payload = {}
  if (peer.cxId !== this.ownerCxId) {
    // Only the owner may end the match; but the successor may have lost the owner first
    if (peer.cxId === this._successorCxId()) {
      this._log('holding END_MATCH from net id ' + peer.netId + ' until it is the owner here too')
      this.pendingEndMatchFrom = peer.cxId
      this.pendingEndMatch = payload
    } else {
      this._log('ignored END_MATCH from net id ' + peer.netId + ', which is not the owner')
    }
    return
  }
  this._raiseEndMatch(payload, peer.lastHeardMs, true)
}

BCDirectMesh.prototype._raiseEndMatch = function (payload, nowMs, fromPeer) {
  this.matchEnded = true
  // brainCloud's lobby owner reports it too, in case the ending owner's RTT dropped
  if (fromPeer && this._isLobbyOwner()) this._roomStopped()
  // Keep acknowledging repeats for a while
  this.lingerUntilMs = nowMs + BCDirectMesh.END_MATCH_LINGER_MS
  this.listener.onSystem({ op: 'END_MATCH', data: payload })
}

BCDirectMesh.prototype._onOwner = function (peer, packet) {
  if (!this._acknowledge(peer, packet)) return
  // A peer may only name itself, and only as this player's own election would
  if (packet[3] !== peer.netId) return
  var owner = this._peerFor(this.ownerCxId)
  if (peer.resumed && this._resumedOwnerClaim(owner, peer)) {
    peer.resumed = false
    this._setOwner(peer.cxId)
    return
  }
  if (!owner || !owner.lost || this._electedCxId() !== peer.cxId) {
    this._log('ignored OWNER from net id ' + peer.netId)
    return
  }
  this._setOwner(peer.cxId)
}

BCDirectMesh.prototype._resumedOwnerClaim = function (owner, claimant) {
  if (owner === claimant) return true
  if (this._isOwner()) return claimant.netId < this.myNetId
  if (!owner || owner.lost || !owner.connected) return true
  return claimant.netId < owner.netId
}

BCDirectMesh.prototype._onControlAck = function (peer, packet) {
  var id = packet.readUInt16BE(1)
  this.controls.forEach(function (c) {
    if (c.packet.readUInt16BE(1) === id) {
      c.awaiting = c.awaiting.filter(function (p) {
        return p !== peer
      })
    }
  })
}

// Acknowledges a control packet; true the first time it's seen
BCDirectMesh.prototype._acknowledge = function (peer, packet) {
  this._sendTo(peer, BCDirectPacket().Buffer.from([BCDirectMesh.CONTROL_ACK, packet[1], packet[2]]))
  var id = packet.readUInt16BE(1)
  if (peer.controlsSeen.indexOf(id) >= 0) return false
  peer.controlsSeen.push(id)
  if (peer.controlsSeen.length > BCDirectMesh.MAX_CONTROLS_SEEN) peer.controlsSeen.shift()
  return true
}

// ── Peers and owner ──

BCDirectMesh.prototype._stopIfLastToLeave = function () {
  var self = this
  if (!this._everyPeerLost() || !this.lastLossGraceful) return
  // Of players leaving together, only the lowest net id reports it
  if (this.peers.some(function (peer) {
    return peer.leftWithThisPlayer && peer.netId < self.myNetId
  })) return
  this._roomStopped()
}

BCDirectMesh.prototype._onLeftTogether = function (peer, nowMs) {
  peer.lost = true
  peer.leftGracefully = true
  peer.epochAtLoss = peer.addressEpochCount
  peer.leftWithThisPlayer = true
  this.lastLossGraceful = true
  if (!this._everyPeerLost()) return
  this._stopIfLastToLeave()
  this.lingerUntilMs = nowMs
}

BCDirectMesh.prototype._lose = function (peer, reason, graceful, nowMs) {
  if (peer.lost) return
  peer.lost = true
  peer.leftGracefully = graceful
  peer.epochAtLoss = peer.addressEpochCount
  peer.lostAtMs = nowMs
  if (graceful && this.leaving) peer.leftWithThisPlayer = true
  this.lastLossGraceful = graceful
  this._log('lost net id ' + peer.netId + ': ' + reason)
  peer.channel.reset()
  if (peer.connected) {
    var msg = { op: 'DISCONNECT', cxId: peer.cxId }
    bcDirectAddProfileId(msg, 'profileId', peer.cxId)
    this.listener.onSystem(msg)
  }
  if (peer.cxId === this.ownerCxId) {
    // Certain if the owner left; if it went quiet, this player's own path may have failed
    this.ownershipConfirmed = graceful
    this._electOwner(nowMs)
  }
}

// The connected member with the lowest net id; every player computes the same, and the new owner announces itself
BCDirectMesh.prototype._electOwner = function (nowMs) {
  this.ownerElected = true
  this._setOwner(this._electedCxId())
  if (this.pendingEndMatchFrom) {
    var from = this.pendingEndMatchFrom
    var payload = this.pendingEndMatch
    this.pendingEndMatchFrom = null
    this.pendingEndMatch = null
    if (from === this.ownerCxId) {
      this._raiseEndMatch(payload, nowMs, true)
      return
    }
  }
  if (this._isOwner()) {
    this._sendControl(BCDirectMesh.OWNER, BCDirectPacket().Buffer.from([this.myNetId]), nowMs)
    if (this.keepAliveMs > 0) this.lastKeepAliveMs = nowMs - this.keepAliveMs
  }
}

BCDirectMesh.prototype._lowestCxId = function (except) {
  var lowest = Infinity
  var owner = null
  if (this.myCxId !== except) {
    lowest = this.myNetId
    owner = this.myCxId
  }
  this.peers.forEach(function (peer) {
    if (peer.connected && !peer.lost && peer.netId < lowest && peer.cxId !== except) {
      lowest = peer.netId
      owner = peer.cxId
    }
  })
  return owner
}

BCDirectMesh.prototype._electedCxId = function () {
  return this._lowestCxId(null)
}

BCDirectMesh.prototype._successorCxId = function () {
  return this._lowestCxId(this.ownerCxId)
}

BCDirectMesh.prototype._peerFor = function (cxId) {
  for (var i = 0; i < this.peers.length; i++) if (this.peers[i].cxId === cxId) return this.peers[i]
  return null
}

BCDirectMesh.prototype._setOwner = function (cxId) {
  if (cxId === this.ownerCxId) return
  this.ownerCxId = cxId
  this._log('the owner is now ' + cxId)
  var msg = { op: 'MIGRATE_OWNER', cxId: cxId }
  bcDirectAddProfileId(msg, 'profileId', cxId)
  this.listener.onSystem(msg)
}

// Internals, for the tests and the relay comms
BrainCloudClient.direct = {
  nodeModule: bcDirectNodeModule,
  packet: BCDirectPacket,
  stun: BCDirectStun,
  NatProbe: BCDirectNatProbe,
  Connector: BCDirectConnector,
  ReliableChannel: BCDirectReliableChannel,
  Mesh: BCDirectMesh,
  // Runs probe, connector and mesh updates every 10 ms while any of them has work
  ensurePump: function (client) {
    var comms = client && client.brainCloudRelayComms
    if (comms && comms._ensureDirectPump) comms._ensureDirectPump()
  }
}
