'use strict';

const mysql = require('mysql');
const FALLBACK = require('./fallbackQuestions');

const RETRY_MS = 60 * 1000;
const SHUFFLE_MS = 10 * 60 * 1000;
const QUERY_TIMEOUT_MS = 5000;

function QuestionBox() {

    // ----- Global constants and vars --------------------

    const _configured = !!(process.env.mysql_user && process.env.mysql_database);
    const _pool = _configured ? mysql.createPool({
        host: process.env.mysql_host || 'localhost',
        user: process.env.mysql_user,
        password: process.env.mysql_password,
        database: process.env.mysql_database,
        connectionLimit: 10,
        connectTimeout: QUERY_TIMEOUT_MS,
        debug: false
    }) : null;

    let _questionIds = [];
    let _currCard = 0;
    let _fallbackDeck = shuffled(FALLBACK.slice());
    let _fallbackIdx = 0;
    const _timers = [];

    if (_pool)
        loadIds();
    else
        console.warn('QuestionBox: MySQL not configured, using built-in fallback questions');


    // ----- Public Functions --------------------

    /**
     * Resolves with a single question string when amt is 1 (default),
     * otherwise with an array of `amt` questions. Never rejects: if the database is
     * unavailable, built-in questions are used instead.
     */
    function getRandomQuestions(amt) {
        amt = amt || 1;

        const picks = [];
        for (let i = 0; i < amt; i++)
            picks.push(getOne());

        return Promise.all(picks).then(qs => dedupe(qs, amt)).then(qs => amt === 1 ? qs[0] : qs);
    }

    function stop() {
        _timers.forEach(t => clearTimeout(t));
        _timers.length = 0;
        if (_pool)
            _pool.end(() => {});
    }


    // ----- Private Functions --------------------

    function getOne() {
        if (!_pool || _questionIds.length === 0)
            return Promise.resolve(nextFallback());

        const id = _questionIds[_currCard++ % _questionIds.length];

        return new Promise(resolve => {
            _pool.query({sql: 'call Questions_Get(?)', values: [id], timeout: QUERY_TIMEOUT_MS}, (err, results) => {
                const text = !err && results && results[0] && results[0][0] && results[0][0].text;
                if (err)
                    console.error('QuestionBox: query failed:', err.code || err.message);
                resolve(text || nextFallback());
            });
        });
    }

    function dedupe(qs, amt) {
        const seen = new Set();
        const out = [];
        qs.forEach(q => {
            if (!seen.has(q)) {
                seen.add(q);
                out.push(q);
            }
        });
        while (out.length < amt) {
            const q = nextFallback();
            if (!seen.has(q)) {
                seen.add(q);
                out.push(q);
            }
        }
        return out;
    }

    function nextFallback() {
        if (_fallbackIdx >= _fallbackDeck.length) {
            _fallbackDeck = shuffled(_fallbackDeck);
            _fallbackIdx = 0;
        }
        return _fallbackDeck[_fallbackIdx++];
    }

    function loadIds() {
        _pool.query('call Questions_GetAllIds()', (err, results) => {
            if (err || !results || !results[0] || results[0].length === 0) {
                console.error('QuestionBox: could not load question ids, retrying in 60s:', err ? (err.code || err.message) : 'empty');
                schedule(loadIds, RETRY_MS);
                return;
            }

            _questionIds = results[0].map(r => r['id']);
            shuffled(_questionIds);
            _currCard = 0;

            // reshuffle the box periodically
            schedule(() => {
                shuffled(_questionIds);
                _currCard = 0;
                loadIds();
            }, SHUFFLE_MS);
        });
    }

    function schedule(fn, ms) {
        _timers.length = 0;     // only the latest pending timer matters
        const t = setTimeout(fn, ms);
        t.unref();
        _timers.push(t);
    }

    function shuffled(arr) {
        for (let i = arr.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [arr[i], arr[j]] = [arr[j], arr[i]];
        }
        return arr;
    }


    // ----- Interface --------------------

    return Object.freeze({
        getRandomQuestions: getRandomQuestions,
        stop: stop
    });
}


module.exports = QuestionBox();
