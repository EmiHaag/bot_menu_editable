const crypto = require('crypto');

const SCRYPT_PREFIX = 'scrypt$';
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function jsString(value) {
    return JSON.stringify(String(value == null ? '' : value))
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

function safeEqualString(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
    const ha = crypto.createHash('sha256').update(a).digest();
    const hb = crypto.createHash('sha256').update(b).digest();
    return crypto.timingSafeEqual(ha, hb);
}

function isHashed(value) {
    return typeof value === 'string' && value.startsWith(SCRYPT_PREFIX);
}

function scryptAsync(password, salt, keylen, params) {
    return new Promise((resolve, reject) => {
        crypto.scrypt(password, salt, keylen, params, (err, key) => {
            if (err) reject(err);
            else resolve(key);
        });
    });
}

async function hashPassword(password) {
    if (typeof password !== 'string' || password.length === 0) {
        throw new Error('Contraseña inválida');
    }
    if (isHashed(password)) return password;
    const salt = crypto.randomBytes(16);
    const key = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
        N: SCRYPT_N,
        r: SCRYPT_R,
        p: SCRYPT_P,
        maxmem: 128 * 1024 * 1024
    });
    return `${SCRYPT_PREFIX}${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${key.toString('base64')}`;
}

async function verifyPassword(password, stored) {
    if (typeof password !== 'string' || typeof stored !== 'string' || !stored) return false;

    if (!isHashed(stored)) {
        return safeEqualString(password, stored);
    }

    const parts = stored.split('$');
    if (parts.length !== 6) return false;
    const [, nStr, rStr, pStr, saltB64, keyB64] = parts;
    const N = Number(nStr);
    const r = Number(rStr);
    const p = Number(pStr);
    if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p)) return false;

    try {
        const salt = Buffer.from(saltB64, 'base64');
        const expected = Buffer.from(keyB64, 'base64');
        if (!salt.length || !expected.length) return false;
        const key = await scryptAsync(password, salt, expected.length, {
            N,
            r,
            p,
            maxmem: 128 * 1024 * 1024
        });
        return key.length === expected.length && crypto.timingSafeEqual(key, expected);
    } catch {
        return false;
    }
}

function sanitizeUser(user) {
    if (!user || typeof user !== 'object') return user;
    const { password, verificationToken, ...safe } = user;
    return safe;
}

let fallbackUnsubscribeSecret = null;

function getUnsubscribeSecret() {
    const envSecret = process.env.UNSUBSCRIBE_SECRET || process.env.SESSION_SECRET;
    if (envSecret) return envSecret;
    if (!fallbackUnsubscribeSecret) {
        fallbackUnsubscribeSecret = crypto.randomBytes(32).toString('hex');
    }
    return fallbackUnsubscribeSecret;
}

function normalizeEmail(email) {
    return String(email == null ? '' : email).trim().toLowerCase();
}

function signUnsubscribeToken(email) {
    const normalized = normalizeEmail(email);
    if (!normalized) return '';
    return crypto.createHmac('sha256', getUnsubscribeSecret())
        .update(`unsubscribe:${normalized}`)
        .digest('hex');
}

function verifyUnsubscribeToken(email, token) {
    const expected = signUnsubscribeToken(email);
    return !!expected && safeEqualString(expected, String(token == null ? '' : token));
}

function clientIp(req) {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.length > 0) {
        return forwarded.split(',')[0].trim();
    }
    return req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : 'unknown';
}

function createRateLimiter({ windowMs, max, message } = {}) {
    const hits = new Map();
    const window = Number(windowMs) || 15 * 60 * 1000;
    const limit = Number(max) || 20;

    return function rateLimiter(req, res, next) {
        const now = Date.now();
        if (hits.size > 5000) {
            for (const [key, entry] of hits) {
                if (entry.reset <= now) hits.delete(key);
            }
        }

        const key = clientIp(req);
        let entry = hits.get(key);
        if (!entry || entry.reset <= now) {
            entry = { count: 0, reset: now + window };
            hits.set(key, entry);
        }
        entry.count += 1;

        if (entry.count > limit) {
            res.setHeader('Retry-After', String(Math.max(1, Math.ceil((entry.reset - now) / 1000))));
            return res.status(429).json({ error: message || 'Demasiados intentos. Esperá un momento.' });
        }
        return next();
    };
}

module.exports = {
    escapeHtml,
    jsString,
    safeEqualString,
    isHashed,
    hashPassword,
    verifyPassword,
    sanitizeUser,
    signUnsubscribeToken,
    verifyUnsubscribeToken,
    clientIp,
    createRateLimiter
};
