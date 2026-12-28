const OpenAI = require('openai');
const { toFile } = require('openai/uploads');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const MODELS = [
    { name: 'gpt-transcribe', params: { languages: ['es'] } },
    { name: 'gpt-4o-mini-transcribe', params: { language: 'es' } },
    { name: 'whisper-1', params: { language: 'es' } }
];
const GEMINI_MODEL = 'gemini-2.5-flash';
const MAX_BYTES = 25 * 1024 * 1024;
const TIMEOUT_MS = 30000;

let client = null;
let modelIndex = 0;
let geminiModel = null;

function getClient() {
    if (!client) {
        client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    }
    return client;
}

function getGeminiModel() {
    const key = process.env.BOT_HELPER_GOOGLE_AI_KEY;
    if (!key) return null;
    if (!geminiModel) {
        geminiModel = new GoogleGenerativeAI(key).getGenerativeModel({ model: GEMINI_MODEL });
    }
    return geminiModel;
}

function isModelAccessError(err) {
    const status = err && (err.status || (err.error && err.error.status));
    const msg = String((err && err.message) || '');
    return status === 403 || status === 404 || /does not have access to model|model .* not found|unknown model/i.test(msg);
}

async function transcribeWithGemini(buffer, mimetype) {
    const model = getGeminiModel();
    if (!model) return null;
    try {
        const mime = String(mimetype || 'audio/ogg').split(';')[0].trim() || 'audio/ogg';
        const result = await model.generateContent({
            contents: [{
                role: 'user',
                parts: [
                    { text: 'Transcribí exactamente el texto hablado en este audio, en español. Devolvé solo el texto, sin explicaciones ni formato.' },
                    { inlineData: { data: buffer.toString('base64'), mimeType: mime } }
                ]
            }]
        }, { timeout: TIMEOUT_MS });
        const text = result && result.response && typeof result.response.text === 'function' ? result.response.text().trim() : '';
        return text || null;
    } catch (err) {
        console.error(`[TranscriptionService] Error transcribiendo audio (${GEMINI_MODEL}):`, err.message);
        return null;
    }
}

async function transcribeAudio({ buffer, mimetype }) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null;
    if (buffer.length > MAX_BYTES) return null;
    if (process.env.OPENAI_API_KEY && modelIndex < MODELS.length) {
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
                if (isModelAccessError(err)) {
                    modelIndex = MODELS.length;
                    console.warn(`[TranscriptionService] OpenAI sin acceso a modelos de audio, probando ${GEMINI_MODEL}`);
                    break;
                }
                console.error(`[TranscriptionService] Error transcribiendo audio (${model.name}):`, err.message);
                return null;
            }
        }
    }
    return transcribeWithGemini(buffer, mimetype);
}

module.exports = { transcribeAudio, MODEL: MODELS[0].name, MODELS, MAX_BYTES };
