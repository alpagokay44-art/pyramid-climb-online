"use strict";

const path = require("path");
const http = require("http");
const express = require("express");
const { Server } = require("socket.io");

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 10;
const COUNTDOWN_SECONDS = 3;

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" },
  pingInterval: 10000,
  pingTimeout: 20000
});

app.use(express.static(path.join(__dirname, "public")));

app.get("/health", (_req, res) => {
  res.status(200).json({ ok: true, rooms: rooms.size });
});

app.get("*", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

/** @type {Map<string, object>} */
const rooms = new Map();

function sanitizeName(raw) {
  const cleaned = String(raw || "")
    .replace(/[<>&"'`]/g, "")
    .trim()
    .slice(0, 16);
  return cleaned || "Tırmanıcı";
}

function sanitizeColor(hex, fallback) {
  return typeof hex === "string" && /^#[0-9a-fA-F]{6}$/.test(hex) ? hex : fallback;
}

function sanitizeCharacter(raw) {
  const validHats = new Set(["none", "nemes", "crown", "cap", "helmet"]);
  const c = raw && typeof raw === "object" ? raw : {};
  return {
    skinColor: sanitizeColor(c.skinColor, "#c9966e"),
    shirtColor: sanitizeColor(c.shirtColor, "#2d4359"),
    pantsColor: sanitizeColor(c.pantsColor, "#283244"),
    hatType: validHats.has(c.hatType) ? c.hatType : "none"
  };
}

function generateRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  for (let attempt = 0; attempt < 100; attempt++) {
    let code = "";
    for (let i = 0; i < 6; i++) {
      code += chars[Math.floor(Math.random() * chars.length)];
    }
    if (!rooms.has(code)) return code;
  }
  return String(Date.now()).slice(-6);
}

function getRequiredReadyCount(playerCount) {
  return Math.max(1, Math.ceil(playerCount / 2));
}

function createPlayerRecord(socketId, name, character) {
  return {
    id: socketId,
    name: sanitizeName(name),
    character: sanitizeCharacter(character),
    ready: false,
    x: 0,
    y: 0,
    z: 0,
    yaw: 0,
    zone: "pyramid",
    inHell: false,
    floor: 1,
    summitReached: false,
    finished: false,
    finishTime: null,
    lastActive: Date.now()
  };
}

function serializeRoomState(room) {
  const players = Array.from(room.players.values()).map((p) => ({
    id: p.id,
    name: p.name,
    character: p.character,
    ready: p.ready,
    zone: p.zone,
    inHell: p.inHell,
    floor: p.floor,
    summitReached: p.summitReached,
    finished: p.finished,
    finishTime: p.finishTime,
    isHost: p.id === room.hostId
  }));
  const readyCount = players.filter((p) => p.ready).length;
  return {
    code: room.code,
    hostId: room.hostId,
    state: room.state,
    maxPlayers: MAX_PLAYERS,
    readyCount,
    requiredReady: getRequiredReadyCount(players.length),
    countdownRemaining: room.countdownRemaining,
    startTime: room.startTime,
    players
  };
}

function clearRoomCountdown(room) {
  if (room.countdownTimer) {
    clearInterval(room.countdownTimer);
    room.countdownTimer = null;
  }
  room.countdownRemaining = 0;
}

function broadcastRoomState(room) {
  io.to(room.code).emit("room:state", serializeRoomState(room));
}

function startMatch(room) {
  clearRoomCountdown(room);
  room.state = "playing";
  room.startTime = Date.now();
  for (const p of room.players.values()) {
    p.ready = false;
    p.finished = false;
    p.finishTime = null;
    p.zone = "pyramid";
    p.inHell = false;
    p.floor = 1;
    p.summitReached = false;
  }
  io.to(room.code).emit("game:start", {
    startTime: room.startTime,
    room: serializeRoomState(room)
  });
}

function evaluateRoomStart(room) {
  if (room.state !== "lobby") return;
  const total = room.players.size;
  if (total === 0) return;
  const readyCount = Array.from(room.players.values()).filter((p) => p.ready).length;
  const required = getRequiredReadyCount(total);

  if (readyCount >= required) {
    if (!room.countdownTimer) {
      room.countdownRemaining = COUNTDOWN_SECONDS;
      broadcastRoomState(room);
      room.countdownTimer = setInterval(() => {
        if (!rooms.has(room.code) || room.state !== "lobby") {
          clearRoomCountdown(room);
          return;
        }
        const currTotal = room.players.size;
        const currReady = Array.from(room.players.values()).filter((p) => p.ready).length;
        if (currTotal === 0 || currReady < getRequiredReadyCount(currTotal)) {
          clearRoomCountdown(room);
          broadcastRoomState(room);
          return;
        }
        room.countdownRemaining -= 1;
        if (room.countdownRemaining <= 0) {
          startMatch(room);
        } else {
          broadcastRoomState(room);
        }
      }, 1000);
    }
  } else if (room.countdownTimer) {
    clearRoomCountdown(room);
    broadcastRoomState(room);
  }
}

function leaveCurrentRoom(socket) {
  const code = socket.data.roomCode;
  if (!code) return;
  socket.leave(code);
  socket.data.roomCode = null;

  const room = rooms.get(code);
  if (!room) return;

  room.players.delete(socket.id);
  if (room.players.size === 0) {
    clearRoomCountdown(room);
    rooms.delete(code);
    return;
  }

  if (room.hostId === socket.id) {
    room.hostId = room.players.keys().next().value;
  }

  io.to(code).emit("player:left", { id: socket.id });

  if (room.state === "lobby") {
    evaluateRoomStart(room);
  }
  broadcastRoomState(room);
}

io.on("connection", (socket) => {
  socket.on("room:create", (payload, ack) => {
    leaveCurrentRoom(socket);
    const code = generateRoomCode();
    const room = {
      code,
      hostId: socket.id,
      state: "lobby",
      startTime: null,
      countdownRemaining: 0,
      countdownTimer: null,
      players: new Map()
    };
    const player = createPlayerRecord(socket.id, payload?.name, payload?.character);
    room.players.set(socket.id, player);
    rooms.set(code, room);

    socket.join(code);
    socket.data.roomCode = code;

    const snapshot = serializeRoomState(room);
    if (typeof ack === "function") ack({ ok: true, code, playerId: socket.id, room: snapshot });
    broadcastRoomState(room);
  });

  socket.on("room:join", (payload, ack) => {
    const code = String(payload?.code || "").trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) {
      if (typeof ack === "function") ack({ ok: false, error: "Oda bulunamadı! Kodu kontrol et." });
      return;
    }
    if (room.players.size >= MAX_PLAYERS) {
      if (typeof ack === "function") ack({ ok: false, error: "Bu oda dolu! (En fazla 10 kişi)" });
      return;
    }
    if (room.state !== "lobby") {
      if (typeof ack === "function") ack({ ok: false, error: "Bu odada oyun zaten başladı!" });
      return;
    }

    leaveCurrentRoom(socket);
    const player = createPlayerRecord(socket.id, payload?.name, payload?.character);
    room.players.set(socket.id, player);
    socket.join(code);
    socket.data.roomCode = code;

    const snapshot = serializeRoomState(room);
    if (typeof ack === "function") ack({ ok: true, code, playerId: socket.id, room: snapshot });
    evaluateRoomStart(room);
    broadcastRoomState(room);
  });

  socket.on("room:leave", () => {
    leaveCurrentRoom(socket);
  });

  socket.on("player:customize", (payload) => {
    const code = socket.data.roomCode;
    const room = code && rooms.get(code);
    if (!room || room.state !== "lobby") return;
    const player = room.players.get(socket.id);
    if (!player) return;
    if (payload?.name !== undefined) player.name = sanitizeName(payload.name);
    if (payload?.character !== undefined) player.character = sanitizeCharacter(payload.character);
    broadcastRoomState(room);
  });

  socket.on("player:ready", (payload) => {
    const code = socket.data.roomCode;
    const room = code && rooms.get(code);
    if (!room || room.state !== "lobby") return;
    const player = room.players.get(socket.id);
    if (!player) return;
    player.ready = Boolean(payload?.ready);
    evaluateRoomStart(room);
    broadcastRoomState(room);
  });

  socket.on("player:update", (payload) => {
    const code = socket.data.roomCode;
    const room = code && rooms.get(code);
    if (!room || room.state !== "playing") return;
    const player = room.players.get(socket.id);
    if (!player || !payload) return;

    player.x = Number(payload.x) || 0;
    player.y = Number(payload.y) || 0;
    player.z = Number(payload.z) || 0;
    player.yaw = Number(payload.yaw) || 0;
    player.zone = typeof payload.zone === "string" ? payload.zone : "pyramid";
    player.inHell = Boolean(payload.inHell);
    player.floor = Math.max(1, Math.min(65, Number(payload.floor) || 1));
    player.summitReached = Boolean(payload.summitReached);
    player.lastActive = Date.now();
  });

  socket.on("player:finish", () => {
    const code = socket.data.roomCode;
    const room = code && rooms.get(code);
    if (!room || room.state !== "playing") return;
    const player = room.players.get(socket.id);
    if (!player || player.finished) return;

    player.finished = true;
    player.zone = "city";
    player.inHell = false;
    player.finishTime = Number(((Date.now() - room.startTime) / 1000).toFixed(2));

    const standings = Array.from(room.players.values())
      .filter((p) => p.finished)
      .sort((a, b) => a.finishTime - b.finishTime)
      .map((p, idx) => ({
        rank: idx + 1,
        id: p.id,
        name: p.name,
        finishTime: p.finishTime
      }));

    io.to(room.code).emit("player:finished", {
      playerId: player.id,
      name: player.name,
      finishTime: player.finishTime,
      standings
    });
    broadcastRoomState(room);
  });

  socket.on("room:returnLobby", () => {
    const code = socket.data.roomCode;
    const room = code && rooms.get(code);
    if (!room) return;
    const allFinished = Array.from(room.players.values()).every((p) => p.finished);
    if (socket.id !== room.hostId && !allFinished) return;

    clearRoomCountdown(room);
    room.state = "lobby";
    room.startTime = null;
    for (const p of room.players.values()) {
      p.ready = false;
      p.finished = false;
      p.finishTime = null;
      p.zone = "pyramid";
      p.inHell = false;
      p.floor = 1;
      p.summitReached = false;
    }
    io.to(room.code).emit("room:backToLobby", serializeRoomState(room));
  });

  socket.on("disconnect", () => {
    leaveCurrentRoom(socket);
  });
});

// Broadcast player positions and progress snapshots at 20 Hz
setInterval(() => {
  for (const room of rooms.values()) {
    if (room.state !== "playing" || room.players.size === 0) continue;
    const snapshot = [];
    for (const p of room.players.values()) {
      snapshot.push({
        id: p.id,
        name: p.name,
        character: p.character,
        x: Number(p.x.toFixed(3)),
        y: Number(p.y.toFixed(3)),
        z: Number(p.z.toFixed(3)),
        yaw: Number(p.yaw.toFixed(3)),
        zone: p.zone,
        inHell: p.inHell,
        floor: p.floor,
        summitReached: p.summitReached,
        finished: p.finished,
        finishTime: p.finishTime
      });
    }
    io.to(room.code).emit("players:snapshot", snapshot);
  }
}, 50);

server.listen(PORT, () => {
  console.log(`Pyramid Climb Online server listening on port ${PORT}`);
});
