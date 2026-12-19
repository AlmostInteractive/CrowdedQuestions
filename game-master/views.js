'use strict';

const pug = require('pug');
const path = require('path');

let _renderRoot = '';
const _compiled = new Map();

function setRenderRoot(root) {
    _renderRoot = root;
    _compiled.clear();
}

/** Renders a game view template to HTML. Templates are compiled once and cached. */
function render(template, args) {
    let fn = _compiled.get(template);
    if (!fn) {
        fn = pug.compileFile(path.join(_renderRoot, template + '.pug'));
        _compiled.set(template, fn);
    }
    return fn(args || {});
}

module.exports = {setRenderRoot, render};
