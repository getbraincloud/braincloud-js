// Copyright 2026 bitHeads, Inc. All Rights Reserved.

function BCRelay () {
  var bc = this

  bc.relay = {}

  bc.SERVICE_RELAY = 'relay'

  bc.relay.TO_ALL_PLAYERS = 0x000000ffffffffff
  bc.relay.CHANNEL_HIGH_PRIORITY_1 = 0
  bc.relay.CHANNEL_HIGH_PRIORITY_2 = 1
  bc.relay.CHANNEL_NORMAL_PRIORITY = 2
  bc.relay.CHANNEL_LOW_PRIORITY = 3

  // getConnectionType() values and connectFromRoomReady's preferredType. This SDK reaches relay
  // servers over WebSocket; DIRECT is peer to peer once a lobby's direct connect attempt succeeds (Node only).
  bc.relay.ConnectionType = {
    INVALID: 'INVALID',
    WEBSOCKET: 'WEBSOCKET',
    TCP: 'TCP',
    UDP: 'UDP',
    DIRECT: 'DIRECT'
  }

  var RS_CLIENT_ERROR = 90300
  var ROOM_READY_ERROR_PREFIX = 'Relay: cannot connect from ROOM_READY: '

  /**
   * Start a connection, based on connection type to
   * brainClouds Relay Servers. Connect options come in
   * from ROOM_ASSIGNED lobby callback.
   *
   * @param connectionType The connection type. WEBSOCKET, TCP, UDP
   * @param options {
   *   ssl: false,
   *   host: "168.0.1.192"
   *   port: 9000,
   *   passcode: "somePasscode",
   *   lobbyId: "55555:v5v:001"
   * }
   * @param callback The method to be invoked when the server response is received
   *
   * @note SSL option will only work with WEBSOCKET connetion type.
   *
   * With options { connectionType: "DIRECT", lobbyId } (a ROOM_READY whose connectData type is "direct")
   * players connect over the sockets the direct connect attempt established, peer to peer (Node only).
   */
  bc.relay.connect = function (options, success, failure) {
    bc.brainCloudRelayComms.connect(options, success, failure)
  }

  /**
   * True while connecting or connected peer to peer, without a relay server.
   */
  bc.relay.isDirect = function () {
    return bc.brainCloudRelayComms.isDirect()
  }

  /**
   * WEBSOCKET via a relay server, DIRECT peer to peer, or INVALID when not connecting or connected.
   */
  bc.relay.getConnectionType = function () {
    return bc.brainCloudRelayComms.getConnectionType()
  }

  function nonEmpty (v) {
    return typeof v === 'string' && v !== '' ? v : null
  }

  function portOf (ports, key) {
    var v = Number(ports[key])
    return Math.floor(v) === v && v > 0 && v <= 65535 ? v : null
  }

  /**
   * How to connect from a ROOM_READY event (the whole message, its data, or JSON), without connecting.
   * Returns { ok: true, connectionType, options } or { ok: false, error }.
   */
  bc.relay.tryGetConnectOptionsFromRoomReady = function (preferredType, useSsl, roomReady) {
    var T = bc.relay.ConnectionType
    if (typeof roomReady === 'string') {
      try {
        roomReady = JSON.parse(roomReady)
      } catch (e) {
        roomReady = null
      }
    }
    var no = function (error) {
      return { ok: false, error: error }
    }
    if (!roomReady || typeof roomReady !== 'object') return no('no ROOM_READY event was given, or it is not a JSON object')
    if (typeof roomReady.operation === 'string' && roomReady.operation !== 'ROOM_READY') return no('expected a ROOM_READY event, not ' + roomReady.operation)
    var data = roomReady.data && typeof roomReady.data === 'object' ? roomReady.data : roomReady
    var cd = data.connectData
    if (!cd || typeof cd !== 'object') return no('the event has no connectData')
    var lobbyId = nonEmpty(data.lobbyId)
    if (cd.type === 'direct') {
      // Peer to peer: no server, address or passcode, only the lobby id
      if (!lobbyId) return no('the event has no lobbyId')
      return { ok: true, connectionType: T.DIRECT, options: { connectionType: T.DIRECT, lobbyId: lobbyId } }
    }
    preferredType = String(preferredType || T.WEBSOCKET).toUpperCase()
    if (preferredType === 'WS') preferredType = T.WEBSOCKET
    var options = {}
    var address = nonEmpty(cd.address)
    var ports = cd.ports && typeof cd.ports === 'object' ? cd.ports : null
    var secureUrl = nonEmpty(cd.secureUrl)
    if (!address || !ports) {
      // WSS only needs secureUrl; the server may omit address/ports
      if (!(useSsl && preferredType === T.WEBSOCKET && secureUrl)) return no('connectData has no address or ports')
      ports = {}
    }
    var noSecure = 'a secure WebSocket was asked for, but this server offers none (secure relay connections are not enabled for this app, or not available from this host)'
    var p = portOf(ports, 'gamelift') || portOf(ports, 'i3d')
    if (p) {
      // These hosts offer the relay on one port, over WebSocket without SSL
      if (useSsl) return no(noSecure)
      options = { host: address, port: p, ssl: false }
    } else if (useSsl && preferredType === T.WEBSOCKET) {
      // A complete wss:// URL, used as given; only brainCloud relays send one
      if (!secureUrl) return no(noSecure)
      options = { host: secureUrl, port: 0, ssl: true }
    } else {
      if (preferredType !== T.WEBSOCKET) return no('this SDK connects to relay servers over WebSocket only, not ' + preferredType)
      p = portOf(ports, 'ws')
      if (!p) return no('the server offers no ws port (it offers ' + Object.keys(ports).sort().join(', ') + ')')
      options = { host: address, port: p, ssl: false }
    }
    options.passcode = nonEmpty(data.passcode)
    options.lobbyId = lobbyId
    // The relay checks both when it accepts the connection
    if (!options.passcode) return no('the event has no passcode')
    if (!lobbyId) return no('the event has no lobbyId')
    options.connectionType = T.WEBSOCKET
    return { ok: true, connectionType: T.WEBSOCKET, options: options }
  }

  /**
   * Connects using a lobby's ROOM_READY event (the message the lobby callback received, its data, or JSON),
   * for whichever kind of server the lobby launched:
   *   Direct (connectData type "direct", see enableDirectConnect): peer to peer; preferredType and useSsl
   *   don't apply. brainCloud relay and Edgegap: WebSocket, or with useSsl the server's secureUrl.
   *   GameLift and i3D: their one port, over WebSocket.
   * useSsl never falls back to insecure. An unusable event goes to failure(message, 403, 90300).
   *
   * @param preferredType bc.relay.ConnectionType.WEBSOCKET (the only relay transport in this SDK)
   */
  bc.relay.connectFromRoomReady = function (preferredType, useSsl, roomReady, success, failure) {
    var r = bc.relay.tryGetConnectOptionsFromRoomReady(preferredType, useSsl, roomReady)
    if (!r.ok) {
      bc.brainCloudManager.debugLog(ROOM_READY_ERROR_PREFIX + r.error)
      setTimeout(function () {
        if (failure) failure(ROOM_READY_ERROR_PREFIX + r.error, 403, RS_CLIENT_ERROR)
      }, 0)
      return
    }
    bc.brainCloudRelayComms.connect(r.options, success, failure)
  }

  /**
   * Opts this player in to direct connect: players in a small relay lobby connect peer to peer instead
   * of through a relay server. Off by default; Node only (browsers have no UDP), so always off in a browser.
   * Call once after initializing; lasts through RTT reconnects and logins. While on, each RTT connect
   * tests the network and reports it; a lobby tries direct connect only if every member can.
   * Direct connect shares IP addresses within the lobby. Turning it off withdraws the report.
   */
  bc.relay.enableDirectConnect = function (enable) {
    bc.directProbe.setEnabled(enable === true)
    if (bc.directProbe.enabled) bc.brainCloudRelayComms._ensureDirectPump()
  }

  bc.relay.isDirectConnectEnabled = function () {
    return bc.directProbe.isEnabled()
  }

  /**
   * Whether direct connect offers local-network addresses, so players behind one router can connect. On by default.
   */
  bc.relay.setDirectConnectLocalAddresses = function (include) {
    bc.directConnector.includeLocalAddresses = include === true
  }

  bc.relay.getDirectConnectLocalAddresses = function () {
    return bc.directConnector.includeLocalAddresses
  }

  /**
   * Sends DIRECT_STATUS to the system callback: direct connect progress for a loading screen or HUD.
   * Off by default. See registerSystemCallback.
   */
  bc.relay.enableDirectStatus = function (enable) {
    bc.brainCloudRelayComms.setDirectStatusEnabled(enable === true)
  }

  bc.relay.isDirectStatusEnabled = function () {
    return bc.brainCloudRelayComms.isDirectStatusEnabled()
  }

  /**
   * Retries peers lost to silence with this match's keys and addresses; no new attempt. Peers that left
   * aren't retried. False outside a running direct match. A player that left mid-match can instead
   * connect DIRECT to the same lobby within 60 seconds, unless the match ended.
   */
  bc.relay.resumeDirect = function () {
    return bc.brainCloudRelayComms.resumeDirect()
  }

  /**
   * Lobby of a match this player left that it can still rejoin with a DIRECT connect, or null.
   */
  bc.relay.getResumableDirectLobbyId = function () {
    return bc.brainCloudRelayComms.getResumableDirectLobbyId()
  }

  /**
   * Disconnects from the relay server
   */
  bc.relay.disconnect = function () {
    bc.brainCloudRelayComms.disconnect()
  }

  /**
   * Terminate the match instance by the owner.
   * @param json Payload data sent in JSON format. It will be relayed to other connnected players
   */
  bc.relay.endMatch = function (json) {
    bc.brainCloudRelayComms.endMatch(json)
  }

  /**
   * Returns whether or not we have a successful connection with
   * the relay server
   */
  bc.relay.isConnected = function () {
    return bc.brainCloudRelayComms.isConnected
  }

  /**
   * Get the current ping for our user.
   * Note: Pings are not distributed amount other members. Your game will
   * have to bundle it inside a packet and distribute to other peers.
   */
  bc.relay.getPing = function () {
    return bc.brainCloudRelayComms.ping
  }

  /**
   * Set the ping interval. Ping allows to keep the connection
   * alive, but also inform the player of his current ping.
   * The default is 1 second interval.
   */
  bc.relay.setPingInterval = function (interval) {
    bc.brainCloudRelayComms.setPingInterval(interval)
  }

  /**
   * Get the lobby's owner profile Id
   */
  bc.relay.getOwnerProfileId = function () {
    return bc.brainCloudRelayComms.getOwnerProfileId()
  }

  /**
   * Get the lobby's owner Connection Id
   */
  bc.relay.getOwnerCxId = function () {
    return bc.brainCloudRelayComms.getOwnerCxId()
  }

  /**
   * Returns the profileId associated with a netId.
   */
  bc.relay.getProfileIdForNetId = function (netId) {
    return bc.brainCloudRelayComms.getProfileIdForNetId(netId)
  }

  /**
   * Returns the Connection Id associated with a netId.
   */
  bc.relay.getCxIdForNetId = function (netId) {
    return bc.brainCloudRelayComms.getCxIdForNetId(netId)
  }

  /**
   * Returns the netId associated with a profileId.
   */
  bc.relay.getNetIdForProfileId = function (profileId) {
    return bc.brainCloudRelayComms.getNetIdForProfileId(profileId)
  }

  /**
   * Returns the netId associated with a connection Id.
   */
  bc.relay.getNetIdForCxId = function (cxId) {
    return bc.brainCloudRelayComms.getNetIdForCxId(cxId)
  }

  /**
   * Register callback for relay messages coming from peers.
   *
   * @param callback Called whenever a relay message was received.
   */
  bc.relay.registerRelayCallback = function (callback) {
    bc.brainCloudRelayComms.registerRelayCallback(callback)
  }
  bc.relay.deregisterRelayCallback = function () {
    bc.brainCloudRelayComms.deregisterRelayCallback()
  }

  /**
   * Register callback for RelayServer system messages.
   *
   * @param callback Called whenever a system message was received. function(json)
   *
   * # CONNECT
   * Received when a new member connects to the server.
   * {
   *   op: "CONNECT",
   *   profileId: "...",
   *   ownerId: "...",
   *   netId: #
   * }
   *
   * # NET_ID
   * Receive the Net Id assossiated with a profile Id. This is
   * sent for each already connected members once you
   * successfully connected.
   * {
   *   op: "NET_ID",
   *   profileId: "...",
   *   netId: #
   * }
   *
   * # DISCONNECT
   * Received when a member disconnects from the server.
   * {
   *   op: "DISCONNECT",
   *   profileId: "..."
   * }
   *
   * # MIGRATE_OWNER
   * If the owner left or never connected in a timely manner,
   * the relay-server will migrate the role to the next member
   * with the best ping. If no one else is currently connected
   * yet, it will be transferred to the next member in the
   * lobby members' list. This last scenario can only occur if
   * the owner connected first, then quickly disconnected.
   * Leaving only unconnected lobby members.
   * {
   *   op: "MIGRATE_OWNER",
   *   profileId: "..."
   * }
   *
   * # DIRECT_STATUS
   * Direct connect progress, only with enableDirectStatus on. Sent on register, on change, and
   * each second while timers move. No addresses.
   * stage: None, Gathering, Punching, Reached (waiting for ROOM_READY), Failed (relay used), Connected.
   * peers[].state: punching, reached; then waiting, connected, quiet (2s+ silent), left, lost.
   * {
   *   op: "DIRECT_STATUS", enabled: true, networkTest: "Accepted", natMapping: "eim", udp: true,
   *   stage: "Punching", lobbyId: "...", msLeft: #, lastEvent: "...",
   *   peers: [ { profileId: "...", cxId: "...", netId: #, state: "reached", rttMs: #, silentMs: # } ]
   * }
   */
  bc.relay.registerSystemCallback = function (callback) {
    bc.brainCloudRelayComms.registerSystemCallback(callback)
  }
  bc.relay.deregisterSystemCallback = function () {
    bc.brainCloudRelayComms.deregisterSystemCallback()
  }

  /**
   * Send a packet to peer(s)
   *
   * @param data Byte array for the data to send
   * @param size Size of data in bytes
   * @param toNetId The net id to send to, TO_ALL_PLAYERS to relay to all.
   * @param reliable Send this reliable or not.
   * @param ordered Receive this ordered or not.
   * @param channel One of: (CHANNEL_HIGH_PRIORITY_1, CHANNEL_HIGH_PRIORITY_2, CHANNEL_NORMAL_PRIORITY, CHANNEL_LOW_PRIORITY)
   */
  bc.relay.send = function (data, toNetId, reliable, ordered, channel) {
    if (toNetId == bc.relay.TO_ALL_PLAYERS) {
      bc.relay.sendToAll(data, reliable, ordered, channel)
    } else {
      // Fancy math here because using bitwise operation will transform the number into 32 bits
      var playerMask = Math.pow(2, toNetId)
      bc.brainCloudRelayComms.sendRelay(
        data,
        playerMask,
        reliable,
        ordered,
        channel
      )
    }
  }

  /**
   * Send a packet to any players by using a mask
   *
   * @param data Byte array for the data to send
   * @param size Size of data in bytes
   * @param playerMask Mask of the players to send to. 0001 = netId 0, 0010 = netId 1, etc. If you pass ALL_PLAYER_MASK you will be included and you will get an echo for your message. Use sendToAll instead, you will be filtered out. You can manually filter out by : ALL_PLAYER_MASK &= ~(1 << myNetId)
   * @param reliable Send this reliable or not.
   * @param ordered Receive this ordered or not.
   * @param channel One of: (CHANNEL_HIGH_PRIORITY_1, CHANNEL_HIGH_PRIORITY_2, CHANNEL_NORMAL_PRIORITY, CHANNEL_LOW_PRIORITY)
   */
  bc.relay.sendToPlayers = function (
    data,
    playerMask,
    reliable,
    ordered,
    channel
  ) {
    bc.brainCloudRelayComms.sendRelay(
      data,
      playerMask,
      reliable,
      ordered,
      channel
    )
  }

  /**
   * Send a packet to all except yourself
   *
   * @param data Byte array for the data to send
   * @param size Size of data in bytes
   * @param reliable Send this reliable or not.
   * @param ordered Receive this ordered or not.
   * @param channel One of: (CHANNEL_HIGH_PRIORITY_1, CHANNEL_HIGH_PRIORITY_2, CHANNEL_NORMAL_PRIORITY, CHANNEL_LOW_PRIORITY)
   */
  bc.relay.sendToAll = function (data, reliable, ordered, channel) {
    var myProfileId = bc.authentication.profileId
    var myNetId = bc.relay.getNetIdForProfileId(myProfileId)

    var myBit = Math.pow(2, myNetId)
    var playerMask = bc.relay.TO_ALL_PLAYERS - myBit

    bc.brainCloudRelayComms.sendRelay(
      data,
      playerMask,
      reliable,
      ordered,
      channel
    )
  }
}

BCRelay.apply((window.brainCloudClient = window.brainCloudClient || {}))
