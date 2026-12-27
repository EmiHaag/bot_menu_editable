const OpenAI = require('openai');
const { toFile } = require('openai/uploads');

const MODELS = [
    { name: 'gpt-transcribe', params: { languages: ['es'] } },
    { name: 'gpt-4o-mini-transcribe', params: { language: 'es' } },
    { name: 'whisper-1', params: { language: 'es' } }
];
const MAX_BYTES = 25 * 1024 * 1024;
const TIMEOUT_MS = 30000;

let client = null;
let modelIndex = 0;

function getClient() {
    if (!client) {
        client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    }
    return client;
}

function isModelAccessError(err) {
    const status = err && (err.status || (err.error && err.error.status));
    const msg = String((err && err.message) || '');
    return status === 403 || status === 404 || /does not have access to model|model .* not found|unknown model/i.test(msg);
}

async function transcribeAudio({ buffer, mimetype }) {
    if (!process.env.OPENAI_API_KEY || !Buffer.isBuffer(buffer) || buffer.length === 0) return null;
    if (buffer.length > MAX_BYTES) return null;
    const file = await toFile(buffer, 'nota-de-voz.ogg', { type: mimetype || 'audio/ogg' });
    for (let i = modelIndex; i < MODELS.length; i++) {
        const model = MODELS[i];
        try {
            const result = await getClient().audio.transcriptions.create({
                file,
                model: model.name,
                ...model.params
            }, { signal: AbortSignal.timeout(TIMEOUT_MS) });
            modelIndex = i;
            const text = result && typeof result.text === 'string' ? result.text.trim() : '';
            return text || null;
        } catch (err) {
            if (isModelAccessError(err) && i < MODELS.length - 1) {
                modelIndex = i + 1;
                console.warn(`[TranscriptionService] Modelo ${model.name} no disponible, probando ${MODELS[i + 1].name}`);
                continue;
            }
            console.error(`[TranscriptionService] Error transcribiendo audio (${model.name}):`, err.message);
            return null;
        }
    }
    return null;
}

module.exports = { transcribeAudio, MODEL: MODELS[0].name, MODELS, MAX_BYTES };
