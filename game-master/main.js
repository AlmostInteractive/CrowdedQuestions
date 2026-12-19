'use strict';

const Room = require('./room');
const Views = require('./views');
const QuestionBox = require('./questionBox');

// ----- Global constants and vars --------------------

const ID_LENGTH = 4;
const VALID_ID_CHARS = 'bcdfghjkprstvwxyz';
const ID_REGEX = /^[a-z]{4}$/;
const TOKEN_REGEX = /^[A-Za-z0-9_-]{16,64}$/;
const MAX_ROOMS = 1000;
const REAP_INTERVAL_MS = 30 * 1000;

const DEFAULT_CONFIG = Object.freeze({
    minPlayers: 3,
    maxPlayers: 20,
    nameMax: 16,
    answerMax: 200,
    maxEventsPerSecond: 20,
    graceMs: envNum('CQ_GRACE_SECONDS', 90) * 1000,         // how long a disconnected player's place is held
    resultsMs: envNum('CQ_RESULTS_SECONDS', 15) * 1000,     // how long results show before the next round
    roomIdleMs: envNum('CQ_ROOM_IDLE_MINUTES', 10) * 60 * 1000 // how long a room with nobody connected survives
});

const _rooms = new Map();
let _started = false;
let _config = DEFAULT_CONFIG;
let _reaper;


// ----- Public Functions --------------------

function startup(io, renderRoot, options) {
    if (_started)
        throw Error('Game Master already started');

    _started = true;
    _config = Object.freeze(Object.assign({}, DEFAULT_CONFIG, options));
    Views.setRenderRoot(renderRoot);

    io.on('connection', onConnection);

    _reaper = setInterval(reapIdleRooms, REAP_INTERVAL_MS);
    _reaper.unref();
}

function shutdown() {
    clearInterval(_reaper);
    _rooms.forEach(r => r.close());
    _rooms.clear();
    _started = false;
    QuestionBox.stop();
}

function isValidId(id) {
    return typeof id === 'string' && ID_REGEX.test(id);
}

function gameExists(id) {
    if (!_started)
        throw Error('Game Master not started');

    return typeof id === 'string' && _rooms.has(id.toLowerCase());
}

function createRoom() {
    if (!_started)
        throw Error('Game Master not started');

    if (_rooms.size >= MAX_ROOMS)
        throw Error('Too many active games');

    const id = createRoomId();
    _rooms.set(id, new Room(id, _config));
    console.log('createRoom', id);

    return id;
}

function getQuestion() {
    if (!_started)
        throw Error('Game Master not started');

    return QuestionBox.getRandomQuestions();
}


// ----- Private Functions --------------------

function createRoomId() {
    let id;
    do {
        id = '';
        for (let i = 0; i < ID_LENGTH; i++)
            id += VALID_ID_CHARS[Math.floor(Math.random() * VALID_ID_CHARS.length)];
    } while (_rooms.has(id));

    return id;
}

/**
 * The browser says which room it wants and proves who it is with a token it keeps
 * for the life of the tab, so the same player can come back on a new connection.
 */
function onConnection(socket) {
    try {
        const q = socket.handshake.auth || {};
        const roomId = typeof q.room === 'string' ? q.room.toLowerCase() : '';
        const token = q.token;

        if (!isValidId(roomId) || typeof token !== 'string' || !TOKEN_REGEX.test(token)) {
            socket.emit('fatal', {message: 'Invalid game link'});
            socket.disconnect(true);
            return;
        }

        const room = _rooms.get(roomId);
        if (!room) {
            socket.emit('fatal', {message: 'Room not found or has already been closed'});
            socket.disconnect(true);
            return;
        }

        room.connect(socket, token, q.resume === true);
    } catch (e) {
        console.error('connection error:', e);
        socket.disconnect(true);
    }
}

function reapIdleRooms() {
    const now = Date.now();
    _rooms.forEach((room, id) => {
        if (room.isIdle(now)) {
            console.log('closing idle room', id);
            room.close();
            _rooms.delete(id);
        }
    });
}

function envNum(name, def) {
    const n = parseFloat(process.env[name]);
    return isFinite(n) && n > 0 ? n : def;
}


// ----- Interface --------------------

module.exports = {
    startup: startup,
    shutdown: shutdown,
    isValidId: isValidId,
    gameExists: gameExists,
    createRoom: createRoom,
    getQuestion: getQuestion
};
