'use strict';

const {test, before, after} = require('node:test');
const assert = require('node:assert');
const {startServer, stopServer, Bot, sleep} = require('./helpers');

let gm;
before(async () => {
    ({gm} = await startServer({graceMs: 800, resultsMs: 1000, roomIdleMs: 60000}));
});
after(() => stopServer());

async function lobby(names) {
    const roomId = gm.createRoom();
    const bots = names.map(n => new Bot(roomId, n));
    for (const b of bots) await b.join();
    for (const b of bots) await b.waitFor(x => x.data && x.data.players.length === names.length, 'player list');
    return {roomId, bots};
}

/** Plays one full round with the current It; returns the It bot. */
async function playRound(bots, guessRight = true) {
    await Promise.any(bots.map(b => b.waitFor(x => x.data.phase === 'picking' && x.data.itId === x.data.you, 'to be It')));
    const it = bots.find(b => b.data && b.data.phase === 'picking' && b.data.itId === b.data.you);
    const others = bots.filter(b => b !== it && b.data.players.some(p => p.id === b.data.you));
    await it.sees('Pick a Question');
    it.respond({'response-type': 'pickQuestion', choice: '1'});
    for (const o of others) {
        await o.sees('questionFrame');
        o.respond({'response-type': 'answerQuestion', answer: 'answer from ' + o.name});
    }
    await it.phase('guessing');
    const d = it.data;
    for (let i = 0; i < d.answers.length; i++) {
        const owner = others.find(o => d.answers[i] === 'answer from ' + o.name);
        it.sock.emit('makeGuess', {answer: i, player: guessRight ? owner.data.you : others.find(o => o !== owner).data.you});
        if (!guessRight) break;
    }
    return it;
}

test('full game: lobby, round, results, next round rotates It', async () => {
    const {bots} = await lobby(['A', 'B', 'C']);
    bots[0].respond({'response-type': 'startGame'});
    const it1 = await playRound(bots);
    for (const b of bots) await b.phase('results');
    assert.ok(bots[0].html.includes('The Results'));
    // next round starts automatically with a different It
    for (const b of bots) await b.waitFor(x => x.data.phase === 'picking', 'next round');
    const it2 = bots.find(b => b.data.itId === b.data.you);
    assert.notStrictEqual(it1, it2);
    bots.forEach(b => b.drop());
});

test('start is refused with fewer than 3 players', async () => {
    const {bots} = await lobby(['A', 'B']);
    bots[0].respond({'response-type': 'startGame'});
    await sleep(200);
    assert.strictEqual(bots[0].data.phase, 'lobby');
    bots.forEach(b => b.drop());
});

test('a player who reconnects mid-round keeps their place and the view is restored', async () => {
    const {roomId, bots} = await lobby(['A', 'B', 'C']);
    bots[0].respond({'response-type': 'startGame'});
    const it = bots.find(b => b.data.phase === 'picking' && b.data.itId === b.data.you) || (await Promise.race(bots.map(b => b.waitFor(x => x.data.itId === x.data.you, 'it').then(() => b))));
    const other = bots.find(b => b !== it);

    await it.sees('Pick a Question');
    it.respond({'response-type': 'pickQuestion', choice: '0'});
    await other.sees('questionFrame');

    // drop, then come back on a brand new socket with the same token
    const myId = other.data.you;
    other.drop();
    await sleep(200);
    const back = new Bot(roomId, other.name, other.token);
    await back.connect(true);
    await back.sees('questionFrame');            // same screen as before, no name prompt
    assert.strictEqual(back.data.you, myId);     // same identity
    assert.strictEqual(back.data.players.length, 3);

    back.respond({'response-type': 'answerQuestion', answer: 'answer from ' + back.name});
    const third = bots.find(b => b !== it && b !== other);
    await third.sees('questionFrame');
    third.respond({'response-type': 'answerQuestion', answer: 'answer from ' + third.name});
    await it.phase('guessing');
    [it, back, third].forEach(b => b.drop());
});

test('a player who stays away longer than the grace period is removed', async () => {
    const {bots} = await lobby(['A', 'B', 'C', 'D']);
    bots[0].respond({'response-type': 'startGame'});
    await bots[0].phase('picking');
    bots[3].drop();
    await bots[0].waitFor(b => b.data.players.length === 3, 'D removed after grace', 3000);
    assert.ok(!bots[0].data.players.some(p => p.name === 'D'));
    bots.forEach(b => b.drop());
});

test('when It leaves for good the game moves on with a new It', async () => {
    const {bots} = await lobby(['A', 'B', 'C', 'D']);
    bots[0].respond({'response-type': 'startGame'});
    await bots[0].phase('picking');
    const it = bots.find(b => b.data.itId === b.data.you);
    const rest = bots.filter(b => b !== it);
    await it.sees('Pick a Question');
    it.respond({'response-type': 'pickQuestion', choice: '0'});
    await rest[0].phase('answering');
    it.drop();
    await rest[0].waitFor(b => b.data.players.length === 3 && b.data.phase === 'picking' && b.data.itId !== null, 'new round with a new It', 3000);
    const newIt = rest.find(b => b.data.itId === b.data.you);
    assert.ok(newIt, 'one of the remaining players is It');
    await newIt.sees('Pick a Question');
    rest.forEach(b => b.drop());
});

test('It leaving during guessing does not crash the server', async () => {
    const {bots} = await lobby(['A', 'B', 'C', 'D']);
    bots[0].respond({'response-type': 'startGame'});
    const it = await playRound(bots, false);
    it.drop();
    const rest = bots.filter(b => b !== it);
    await rest[0].waitFor(b => b.data.phase === 'picking' && b.data.players.length === 3, 'new round', 3000);
    rest.forEach(b => b.drop());
});

