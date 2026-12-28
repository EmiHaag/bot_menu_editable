const { GoogleGenerativeAI } = require('@google/generative-ai');

const MODEL = 'gemini-2.5-flash';
const MAX_BYTES = 25 * 1024 * 1024;
const TIMEOUT_MS = 30000;

let geminiModel = null;

function getGeminiModel() {
    const key = process.env.BOT_HELPER_GOOGLE_AI_KEY;
    if (!key) return null;
    if (!geminiModel) {
        geminiModel = new GoogleGenerativeAI(key).getGenerativeModel({ model: MODEL });
    }
    return geminiModel;
}

async function transcribeAudio({ buffer, mimetype }) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null;
    if (buffer.length > MAX_BYTES) return null;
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
        console.error(`[TranscriptionService] Error transcribiendo audio (${MODEL}):`, err.message);
        return null;
    }
}

module.exports = { transcribeAudio, MODEL, MAX_BYTES };
