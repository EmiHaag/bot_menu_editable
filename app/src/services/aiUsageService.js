const { neon } = require('@neondatabase/serverless');

const sql = process.env.NEON_DATABASE_URL ? neon(process.env.NEON_DATABASE_URL) : null;

const LIMIT_TOKENS = 1_000_000;
const WINDOW_DAYS = 30;
const FLUSH_INTERVAL_MS = 360 * 1000; // 6 min

// Buffer en memoria: { idCliente: { dia: tokensAcumulados } }
const tokenBuffer = new Map();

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
        console.log('[AIUsageService] Table ai_usage ready');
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

// Auto-flush every 6 minutes
setInterval(flushTokens, FLUSH_INTERVAL_MS);

// Flush on process exit
process.on('exit', () => flushTokens());
process.on('SIGINT', () => { flushTokens(); process.exit(0); });
process.on('SIGTERM', () => { flushTokens(); process.exit(0); });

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

module.exports = {
    ensureTable,
    getTokensUsed,
    addTokens,
    flushTokens,
    resetTokens,
    LIMIT_TOKENS,
    WINDOW_DAYS
};