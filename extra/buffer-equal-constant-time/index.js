/*jshint node:true */
"use strict";
// Local replacement for buffer-equal-constant-time@1.0.1 (pulled in by jwa -> jws -> jsonwebtoken).
// The original patches SlowBuffer.prototype, and SlowBuffer was removed from Node (undefined on Node 26),
// which crashes the app at require time. Same API, backed by crypto.timingSafeEqual.
const { Buffer } = require("buffer");
const crypto = require("crypto");

function bufferEq(a, b) {
    // Mirrors the original: non-buffers and different lengths are simply unequal.
    if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b)) {
        return false;
    }
    if (a.length !== b.length) {
        return false;
    }
    return crypto.timingSafeEqual(a, b);
}

const origBufEqual = Buffer.prototype.equal;

bufferEq.install = function () {
    Buffer.prototype.equal = function equal(that) {
        return bufferEq(this, that);
    };
};

bufferEq.restore = function () {
    Buffer.prototype.equal = origBufEqual;
};

module.exports = bufferEq;
