'use strict';

const Player = require('./player');
const Views = require('./views');
const QuestionBox = require('./questionBox');

const Phase = Object.freeze({
    LOBBY: 'lobby',
    PICKING: 'picking',
    ANSWERING: 'answering',
    GUESSING: 'guessing',
    RESULTS: 'results'
});

const Notification = Object.freeze({REMOVE: 0, INFO: 1, WARN: 2, ERROR: 3});

/**
 * One independent game. All game state lives here on the server. Clients are
 * display-only: after any change, every connected player is sent the view they
 * should currently see plus a snapshot of dynamic data. Because both are derived
 * from the room state, a player who reconnects is brought fully up to date by
 * simply sending them again.
 */
class Room {
    constructor(id, cfg) {
        this.id = id;
        this.cfg = cfg;
        this.closed = false;
        this.createdAt = Date.now();
        this.lastActive = Date.now();

        this.players = new Map();   // id -> Player (everyone who has a connection or grace period)
        this.byToken = new Map();   // token -> Player
        this.order = [];            // ids of seated players, in turn order
        this.nextId = 1;

        this.phase = Phase.LOBBY;
        this.round = 0;             // bumped on every phase restart; invalidates stale async work
        this.itIdx = -1;
        this.itId = null;
        this.skipItAdvance = false;
        this.question = null;
        this.options = null;
        this.structs = [];
        this.guessedCount = 0;
        this.guessLog = [];
        this.results = null;
        this.resultsEndsAt = 0;
        this.resultsTimer = null;
    }


    // ----- Connection handling --------------------

    /** Attach a socket to the player identified by token, creating the player if new. */
    connect(socket, token, resume) {
        if (this.closed)
            return fatal(socket, 'This game has already been closed');

        let p = this.byToken.get(token);
        let removedNotice = false;

        if (!p) {
            if (this.players.size >= this.cfg.maxPlayers)
                return fatal(socket, 'This game is full');

            p = new Player(this.nextId++, token);
            this.players.set(p.id, p);
            this.byToken.set(token, p);
            removedNotice = !!resume;
        }

        // A newer connection replaces an older one (second tab, or a half-open dead socket)
        if (p.socket && p.socket !== socket) {
            const old = p.socket;
            p.socket = null;
            old.emit('fatal', {message: 'This game was opened in another tab or window', replaced: true});
            old.disconnect(true);
        }

        clearTimeout(p.graceTimer);
        p.graceTimer = null;
        p.socket = socket;
        p.connected = true;
        p.lastViewKey = null;   // force a full resend to this player
        p.lastUpdateKey = null;

        const allow = rateLimiter(this.cfg.maxEventsPerSecond);
        socket.on('response', data => allow() && this.run(p, socket, () => this.onResponse(p, data)));
        socket.on('makeGuess', data => allow() && this.run(p, socket, () => this.onGuess(p, data)));
        socket.on('resync', () => {
            // only this player needs it; nobody else's screen changes
            if (allow() && p.socket === socket)
                this.safely(() => { p.lastViewKey = null; p.lastUpdateKey = null; this.sendTo(p, this.buildBase(), new Map()); });
        });
        socket.on('disconnect', () => this.onDisconnect(p, socket));

        if (removedNotice)
            this.notify(p, Notification.WARN, 'You were disconnected for too long and removed from the game. Please enter your name again to rejoin.');

        this.touch();
        this.advance();
        this.broadcast();
    }

    onDisconnect(p, socket) {
        if (p.socket !== socket)
            return; // already replaced by a newer connection

        p.socket = null;
        p.connected = false;
        this.touch();

        if (this.closed)
            return;

        if (!p.name) {
            // never joined the game, nothing to hold on to
            this.safely(() => this.removePlayer(p));
            return;
        }

        console.log(`[${this.id}] ${p.name} disconnected, holding place for ${this.cfg.graceMs / 1000}s`);
        clearTimeout(p.graceTimer);
        p.graceTimer = setTimeout(() => {
            this.safely(() => {
                console.log(`[${this.id}] ${p.name} did not return, removing`);
                this.removePlayer(p);
            });
        }, this.cfg.graceMs);

        this.safely(() => {
            this.advance();
            this.broadcast();
        });
    }

