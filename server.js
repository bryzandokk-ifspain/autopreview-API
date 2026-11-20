'use strict';

require('dotenv').config();

const http = require('node:http');
const crypto = require('node:crypto');
const { decompress } = require('@mongodb-js/zstd');

const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.API_KEY || '';
const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 8 * 1024 * 1024;

if (API_KEY.length < 32) {
    console.error('[FATAL] Set API_KEY in your environment. Use a random key of at least 32 characters.');
    process.exit(1);
}

function sendJson(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store'
    });
    res.end(body);
}

function hasValidApiKey(req) {
    const suppliedKey = req.headers['x-api-key'] || '';
    const expected = Buffer.from(API_KEY);
    const received = Buffer.from(suppliedKey);

    return expected.length === received.length &&
        crypto.timingSafeEqual(expected, received);
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];

        req.on('data', chunk => {
            size += chunk.length;

            if (size > MAX_REQUEST_BYTES) {
                reject(Object.assign(new Error('Request body is too large.'), { status: 413 }));
                req.destroy();
                return;
            }

            chunks.push(chunk);
        });

        req.on('end', () => {
            try {
                const raw = Buffer.concat(chunks).toString('utf8');
                resolve(JSON.parse(raw));
            } catch {
                reject(Object.assign(new Error('Request body must be valid JSON.'), { status: 400 }));
            }
        });

        req.on('error', reject);
    });
}

function extractBase64(payload) {
    // Accepts KodaMesh's current wrapper:
    // { "m": null, "t": "buffer", "zbase64": "..." }
    // Also accepts { "zbase64": "..." }.
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw Object.assign(new Error('Expected a JSON object containing zbase64.'), { status: 400 });
    }

    if (payload.t !== undefined && payload.t !== 'buffer') {
        throw Object.assign(new Error('Unsupported buffer type. Expected t="buffer".'), { status: 400 });
    }

    const encoded = payload.zbase64;

    if (typeof encoded !== 'string' || encoded.length === 0) {
        throw Object.assign(new Error('Missing or empty zbase64 field.'), { status: 400 });
    }

    if (encoded.length > Math.ceil(MAX_REQUEST_BYTES * 4 / 3)) {
        throw Object.assign(new Error('Compressed data is too large.'), { status: 413 });
    }

    // Reject malformed Base64 rather than silently decoding partial input.
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 !== 0) {
        throw Object.assign(new Error('zbase64 is not valid Base64.'), { status: 400 });
    }

    const compressed = Buffer.from(encoded, 'base64');

    if (compressed.length === 0) {
        throw Object.assign(new Error('Decoded Base64 is empty.'), { status: 400 });
    }

    return compressed;
}

const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
        return sendJson(res, 200, { success: true, service: 'KodaMesh ZSTD API' });
    }

    if (req.method !== 'POST' || req.url !== '/decompress') {
        return sendJson(res, 404, { success: false, error: 'Route not found.' });
    }

    if (!hasValidApiKey(req)) {
        return sendJson(res, 401, { success: false, error: 'Unauthorized.' });
    }

    const contentType = req.headers['content-type'] || '';
    if (!contentType.toLowerCase().includes('application/json')) {
        return sendJson(res, 415, { success: false, error: 'Content-Type must be application/json.' });
    }

    try {
        const payload = await readJsonBody(req);
        const compressed = extractBase64(payload);

        let decompressed;
        try {
            decompressed = await decompress(compressed);
        } catch {
            return sendJson(res, 422, {
                success: false,
                error: 'Could not decompress this Zstandard payload.'
            });
        }

        if (!Buffer.isBuffer(decompressed)) {
            decompressed = Buffer.from(decompressed);
        }

        if (decompressed.length > MAX_DECOMPRESSED_BYTES) {
            return sendJson(res, 413, {
                success: false,
                error: 'Decompressed JSON exceeds the allowed size.'
            });
        }

        let data;
        try {
            data = JSON.parse(decompressed.toString('utf8'));
        } catch {
            return sendJson(res, 422, {
                success: false,
                error: 'The decompressed content is not valid JSON.'
            });
        }

        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            return sendJson(res, 422, {
                success: false,
                error: 'The decompressed JSON must be an object mapping.'
            });
        }

        return sendJson(res, 200, {
            success: true,
            data
        });
    } catch (error) {
        const status = error.status || 500;

        if (status >= 500) {
            console.error('[ERROR]', error);
        }

        return sendJson(res, status, {
            success: false,
            error: status >= 500 ? 'Internal server error.' : error.message
        });
    }
});

server.listen(PORT, '0.0.0.0', () => {
    console.log(`[READY] KodaMesh ZSTD API listening on port ${PORT}`);
});
