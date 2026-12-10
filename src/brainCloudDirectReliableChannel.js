// Direct connect (Node only): reliability for one direct peer link, as the C# RelayReliableChannel with
// PeerToPeer on: packet ids and resends going out; duplicate dropping and reordering coming in.
// Packets: RELAY byte, 2-byte flags/channel/packet id, 6-byte player mask (sender's net id in the low byte), data.

function BCDirectReliableChannel () {
  this.reset()
}

BCDirectReliableChannel.MAX_PACKET_ID = 0xfff
BCDirectReliableChannel.RELIABLE_GIVE_UP_MS = 10000
BCDirectReliableChannel.MAX_PACKET_ID_HISTORY = 60 * 10
BCDirectReliableChannel.MAX_PEER_STREAMS = 4096
BCDirectReliableChannel.MAX_PEER_HELD_PACKETS = 2 * 60 * 10
BCDirectReliableChannel.MAX_RELIABLE_RESEND_INTERVAL = 500

// a <= b with 12-bit wraparound
BCDirectReliableChannel.packetLE = function (a, b) {
  var lower = Math.floor((BCDirectReliableChannel.MAX_PACKET_ID * 25) / 100)
  var higher = Math.floor((BCDirectReliableChannel.MAX_PACKET_ID * 75) / 100)
  if (a > higher && b <= lower) return true
  if (b > higher && a <= lower) return false
  return a <= b
}

BCDirectReliableChannel.prototype.reset = function () {
  this.sendPacketId = {}
  this.recvPacketId = {}
  this.reliables = {}
  this.ordered = {}
  this.unorderedSeen = {}
  this.unorderedOrder = []
  this.held = 0
  this.streamCount = 0
}

BCDirectReliableChannel.prototype.reliableCount = function () {
  return Object.keys(this.reliables).length
}

// Next packet id for a stream: the header without its packet id
BCDirectReliableChannel.prototype.nextPacketId = function (stream) {
  var key = stream.toString('hex')
  var id = this.sendPacketId[key] || 0
  this.sendPacketId[key] = (id + 1) % (BCDirectReliableChannel.MAX_PACKET_ID + 1)
  return id
}

// Keeps a reliable packet until acknowledged. ackKey: its 8 header bytes, which an ACK echoes.
BCDirectReliableChannel.prototype.trackReliable = function (ackKey, packet, channel, nowMs) {
  this.reliables[ackKey.toString('hex')] = {
    data: packet,
    firstMs: nowMs,
    lastMs: nowMs,
    interval: channel <= 1 ? 50 : channel === 2 ? 150 : 250
  }
}

BCDirectReliableChannel.prototype.acknowledge = function (ackKey) {
  delete this.reliables[ackKey.toString('hex')]
}

// Resends what's due through send(packet); false when a packet has gone unacknowledged too long
BCDirectReliableChannel.prototype.processResends = function (nowMs, send) {
  for (var k in this.reliables) {
    var p = this.reliables[k]
    if (nowMs - p.firstMs > BCDirectReliableChannel.RELIABLE_GIVE_UP_MS) return false
    if (nowMs - p.lastMs > p.interval) {
      p.lastMs = nowMs
      p.interval = Math.min(Math.floor(p.interval * 1.25), BCDirectReliableChannel.MAX_RELIABLE_RESEND_INTERVAL)
      send(p.data)
    }
  }
  return true
}

// Delivers a RELAY packet and any it releases, in order, through deliver(netId, packet).
// Returns false when too many packets are held: drop the link.
BCDirectReliableChannel.prototype.receive = function (packet, deliver) {
  var R = BCDirectReliableChannel
  var rh = packet.readUInt16BE(1)
  var reliable = (rh & 0x8000) !== 0
  var ordered = (rh & 0x4000) !== 0
  var packetId = rh & R.MAX_PACKET_ID
  var netId = packet[8]
  // The header without its packet id: flags, channel and mask
  var stream = (packet[1] & 0xf0).toString(16) + ':' + packet.subarray(3, 9).toString('hex')

  if (ordered) {
    if (!this.ordered[stream]) {
      if (this.streamCount >= R.MAX_PEER_STREAMS) return false
      this.streamCount++
      this.ordered[stream] = []
    }
    var prev = this.recvPacketId.hasOwnProperty(stream) ? this.recvPacketId[stream] : R.MAX_PACKET_ID
    if (reliable) {
      if (R.packetLE(packetId, prev)) return true // a duplicate
      var queue = this.ordered[stream]
      if (packetId !== (prev + 1) % (R.MAX_PACKET_ID + 1)) {
        if (queue.length > R.MAX_PACKET_ID_HISTORY || this.held >= R.MAX_PEER_HELD_PACKETS) return false
        var at = queue.length
        for (var i = 0; i < queue.length; i++) {
          if (queue[i].id === packetId) return true
          if (R.packetLE(packetId, queue[i].id)) {
            at = i
            break
          }
        }
        queue.splice(at, 0, { id: packetId, netId: netId, data: packet })
        this.held++
        return true
      }
      this.recvPacketId[stream] = packetId
      deliver(netId, packet)
      while (queue.length && queue[0].id === (packetId + 1) % (R.MAX_PACKET_ID + 1)) {
        var p = queue.shift()
        this.held--
        packetId = p.id
        this.recvPacketId[stream] = packetId
        deliver(p.netId, p.data)
      }
      return true
    }
    if (R.packetLE(packetId, prev)) return true // out of order unreliable: dropped
    this.recvPacketId[stream] = packetId
  } else if (reliable) {
    // A repeated header is a resend whose ACK was lost
    var ackKey = packet.subarray(1, 9).toString('hex')
    if (this.unorderedSeen[ackKey]) return true
    this.unorderedSeen[ackKey] = true
    this.unorderedOrder.push(ackKey)
    if (this.unorderedOrder.length > R.MAX_PACKET_ID_HISTORY) delete this.unorderedSeen[this.unorderedOrder.shift()]
  }
  deliver(netId, packet)
  return true
}
