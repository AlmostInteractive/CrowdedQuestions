/*global window*/
/*global document*/
/*global io*/

/**
 * Display-only game client. The server decides what each player sees:
 *   'view'   - the HTML for the screen to show (only sent when the screen changes)
 *   'update' - a full snapshot of the dynamic data (players, readiness, guesses, timer...)
 *   'notify' - a transient message
 *   'fatal'  - this game cannot be joined / continued
 * Both 'view' and 'update' are idempotent, so after any reconnect the server just
 * sends them again and the page is correct.
 */
var Game = Game || {};
Game.Client = (function ($) {
    'use strict';

    $(document).ready(function () {
        init();
    });


    // ----- Global constants and vars --------------------

    let _socket;
    let _roomId;
    let _token;
    let _data;              // latest snapshot from the server
    let _ansIdx = 0;        // which answer "it" is currently looking at
    let _timerEnd = 0;
    let _timerInterval;
    let _fatal = false;
    let _lastHtml = null;   // html currently on screen

    // used only when the browser does not report which button submitted a form
    let _clickedButton;


    // ----- Private Functions --------------------

    function init() {
        const m = /\/game\/([a-z]{4})\/?$/i.exec(window.location.pathname);
        if (!m)
            return showFatal('Invalid game link');

        _roomId = m[1].toLowerCase();
        _token = loadToken();

        // credentials go in the socket.io auth payload (not the URL, which proxies log)
        _socket = io({
            auth: function (cb) {
                cb({room: _roomId, token: _token, resume: wasJoined()});
            },
            reconnection: true,
            reconnectionDelay: 500,
            reconnectionDelayMax: 4000
        });

        _socket.on('connect', function () {
            $('#connection').removeClass('show');
        });

        _socket.on('disconnect', function (reason) {
            if (_fatal)
                return;
            $('#connection').addClass('show');
            // the server never drops a live player on purpose, so always try to come back
            if (reason === 'io server disconnect')
                _socket.connect();
        });

        _socket.on('connect_error', function () {
            if (!_fatal)
                $('#connection').addClass('show');
        });

        _socket.on('view', onView);
        _socket.on('update', onUpdate);
        _socket.on('notify', onNotify);
        _socket.on('fatal', function (data) {
            showFatal(data && data.message, data && data.replaced);
        });

        // Phones suspend background tabs. When the player comes back, reconnect or resync right away.
        $(document).on('visibilitychange', function () {
            if (document.hidden || _fatal)
                return;
            if (_socket.connected)
                _socket.emit('resync');
            else
                _socket.connect();
        });
        $(window).on('online', function () {
            if (!_fatal && !_socket.connected)
                _socket.connect();
        });
    }

    function onView(msg) {
        if (msg.joined)
            markJoined();
        else
            markNotJoined();

        // After a reconnect the server resends the current view. If the screen has not
        // actually changed, leave it alone so text the player was typing survives.
        if (msg.html === _lastHtml && $('#game').children().length > 0) {
            if (_data)
                hydrate();
            return;
        }
        _lastHtml = msg.html;

        $('#game').html(msg.html);
        clearNotification();
        _clickedButton = undefined;

        $('#response').submit(sendFormResponse);
        $('#game :button').click(function () {
            _clickedButton = this;
        });
        $('#skip').click(function (e) {
            e.preventDefault();
            showNextAnswer();
        });

        if (_data)
            hydrate();
    }

    function onUpdate(data) {
        _data = data;
        hydrate();
    }

    function onNotify(n) {
        const div = $('#notification');
        div.removeClass('show');

        switch (n.type) {
            case 1:
                div.removeClass().addClass('n_info');
                break;
            case 2:
                div.removeClass().addClass('n_warning');
                break;
            case 3:
                div.removeClass().addClass('n_error');
                break;
            default:
                return;
        }

        div.addClass('show');
        div.text(n.message);
    }

    function clearNotification() {
        $('#notification').removeClass('show');
    }

    function showFatal(message, replaced) {
        _fatal = true;
        if (_socket)
            _socket.close();
        stopTimer();
        _lastHtml = null;
        $('#connection').removeClass('show');
        clearNotification();

        const box = $('<div class="textCenter"></div>');
        box.append($('<h2></h2>').text(message || 'Something went wrong'));
        if (replaced)
            box.append($('<p></p>').text('Close this tab, or reload the page to play here instead.'));
        box.append($('<a href="/game">Join another game</a>'), ' | ', $('<a href="/online">Start a new game</a>'));
        $('#game').empty().append(box);
    }

    /** Fill in the dynamic parts of whatever view is currently on screen. */
    function hydrate() {
        const d = _data;
        $('#gameIdValue').text(d.roomId);

        hydrateLobby(d);
        hydrateReadyList(d);
        hydrateGuessing(d);
        hydrateTimer(d);
    }

    function hydrateLobby(d) {
        const list = $('#playersInRoom');
        if (list.length === 0)
            return;

        list.empty();
        d.players.forEach(function (p) {
            list.append($('<li></li>').toggleClass('away', !p.connected).text(p.name + (p.connected ? '' : ' (reconnecting...)')));
        });

        const enough = d.players.length >= d.minPlayers;
        $('#start').toggleClass('hidden', !enough);
        $('#minimumRequired').toggleClass('hidden', enough);
    }

    function hydrateReadyList(d) {
        const table = $('#respondingPlayers');
        if (table.length === 0)
            return;

        table.empty();
        d.players.forEach(function (p) {
            if (p.id === d.itId)
                return;

            const row = $('<tr></tr>').toggleClass('away', !p.connected);
            row.append($('<td></td>').append($('<div class="ready-up"></div>').addClass(p.ready ? 'ready' : 'not-ready')));
            row.append($('<td></td>').text(p.name + (p.connected ? '' : ' (reconnecting...)')));
            table.append(row);
        });
    }

    function hydrateGuessing(d) {
        // "it": answers to match with players
        const buttons = $('#playerButtons');
        if (buttons.length > 0 && d.answers) {
            if (d.answers[_ansIdx] === null || d.answers[_ansIdx] === undefined)
                showNextAnswer();
            else
                showAnswer();

            buttons.empty();
            d.choices.forEach(function (c) {
                if (c.used)
                    return;

                const btn = $('<button class="choice"></button>').text(c.name).click(function (e) {
                    e.preventDefault();
                    if (d.answers[_ansIdx] === null || d.answers[_ansIdx] === undefined)
                        return;
                    _socket.emit('makeGuess', {player: c.id, answer: _ansIdx});
                    // hide it right away; the server's next update confirms or restores it
                    $(e.currentTarget).remove();
                });
                buttons.append(btn);
            });
        }

        // everyone else: a log of guesses "it" has made so far
        const guesses = $('#guesses');
        if (guesses.length > 0 && d.guesses) {
            guesses.empty();
            d.guesses.forEach(function (g) {
                guesses.append($('<div class="guess"></div>').text(g.name + ' said "' + g.answer + '"'));
            });
        }
    }

    function hydrateTimer(d) {
        const timer = $('#timer');
        if (timer.length === 0 || d.timerSeconds === null || d.timerSeconds === undefined) {
            stopTimer();
            return;
        }

        timer.removeClass('hidden');
        _timerEnd = Date.now() + d.timerSeconds * 1000;
        tickTimer();
        if (!_timerInterval)
            _timerInterval = setInterval(tickTimer, 250);
    }

    function tickTimer() {
        const left = Math.max(0, Math.ceil((_timerEnd - Date.now()) / 1000));
        $('#secondsLeft').text(left);
        if (left <= 0)
            stopTimer();
    }

    function stopTimer() {
        clearInterval(_timerInterval);
        _timerInterval = undefined;
    }

    function showAnswer() {
        $('#answer').text('"' + _data.answers[_ansIdx] + '"');
    }

    function showNextAnswer() {
        const answers = _data && _data.answers;
        if (!answers)
            return;

        for (let i = 0; i < answers.length; i++) {
            _ansIdx = (_ansIdx + 1) % answers.length;
            if (answers[_ansIdx] !== null && answers[_ansIdx] !== undefined)
                return showAnswer();
        }
        $('#answer').text('');
    }

    function sendFormResponse(e) {
        e.preventDefault();
        const submitter = (e.originalEvent && e.originalEvent.submitter) || _clickedButton;
        const data = getFormData($(e.target), submitter);

        _socket.emit('response', data);
        return false;
    }

    function getFormData(form, button) {
        const fields = form.serializeArray();

        // if a button was used to submit the form, include the name:value of the button
        if (button && button.name && button.value)
            fields.push({name: button.name, value: button.value});

        const out = {};
        fields.forEach(function (f) {
            out[f.name] = f.value;
        });
        return out;
    }

    function storageKey(what) {
        return 'cq_' + what + '_' + _roomId;
    }

    // One identity per browser tab per room, kept across reloads and reconnects
    function loadToken() {
        try {
            let t = window.sessionStorage.getItem(storageKey('token'));
            if (!t) {
                t = randomToken();
                window.sessionStorage.setItem(storageKey('token'), t);
            }
            return t;
        } catch (e) {
            return randomToken();
        }
    }

    function randomToken() {
        const bytes = new Uint8Array(24);
        (window.crypto || window.msCrypto).getRandomValues(bytes);
        let s = '';
        bytes.forEach(function (b) {
            s += ('0' + b.toString(16)).slice(-2);
        });
        return s;
    }

    function wasJoined() {
        try {
            return window.sessionStorage.getItem(storageKey('joined')) === '1';
        } catch (e) {
            return false;
        }
    }

    function markJoined() {
        try {
            window.sessionStorage.setItem(storageKey('joined'), '1');
        } catch (e) { /* storage unavailable */ }
    }

    function markNotJoined() {
        try {
            window.sessionStorage.removeItem(storageKey('joined'));
        } catch (e) { /* storage unavailable */ }
    }

    return {};

})(jQuery);