test('players falling below 3 sends the room back to the lobby', async () => {
    const {bots} = await lobby(['A', 'B', 'C']);
    bots[0].respond({'response-type': 'startGame'});
    await bots[0].phase('picking');
    bots[2].drop();
    await bots[0].phase('lobby');
    bots.forEach(b => b.drop());
});

test('someone joining mid-round waits and is seated at the next round', async () => {
    const {roomId, bots} = await lobby(['A', 'B', 'C']);
    bots[0].respond({'response-type': 'startGame'});
    await bots[0].phase('picking');
    const late = new Bot(roomId, 'LATE');
    await late.join();
    await late.sees('added when the next round starts'.split(' ').slice(0, 3).join(' '));
    assert.strictEqual(late.data.players.length, 3);
    const it = await playRound(bots);
    await late.phase('results');
    await late.waitFor(b => b.data.phase === 'picking' && b.data.players.length === 4, 'seated in next round');
    [...bots, late].forEach(b => b.drop());
});

test('rooms run independently and concurrently', async () => {
    const a = await lobby(['A1', 'A2', 'A3']);
    const b = await lobby(['B1', 'B2', 'B3']);
    a.bots[0].respond({'response-type': 'startGame'});
    await a.bots[0].phase('picking');
    assert.strictEqual(b.bots[0].data.phase, 'lobby');
    b.bots[0].respond({'response-type': 'startGame'});
    await Promise.all([playRound(a.bots), playRound(b.bots)]);
    await Promise.all([...a.bots, ...b.bots].map(x => x.phase('results')));
    assert.ok(a.bots.every(x => x.data.roomId === a.roomId));
    [...a.bots, ...b.bots].forEach(x => x.drop());
});

test('duplicate names are made unique', async () => {
    const {bots} = await lobby(['SAM', 'sam', 'Sam']);
    const names = bots[0].data.players.map(p => p.name).sort();
    assert.deepStrictEqual(names, ['SAM', 'SAM (2)', 'SAM (3)']);
    bots.forEach(b => b.drop());
});

test('garbage input cannot crash the server or other rooms', async () => {
    const {roomId, bots} = await lobby(['A', 'B', 'C']);
    const junk = [null, undefined, 5, 'x', [], {}, {'response-type': {}}, {'response-type': 'pickQuestion', choice: 'zz'},
        {'response-type': 'answerQuestion', answer: {}}, {'response-type': 'submitName', name: 'x'.repeat(1000)}];
    for (const j of junk) {
        bots[0].sock.emit('response', j);
        bots[0].sock.emit('makeGuess', j);
        bots[0].sock.emit('resync', j);
    }
    await sleep(1100);   // let the per-socket rate limit window reset
    bots[0].respond({'response-type': 'startGame'});
    await bots[1].phase('picking');
    bots.forEach(b => b.drop());
});

test('event floods are rate limited per socket', async () => {
    const {bots} = await lobby(['A', 'B', 'C']);
    const before = bots[1].updates;
    for (let i = 0; i < 500; i++) bots[0].sock.emit('resync');
    await sleep(300);
    // other players are not disturbed by one client's resync spam
    assert.strictEqual(bots[1].updates, before);
    // the flooder is still usable after the window passes
    await sleep(1100);
    bots[0].respond({'response-type': 'startGame'});
    await bots[0].phase('picking');
    bots.forEach(b => b.drop());
});

test('resync only re-sends to the requesting player', async () => {
    const {bots} = await lobby(['A', 'B', 'C']);
    const viewsBefore = bots[0].views, otherBefore = bots[1].updates;
    bots[0].sock.emit('resync');
    await bots[0].waitFor(b => b.views > viewsBefore, 'own view resent');
    assert.strictEqual(bots[1].updates, otherBefore);
    bots.forEach(b => b.drop());
});

test('unknown room and bad tokens get a fatal message', async () => {
    const b = new Bot('zzzz', 'X');
    await b.connect();
    await b.waitFor(x => x.fatal, 'fatal');
    assert.match(b.fatal.message, /not found/i);
    const c = new Bot(gm.createRoom(), 'Y', 'short');
    await c.connect();
    await c.waitFor(x => x.fatal, 'fatal');
});

test('opening the game in a second tab with the same identity replaces the first', async () => {
    const {roomId, bots} = await lobby(['A', 'B', 'C']);
    const dup = new Bot(roomId, 'A', bots[0].token);
    await dup.connect(true);
    await bots[0].waitFor(b => b.fatal && b.fatal.replaced, 'replaced notice');
    await dup.waitFor(b => b.data && b.data.players.length === 3, 'state');
    assert.strictEqual(dup.data.you, bots[0].data.you);
    [dup, bots[1], bots[2]].forEach(b => b.drop());
});

test('a removed player coming back is told and asked for a name again', async () => {
    const {roomId, bots} = await lobby(['A', 'B', 'C']);
    const gone = bots[2];
    gone.drop();
    await bots[0].waitFor(b => b.data.players.length === 2, 'removed', 3000);
    const back = new Bot(roomId, 'C', gone.token);
    await back.connect(true);
    await back.sees('Your name, please');
    await back.waitFor(b => b.notices.some(n => /removed/.test(n.message)), 'notice');
    [bots[0], bots[1], back].forEach(b => b.drop());
});

test('a room with nobody connected is reported idle once past its TTL', async () => {
    const Room = require('../game-master/room');
    const r = new Room('test', {roomIdleMs: 20, maxPlayers: 5});
    assert.ok(!r.isIdle(Date.now()));
    await sleep(40);
    assert.ok(r.isIdle(Date.now()));
});
