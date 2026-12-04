'use strict';

const { createHash } = require('node:crypto');

let running = false;
const waiters = [];
const busyMessage = 'এখন অন্য PDF তৈরি হচ্ছে। কিছুক্ষণ পর আবার ডাউনলোড চাপুন।';

function busyError() {
    return Object.assign(new Error(busyMessage), { code: 'PDF_BUSY' });
}

async function acquirePdfSlot(res) {
    if (res?.destroyed || waiters.length >= 2) throw busyError();
    if (!running) {
        running = true;
        return;
    }
    await new Promise((resolve, reject) => {
        const enter = () => {
            clearTimeout(timer);
            res?.off('close', cancel);
            resolve();
        };
        const cancel = () => {
            const index = waiters.indexOf(enter);
            if (index !== -1) waiters.splice(index, 1);
            clearTimeout(timer);
            res?.off('close', cancel);
            reject(busyError());
        };
        const timer = setTimeout(cancel, 12000);
        res?.once('close', cancel);
        waiters.push(enter);
    });
}

function releasePdfSlot() {
    const next = waiters.shift();
    if (next) next();
    else running = false;
}

async function runPdfJob(res, task) {
    await acquirePdfSlot(res);
    try {
        if (res?.destroyed) throw busyError();
        return await task();
    } finally {
        releasePdfSlot();
    }
}

function sendPdfBusy(res, error) {
    if (error?.code !== 'PDF_BUSY') return false;
    if (!res.destroyed) {
        res.setHeader('Retry-After', '10');
        res.status(503).json({ error: error.code, message: busyMessage });
    }
    return true;
}

// Keep just the most recent small output per process, for an exact authorized retry.
let recentPdf;
function pdfKey(scope, owner, attempt, input) {
    if (!owner || !attempt) return null;
    return createHash('sha256')
        .update(JSON.stringify([scope, owner, attempt]))
        .update(typeof input === 'string' ? input : JSON.stringify(input))
        .digest('hex');
}

function getRecentPdf(key) {
    return key && recentPdf?.key === key ? recentPdf.bytes : null;
}

function rememberPdf(key, bytes) {
    if (!key || !Buffer.isBuffer(bytes) || bytes.length > 2 * 1024 ** 2 ||
        bytes.subarray(0, 5).toString('ascii') !== '%PDF-') return;
    clearTimeout(recentPdf?.timer);
    const timer = setTimeout(() => { recentPdf = undefined; }, 120000);
    timer.unref();
    recentPdf = { key, bytes, timer };
}

function renderTokenScope(token) {
    // Call only after verifying the signed token. Expiry and signature change on retry.
    const [, , owner, attempt] = String(token).split('.');
    return { owner, attempt };
}

module.exports = { runPdfJob, sendPdfBusy, pdfKey, getRecentPdf, rememberPdf, renderTokenScope };
