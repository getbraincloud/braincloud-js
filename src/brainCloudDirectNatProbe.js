// Direct connect (Node only): tests the player's network and reports it (rttRegistration SET_NAT_INFO),
// once per RTT connection. Never sends addresses. As the C# NatProbe, polled by update().

function BCDirectNatProbe (client) {
  var P = BCDirectPacket()
  var self = this

  this.client = client
  this.enabled = false
  this.rttConnected = false
  this.testedThisConnection = false
  this.testReported = false
  this.generation = 0
  this.withdrawals = 0
  this.state = BCDirectNatProbe.NONE
  this.withdrawalState = BCDirectNatProbe.NONE
  this.lastReport = null
  this.stunSectionReceived = false
  this.stunHost = null
  this.stunPort = 0
  this.stunToken = null
  this.stunIpv6Only = false
  // send(service, operation, data, cb(result)) in place of the client's; for tests
  this.sendForTests = null
  this._stunServers = null
  this._resolving = false
  this._test = null

  this._log = function (msg) {
    BCDirectNatProbe.log(self.client, "Direct connect: " + msg)
  }

  // Off by default. On while RTT is connected tests now; off withdraws any report sent.
  this.setEnabled = function (on) {
    on = on === true
    if (on && BCDirectNatProbe.unsupportedReason()) on = false
    if (on === self.enabled) return
    self.enabled = on
    self.generation++
    if (on) {
      self._start()
      return
    }
    self._stopTest()
    self.testedThisConnection = false
    var reported = self.testReported
    self.testReported = false
    self.lastReport = null
    self.state = BCDirectNatProbe.NONE
    // Not after logout: the server drops the report with the connection
    if (self.rttConnected && reported && (!self.client || self.client.isAuthenticated())) self._withdraw()
  }

  this.isEnabled = function () {
    return self.enabled
  }

  // The stun section of a REQUEST_CLIENT_CONNECTION response (undefined if absent)
  this.setStunSection = function (stun) {
    self.stunHost = null
    self.stunPort = 0
    self.stunToken = null
    self._stunServers = null
    self.stunSectionReceived = stun !== undefined && stun !== null
    if (!stun || typeof stun !== 'object') return
    if (typeof stun.host === 'string' && typeof stun.port === 'number') {
      self.stunHost = stun.host
      self.stunPort = stun.port
    }
    // Browsers have no Buffer; throwing here aborts the RTT connect response.
    if (typeof stun.token === 'string' && P.available) self.stunToken = P.Buffer.from(stun.token, 'base64')
  }

  // STUN addresses for this connection, resolved once and shared with the connector ([] until then)
  this.stunServers = function () {
    return self._stunServers || []
  }

  this._resolve = function (done) {
    if (self._stunServers || !self.stunHost) return done()
    var dns = bcDirectNodeModule('dns')
    var host = self.stunHost
    self._resolving = true
    dns.lookup(host, { all: true }, function (err, addresses) {
      self._resolving = false
      if (host !== self.stunHost) return
      var picked = BCDirectNatProbe.pickIpv4(err ? [] : addresses, self.stunPort)
      self._stunServers = picked.servers
      self.stunIpv6Only = picked.ipv6Only
      done()
    })
  }

  this.onRttConnected = function () {
    self.generation++
    self.rttConnected = true
    self.testedThisConnection = false
    self.testReported = false
    self.lastReport = null
    self.state = BCDirectNatProbe.NONE
    self.withdrawals++
    self.withdrawalState = BCDirectNatProbe.NONE
    self._start()
  }

  this.onRttDisconnected = function () {
    self.generation++
    self.rttConnected = false
    self.testedThisConnection = false
    self.testReported = false
    self._stopTest()
  }

  this._stopTest = function () {
    if (self._test) {
      if (self._test.udp) self._test.udp.close()
      self._test = null
    }
  }

  this._start = function () {
    if (!self.enabled || !self.rttConnected || self.testedThisConnection || !self.stunHost) return
    self.testedThisConnection = true
    self.state = BCDirectNatProbe.TESTING
    var test = (self._test = { udp: null, probe: null, generation: self.generation })
    BrainCloudClient.direct.ensurePump(self.client)
    self._resolve(function () {
      if (self._test !== test || test.generation !== self.generation) return
      var servers = self.stunServers()
      if (servers.length === 0) {
        self._test = null
        var detail = self.stunIpv6Only
          ? "the STUN host resolves to IPv6 addresses only, so this network looks IPv6-only; direct connect needs IPv4, so this player's lobbies will use the relay"
          : 'the STUN host has no IPv4 address'
        self._finish({ mapping: 'unknown', udp: false, detail: detail })
        return
      }
      test.udp = new P.Udp()
      test.probe = BCDirectStun().newProbe(test.udp, servers, self.stunToken, 3, 400)
    })
  }

  this._finish = function (report) {
    self._stopTest()
    if (!self.rttConnected || !self.enabled) return
    self.testReported = true
    self._send(report)
  }

  // True while there is anything to pump
  this.isBusy = function () {
    return !!self._test
  }

  this.update = function () {
    var test = self._test
    if (!test || !test.probe) return
    if (test.generation !== self.generation) {
      self._stopTest()
      return
    }
    if (test.udp.error) {
      self._finish({ mapping: 'unknown', udp: false, detail: 'could not open a UDP socket: ' + (test.udp.error.code || test.udp.error.message) })
      return
    }
    test.probe.receive()
    if (test.probe.update(BCDirectNatProbe.nowMs())) self._finish(BCDirectNatProbe.summarize(test.probe.getResults()))
  }

  this._send = function (report) {
    var missing = P.takeMissingNote()
    if (missing) console.log('Direct connect: no encryption, so direct traffic is authenticated only (hmac-sha256): ' + missing)
    self._log('network report: mapping ' + report.mapping + ', UDP ' + (report.udp ? 'works' : 'got no answer') + (report.detail ? ' (' + report.detail + ')' : ''))
    self.lastReport = report
    self.state = BCDirectNatProbe.SENT
    var generation = self.generation
    self._post(report, 'Direct connect network report failed: ', function (accepted) {
      if (generation === self.generation) self.state = accepted ? BCDirectNatProbe.ACCEPTED : BCDirectNatProbe.FAILED
    })
  }

  this._withdraw = function () {
    self._log('turned off: withdrawing the network report')
    self.withdrawalState = BCDirectNatProbe.SENT
    var withdrawal = ++self.withdrawals
    self._post({ mapping: 'unknown', udp: false }, 'Direct connect network report withdrawal failed: ', function (accepted) {
      if (withdrawal === self.withdrawals) self.withdrawalState = accepted ? BCDirectNatProbe.ACCEPTED : BCDirectNatProbe.FAILED
    })
  }

  this._post = function (report, failureLog, answered) {
    BCDirectNatProbe.request(self.client, self.sendForTests, 'rttRegistration', 'SET_NAT_INFO', { natInfo: BCDirectNatProbe.natInfo(report) }, function (result) {
      var ok = result && result.status === 200
      answered(ok)
      if (!ok) self._log(failureLog + (result && result.status) + ' ' + (result && result.reason_code) + ' ' + (result && result.status_message))
    })
  }
}