    removePlayer(p) {
        if (!this.players.has(p.id))
            return;

        clearTimeout(p.graceTimer);
        p.graceTimer = null;
        this.players.delete(p.id);
        this.byToken.delete(p.token);

        const idx = this.order.indexOf(p.id);
        if (idx >= 0) {
            this.order.splice(idx, 1);
            if (idx < this.itIdx) {
                this.itIdx--;
            } else if (idx === this.itIdx) {
                // the last "it" left: the next player has shifted into this index, so don't advance past them
                if (p.id === this.itId)
                    this.itId = null;
                this.skipItAdvance = true;
            }
        }
        p.seated = false;

        if (p.socket) {
            const s = p.socket;
            p.socket = null;
            p.connected = false;
            s.disconnect(true);
        }

        this.touch();
        this.advance();
        this.broadcast();
    }

    close() {
        if (this.closed)
            return;
        this.closed = true;
        clearTimeout(this.resultsTimer);
        this.players.forEach(p => {
            clearTimeout(p.graceTimer);
            if (p.socket) {
                p.socket.emit('fatal', {message: 'This game has been closed'});
                p.socket.disconnect(true);
            }
        });
        this.players.clear();
        this.byToken.clear();
    }

    connectedCount() {
        let n = 0;
        this.players.forEach(p => { if (p.connected) n++; });
        return n;
    }

    isIdle(now) {
        return this.connectedCount() === 0 && now - this.lastActive > this.cfg.roomIdleMs;
    }

    touch() {
        this.lastActive = Date.now();
    }


    // ----- Incoming player actions --------------------

    onResponse(p, data) {
        if (!data || typeof data !== 'object')
            return;

        switch (data['response-type']) {
            case 'submitName':
                return this.submitName(p, data.name);
            case 'startGame':
                if (this.phase === Phase.LOBBY && p.seated && this.order.length >= this.cfg.minPlayers)
                    return this.startRound();
                break;
            case 'pickQuestion': {
                const idx = parseInt(data.choice, 10);
                if (this.phase === Phase.PICKING && p.id === this.itId && this.options && idx >= 0 && idx < this.options.length) {
                    this.question = this.options[idx];
                    this.options = null;
                    this.phase = Phase.ANSWERING;
                    return;
                }
                break;
            }
            case 'answerQuestion': {
                if (this.phase === Phase.ANSWERING && p.seated && p.id !== this.itId && !p.hasAnswered()) {
                    const answer = cleanText(data.answer, this.cfg.answerMax);
                    if (!answer)
                        return this.notify(p, Notification.ERROR, 'Invalid response');
                    p.answer = answer;
                    return this.notify(p, Notification.INFO, 'Answer submitted!');
                }
                break;
            }
        }

        // The client acted on a view that is no longer current; bring it up to date
        p.lastViewKey = null;
    }

    submitName(p, rawName) {
        if (p.name)
            return;

        const name = cleanText(rawName, this.cfg.nameMax + 1);
        if (!name || name.length > this.cfg.nameMax)
            return this.notify(p, Notification.ERROR, 'Invalid name');

        // names must be unique within a room
        const taken = new Set();
        this.players.forEach(o => { if (o !== p && o.name) taken.add(o.name.toLowerCase()); });

        let unique = name.toUpperCase();
        for (let i = 2; taken.has(unique.toLowerCase()); i++)
            unique = name.toUpperCase() + ' (' + i + ')';

        p.name = unique;
        if (this.phase === Phase.LOBBY)
            this.seat(p);
    }

    onGuess(p, data) {
        if (this.phase !== Phase.GUESSING || p.id !== this.itId || !data || typeof data !== 'object')
            return void (p.lastViewKey = null);

        const ai = parseInt(data.answer, 10);
        const pid = parseInt(data.player, 10);
        const struct = this.structs[ai];

        const validPlayer = this.structs.some(s => s.playerId === pid);
        const playerUsed = this.structs.some(s => s.guess === pid);
        if (!struct || struct.guess !== null || !validPlayer || playerUsed)
            return void (p.lastViewKey = null);

        struct.guess = pid;
        this.guessedCount++;
        const guessed = this.structs.find(s => s.playerId === pid);
        this.guessLog.push({name: guessed.playerName, answer: struct.answer});
    }


    // ----- Game flow --------------------

    seat(p) {
        if (p.seated)
            return;
        p.seated = true;
        this.order.push(p.id);
    }

    seatWaiting() {
        this.players.forEach(p => { if (p.name && !p.seated) this.seat(p); });
    }

    resetRound() {
        this.round++;
        this.question = null;
        this.options = null;
        this.structs = [];
        this.guessedCount = 0;
        this.guessLog = [];
        this.results = null;
        clearTimeout(this.resultsTimer);
        this.resultsTimer = null;
        this.players.forEach(p => { p.answer = null; });
    }

