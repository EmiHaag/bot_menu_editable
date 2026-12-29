const OpenAI = require('openai');
const { toFile } = require('openai/uploads');

const MODELS = ['gpt-4o-mini-transcribe', 'whisper-1'];
const MAX_BYTES = 25 * 1024 * 1024;
const TIMEOUT_MS = 30000;

let client = null;

function getClient() {
    const apiKey = process.env.OPENAI_API_AUDIO_TRANSCRIPTION || process.env.OPENAI_API_KEY;
    if (!apiKey) return null;
    if (!client) {
        client = new OpenAI({ apiKey });
    }
    return client;
}

function isModelAccessError(err) {
    const status = err && (err.status || (err.error && err.error.status));
    const msg = String((err && err.message) || '');
    return status === 403 || status === 404 || /does not have access to model|model .* not found|unknown model/i.test(msg);
}

function fileInfo(mimetype) {
    const clean = String(mimetype || 'audio/ogg').split(';')[0].trim().toLowerCase();
    const extensions = {
        'audio/mpeg': 'mp3',
        'audio/mp3': 'mp3',
        'audio/mp4': 'm4a',
        'audio/m4a': 'm4a',
        'audio/x-m4a': 'm4a',
        'audio/wav': 'wav',
        'audio/x-wav': 'wav',
        'audio/wave': 'wav',
        'audio/webm': 'webm',
        'audio/ogg': 'ogg',
        'audio/opus': 'ogg'
    };
    return { type: clean, ext: extensions[clean] || 'ogg', filename: `nota-de-voz.${extensions[clean] || 'ogg'}` };
}

async function transcribeAudio({ buffer, mimetype }) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null;
    if (buffer.length > MAX_BYTES) return null;
    const openai = getClient();
    if (!openai) return null;
    const info = fileInfo(mimetype);
    const file = await toFile(buffer, info.filename, { type: info.type });
    for (let i = 0; i < MODELS.length; i++) {
        const model = MODELS[i];
        try {
            const result = await openai.audio.transcriptions.create({
                file,
                model,
                language: 'es'
            }, { signal: AbortSignal.timeout(TIMEOUT_MS) });
            const text = result && typeof result.text === 'string' ? result.text.trim() : '';
            return text || null;
        } catch (err) {
            if (isModelAccessError(err) && i < MODELS.length - 1) {
                console.warn(`[TranscriptionService] Modelo ${model} no disponible, probando ${MODELS[i + 1]}`);
                continue;
            }
            console.error(`[TranscriptionService] Error transcribiendo audio (${model}):`, err.message);
            return null;
        }
    }
    return null;
}

module.exports = { transcribeAudio, MODEL: MODELS[0], MODELS, MAX_BYTES };
