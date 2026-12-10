// Copyright 2026 bitHeads, Inc. All Rights Reserved.

function BrainCloudRelayComms (_client) {
  var bcr = this

  // monotonic when available, so device clock changes can't skew ping
  function monotonicNowMs () {
    return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()
  }
  //> REMOVE IF K6

  // TODO:  verify that this is unneeded
  // Check window and document objects to determine if environment is browser or node
  // if ([typeof window, typeof document].includes('undefined')) {
  //     var Buffer = require('buffer/').Buffer  // note: the trailing slash is important!
  // }
  var Buffer = require('buffer/').Buffer // note: the trailing slash is important!
  //> END

  bcr.CONTROL_BYTES_SIZE = 1

  bcr.MAX_PLAYERS = 40
  bcr.INVALID_NET_ID = bcr.MAX_PLAYERS

  // Messages send from Client to Relay-Server
  bcr.CL2RS_CONNECT = 0
  bcr.CL2RS_DISCONNECT = 1
  bcr.CL2RS_RELAY = 2
  bcr.CL2RS_ACK = 3
  bcr.CL2RS_PING = 4
  bcr.CL2RS_RSMG_ACK = 5
  bcr.CL2RS_ENDMATCH = 6

  // Messages sent from Relay-Server to Client
  bcr.RS2CL_RSMG = 0
  bcr.RS2CL_DISCONNECT = 1
  bcr.RS2CL_RELAY = 2
  bcr.RS2CL_ACK = 3
  bcr.RS2CL_PONG = 4

  bcr.RELIABLE_BIT = 0x8000
  bcr.ORDERED_BIT = 0x4000

  bcr.m_client = _client
  bcr.name = 'BrainCloudRelayComms'
  bcr.isConnected = false

  // [dsl] - Added in 4.8.0
  bcr._cxId = null
  bcr._ownerCxId = null
  bcr._netIdToCxId = {}
  bcr._cxIdToNetId = {}

  bcr._debugEnabled = false
  bcr._netId = bcr.INVALID_NET_ID // My net Id
  bcr._systemCallback = null
  bcr._relayCallback = null
  bcr._pingIntervalSeconds = 1
  bcr._pingIntervalId = null
  bcr._pingInFlight = false
  bcr._pingTime = null
  bcr._sendPacketId = {}
  bcr.ping = 999

  bcr.endMatchRequested = false

  BCDirectRelayComms(bcr)

  bcr.setDebugEnabled = function (debugEnabled) {
    bcr._debugEnabled = debugEnabled
  }

  bcr.getOwnerCxId = function () {
    return bcr._ownerCxId
  }

  bcr.getCxIdForNetId = function (netId) {
    if (!bcr._netIdToCxId.hasOwnProperty(netId)) return null
    return bcr._netIdToCxId[netId]
  }

  bcr.getNetIdForCxId = function (cxId) {
    if (!bcr._cxIdToNetId.hasOwnProperty(cxId)) return bcr.INVALID_NET_ID
    return bcr._cxIdToNetId[cxId]
  }

  bcr.getProfileIdForNetId = function (netId) {
    var cxId = bcr.getCxIdForNetId(netId)
    if (cxId == null) return null
    return cxId.split(':')[1]
  }

  bcr.getNetIdForProfileId = function (profileId) {
    for (var cxId in bcr._cxIdToNetId) {
      if (profileId === cxId.split(':')[1]) return bcr.getNetIdForCxId(cxId)
    }
    return bcr.INVALID_NET_ID
  }

  bcr.connect = function (options, success, failure) {
    if (options && typeof options.connectionType === 'string' && options.connectionType.toUpperCase() === 'DIRECT') {
      bcr._connectDirect(options, success, failure)
      return
    }
    if (bcr.isConnected || bcr._mesh) {
      bcr.disconnect()
    }

    // Make sure RTT is enabled
    // ...

    var ssl = options.ssl ? options.ssl : false
    var host = options.host
    var port = options.port
    var passcode = options.passcode
    var lobbyId = options.lobbyId

    bcr.endMatchRequested = false
    bcr.isConnected = false
    bcr.connectCallback = {
      success: success,
      failure: failure
    }
    bcr.connectInfo = {
      passcode: passcode,
      lobbyId: lobbyId
    }

    // A full URL (connectData.secureUrl) is used as given; port is ignored.
    var isUrl = typeof host === 'string' && /^wss?:\/\//i.test(host)

    if (!host || (!port && !isUrl) || !passcode || !lobbyId) {
      setTimeout(function () {
        if (bcr.connectCallback.failure) {
          bcr.connectCallback.failure('Invalid arguments')
        }
      }, 0)
      return
    }

    if (!bcr.m_client.isAuthenticated()) {
      if (bcr.connectCallback.failure) {
        bcr.connectCallback.failure("Invalid Session - Must be authenticated before connecting to Relay Server.")
      }

      if (bcr._debugEnabled) {
        console.log("The user is not currently authenticated - cannot connect to Relay Server.")
      }

      return
    }

    // build url with auth as arguments
    var uri = isUrl ? host : (ssl ? 'wss://' : 'ws://') + host + ':' + port

    //> ADD IF K6
    //+     var res = ws.connect(uri, {}, function (socket) {
    //+         bcr.socket = socket;
    //+         socket.on('error', bcr.onSocketError);
    //+         socket.on('close', bcr.onSocketClose);
    //+         socket.on('open', bcr.onSocketOpen);
    //+         socket.on('binaryMessage', bcr.onSocketMessage);
    //+     });
    //> END
    //> REMOVE IF K6

    bcr.socket = new WebSocket(uri)
    bcr.socket.addEventListener('error', bcr.onSocketError)
    bcr.socket.addEventListener('close', bcr.onSocketClose)
    bcr.socket.addEventListener('open', bcr.onSocketOpen)
    bcr.socket.addEventListener('message', bcr.onSocketMessage)
    //> END
  }

  bcr.disconnect = function () {
    bcr.stopPing()
    if (bcr._mesh) {
      bcr._mesh.sendDisconnect()
      bcr._cleanupMesh()
    }

    // Always close+drop the socket, even when endMatchRequested — that flag only exists to
    // suppress onSocketClose's failure callback for this deliberate disconnect. Skipping the
    // close here used to leak the old socket (still with its listeners attached) past the next
    // round's connect(), so a late close event from it could fire the NEW round's
    // connectCallback.failure and kick that client for no reason.
    if (bcr.socket) {
      //> REMOVE IF K6
      bcr.socket.removeEventListener('error', bcr.onSocketError)
      bcr.socket.removeEventListener('close', bcr.onSocketClose)
      bcr.socket.removeEventListener('open', bcr.onSocketOpen)
      bcr.socket.removeEventListener('message', bcr.onSocketMessage)
      //> END
      bcr.socket.close()
      bcr.socket = null
    }

    bcr.isConnected = false
    bcr._sendPacketId = {}
    bcr._netIdToProfileId = {}
    bcr._profileIdToNetId = {}
    bcr.ping = 999
  }

  bcr.endMatch = function (json) {
    if (bcr._mesh) {
      if (!bcr.isConnected) return
      // The mesh raises END_MATCH locally too, as the relay echoes it
      var refusal = bcr._mesh.endMatch(json || {}, BCDirectNatProbe.nowMs())
      if (refusal && refusal.indexOf(BCDirectMesh.END_MATCH_TOO_BIG) === 0) {
        var failure = bcr.connectCallback && bcr.connectCallback.failure
        bcr.disconnect()
        if (failure) failure('Relay: EndMatch not sent: ' + refusal)
        return
      }
      // Ignored, as the relay ignores END_MATCH from a non-owner
      if (refusal && bcr._debugEnabled) console.log('Relay: EndMatch ignored: ' + refusal)
      bcr.endMatchRequested = true
      return
    }
    if (bcr.isConnected) {
      // Send end match request
      var payload = {
        jsonPayload: json
      }

      bcr.sendJson(bcr.CL2RS_ENDMATCH, payload)

      bcr.endMatchRequested = true
    }
  }

  bcr.registerRelayCallback = function (callback) {
    bcr._relayCallback = callback
  }
  bcr.deregisterRelayCallback = function () {
    bcr._relayCallback = null
  }

  bcr.registerSystemCallback = function (callback) {
    bcr._systemCallback = callback
    // Resend the current DIRECT_STATUS next update
    bcr._lastDirectStatusKey = null
    if (bcr._directStatusEnabled) bcr._ensureDirectPump()
  }
  bcr.deregisterSystemCallback = function () {
    bcr._systemCallback = null
  }

  bcr.setPingInterval = function (interval) {
    if (interval > 999) {
      bc.brainCloudManager.debugLog(
        'Warning: setPingInterval value should be in seconds. Values greater than 999 are automatically converted to seconds.'
      )

      bcr._pingIntervalSeconds = interval / 1000
    } else {
      bcr._pingIntervalSeconds = interval
    }

    if (bcr.isConnected && !bcr._mesh) {
      bcr.stopPing()
      bcr.startPing()
    }
    if (bcr._mesh) bcr._mesh.pingIntervalMs = bcr._pingIntervalSeconds * 1000
  }

  bcr.getOwnerProfileId = function () {
    return bcr._ownerCxId.spit(':')[1]
  }

  bcr.stopPing = function () {
    if (bcr._pingIntervalId) {
      //> REMOVE IF K6
      clearInterval(bcr._pingIntervalId)
      //> END
      bcr._pingIntervalId = null
    }
    bcr._pingInFlight = false
  }

  bcr.startPing = function () {
    bcr.stopPing()
    //> ADD IF K6
    //+     bcr._pingIntervalId = true;
    //+     bcr.socket.setInterval(function() {
    //> END
    //> REMOVE IF K6
    bcr._pingIntervalId = setInterval(function () {
      //> END
      if (!bcr._pingInFlight) {
        bcr.sendPing()
      }
    }, bcr._pingIntervalSeconds)
  }

  bcr.onSocketError = function (e) {
    bcr.disconnect()
    if (bcr.connectCallback.failure) {
      bcr.connectCallback.failure('Relay error: ' + e.toString())
    }
  }

  bcr.onSocketClose = function (e) {
    bcr.disconnect()
    if (bcr.connectCallback.failure) {
      if (!bcr.endMatchRequested) {
        bcr.connectCallback.failure('Relay Connection closed')
      }
    }
  }

  bcr.onSocketOpen = function (e) {
    // Yay!
    console.log('Relay WebSocket connection established')

    // Send a connect request
    var payload = {
      lobbyId: bcr.connectInfo.lobbyId,
      cxId: bcr.m_client.rttService.getRTTConnectionId(),
      passcode: bcr.connectInfo.passcode,
      version: bcr.m_client.version
    }

    bcr.sendJson(bcr.CL2RS_CONNECT, payload)
  }

  bcr.onSocketMessage = function (e) {
    var processResult = function (data) {
      console.log('Typeof data = ' + typeof data)
      //> ADD IF K6
      //+         var buffer = new Uint8Array(data);
      //> END
      //> REMOVE IF K6
      var buffer = Buffer.from(data)
      //> END
      if (data.length < 3) {
        bcr.disconnect()
        if (bcr.connectCallback.failure) {
          bcr.connectCallback.failure(
            'Relay Recv Error: packet cannot be smaller than 3 bytes'
          )
        }
        return
      }
      bcr.onRecv(buffer)
    }

    //> ADD IF K6
    //+         processResult(e);
    //> END
    //> REMOVE IF K6
    if (typeof FileReader !== 'undefined') {
      // Web Browser
      var reader = new FileReader()
      reader.onload = function () {
        processResult(reader.result)
      }
      reader.readAsArrayBuffer(e.data)
    } else {
      // Node.js
      processResult(e.data)
    }
    //> END
  }

  bcr.sendJson = function (netId, json) {
    bcr.sendText(netId, JSON.stringify(json))
  }

  bcr.sendText = function (netId, text) {
    //> ADD IF K6
    //+     var buffer = new Uint8Array(text.length + 3);
    //+     var value_16u = text.length + 3;
    //+     buffer[0] = value_16u & 0xFF;
    //+     buffer[1] = (value_16u >> 8) & 0xFF;
    //+     buffer[2] = netId;
    //+     for (var i = 0; i < text.length; ++i)
    //+     {
    //+         buffer[3 + i] = text.charCodeAt(i);
    //+     }
    //> END
    //> REMOVE IF K6
    var buffer = Buffer.alloc(text.length + 3)
    buffer.writeUInt16BE(text.length + 3, 0)
    buffer.writeUInt8(netId, 2)
    buffer.write(text, 3, text.length)
    //> END
    bcr.socket.send(buffer)

    if (bcr._debugEnabled) {
      console.log('RELAY SEND: ' + text)
    }
  }

  bcr.sendRelay = function (data, playerMask, reliable, ordered, channel) {
    if (!bcr.isConnected) return
    if (bcr._mesh) {
      data = BCDirectPacket().Buffer.from(data)
      if (data.length > 1024) {
        // Tell the other players this one is leaving, rather than let them time it out
        var failure = bcr.connectCallback && bcr.connectCallback.failure
        bcr.disconnect()
        if (failure) failure('Relay Error: Packet too big ' + data.length + ' > max 1024')
        return
      }
      bcr._mesh.sendRelay(data, playerMask, reliable, ordered, channel, BCDirectNatProbe.nowMs())
      return
    }

    // Relay Header
    var rh = 0
    if (reliable) rh += bcr.RELIABLE_BIT
    if (ordered) rh += bcr.ORDERED_BIT
    rh += channel * 4096

    // Store inverted player mask. As soon as you do a bitwise operation
    // on a number in javascript, it transforms it from 64 bits to 32 bits.
    // So we are using 2 parts comparison and += instead of |=
    var invertedPlayerMask = 0
    var mask = 1
    var playerMaskPart0 = (playerMask / 4294967296) & 0xffffffff
    var playerMaskPart1 = playerMask & 0xffffffff
    for (var i = 0; i < 40; ++i) {
      var invertedMask = Math.pow(2, 40 - i - 1)
      var maskPart0 = (mask / 4294967296) & 0xffffffff
      var maskPart1 = mask & 0xffffffff
      if (
        (playerMaskPart0 & maskPart0) != 0 ||
        (playerMaskPart1 & maskPart1) != 0
      ) {
        invertedPlayerMask += invertedMask
      }
      mask *= 2
    }
    playerMaskPart0 = ((invertedPlayerMask * 256) / 4294967296) & 0x0000ffff
    playerMaskPart1 = (invertedPlayerMask * 256) & 0xffffff00

    // AckId without packet id
    var p0 = rh
    var p1 = playerMaskPart0 & 0xffff
    var p2 = (playerMaskPart1 / 65536) & 0xffff
    var p3 = playerMaskPart1 & 0xffff

    // 4D object because we don't want to map it to a 64 bits number, it won't work in JS.
    // We use 4 parts 16 bits
    if (!bcr._sendPacketId.hasOwnProperty(p0)) bcr._sendPacketId[p0] = {}
    if (!bcr._sendPacketId[p0].hasOwnProperty(p1))
      bcr._sendPacketId[p0][p1] = {}
    if (!bcr._sendPacketId[p0][p1].hasOwnProperty(p2))
      bcr._sendPacketId[p0][p1][p2] = {}
    if (!bcr._sendPacketId[p0][p1][p2].hasOwnProperty(p3))
      bcr._sendPacketId[p0][p1][p2][p3] = 0

    var packetId = bcr._sendPacketId[p0][p1][p2][p3]
    rh += packetId

    //> ADD IF K6
    //+     var buffer = new Uint8Array(data.length + 11);
    //> END
    //> REMOVE IF K6
    var buffer = Buffer.alloc(data.length + 11)
    //> END
    buffer.writeUInt16BE(data.length + 11, 0)
    buffer.writeUInt8(bcr.CL2RS_RELAY, 2)
    buffer.writeUInt16BE(rh, 3)
    buffer.writeUInt16BE(p1, 5)
    buffer.writeUInt16BE(p2, 7)
    buffer.writeUInt16BE(p3, 9)
    buffer.set(data, 11)
    bcr.socket.send(buffer)

    packetId = (packetId + 1) & 0xfff
    bcr._sendPacketId[p0][p1][p2][p3] = packetId
  }

  bcr.sendPing = function () {
    if (bcr._debugEnabled) {
      console.log('RELAY SEND PING: ' + bcr.ping)
    }
    bcr._pingInFlight = true
    bcr._pingTime = monotonicNowMs()

    //> ADD IF K6
    //+     var buffer = new Uint8Array(5);
    //+     var value_16u = 5;
    //+     buffer[0] = value_16u & 0xFF;
    //+     buffer[1] = (value_16u >> 8) & 0xFF;
    //+     buffer[2] = bcr.CL2RS_PING;
    //+     value_16u = bcr.ping;
    //+     buffer[3] = value_16u & 0xFF;
    //+     buffer[4] = (value_16u >> 8) & 0xFF;
    //> END
    //> REMOVE IF K6
    var buffer = Buffer.alloc(5)
    buffer.writeUInt16BE(5, 0)
    buffer.writeUInt8(bcr.CL2RS_PING, 2)
    buffer.writeUInt16BE(bcr.ping, 3)
    //> END
    bcr.socket.send(buffer)
  }

  bcr.send = function (netId, data) {
    if (
      !((netId < MAX_PLAYERS && netId >= 0) || netId == bc.relay.TO_ALL_PLAYERS)
    ) {
      if (bcr.connectCallback.failure) {
        bcr.connectCallback.failure('Relay Error: Invalid NetId ' + netId)
      }
      return
    }
    if (data.length > 1024) {
      if (bcr.connectCallback.failure) {
        bcr.connectCallback.failure(
          'Relay Error: Packet too big ' + data.length + ' > max 1024'
        )
      }
      return
    }

    //> ADD IF K6
    //+     var buffer = new Uint8Array(data.length + 3);
    //+     var value_16u = data.length + 3;
    //+     buffer[0] = value_16u & 0xFF;
    //+     buffer[1] = (value_16u >> 8) & 0xFF;
    //+     buffer[2] = netId;
    //+     buffer.set(data, 3);
    //> END
    //> REMOVE IF K6
    var buffer = Buffer.alloc(data.length + 3)
    buffer.writeUInt16BE(data.length + 3, 0)
    buffer.writeUInt8(netId, 2)
    buffer.set(data, 3)
    //> END
    bcr.socket.send(buffer)
  }

  bcr.onRecv = function (buffer) {
    //> ADD IF K6
    //+     buffer = new Uint8Array(buffer);
    //+     var size = buffer[0] | (buffer[1] << 8);
    //+     var controlByte = buffer[2];
    //> END
    //> REMOVE IF K6
    var size = buffer.readUInt16BE(0)
    var controlByte = buffer.readUInt8(2)
    //> END

    if (controlByte == bcr.RS2CL_RSMG) {
      bcr.onRSMG(buffer)
    } else if (controlByte == bcr.RS2CL_PONG) {
      if (bcr._pingInFlight) {
        bcr._pingInFlight = false
        bcr.ping = Math.min(999, monotonicNowMs() - bcr._pingTime)
      }
      if (bcr._debugEnabled) {
        console.log('RELAY RECV PONG: ' + bcr.ping)
      }
    } else if (controlByte == bcr.RS2CL_ACK) {
      // Not going to happen in JS because we don't use UDP
      // Ignore, don't throw.
    } else if (controlByte == bcr.RS2CL_RELAY) {
      //> ADD IF K6
      //+         var netId = buffer[10];
      //> END
      //> REMOVE IF K6
      var netId = buffer.readUInt8(10)
      //> END
      if (bcr._debugEnabled) {
        console.log('RELAY RECV from netId: ' + netId + ' size: ' + size)
      }
      if (bcr._relayCallback) {
        bcr._relayCallback(netId, buffer.slice(11))
      }
    } else {
      bcr.disconnect()
      if (bcr.connectCallback.failure) {
        bcr.connectCallback.failure(
          'Relay Recv Error: Unknown controlByte: ' + controlByte
        )
      }
    }
  }

  bcr.onRSMG = function (buffer) {
    var str = buffer.slice(5).toString('utf8')
    if (bcr._debugEnabled) {
      console.log('RELAY RECV RSMG: ' + str)
    }
    var json = JSON.parse(str)

    switch (json.op) {
      case 'CONNECT': {
        bcr._netIdToCxId[json.netId] = json.cxId
        bcr._cxIdToNetId[json.cxId] = json.netId
        if (json.cxId == _client.rttService.getRTTConnectionId()) {
          if (!bcr.isConnected) {
            bcr._netId = json.netId
            bcr._ownerCxId = json.ownerCxId
            bcr.isConnected = true
            bcr.startPing()
            if (bcr.connectCallback.success) {
              bcr.connectCallback.success(json)
            }
          }
        }
        break
      }
      case 'NET_ID': {
        bcr._netIdToCxId[json.netId] = json.cxId
        bcr._cxIdToNetId[json.cxId] = json.netId
        break
      }
      case 'MIGRATE_OWNER': {
        bcr._ownerId = json.cxId
        break
      }
      case 'END_MATCH': {
        bcr.endMatchRequested = true
        bcr.disconnect()
        break
      }
    }

    if (bcr._systemCallback) {
      bcr._systemCallback(json)
    }
  }
}