    toLobby(retrySameIt) {
        this.resetRound();
        this.phase = Phase.LOBBY;
        this.itId = null;
        if (retrySameIt)
            this.skipItAdvance = true;
        this.seatWaiting();
    }

    startRound() {
        this.seatWaiting();
        if (this.order.length < this.cfg.minPlayers)
            return this.toLobby(false);

        this.resetRound();

        if (this.skipItAdvance)
            this.skipItAdvance = false;
        else
            this.itIdx++;
        this.itIdx = ((this.itIdx % this.order.length) + this.order.length) % this.order.length;
        this.itId = this.order[this.itIdx];
        this.phase = Phase.PICKING;

        const round = this.round;
        QuestionBox.getRandomQuestions(3).then(qs => {
            if (this.closed || this.round !== round || this.phase !== Phase.PICKING)
                return;
            this.options = qs;
            this.touch();
            this.broadcast();
        }).catch(err => console.error(`[${this.id}] failed to load questions:`, err));
    }

    beginGuessing() {
        this.structs = this.order
            .filter(id => id !== this.itId)
            .map(id => {
                const p = this.players.get(id);
                return {answer: p.answer, playerId: id, playerName: p.name, guess: null};
            });

        for (let i = this.structs.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [this.structs[i], this.structs[j]] = [this.structs[j], this.structs[i]];
        }

        this.guessedCount = 0;
        this.guessLog = [];
        this.phase = Phase.GUESSING;
    }

    beginResults() {
        this.results = this.structs.map(s => ({
            answer: s.answer,
            player: s.playerName,
            guess: s.guess === s.playerId
        }));
        this.phase = Phase.RESULTS;
        this.itId = null;
        this.resultsEndsAt = Date.now() + this.cfg.resultsMs;

        clearTimeout(this.resultsTimer);
        const round = this.round;
        this.resultsTimer = setTimeout(() => {
            this.safely(() => {
                if (this.closed || this.round !== round || this.phase !== Phase.RESULTS)
                    return;
                this.startRound();
                this.advance();
                this.broadcast();
            });
        }, this.cfg.resultsMs + 1000);
    }

    /**
     * Re-evaluates the game after anything changed (answer, guess, player left...)
     * and moves it forward or backward if the current phase can no longer continue.
     */
    advance() {
        if (this.closed)
            return;

        for (let guard = 0; guard < 5; guard++) {
            const before = this.phase + ':' + this.round;
            const active = this.phase === Phase.PICKING || this.phase === Phase.ANSWERING || this.phase === Phase.GUESSING;

            if (active) {
                if (this.order.length < this.cfg.minPlayers) {
                    this.toLobby(true);
                } else if (this.itId === null) {
                    // "it" is gone: abandon this round and start the next one
                    this.startRound();
                } else if (this.phase === Phase.ANSWERING && this.everyoneAnswered()) {
                    this.beginGuessing();
                } else if (this.phase === Phase.GUESSING && this.guessedCount >= this.structs.length) {
                    this.beginResults();
                }
            }

            if (before === this.phase + ':' + this.round)
                return;
        }
    }

    everyoneAnswered() {
        return this.order.every(id => id === this.itId || this.players.get(id).hasAnswered());
    }


    // ----- Output --------------------

    viewFor(p) {
        if (!p.name)
            return {template: 'requestName', args: {responseType: 'submitName'}};

        if (!p.seated)
            return this.phase === Phase.RESULTS ? this.resultsView() : {template: 'waitToJoin', args: {}};

        const it = this.players.get(this.itId);
        const itName = it ? it.name : '';

        switch (this.phase) {
            case Phase.LOBBY:
                return {template: 'initialWait', args: {responseType: 'startGame', roomId: this.id}};

            case Phase.PICKING:
                if (p.id !== this.itId)
                    return {template: 'waitForPlayer', args: {it: itName}};
                if (!this.options)
                    return {template: 'loading', args: {}};
                return {template: 'pickQuestion', args: {responseType: 'pickQuestion', questions: this.options}};

            case Phase.ANSWERING:
                if (p.id === this.itId || p.hasAnswered())
                    return {template: 'waitForResponses', args: {}};
                return {template: 'answerQuestion', args: {responseType: 'answerQuestion', question: this.question}};

            case Phase.GUESSING:
                if (p.id === this.itId)
                    return {template: 'guessAnswers', args: {question: this.question}};
                return {template: 'watchGuessing', args: {guesser: itName, question: this.question}};

            case Phase.RESULTS:
                return this.resultsView();
        }
    }