BCDirectNatProbe.VERSION = 1
BCDirectNatProbe.NONE = 'None'
BCDirectNatProbe.TESTING = 'Testing'
BCDirectNatProbe.SENT = 'Sent'
BCDirectNatProbe.ACCEPTED = 'Accepted'
BCDirectNatProbe.FAILED = 'Failed'

BCDirectNatProbe.nowMs = function () {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()
}

// Why this platform can't connect directly, or null when it can
BCDirectNatProbe.unsupportedReason = function () {
  if (!bcDirectNodeModule('dgram')) return 'direct connect needs Node.js: browsers have no UDP sockets'
  if (!BCDirectPacket().available) return "Node's crypto is not available"
  return null
}

// Up to two IPv4 STUN addresses ([[ip, port], ...]) from dns.lookup results, and whether all were IPv6
BCDirectNatProbe.pickIpv4 = function (addresses, port) {
  var servers = []
  var seen = {}
  var anyV6 = false
  ;(addresses || []).forEach(function (a) {
    if (a.family === 6 || a.family === 'IPv6') anyV6 = true
    else if (servers.length < 2 && !seen[a.address]) {
      seen[a.address] = true
      servers.push([a.address, port])
    }
  })
  return { servers: servers, ipv6Only: servers.length === 0 && anyV6 }
}

// The report for a probe's results
BCDirectNatProbe.summarize = function (results) {
  var answered = 0
  var noRoute = 0
  var firstError = null
  var pub = null
  results.forEach(function (r) {
    if (r.ip) {
      answered++
      if (!pub) pub = r
    } else if (!firstError) {
      firstError = r.error
    }
    if (r.noRoute) noRoute++
  })
  var detail = answered + ' of ' + results.length + ' STUN addresses answered'
  if (answered < results.length && firstError) detail += '; ' + firstError
  if (results.length > 0 && noRoute === results.length) {
    detail += ". This network has no IPv4 route, so it looks IPv6-only; direct connect needs IPv4, so this player's lobbies will use the relay"
  }
  return { mapping: BCDirectStun().classifyMapping(results), udp: answered > 0, public: pub, detail: detail }
}

// natInfo for SET_NAT_INFO; never holds an address
BCDirectNatProbe.natInfo = function (report) {
  return { v: BCDirectNatProbe.VERSION, mapping: report.mapping, udp: report.udp === true, crypto: BCDirectPacket().supportedCiphers() }
}

// A brainCloud call whose result goes to cb(result)
BCDirectNatProbe.request = function (client, override, service, operation, data, cb) {
  if (override) {
    override(service, operation, data, cb)
    return
  }
  if (!client) return
  client.brainCloudManager.sendRequest({ service: service, operation: operation, data: data, callback: cb })
}

// Logged only with the client's debug logging on
BCDirectNatProbe.log = function (client, msg) {
  var m = client && client.brainCloudManager
  if (m && m._debugEnabled === true) console.log(msg)
}
