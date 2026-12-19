const express = require('express');
const router = express.Router();
const GM = require('../game-master');


/* GET home page. */
router.get('/', (req, res, next) => {
    res.render('index', {title: 'Play Crowded Questions'});
});

router.get('/local', (req, res, next) => {
    GM.getQuestion().then(Q => {
        res.render('local', {title: 'Local | Play Crowded Questions', question: Q});
    }).catch(next);
});

router.get('/next', (req, res, next) => {
    res.header('Cache-Control', 'no-cache, private, no-store, must-revalidate, max-stale=0, post-check=0, pre-check=0 max-age=0');
    GM.getQuestion().then(Q => {
        res.status(200).send(Q)
    }).catch((err) => {
        res.status(500).send('Could not load a question')
    });
});

router.get('/online', (req, res, next) => {
    res.render('multi', {title: 'Multi | Play Crowded Questions'});
});

const NO_CACHE = 'no-cache, private, no-store, must-revalidate, max-age=0';

router.get('/host', (req, res, next) => {
    let roomId;
    try {
        roomId = GM.createRoom();
    } catch (err) {
        res.status(503).render('join', {title: 'Join | Play Crowded Questions', error: 'Too many games are running right now, please try again soon'});
        return;
    }
    res.header('Cache-Control', NO_CACHE);
    res.redirect(307, '/game/' + roomId);
});

router.get('/game', (req, res, next) => {
    res.render('join', {title: 'Join | Play Crowded Questions'});
});

router.post('/game', (req, res, next) => {
    const gameId = String((req.body && req.body.gameId) || '').trim().toLowerCase();

    if (!GM.isValidId(gameId)) {
        res.render('join', {title: 'Join | Play Crowded Questions', error: 'Invalid game id'});
        return;
    }

    res.redirect('/game/' + gameId);
});

router.get('/game/:gameId', (req, res, next) => {
    const gameId = req.params.gameId.toLowerCase();
    res.header('Cache-Control', NO_CACHE);

    if (!GM.isValidId(gameId)) {
        res.render('join', {title: 'Join | Play Crowded Questions', error: 'Invalid game id'});
        return;
    }

    if (!GM.gameExists(gameId)) {
        res.render('join', {title: 'Join | Play Crowded Questions', error: 'Unknown game id'});
        return;
    }

    res.render('game', {title: 'Multi | Play Crowded Questions', gameId: gameId});
});

module.exports = router;
