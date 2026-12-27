const OpenAI = require('openai');
const { toFile } = require('openai/uploads');

const MODEL = 'gpt-transcribe';
const MAX_BYTES = 25 * 1024 * 1024;
const TIMEOUT_MS = 30000;

let client = null;

function getClient() {
    if (!client) {
        client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    }
    return client;
}

async function transcribeAudio({ buffer, mimetype }) {
    if (!process.env.OPENAI_API_KEY || !Buffer.isBuffer(buffer) || buffer.length === 0) return null;
    if (buffer.length > MAX_BYTES) return null;
    try {
        const file = await toFile(buffer, 'nota-de-voz.ogg', { type: mimetype || 'audio/ogg' });
        const result = await getClient().audio.transcriptions.create({
            file,
            model: MODEL,
            languages: ['es']
        }, { signal: AbortSignal.timeout(TIMEOUT_MS) });
        const text = result && typeof result.text === 'string' ? result.text.trim() : '';
        return text || null;
    } catch (err) {
        console.error('[TranscriptionService] Error transcribiendo audio:', err.message);
        return null;
    }
}

module.exports = { transcribeAudio, MODEL, MAX_BYTES };