    resultsView() {
        return {template: 'results', args: {question: this.question, answers: this.results || []}};
    }

    /** Snapshot of everything the client needs to fill in the dynamic parts of a view. */
    /** The part of the snapshot that is the same for every player. Built once per broadcast. */
    buildBase() {
        const guessed = new Set(this.structs.filter(s => s.guess !== null).map(s => s.guess));
        return {
            roomId: this.id,
            phase: this.phase,
            itId: this.itId,
            minPlayers: this.cfg.minPlayers,
            players: this.order.map(id => {
                const o = this.players.get(id);
                return {id: o.id, name: o.name, connected: o.connected, ready: o.hasAnswered()};
            }),
            timerSeconds: this.phase === Phase.RESULTS ? Math.max(0, Math.ceil((this.resultsEndsAt - Date.now()) / 1000)) : null,
            // only used for "it" while guessing
            answers: this.phase === Phase.GUESSING ? this.structs.map(s => s.guess === null ? s.answer : null) : undefined,
            choices: this.phase === Phase.GUESSING ? this.structs.map(s => ({
                id: s.playerId,
                name: s.playerName,
                used: guessed.has(s.playerId)
            })).sort((a, b) => a.id - b.id) : undefined,
            guesses: this.phase === Phase.GUESSING ? this.guessLog : undefined
        };
    }

    snapshot(p, base) {
        const data = Object.assign({you: p.id}, base);

        // "it" sees the answers to match; everyone else sees the log of guesses so far
        if (this.phase === Phase.GUESSING) {
            if (p.id === this.itId)
                delete data.guesses;
            else {
                delete data.answers;
                delete data.choices;
            }
        }

        return data;
    }

    /** `base` and `htmlCache` are shared across one broadcast so work is not repeated per player. */
    sendTo(p, base, htmlCache) {
        const s = p.socket;
        if (!p.connected || !s)
            return;

        const view = this.viewFor(p);
        const key = view.template + '|' + JSON.stringify(view.args);
        if (key !== p.lastViewKey) {
            p.lastViewKey = key;
            let html = htmlCache.get(key);
            if (html === undefined) {
                html = Views.render(view.template, view.args);
                htmlCache.set(key, html);
            }
            s.emit('view', {html: html, joined: !!p.name});
        }

        // skip the update when nothing this player can see has changed
        const update = this.snapshot(p, base);
        const updateKey = JSON.stringify(update);
        if (updateKey !== p.lastUpdateKey) {
            p.lastUpdateKey = updateKey;
            s.emit('update', update);
        }

        p.queuedNotices.forEach(n => s.emit('notify', n));
        p.queuedNotices.length = 0;
    }

    broadcast() {
        if (this.closed)
            return;

        const base = this.buildBase();
        const htmlCache = new Map();
        this.players.forEach(p => {
            try {
                this.sendTo(p, base, htmlCache);
            } catch (e) {
                console.error(`[${this.id}] failed to send to player ${p.id}:`, e);
            }
        });
    }

    notify(p, type, message) {
        p.queuedNotices.push({type: type, message: message});
    }


    // ----- Error isolation --------------------

    /** Runs a handler for a player's socket event, then re-evaluates and broadcasts. */
    run(p, socket, fn) {
        if (p.socket !== socket || this.closed)
            return;
        this.touch();
        this.safely(() => {
            try {
                fn();
                this.advance();
            } finally {
                // even after a failure, make sure every client shows the real state
                this.broadcast();
            }
        });
    }

    /** One misbehaving event must never take down the process or any other room. */
    safely(fn) {
        try {
            fn();
        } catch (e) {
            console.error(`[${this.id}] error:`, e);
        }
    }
}

function cleanText(value, max) {
    if (typeof value !== 'string')
        return '';
    const s = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max) : s;
}

/** Allows up to `perSecond` events per rolling second; extra events are dropped. */
function rateLimiter(perSecond) {
    let windowStart = Date.now();
    let count = 0;
    return () => {
        const now = Date.now();
        if (now - windowStart >= 1000) {
            windowStart = now;
            count = 0;
        }
        return ++count <= perSecond;
    };
}

function fatal(socket, message) {
    socket.emit('fatal', {message: message});
    socket.disconnect(true);
}

Room.Phase = Phase;
module.exports = Room;
