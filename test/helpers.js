'use strict';

const http = require('http');
const path = require('path');
const crypto = require('crypto');
const {io: connect} = require('socket.io-client');

let _server, _io, _port;

async function startServer(options) {
    const app = require('../app');
    const gm = require('../game-master');
    _server = http.createServer(app);
    _io = new (require('socket.io').Server)(_server, {pingInterval: 2000, pingTimeout: 2000});
    gm.startup(_io, path.join(__dirname, '../views/game/'), options);
    await new Promise(r => _server.listen(0, r));
    _port = _server.address().port;
    return {gm, port: _port};
}

async function stopServer() {
    require('../game-master').shutdown();
    await _io.close();
}

/** A scripted player: a real socket.io connection that records what the server shows it. */
class Bot {
    constructor(roomId, name, token) {
        this.roomId = roomId;
        this.name = name;
        this.token = token || crypto.randomBytes(16).toString('hex');
        this.html = '';
        this.data = null;
        this.fatal = null;
        this.notices = [];
        this.views = 0;
        this.updates = 0;
        this.waiters = [];
        this.sock = null;
    }

    connect(resume) {
        this.sock = connect('http://localhost:' + _port, {
            forceNew: true,
            reconnection: false,
            auth: {room: this.roomId, token: this.token, resume: !!resume}
        });
        this.sock.on('view', m => { this.html = m.html; this.views++; this.check(); });
        this.sock.on('update', d => { this.data = d; this.updates++; this.check(); });
        this.sock.on('notify', n => { this.notices.push(n); this.check(); });
        this.sock.on('fatal', f => { this.fatal = f; this.check(); });
        this.sock.on('disconnect', () => this.check());
        return new Promise(r => this.sock.on('connect', r));
    }

    drop() { this.sock.disconnect(); }

    check() {
        this.waiters = this.waiters.filter(w => {
            if (w.pred(this)) { clearTimeout(w.timer); w.resolve(); return false; }
            return true;
        });
    }

    waitFor(pred, what, ms) {
        return new Promise((resolve, reject) => {
            if (pred(this)) return resolve();
            const w = {pred, resolve};
            w.timer = setTimeout(() => {
                this.waiters = this.waiters.filter(x => x !== w);
                reject(new Error(`${this.name}: timed out waiting for ${what}. phase=${this.data && this.data.phase} html=${this.html.slice(0, 80)}`));
            }, ms || 4000);
            this.waiters.push(w);
        });
    }

    sees(text) { return this.waitFor(b => b.html.includes(text), `view containing "${text}"`); }
    phase(p) { return this.waitFor(b => b.data && b.data.phase === p, `phase ${p}`); }
    respond(obj) { this.sock.emit('response', obj); }
    async join() { await this.connect(); await this.sees('Your name, please'); this.respond({'response-type': 'submitName', name: this.name}); }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

module.exports = {startServer, stopServer, Bot, sleep};
