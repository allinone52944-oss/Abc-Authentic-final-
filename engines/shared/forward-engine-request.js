'use strict';

const http = require('node:http');
const { runPdfJob, sendPdfBusy } = require('./pdf-work');

async function forwardEngineRequest(opts, body, res, pdfPath) {
    const forward = () => new Promise((resolve, reject) => {
        const proxy = http.request(opts, upstream => {
            const discard = () => { upstream.unpipe(res); upstream.resume(); };
            upstream.once('close', () => {
                res.off('close', discard);
                resolve();
            });
            upstream.once('error', reject);
            if (res.destroyed) discard();
            else {
                res.once('close', discard);
                res.writeHead(upstream.statusCode, upstream.headers);
                upstream.pipe(res);
            }
        });
        proxy.once('error', reject);
        proxy.end(body || undefined);
    });
    try {
        const pathname = opts.path.split('?')[0].replace(/\/+$/, '').toLowerCase();
        if (opts.method === 'POST' && pathname === pdfPath) {
            await runPdfJob(res, forward);
        } else {
            await forward();
        }
    } catch (error) {
        if (sendPdfBusy(res, error) || res.destroyed) return;
        if (res.headersSent) res.destroy(error);
        else res.status(503).json({ success: false, error: 'Engine unavailable' });
    }
}

module.exports = { forwardEngineRequest };
