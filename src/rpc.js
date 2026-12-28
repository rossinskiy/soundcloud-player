const { Client } = require('@xhayper/discord-rpc');
const { DISCORD_CLIENT_ID } = require('./config');

// Discord creates one named pipe per running instance: discord-ipc-0 … discord-ipc-9.
// A single client only connects to one pipe (pipeId 0 by default), so only the first
// Discord account gets the activity. We mirror what the Game SDK does: try all 10 pipes
// and broadcast the activity to every connected instance.

const MAX_PIPES = 10;
const RECONNECT_MS = 20_000;

// Map of pipeId -> { client, ready }
const pipes = new Map();
let lastState = null;
let lastSentKey = null;

function makePipe(pipeId) {
  if (pipes.has(pipeId)) return;

  const client = new Client({ clientId: DISCORD_CLIENT_ID, pipeId });
  const entry = { client, ready: false };
  pipes.set(pipeId, entry);

  client.on('ready', () => {
    entry.ready = true;
    console.log(`[discord-rpc] pipe ${pipeId} connected as`, client.user?.username);
    if (lastState) applyToClient(entry, lastState);
  });

  client.on('disconnected', () => {
    entry.ready = false;
    pipes.delete(pipeId);
    // Retry after a delay so we reconnect when the user opens a new Discord window.
    setTimeout(() => makePipe(pipeId), RECONNECT_MS);
  });

  client.login().catch(() => {
    pipes.delete(pipeId);
    // Pipe not present (no Discord instance on that slot) — retry later.
    setTimeout(() => makePipe(pipeId), RECONNECT_MS);
  });
}

function connectRpc() {
  if (!DISCORD_CLIENT_ID || DISCORD_CLIENT_ID.startsWith('PASTE_')) {
    console.warn('[discord-rpc] No DISCORD_CLIENT_ID set in src/config.js — Rich Presence disabled.');
    return;
  }
  for (let i = 0; i < MAX_PIPES; i++) makePipe(i);
}

function applyToClient(entry, state) {
  if (!entry.ready) return;
  const { title, artist, artworkUrl, currentTime, duration, isPlaying } = state;

  if (!title || !isPlaying) {
    entry.client.user?.clearActivity().catch(() => {});
    return;
  }

  const now = Date.now();
  const startTimestamp = now - Math.floor(currentTime * 1000);
  const endTimestamp = duration ? startTimestamp + Math.floor(duration * 1000) : undefined;

  entry.client.user?.setActivity({
    type: 2, // LISTENING
    details: title,
    state: artist || 'SoundCloud',
    largeImageKey: artworkUrl || 'soundcloud-logo',
    largeImageText: title,
    smallImageKey: 'soundcloud-logo',
    smallImageText: 'SoundCloud',
    startTimestamp: endTimestamp ? startTimestamp : undefined,
    endTimestamp,
    instance: false,
  }).catch(() => {});
}

function updatePresence(state) {
  lastState = state;

  const { title, artist, duration, isPlaying } = state;
  const now = Date.now();
  const currentTime = state.currentTime || 0;
  const startTimestamp = now - Math.floor(currentTime * 1000);

  // Skip normal playback ticks; only update on track change, play/pause, or seek.
  const key = `${title}|${artist}|${duration}|${isPlaying}`;
  const startDelta = lastSentKey
    ? Math.abs(startTimestamp - (lastSentKey.split('|').pop() | 0))
    : Infinity;

  if (lastSentKey === key + '|' + startTimestamp && startDelta < 3000) return;
  lastSentKey = key + '|' + startTimestamp;

  for (const entry of pipes.values()) applyToClient(entry, state);

  if (title && isPlaying) {
    console.log(`[discord-rpc] activity set on ${[...pipes.values()].filter(e => e.ready).length} pipe(s):`, title);
  }
}

function clearPresence() {
  lastState = null;
  lastSentKey = null;
  for (const entry of pipes.values()) {
    if (entry.ready) entry.client.user?.clearActivity().catch(() => {});
  }
}

module.exports = { connectRpc, updatePresence, clearPresence };
