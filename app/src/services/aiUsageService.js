const { neon } = require('@neondatabase/serverless');

const sql = process.env.NEON_DATABASE_URL ? neon(process.env.NEON_DATABASE_URL) : null;

const LIMIT_TOKENS = 1_000_000;
const AUDIO_BUDGET_USD = 2;
const AUDIO_COST_PER_MINUTE_USD = 0.0045;
const LIMIT_AUDIO_MINUTES = Math.floor(AUDIO_BUDGET_USD / AUDIO_COST_PER_MINUTE_USD);
const LIMIT_AUDIO_SECONDS = LIMIT_AUDIO_MINUTES * 60;
const WINDOW_DAYS = 30;
const FLUSH_INTERVAL_MS = 360 * 1000; // 6 min

// Buffer en memoria: { idCliente: { dia: tokensAcumulados } }
const tokenBuffer = new Map();
const audioBuffer = new Map();

async function ensureTable() {
    if (!sql) return;
    try {
        await sql`
            CREATE TABLE IF NOT EXISTS ai_usage (
                id_cliente VARCHAR(100) NOT NULL,
                dia VARCHAR(10) NOT NULL,
                tokens_used BIGINT NOT NULL DEFAULT 0,
                PRIMARY KEY (id_cliente, dia)
            )
        `;
        await sql`
            CREATE TABLE IF NOT EXISTS audio_usage (
                id_cliente VARCHAR(100) NOT NULL,
                dia VARCHAR(10) NOT NULL,
                seconds_used BIGINT NOT NULL DEFAULT 0,
                PRIMARY KEY (id_cliente, dia)
            )
        `;
        console.log('[AIUsageService] Tables ai_usage and audio_usage ready');
    } catch (err) {
        console.error('[AIUsageService] Error ensuring table:', err.message);
    }
}

