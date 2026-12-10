// Direct connect (Node only): the datagram players send each other when connected directly; byte for
// byte the C# DirectPacket.
//
// offset  size  field
//      0     1  FORMAT (0xB1)
//      1     1  sender's net id
//      2     1  receiver's net id
//      3     8  sender's epoch: 4 random bytes for the attempt, then a 4-byte big-endian count
//     11     8  sequence number, big-endian, from 0 within the epoch
//     19     n  packet: encrypted with chacha20-poly1305, unchanged with hmac-sha256
//   19+n    16  authentication tag
//
// Keys: HKDF-SHA256(pair key, salt "brainCloud direct connect", info = cipher, 0, sender, receiver, epoch).

// A Node core module, or null outside Node (browsers, React Native, k6). Not a literal require, so
// bundlers leave it out of the browser build.
function bcDirectNodeModule (name) {
  try {
    if (typeof process === 'undefined' || !process.versions || !process.versions.node) return null
    if (typeof module === 'undefined' || typeof module.require !== 'function') return null
    return module.require(name)
  } catch (e) {
    return null
  }
}

function BCDirectPacket () {
  if (BCDirectPacket._m) return BCDirectPacket._m
  var P = (BCDirectPacket._m = {})
  var crypto = bcDirectNodeModule('crypto')
  var Buffer = (bcDirectNodeModule('buffer') || {}).Buffer

  P.FORMAT = 0xb1
  P.EPOCH_LENGTH = 8
  P.HEADER_LENGTH = 19
  P.KEY_LENGTH = 32
  P.NONCE_LENGTH = 12
  P.TAG_LENGTH = 16
  P.OVERHEAD = P.HEADER_LENGTH + P.TAG_LENGTH
  // Fits IPv6's 1,280-byte minimum MTU; a full game packet is 1,068 bytes
  P.MAX_DATAGRAM_LENGTH = 1232
  P.PAIR_KEY_LENGTH = 16
  P.CIPHER_CHACHA20_POLY1305 = 'chacha20-poly1305'
  P.CIPHER_HMAC_SHA256 = 'hmac-sha256'
  // Opt-in, as C#'s BRAINCLOUD_DIRECT_CONNECT_ENCRYPTION: set this environment variable to encrypt
  P.ENCRYPTION_ENV = 'BRAINCLOUD_DIRECT_CONNECT_ENCRYPTION'

  var KEY_SALT = 'brainCloud direct connect'

  P.available = !!(crypto && Buffer && typeof crypto.createHmac === 'function')
  P.Buffer = Buffer

  // ── Crypto ──

  P.sha256 = function (data) {
    return crypto.createHash('sha256').update(data).digest()
  }

  P.hmac = function (key, data) {
    return crypto.createHmac('sha256', key).update(data).digest()
  }

  // HKDF extract; an empty salt means zeros, per the RFC
  P.hkdfExtract = function (salt, ikm) {
    if (!salt || salt.length === 0) salt = Buffer.alloc(32)
    return P.hmac(salt, ikm)
  }

  P.hkdfExpand = function (prk, info, length) {
    var parts = []
    var have = 0
    var t = Buffer.alloc(0)
    for (var counter = 1; have < length; counter++) {
      t = P.hmac(prk, Buffer.concat([t, info, Buffer.from([counter])]))
      parts.push(t)
      have += t.length
    }
    return Buffer.concat(parts).subarray(0, length)
  }

  P.hkdf = function (salt, ikm, info, length) {
    return P.hkdfExpand(P.hkdfExtract(salt, ikm), info, length)
  }

  P.equal = function (a, b) {
    return a.length === b.length && crypto.timingSafeEqual(a, b)
  }

  P.randomBytes = function (n) {
    return crypto.randomBytes(n)
  }

  // ── Ciphers ──

  // hmac-sha256: the packet in the clear, then the first 16 bytes of HMAC-SHA256(header + packet)
  var Hmac = {
    seal: function (key, nonce, aad, packet) {
      return Buffer.concat([packet, P.hmac(key, Buffer.concat([aad, packet])).subarray(0, P.TAG_LENGTH)])
    },
    open: function (key, nonce, aad, sealed) {
      if (sealed.length < P.TAG_LENGTH) return null
      var packet = sealed.subarray(0, sealed.length - P.TAG_LENGTH)
      var expected = P.hmac(key, Buffer.concat([aad, packet])).subarray(0, P.TAG_LENGTH)
      return P.equal(expected, sealed.subarray(sealed.length - P.TAG_LENGTH)) ? Buffer.from(packet) : null
    }
  }

  // chacha20-poly1305 from Node's crypto (the platform cipher)
  var ChaCha = {
    seal: function (key, nonce, aad, packet) {
      var c = crypto.createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: P.TAG_LENGTH })
      c.setAAD(aad, { plaintextLength: packet.length })
      var ct = Buffer.concat([c.update(packet), c.final()])
      return Buffer.concat([ct, c.getAuthTag()])
    },
    open: function (key, nonce, aad, sealed) {
      if (sealed.length < P.TAG_LENGTH) return null
      try {
        var ctLength = sealed.length - P.TAG_LENGTH
        var d = crypto.createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: P.TAG_LENGTH })
        d.setAuthTag(sealed.subarray(ctLength))
        d.setAAD(aad, { plaintextLength: ctLength })
        return Buffer.concat([d.update(sealed.subarray(0, ctLength)), d.final()])
      } catch (e) {
        return null
      }
    }
  }
  var chachaPlatform = P.available && typeof crypto.getCiphers === 'function' && crypto.getCiphers().indexOf('chacha20-poly1305') >= 0

  var chachaOverride // undefined: follow the environment; tests set true/false
  var missingNoteTaken = false

  function chachaEnabled () {
    if (!chachaPlatform) return false
    if (chachaOverride !== undefined) return chachaOverride
    var v = process.env[P.ENCRYPTION_ENV]
    return !!v && v !== '0' && v.toLowerCase() !== 'false'
  }

  // For tests: true/false forces chacha20-poly1305 on/off; undefined follows the environment
  P.setChaCha20Poly1305 = function (on) {
    chachaOverride = on
  }

  // Why there's no encryption, the first time it's asked while there is none
  P.takeMissingNote = function () {
    if (chachaEnabled() || missingNoteTaken) return null
    missingNoteTaken = true
    return chachaPlatform ? P.ENCRYPTION_ENV + ' is not set' : "this Node's crypto has no chacha20-poly1305"
  }

  function implementation (cipher) {
    if (!P.available) return null
    if (cipher === P.CIPHER_HMAC_SHA256) return Hmac
    if (cipher === P.CIPHER_CHACHA20_POLY1305 && chachaEnabled()) return ChaCha
    return null
  }

  P.isSupported = function (cipher) {
    return implementation(cipher) !== null
  }

  // Ciphers this player can use, most preferred first
  P.supportedCiphers = function () {
    return [P.CIPHER_CHACHA20_POLY1305, P.CIPHER_HMAC_SHA256].filter(P.isSupported)
  }

  function isNetId (n) {
    return typeof n === 'number' && n >= 0 && n <= 255 && Math.floor(n) === n
  }
  P.isNetId = isNetId

  function fail (message) {
    throw new Error(message)
  }

  // ── Keys ──

  P.extractKey = function (pairKey) {
    if (!pairKey || pairKey.length !== P.PAIR_KEY_LENGTH) fail('a pair key must be 16 bytes')
    return P.hkdfExtract(Buffer.from(KEY_SALT), pairKey)
  }

  P.deriveKeyFromExtracted = function (extracted, cipher, sender, receiver, epoch) {
    if (!P.isSupported(cipher)) fail('unsupported cipher: ' + cipher)
    if (!epoch || epoch.length !== P.EPOCH_LENGTH) fail('the epoch must be 8 bytes')
    if (!isNetId(sender) || !isNetId(receiver)) fail('net id ' + sender + ' or ' + receiver)
    var info = Buffer.concat([Buffer.from(cipher), Buffer.from([0, sender, receiver]), epoch])
    return P.hkdfExpand(extracted, info, P.KEY_LENGTH)
  }

  P.deriveKey = function (pairKey, cipher, sender, receiver, epoch) {
    return P.deriveKeyFromExtracted(P.extractKey(pairKey), cipher, sender, receiver, epoch)
  }

  // ── Datagrams ──

  function nonceFor (header) {
    return Buffer.concat([Buffer.alloc(4), header.subarray(11, 19)])
  }

  // sequence: a Number or a BigInt
  P.seal = function (cipher, key, sender, receiver, epoch, sequence, packet) {
    var impl = implementation(cipher)
    if (!impl) fail('unsupported cipher: ' + cipher)
    if (!isNetId(sender) || !isNetId(receiver)) fail('net id ' + sender + ' or ' + receiver)
    if (!epoch || epoch.length !== P.EPOCH_LENGTH) fail('the epoch must be 8 bytes')
    if (packet.length > P.MAX_DATAGRAM_LENGTH - P.OVERHEAD) fail('too long for one datagram: ' + packet.length + ' bytes')
    var header = Buffer.alloc(P.HEADER_LENGTH)
    header[0] = P.FORMAT
    header[1] = sender
    header[2] = receiver
    epoch.copy(header, 3)
    header.writeBigUInt64BE(BigInt(sequence), 11)
    return Buffer.concat([header, impl.seal(key, nonceFor(header), header, packet)])
  }

  // { sender, receiver, epoch, sequence } of a datagram, or null if it isn't this format
  P.readHeader = function (datagram) {
    var n = datagram ? datagram.length : 0
    if (n < P.OVERHEAD || n > P.MAX_DATAGRAM_LENGTH || datagram[0] !== P.FORMAT) return null
    return {
      sender: datagram[1],
      receiver: datagram[2],
      epoch: datagram.subarray(3, 11),
      sequence: Number(datagram.readBigUInt64BE(11))
    }
  }

  // The packet, or null if it isn't from expectedSender to expectedReceiver or doesn't open
  P.open = function (cipher, key, expectedSender, expectedReceiver, datagram) {
    var impl = implementation(cipher)
    if (!impl) fail('unsupported cipher: ' + cipher)
    var h = P.readHeader(datagram)
    if (!h || h.sender !== expectedSender || h.receiver !== expectedReceiver) return null
    var header = datagram.subarray(0, P.HEADER_LENGTH)
    return impl.open(key, nonceFor(header), header, datagram.subarray(P.HEADER_LENGTH))
  }

  P.randomPrefix = function () {
    return P.randomBytes(4)
  }

  P.makeEpoch = function (prefix, count) {
    var e = Buffer.alloc(8)
    prefix.copy(e, 0, 0, 4)
    e.writeUInt32BE(count >>> 0, 4)
    return e
  }

  P.samePrefix = function (a, b) {
    return a.subarray(0, 4).equals(b.subarray(0, 4))
  }

  P.epochCount = function (epoch) {
    return epoch.readUInt32BE(4)
  }

  // ── Replay window: the highest sequence seen plus the 63 before it, as in DTLS ──

  function ReplayWindow () {
    this.highest = -1
    this.seen = {}
  }
  ReplayWindow.SIZE = 64
  ReplayWindow.prototype.isNew = function (sequence) {
    if (this.highest < 0 || sequence > this.highest) return true
    if (this.highest - sequence >= ReplayWindow.SIZE) return false
    return !this.seen[sequence]
  }
  ReplayWindow.prototype.accept = function (sequence) {
    if (this.highest < 0 || sequence > this.highest) {
      this.highest = sequence
      for (var s in this.seen) {
        if (sequence - Number(s) >= ReplayWindow.SIZE) delete this.seen[s]
      }
    }
    if (this.highest - sequence < ReplayWindow.SIZE) this.seen[sequence] = true
  }
  P.ReplayWindow = ReplayWindow

  // ── Sender: one peer, one epoch, a rising sequence ──

  function Sender (pairKey, cipher, sender, receiver, epoch) {
    this.cipher = cipher
    this.sender = sender
    this.receiver = receiver
    this.epoch = epoch
    this.key = P.deriveKey(pairKey, cipher, sender, receiver, epoch)
    this.nextSequence = 0
    this.retired = false
  }
  Sender.prototype.seal = function (packet) {
    if (this.retired) fail('this sender was replaced by a newer one')
    var sequence = this.nextSequence++
    return P.seal(this.cipher, this.key, this.sender, this.receiver, this.epoch, sequence, packet)
  }
  Sender.prototype.retire = function () {
    this.retired = true
    this.key = null
  }
  P.Sender = Sender

  // ── Receiver: one peer for the whole attempt; only moves forward through epochs ──

  function Receiver (pairKey, cipher, sender, receiver) {
    this.extracted = P.extractKey(pairKey)
    // Fails now, not on the first datagram, for a bad cipher or id
    P.deriveKeyFromExtracted(this.extracted, cipher, sender, receiver, Buffer.alloc(P.EPOCH_LENGTH))
    this.cipher = cipher
    this.sender = sender
    this.receiver = receiver
    this.epoch = null
    this.key = null
    this.window = null
    this.wiped = false
  }
  Receiver.prototype.open = function (datagram) {
    if (this.wiped) return null
    var h = P.readHeader(datagram)
    if (!h || h.sender !== this.sender || h.receiver !== this.receiver) return null
    if (this.epoch) {
      if (!P.samePrefix(h.epoch, this.epoch)) return null
      var count = P.epochCount(h.epoch)
      var current = P.epochCount(this.epoch)
      if (count < current) return null
      if (count === current) {
        if (!this.window.isNew(h.sequence)) return null
        var packet = P.open(this.cipher, this.key, this.sender, this.receiver, datagram)
        if (packet) this.window.accept(h.sequence)
        return packet
      }
    }
    // First or later epoch: move to it only if a datagram opens with its key
    var key = P.deriveKeyFromExtracted(this.extracted, this.cipher, this.sender, this.receiver, h.epoch)
    var opened = P.open(this.cipher, key, this.sender, this.receiver, datagram)
    if (!opened) return null
    this.epoch = Buffer.from(h.epoch)
    this.key = key
    this.window = new ReplayWindow()
    this.window.accept(h.sequence)
    return opened
  }
  Receiver.prototype.wipe = function () {
    this.wiped = true
    this.extracted = null
    this.key = null
  }
  P.Receiver = Receiver

  // ── Session: this player's side of one attempt ──

  // pairKeys maps each peer's net id to its 16-byte pair key. prefix is for the tests.
  function Session (cipher, netId, pairKeys, prefix) {
    if (!P.isSupported(cipher)) fail('unsupported cipher: ' + cipher)
    if (!isNetId(netId)) fail('net id ' + netId)
    var keys = {}
    var seen = {}
    var any = false
    for (var peerKey in pairKeys) {
      var peer = Number(peerKey)
      if (!isNetId(peer)) fail('net id ' + peerKey)
      if (peer === netId) fail('this player is not its own peer: net id ' + netId)
      var key = pairKeys[peerKey]
      P.extractKey(key)
      var hex = key.toString('hex')
      if (seen[hex]) fail('two peers were given the same pair key')
      seen[hex] = true
      keys[peer] = key
      any = true
    }
    if (!any) fail('an attempt needs at least one peer')
    this.cipher = cipher
    this.netId = netId
    this.prefix = prefix || P.randomPrefix()
    this.count = 0
    this.pairKeys = keys
    this.senders = {}
    this.receivers = {}
  }
  Session.prototype.isPeer = function (netId) {
    return !!this.pairKeys[netId]
  }
  Session.prototype._pairKey = function (netId) {
    var key = this.pairKeys[netId]
    if (!key) fail('net id ' + netId + ' is not a peer in this attempt')
    return key
  }
  Session.prototype.receiverFor = function (netId) {
    if (!this.receivers[netId]) this.receivers[netId] = new Receiver(this._pairKey(netId), this.cipher, netId, this.netId)
    return this.receivers[netId]
  }
  Session.prototype._newSender = function (netId) {
    var key = this._pairKey(netId)
    if (this.count >= 0xffffffff) fail('epochs used up for this attempt')
    this.count++
    return new Sender(key, this.cipher, this.netId, netId, P.makeEpoch(this.prefix, this.count))
  }
  Session.prototype.senderFor = function (netId) {
    if (!this.senders[netId]) this.senders[netId] = this._newSender(netId)
    return this.senders[netId]
  }
  // A new sender in a new epoch, e.g. on a resume; retires the old one
  Session.prototype.restartSender = function (netId) {
    var replacement = this._newSender(netId)
    if (this.senders[netId]) this.senders[netId].retire()
    this.senders[netId] = replacement
    return replacement
  }
  Session.prototype.clear = function () {
    for (var s in this.senders) this.senders[s].retire()
    for (var r in this.receivers) this.receivers[r].wipe()
    this.pairKeys = {}
    this.senders = {}
    this.receivers = {}
  }
  P.Session = Session

  // ── UDP: an IPv4 socket read by polling, as the other SDKs' ──

  function Udp () {
    var dgram = bcDirectNodeModule('dgram')
    var self = this
    this.queue = []
    this.ready = false
    this.closed = false
    this.error = null
    this.port = 0
    this._pending = []
    this.socket = dgram.createSocket({ type: 'udp4' })
    this.socket.on('message', function (msg, rinfo) {
      // Bounded: a flood is dropped like any UDP overflow
      if (self.queue.length < 4096) self.queue.push({ data: msg, ip: rinfo.address, port: rinfo.port })
    })
    this.socket.on('error', function (e) {
      self.error = e
    })
    this.socket.bind(0, '0.0.0.0', function () {
      if (self.closed) return
      self.ready = true
      self.port = self.socket.address().port
      var pending = self._pending
      self._pending = []
      pending.forEach(function (p) {
        self.sendTo(p[0], p[1], p[2], p[3])
      })
    })
    // The game's own connections keep the process alive, not this
    this.socket.unref()
  }
  // onError(message) if it fails; sends wait for the bind
  Udp.prototype.sendTo = function (data, ip, port, onError) {
    if (this.closed) return
    if (!this.ready) {
      this._pending.push([data, ip, port, onError])
      return
    }
    try {
      this.socket.send(data, port, ip, function (err) {
        if (err && onError) onError(err.code || err.message)
      })
    } catch (e) {
      if (onError) onError(e.code || e.message)
    }
  }
  Udp.prototype.receive = function () {
    return this.queue.length ? this.queue.shift() : null
  }
  Udp.prototype.close = function () {
    if (this.closed) return
    this.closed = true
    this.queue = []
    this._pending = []
    try {
      this.socket.close()
    } catch (e) {}
  }
  P.Udp = Udp
  P.udpAvailable = function () {
    return !!bcDirectNodeModule('dgram')
  }

  return P
}
