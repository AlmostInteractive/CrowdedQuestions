'use strict';

/**
 * A participant in a room. A Player outlives any single socket connection: it is
 * identified by a secret token the browser keeps, so a dropped connection can be
 * resumed without losing the player's name, seat or answer.
 */
class Player {
    constructor(id, token) {
        this.id = id;
        this.token = token;
        this.name = null;       // null until the player has submitted a name
        this.seated = false;    // true when part of the current game, false while waiting for the next round
        this.answer = null;     // answer to the current question
        this.socket = null;
        this.connected = false;
        this.graceTimer = null;
        this.lastViewKey = null;   // key of the last view sent, to avoid re-rendering (and clobbering inputs)
        this.lastUpdateKey = null; // last snapshot sent, to skip identical updates
        this.queuedNotices = [];
    }

    hasAnswered() {
        return this.answer !== null;
    }
}

module.exports = Player;