function _diaKey(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function _shiftDays(daysAgo) {
    const d = new Date();
    d.setDate(d.getDate() - daysAgo);
    return d;
}

/**
 * Suma de tokens usados en la ventana de 30 días.
 * @param {string} idCliente
 * @param {string|null} activadoEn - fecha ISO de activación (o null).
 * @returns {Promise<number>}
 */
async function getTokensUsed(idCliente, activadoEn) {
    if (!sql || !idCliente) return 0;
    try {
        const cutoff = _diaKey(_shiftDays(WINDOW_DAYS - 1));
        const activacion = activadoEn ? _diaKey(new Date(activadoEn)) : cutoff;
        // Ventana rodante de 30 días: nunca empieza antes de la activación,
        // pero sí se corre hacia adelante una vez pasados los 30 días.
        const windowStart = activacion > cutoff ? activacion : cutoff;
        const rows = await sql`
            SELECT COALESCE(SUM(tokens_used), 0) AS total
            FROM ai_usage
            WHERE id_cliente = ${idCliente} AND dia >= ${windowStart}
        `;
        return rows && rows[0] ? Number(rows[0].total) : 0;
    } catch (err) {
        console.error('[AIUsageService] Error getTokensUsed:', err.message);
        return 0;
    }
}

/**
 * Acumula tokens en buffer y hace flush periódico cada 6 min.
 * @param {string} idCliente
 * @param {number} tokens
 */
function addTokens(idCliente, tokens) {
    if (!sql || !idCliente || !tokens || tokens <= 0) return;
    const dia = _diaKey();
    const key = `${idCliente}:${dia}`;
    const current = tokenBuffer.get(key) || 0;
    tokenBuffer.set(key, current + Math.round(tokens));
}

/**
 * Flush buffer to database. Called periodically and on shutdown.
 */
async function flushTokens() {
    if (!sql || tokenBuffer.size === 0) return;
    const toFlush = new Map(tokenBuffer);
    tokenBuffer.clear();
    for (const [key, tokens] of toFlush) {
        if (tokens <= 0) continue;
        const [idCliente, dia] = key.split(':');
        try {
            await sql`
                INSERT INTO ai_usage (id_cliente, dia, tokens_used)
                VALUES (${idCliente}, ${dia}, ${tokens})
                ON CONFLICT (id_cliente, dia) DO UPDATE SET
                    tokens_used = ai_usage.tokens_used + EXCLUDED.tokens_used
            `;
        } catch (err) {
            console.error('[AIUsageService] Error flushTokens:', err.message);
            // Re-queue failed entries
            const current = tokenBuffer.get(key) || 0;
            tokenBuffer.set(key, current + tokens);
        }
    }
}

async function getAudioSecondsUsed(idCliente) {
    if (!sql || !idCliente) return 0;
    try {
        const cutoff = _diaKey(_shiftDays(WINDOW_DAYS - 1));
        const rows = await sql`
            SELECT COALESCE(SUM(seconds_used), 0) AS total
            FROM audio_usage
            WHERE id_cliente = ${idCliente} AND dia >= ${cutoff}
        `;
        return rows && rows[0] ? Number(rows[0].total) : 0;
    } catch (err) {
        console.error('[AIUsageService] Error getAudioSecondsUsed:', err.message);
        return 0;
    }
}

function addAudioSeconds(idCliente, seconds) {
    if (!sql || !idCliente || !seconds || seconds <= 0) return;
    const dia = _diaKey();
    const key = `${idCliente}:${dia}`;
    const current = audioBuffer.get(key) || 0;
    audioBuffer.set(key, current + Math.round(seconds));
}

async function flushAudio() {
    if (!sql || audioBuffer.size === 0) return;
    const toFlush = new Map(audioBuffer);
    audioBuffer.clear();
    for (const [key, seconds] of toFlush) {
        if (seconds <= 0) continue;
        const [idCliente, dia] = key.split(':');
        try {
            await sql`
                INSERT INTO audio_usage (id_cliente, dia, seconds_used)
                VALUES (${idCliente}, ${dia}, ${seconds})
                ON CONFLICT (id_cliente, dia) DO UPDATE SET
                    seconds_used = audio_usage.seconds_used + EXCLUDED.seconds_used
            `;
        } catch (err) {
            console.error('[AIUsageService] Error flushAudio:', err.message);
            const current = audioBuffer.get(key) || 0;
            audioBuffer.set(key, current + seconds);
        }
    }
}

// Auto-flush every 6 minutes
setInterval(() => { flushTokens(); flushAudio(); }, FLUSH_INTERVAL_MS);

// Flush on process exit
process.on('exit', () => { flushTokens(); flushAudio(); });
process.on('SIGINT', () => { flushTokens(); flushAudio(); process.exit(0); });
process.on('SIGTERM', () => { flushTokens(); flushAudio(); process.exit(0); });

/**
 * Resetea el consumo de tokens de un cliente: borra su historial en ai_usage
 * (todas las ventanas) y descarta lo acumulado en el buffer en memoria que aún
 * no se hizo flush. Pensado para uso administrativo.
 * @param {string} idCliente
 * @returns {Promise<{ok: boolean, deleted: number}>}
 */
async function resetTokens(idCliente) {
    if (!sql || !idCliente) return { ok: false, deleted: 0 };
    try {
        const rows = await sql`
            DELETE FROM ai_usage
            WHERE id_cliente = ${idCliente}
            RETURNING dia
        `;
        let bufferCleared = 0;
        for (const key of Array.from(tokenBuffer.keys())) {
            if (key.startsWith(`${idCliente}:`)) {
                tokenBuffer.delete(key);
                bufferCleared++;
            }
        }
        const deleted = (rows ? rows.length : 0) + bufferCleared;
        console.log(`[AIUsageService] Tokens reseteados para ${idCliente} (filas: ${rows ? rows.length : 0}, buffer: ${bufferCleared})`);
        return { ok: true, deleted };
    } catch (err) {
        console.error('[AIUsageService] Error resetTokens:', err.message);
        return { ok: false, deleted: 0 };
    }
}

async function resetAudioUsage(idCliente) {
    if (!sql || !idCliente) return { ok: false, deleted: 0 };
    try {
        const rows = await sql`
            DELETE FROM audio_usage
            WHERE id_cliente = ${idCliente}
            RETURNING dia
        `;
        let bufferCleared = 0;
        for (const key of Array.from(audioBuffer.keys())) {
            if (key.startsWith(`${idCliente}:`)) {
                audioBuffer.delete(key);
                bufferCleared++;
            }
        }
        const deleted = (rows ? rows.length : 0) + bufferCleared;
        console.log(`[AIUsageService] Audio reseteado para ${idCliente} (filas: ${rows ? rows.length : 0}, buffer: ${bufferCleared})`);
        return { ok: true, deleted };
    } catch (err) {
        console.error('[AIUsageService] Error resetAudioUsage:', err.message);
        return { ok: false, deleted: 0 };
    }
}

module.exports = {
    ensureTable,
    getTokensUsed,
    addTokens,
    flushTokens,
    resetTokens,
    getAudioSecondsUsed,
    addAudioSeconds,
    flushAudio,
    resetAudioUsage,
    LIMIT_TOKENS,
    LIMIT_AUDIO_MINUTES,
    LIMIT_AUDIO_SECONDS,
    WINDOW_DAYS
};
