// Direct connect (Node only): minimal STUN (RFC 8489) Binding client, as the C# StunClient. The
// brainCloud STUN service takes its token as the first and only attribute. Probes are polled: feed
// datagrams in, call update.

function BCDirectStun () {
  if (BCDirectStun._m) return BCDirectStun._m
  var S = (BCDirectStun._m = {})
  var P = BCDirectPacket()
  var Buffer = P.Buffer

  S.HEADER_LENGTH = 20
  S.MAGIC_COOKIE = 0x2112a442
  S.BINDING_REQUEST = 0x0001
  S.BINDING_SUCCESS = 0x0101
  S.ATTR_XOR_MAPPED_ADDRESS = 0x0020
  S.ATTR_FINGERPRINT = 0x8028
  S.ATTR_TOKEN = 0xbc01
  S.MAPPING_EIM = 'eim'
  S.MAPPING_APDM = 'apdm'
  S.MAPPING_UNKNOWN = 'unknown'

  // A Binding request; the token attribute is padded to 4 bytes, its length field unpadded
  S.buildRequest = function (transactionId, token) {
    var body = Buffer.alloc(0)
    if (token && token.length) {
      var padded = token.length + ((4 - (token.length % 4)) % 4)
      body = Buffer.alloc(4 + padded)
      body.writeUInt16BE(S.ATTR_TOKEN, 0)
      body.writeUInt16BE(token.length, 2)
      token.copy(body, 4)
    }
    var header = Buffer.alloc(8)
    header.writeUInt16BE(S.BINDING_REQUEST, 0)
    header.writeUInt16BE(body.length, 2)
    header.writeUInt32BE(S.MAGIC_COOKIE, 4)
    return Buffer.concat([header, transactionId, body])
  }

  var crc
  // The FINGERPRINT value for the first length bytes of a message
  S.fingerprint = function (msg, length) {
    if (!crc) {
      crc = new Uint32Array(256)
      for (var i = 0; i < 256; i++) {
        var c = i
        for (var k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1
        crc[i] = c >>> 0
      }
    }
    var v = 0xffffffff
    for (var j = 0; j < length; j++) v = crc[(v ^ msg[j]) & 0xff] ^ (v >>> 8)
    return ((v ^ 0xffffffff) ^ 0x5354554e) >>> 0
  }

  // { ip, port } of the mapped address in a Binding success response, or { error }
  S.parseResponse = function (msg, transactionId) {
    var n = msg.length
    if (n < S.HEADER_LENGTH) return { error: 'shorter than a STUN header' }
    if (msg.readUInt16BE(0) !== S.BINDING_SUCCESS) return { error: 'not a Binding success response' }
    if (msg.readUInt32BE(4) !== S.MAGIC_COOKIE) return { error: 'magic cookie missing' }
    if (msg.readUInt16BE(2) !== n - S.HEADER_LENGTH) return { error: 'length field does not match the datagram' }
    if (!msg.subarray(8, 20).equals(transactionId)) return { error: 'transaction id does not match the request' }
    var ip = null
    var port = 0
    var p = S.HEADER_LENGTH
    while (p + 4 <= n) {
      var t = msg.readUInt16BE(p)
      var len = msg.readUInt16BE(p + 2)
      var v = p + 4
      if (v + len > n) return { error: 'attribute runs past the end of the message' }
      if (t === S.ATTR_XOR_MAPPED_ADDRESS && len >= 8) {
        // IPv4 only (family 1): the socket is IPv4
        if (msg[v + 1] === 1) {
          port = msg.readUInt16BE(v + 2) ^ 0x2112
          ip = [msg[v + 4] ^ 0x21, msg[v + 5] ^ 0x12, msg[v + 6] ^ 0xa4, msg[v + 7] ^ 0x42].join('.')
        }
      } else if (t === S.ATTR_FINGERPRINT && len === 4) {
        if (msg.readUInt32BE(v) !== S.fingerprint(msg, v - 4)) return { error: 'FINGERPRINT does not match' }
      }
      p = v + len + ((4 - (len % 4)) % 4)
    }
    if (!ip) return { error: 'no XOR-MAPPED-ADDRESS in the response' }
    return { ip: ip, port: port }
  }

  // eim when every answer saw the same public address, apdm when not, unknown with fewer than two
  S.classifyMapping = function (results) {
    var first = null
    var answered = 0
    var same = true
    results.forEach(function (r) {
      if (!r.ip) return
      answered++
      var key = r.ip + ':' + r.port
      if (first === null) first = key
      else if (first !== key) same = false
    })
    if (answered < 2) return S.MAPPING_UNKNOWN
    return same ? S.MAPPING_EIM : S.MAPPING_APDM
  }

  // ── Probe: every server from one socket, resent with doubling timeouts ──

  // servers = [[ip, port], ...]. Times in ms.
  function Probe (udp, servers, token, attempts, firstTimeoutMs) {
    this.udp = udp
    this.servers = servers
    this.token = token
    this.attempts = attempts || 3
    this.timeout = firstTimeoutMs || 400
    this.attempt = 0
    this.deadline = 0
    this.pending = {}
    this.results = {}
    this.sendErrors = {}
    this.answered = 0
    this.done = servers.length === 0
  }
  Probe.prototype._send = function (nowMs) {
    var self = this
    this.attempt++
    var sent = 0
    this.servers.forEach(function (server, i) {
      if (self.results[i]) return
      var tx = P.randomBytes(12)
      self.pending[tx.toString('hex')] = i
      delete self.sendErrors[i]
      // An async failure is reported if the server never answers
      self.udp.sendTo(S.buildRequest(tx, self.token), server[0], server[1], function (err) {
        self.sendErrors[i] = String(err)
      })
      sent++
    })
    this.deadline = nowMs + this.timeout
    this.timeout *= 2
    return sent
  }
  // Takes a datagram if it answers one of this probe's requests
  Probe.prototype.onDatagram = function (data) {
    if (data.length < S.HEADER_LENGTH) return false
    var tx = data.subarray(8, 20)
    var i = this.pending[tx.toString('hex')]
    if (i === undefined || this.results[i]) return false
    this.results[i] = S.parseResponse(data, tx)
    this.answered++
    if (this.answered >= this.servers.length) this.done = true
    return true
  }
  // Reads the probe's own socket; for a socket nothing else reads
  Probe.prototype.receive = function () {
    for (var n = 0; n < 64; n++) {
      var m = this.udp.receive()
      if (!m) return
      this.onDatagram(m.data)
    }
  }
  // True once finished
  Probe.prototype.update = function (nowMs) {
    if (this.done) return true
    if (this.attempt === 0 || nowMs >= this.deadline) {
      if (this.attempt >= this.attempts) {
        this.done = true
        return true
      }
      while (this.attempt < this.attempts && this._send(nowMs) === 0) this.deadline = nowMs
      if (this.attempt >= this.attempts && this.deadline <= nowMs) this.done = true
    }
    return this.done
  }
  // One entry per server, in order: { ip, port } or { error, noRoute }
  Probe.prototype.getResults = function () {
    var out = []
    for (var i = 0; i < this.servers.length; i++) {
      if (this.results[i]) {
        out.push(this.results[i])
      } else if (this.sendErrors[i]) {
        var e = this.sendErrors[i]
        out.push({ error: 'could not send to it: ' + e, noRoute: /ENETUNREACH|EHOSTUNREACH|EADDRNOTAVAIL|unreachable|not supported/i.test(e) })
      } else {
        out.push({ error: 'no reply after ' + this.attempts + ' attempts' })
      }
    }
    return out
  }
  S.Probe = Probe
  S.newProbe = function (udp, servers, token, attempts, firstTimeoutMs) {
    return new Probe(udp, servers, token, attempts, firstTimeoutMs)
  }

  return S
}