// ── Direct connect (Node only) ──
// Added to BrainCloudRelayComms instances; the mesh stands in for the relay server.

function BCDirectRelayComms (bcr) {
  var DIRECT_STATUS_CHECK_MS = 100
  var DIRECT_STATUS_REFRESH_MS = 1000
  bcr._mesh = null
  bcr._closingMesh = null
  bcr._meshEvents = []
  bcr._resumeTicket = null
  bcr._directStatusEnabled = false
  bcr._lastDirectStatusKey = null
  bcr._directPumpId = null

  function client () {
    return bcr.m_client
  }

  // "WEBSOCKET" or "DIRECT" while connecting or connected; "INVALID" otherwise
  bcr.getConnectionType = function () {
    if (bcr._mesh) return 'DIRECT'
    if (bcr.socket || bcr.isConnected) return 'WEBSOCKET'
    return 'INVALID'
  }

  bcr.isDirect = function () {
    return !!bcr._mesh
  }

  bcr.getMesh = function () {
    return bcr._mesh
  }

  // Takes over the socket, keys and peers of the lobby's direct connect attempt (or a left match); no server
  bcr._connectDirect = function (options, success, failure) {
    var lobbyId = options && options.lobbyId
    bcr.connectCallback = { success: success, failure: failure }
    // Connecting again to a lobby whose direct connection is open: it carries on with the new callbacks
    if (bcr._mesh && bcr._mesh.lobbyId === lobbyId) return
    if (bcr._mesh) {
      // Peers have heard from it: tell them it's leaving rather than let them time it out
      bcr._mesh.sendDisconnect()
      bcr._mesh.closeNow()
      bcr._mesh = null
    }
    if (bcr.socket || bcr.isConnected) {
      var callback = bcr.connectCallback
      bcr.disconnect()
      bcr.connectCallback = callback
    }
    bcr.endMatchRequested = false
    bcr.isConnected = false
    bcr._meshEvents = []
    bcr._netIdToCxId = {}
    bcr._cxIdToNetId = {}
    bcr.ping = 999

    var fail = function (message) {
      setTimeout(function () {
        if (failure) failure(message)
      }, 0)
    }
    if (!client().isAuthenticated()) return fail('Invalid Session - Must be authenticated before connecting to Relay Server.')
    var connection = client().directConnector ? client().directConnector.takeConnection(lobbyId) : null
    if (!connection && bcr._resumeTicket && bcr._resumeTicket.lobbyId === lobbyId) {
      // Resume a left match: own socket and keys, no new attempt
      connection = bcr._resumeTicket
      bcr._resumeTicket = null
    } else {
      bcr._discardResumeTicket()
    }
    if (!connection) {
      return fail('Relay: no direct connection for lobby ' + (lobbyId || '(none)') +
        ": the lobby's direct connect attempt did not succeed, its ROOM_READY has not arrived, or the connection was already used")
    }
    bcr._cxId = client().rttService.getRTTConnectionId()
    bcr._mesh = new BCDirectMesh(connection, bcr._cxId, {
      onSystem: function (msg) {
        bcr._meshEvents.push({ system: msg })
      },
      onRelay: function (netId, packet) {
        bcr._meshEvents.push({ netId: netId, data: packet.subarray(BCDirectMesh.RELAY_HEADER_LENGTH) })
      }
    }, client())
    bcr._mesh.pingIntervalMs = bcr._pingIntervalSeconds * 1000
    bcr._mesh.start(BCDirectNatProbe.nowMs())
    bcr._ensureDirectPump()
  }

  // Retries peers lost to silence with this match's keys. False outside a running direct match.
  bcr.resumeDirect = function () {
    return !!bcr._mesh && bcr._mesh.resume(BCDirectNatProbe.nowMs())
  }

  // Lobby of a resumable left match, or null
  bcr.getResumableDirectLobbyId = function () {
    return bcr._resumeTicket ? bcr._resumeTicket.lobbyId : null
  }

  bcr._cleanupMesh = function () {
    var mesh = bcr._mesh
    if (!mesh) return
    bcr._mesh = null
    bcr._meshEvents = []
    bcr.isConnected = false
    // If the match just ended, the pump finishes delivering END_MATCH
    if (bcr._closingMesh) {
      bcr._closingMesh.closeNow()
      bcr._closingMesh = null
    }
    // Mid-match: keep what a resume needs
    if (mesh.close(BCDirectNatProbe.nowMs(), true)) bcr._closingMesh = mesh
    else bcr._keepResumeTicket(mesh)
  }

  bcr._keepResumeTicket = function (mesh) {
    if (!mesh.resumeTicket) return
    bcr._discardResumeTicket()
    bcr._resumeTicket = mesh.resumeTicket
    bcr._resumeTicketAtMs = BCDirectNatProbe.nowMs()
    bcr._resumeKeepMappingMs = bcr._resumeTicketAtMs
  }

  bcr._discardResumeTicket = function () {
    var t = bcr._resumeTicket
    if (!t) return
    t.udp.close()
    t.session.clear()
    bcr._resumeTicket = null
  }

  function busy () {
    var c = client()
    if (bcr._mesh || bcr._closingMesh || bcr._resumeTicket || bcr._meshEvents.length) return true
    if (c.directProbe && c.directProbe.isBusy()) return true
    if (c.directConnector && c.directConnector.isBusy()) return true
    // Status changes while direct connect is on
    return bcr._directStatusEnabled && !!bcr._systemCallback && !!(c.directProbe && c.directProbe.enabled)
  }

  bcr._ensureDirectPump = function () {
    if (bcr._directPumpId || BCDirectNatProbe.unsupportedReason()) return
    bcr._directPumpId = setInterval(function () {
      bcr._directTick()
      if (!busy()) {
        bcr._directTick()
        clearInterval(bcr._directPumpId)
        bcr._directPumpId = null
      }
    }, 10)
    // The game's own connections keep the process alive, not this
    if (bcr._directPumpId && bcr._directPumpId.unref) bcr._directPumpId.unref()
  }

  bcr._directTick = function () {
    var c = client()
    var now = BCDirectNatProbe.nowMs()
    if (c.directProbe) c.directProbe.update()
    if (c.directConnector) c.directConnector.update()
    updateDirectStatus(now)
    // A direct connection that has ended, still delivering END_MATCH
    if (bcr._closingMesh && !bcr._closingMesh.updateClosing(now)) {
      bcr._keepResumeTicket(bcr._closingMesh)
      bcr._closingMesh = null
    }
    if (bcr._resumeTicket && now - bcr._resumeTicketAtMs > BCDirectMesh.RESUME_WINDOW_MS) bcr._discardResumeTicket()
    if (bcr._resumeTicket && now - bcr._resumeKeepMappingMs >= BCDirectConnector.KEEP_MAPPING_MS) {
      // Keeps the kept socket's router mapping open while resumable
      bcr._resumeKeepMappingMs = now
      bcr._resumeTicket.peers.forEach(function (peer) {
        BCDirectMesh.sendKeepMapping(bcr._resumeTicket.udp, peer.address)
      })
    }
    if (!bcr._mesh) return
    bcr._mesh.update(now)
    if (bcr._mesh) {
      var rt = bcr._mesh.roundTripMs()
      if (rt >= 0) bcr.ping = Math.min(999, rt)
    }
    fireMeshEvents()
  }

  // Fired in order, so a peer's CONNECT reaches the game before its data
  function fireMeshEvents () {
    while (bcr._meshEvents.length) {
      var e = bcr._meshEvents.shift()
      if (!e.system) {
        if (bcr._relayCallback) bcr._relayCallback(e.netId, e.data)
        continue
      }
      var msg = e.system
      if (msg.op === 'CONNECT') {
        bcr._netIdToCxId[msg.netId] = msg.cxId
        bcr._cxIdToNetId[msg.cxId] = msg.netId
        if (msg.cxId === bcr._cxId) {
          if (!bcr.isConnected) {
            bcr._netId = msg.netId
            bcr._ownerCxId = msg.ownerCxId
            bcr.isConnected = true
            if (bcr.connectCallback && bcr.connectCallback.success) bcr.connectCallback.success(msg)
          }
          if (bcr._systemCallback) bcr._systemCallback(msg)
          continue
        }
      } else if (msg.op === 'MIGRATE_OWNER') {
        bcr._ownerCxId = msg.cxId
      } else if (msg.op === 'END_MATCH') {
        bcr.endMatchRequested = true
        if (bcr._systemCallback) bcr._systemCallback(msg)
        bcr._cleanupMesh()
        return
      }
      if (bcr._systemCallback) bcr._systemCallback(msg)
    }
  }

  // ── DIRECT_STATUS ──

  bcr.setDirectStatusEnabled = function (enabled) {
    bcr._directStatusEnabled = enabled === true
    bcr._lastDirectStatusKey = null
    if (bcr._directStatusEnabled) bcr._ensureDirectPump()
  }

  bcr.isDirectStatusEnabled = function () {
    return bcr._directStatusEnabled
  }

  // Snapshot for DIRECT_STATUS; never holds addresses
  bcr.buildDirectStatus = function (now) {
    if (now === undefined) now = BCDirectNatProbe.nowMs()
    var probe = client().directProbe
    var status = {
      op: 'DIRECT_STATUS',
      enabled: !!probe && probe.enabled,
      networkTest: probe ? probe.state : 'None',
      udp: false,
      stage: 'None',
      msLeft: -1
    }
    if (probe && probe.lastReport) {
      status.natMapping = probe.lastReport.mapping
      status.udp = probe.lastReport.udp === true
    }
    var peers = []
    if (bcr._mesh) {
      status.stage = 'Connected'
      status.lobbyId = bcr._mesh.lobbyId
      status.lastEvent = bcr._mesh.lastNote
      peers = bcr._mesh.peerStatuses(now)
    } else {
      var c = client().directConnector
      if (c) {
        status.stage = c.state === BCDirectConnector.CONNECTED ? 'Reached' : c.state
        status.lobbyId = c.lobbyId
        status.lastEvent = c.lastNote
        status.msLeft = c.msLeft()
        Object.keys(c.peers).forEach(function (k) {
          var p = c.peers[k]
          peers.push({ cxId: p.cxId, netId: p.netId, state: p.reached ? 'reached' : 'punching', rttMs: p.reached ? p.roundTripMs : -1, silentMs: -1 })
        })
        peers.sort(function (a, b) {
          return a.netId - b.netId
        })
      }
    }
    peers.forEach(function (p) {
      p.profileId = BCDirectMesh.profileIdOf(p.cxId)
    })
    status.peers = peers
    return status
  }

  // DIRECT_STATUS on change, or each second while timers move
  function updateDirectStatus (now) {
    if (!bcr._systemCallback || !bcr._directStatusEnabled) return
    if (bcr._lastDirectStatusKey && now - (bcr._lastDirectStatusCheckMs || 0) < DIRECT_STATUS_CHECK_MS) return
    bcr._lastDirectStatusCheckMs = now
    var s = bcr.buildDirectStatus(now)
    var key = [s.enabled, s.networkTest, s.natMapping, s.udp, s.stage, s.lobbyId, s.lastEvent]
      .concat(s.peers.map(function (p) {
        return p.netId + ':' + p.state
      }))
      .join('|')
    var timed = s.stage === 'Gathering' || s.stage === 'Punching' || s.stage === 'Connected'
    if (key === bcr._lastDirectStatusKey && !(timed && now - (bcr._lastDirectStatusFireMs || 0) >= DIRECT_STATUS_REFRESH_MS)) return
    bcr._lastDirectStatusKey = key
    bcr._lastDirectStatusFireMs = now
    bcr._systemCallback(s)
  }
}

BrainCloudRelayComms.apply(
  (window.brainCloudRelayComms = window.brainCloudRelayComms || {})
)
