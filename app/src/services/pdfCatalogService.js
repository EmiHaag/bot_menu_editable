const pdfParse = require('pdf-parse');
const OpenAI = require('openai');
const GoogleDriveService = require('./googleDriveService');

const MAX_TEXTO_POR_PDF = 60000;
const MAX_TEXTO_CONTEXTO = 30000;
const MIN_TEXTO_UTIL = 30;
const PREVIEW_CARACTERES = 4000;

let client = null;
function getClient() {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) return null;
    if (!client) client = new OpenAI({ apiKey });
    return client;
}

function limpiarTexto(texto) {
    return String(texto || '')
        .replace(/\u0000/g, '')
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function nombreArchivoSeguro(nombre) {
    return String(nombre || '').replace(/['\\]/g, '').slice(0, 120);
}

async function extraerTextoPdf(buffer) {
    try {
        if (!buffer || !Buffer.isBuffer(buffer) || !buffer.length) {
            return { texto: '', estado: 'sin_texto', caracteres: 0, paginas: 0 };
        }
        const datos = new Uint8Array(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
        const data = await pdfParse(datos);
        const texto = limpiarTexto(data && data.text).slice(0, MAX_TEXTO_POR_PDF);
        const paginas = (data && data.numpages) || 0;
        if (texto.replace(/\s/g, '').length < MIN_TEXTO_UTIL) {
            return { texto: '', estado: 'sin_texto', caracteres: 0, paginas };
        }
        return { texto, estado: 'ok', caracteres: texto.length, paginas };
    } catch (e) {
        return { texto: '', estado: 'error', caracteres: 0, paginas: 0, errorExtraccion: String((e && e.message) || e).slice(0, 200) };
    }
}

function aplicarExtraccion(item, extraccion) {
    const salida = { ...item };
    delete salida.textoExtraido;
    salida.estadoExtraccion = extraccion.estado;
    salida.caracteres = extraccion.caracteres || 0;
    salida.paginas = extraccion.paginas || 0;
    salida.extraidoAt = extraccion.estado === 'ok' ? new Date().toISOString() : null;
    if (extraccion.errorExtraccion) salida.errorExtraccion = extraccion.errorExtraccion;
    else delete salida.errorExtraccion;
    if (extraccion.estado === 'ok') salida.textoExtraido = extraccion.texto;
    return salida;
}

async function sincronizarCatalogo(botId, archivos) {
    try {
        const folderId = await GoogleDriveService.getOrCreateImagesFolder(botId);
        const drive = GoogleDriveService.drive;
        const sheets = GoogleDriveService.sheets;
        const nombre = `Catalogo_extraido_${botId}`;
        const list = await drive.files.list({
            q: `name = '${nombre}' and mimeType = 'application/vnd.google-apps.spreadsheet' and '${folderId}' in parents and trashed = false`,
            fields: 'files(id, name)'
        });
        let sheetId = list.data.files.length > 0 ? list.data.files[0].id : null;
        if (!sheetId) {
            const created = await sheets.spreadsheets.create({
                resource: { properties: { title: nombre } },
                fields: 'spreadsheetId'
            });
            sheetId = created.data.spreadsheetId;
            await drive.files.update({ fileId: sheetId, addParents: folderId, fields: 'id' });
        }
        const rows = [['Archivo', 'Estado', 'Caracteres', 'Extraido_at', 'Link PDF', 'Preview']];
        (archivos || []).filter(a => a && a.tipo === 'pdf').forEach(a => {
            rows.push([
                a.nombre || 'PDF',
                a.estadoExtraccion || 'sin_texto',
                a.caracteres || 0,
                a.extraidoAt || '',
                a.url || '',
                limpiarTexto(a.textoExtraido).replace(/\s+/g, ' ').slice(0, 300)
            ]);
        });
        await sheets.spreadsheets.values.clear({ spreadsheetId: sheetId, range: 'A1:F' }).catch(() => {});
        await sheets.spreadsheets.values.update({
            spreadsheetId: sheetId,
            range: 'A1',
            valueInputOption: 'RAW',
            resource: { values: rows }
        });
        await GoogleDriveService.makeFilePublic(sheetId).catch(() => {});
        return { catalogoSheetId: sheetId, catalogoSheetUrl: `https://docs.google.com/spreadsheets/d/${sheetId}/edit` };
    } catch (e) {
        console.error('[PdfCatalogService] Error sincronizando catalogo:', e.message);
        return null;
    }
}

async function reprocesarPdfDesdeDrive(driveFileId) {
    const res = await GoogleDriveService.drive.files.get({ fileId: driveFileId, alt: 'media' }, { responseType: 'arraybuffer' });
    const buffer = Buffer.from(res.data);
    return extraerTextoPdf(buffer);
}

function armarContextoCatalogo(cfg) {
    const archivos = cfg && Array.isArray(cfg.archivos) ? cfg.archivos : [];
    const partes = [];
    let total = 0;
    for (const a of archivos) {
        if (!a || a.tipo !== 'pdf' || a.estadoExtraccion !== 'ok' || !a.textoExtraido) continue;
        const resto = MAX_TEXTO_CONTEXTO - total;
        if (resto <= 0) break;
        const encabezado = `=== CATALOGO: ${nombreArchivoSeguro(a.nombre)} ===\n`;
        const chunk = (encabezado + a.textoExtraido).slice(0, resto);
        partes.push(chunk);
        total += chunk.length;
    }
    return partes.join('\n\n');
}

function norm(s) {
    return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function esMensajeNoCatalogo(text, cfg) {
    const n = norm(text);
    if (!n || n.length < 3) return true;
    if (/^(si|sii|sip|dale|ok|okay|bueno|de una|confirmo|confirmar|confirmado|acepto|va|listo|perfecto|obvio|correcto|claro|claro que si|esta bien|bueno dale|dale bueno|si bueno|bueno si|si dale|dale si|va bien|listo dale|perfecto dale|asi es|es asi|si correcto|correcto dale|de una dale)$/.test(n)) return true;
    if (/^(no|nop|no gracias|negativo|ahora no|no quiero)$/.test(n)) return true;
    if (/^(hola|buenas|buen dia|buenas tardes|buenas noches|hey|hi|que tal|como estas|todo bien|gracias|muchas gracias|muy bien|chau|adios)(\s|$)/.test(n)) return true;
    if (/^(soy de|estoy en|vivo en|me queda|en|desde|de)\s+/.test(n) && n.length <= 45) return true;
    if (/(localidad|reparto|donde estan|ubicacion|envio|envios|via cargo)/.test(n) && n.length <= 60) return true;
    const locs = Array.isArray(cfg && cfg.localidadesAtendidas) ? cfg.localidadesAtendidas : [];
    for (const l of locs) {
        const nl = norm((l && (l.nombre || l.localidad)) || '');
        if (!nl) continue;
        if (n === nl) return true;
        const prefijo = n.match(/^(soy de|estoy en|vivo en|me queda|en)\s+/);
        if (prefijo && n.slice(prefijo[0].length) === nl) return true;
    }
    return false;
}

async function responderDesdeCatalogo({ text, cfg, nombreBot, contextoPrevio }) {
    if (cfg && cfg.catalogoRespuestaHabilitada === false) return null;
    if (esMensajeNoCatalogo(text, cfg)) return null;
    const contexto = armarContextoCatalogo(cfg);
    if (!contexto) return null;
    const api = getClient();
    if (!api) return null;

    const faqs = Array.isArray(cfg && cfg.faqs) ? cfg.faqs : [];
    const faqTexto = faqs.map(f => `- ${f && f.pregunta || ''}: ${f && f.respuesta || ''}`).join('\n');
    const historial = Array.isArray(contextoPrevio) && contextoPrevio.length
        ? contextoPrevio.slice(-3).map(t => `Cliente: ${t && t.pregunta || ''}\nBot: ${t && t.respuesta || ''}`).join('\n\n')
        : '';
    const system = `Sos el asistente de ventas mayoristas${nombreBot ? ' de ' + nombreBot : ''}. Respondé en español, de forma breve y cercana (máximo 6 líneas), usando EXCLUSIVAMENTE la informacion del CATALOGO y las PREGUNTAS FRECUENTES que te pasan. No inventes ni infieras precios, productos ni stock. Si la pregunta actual es un seguimiento (por ejemplo "cuanto sale?", "y eso?", "cuanto pesa?", "tenes stock?"), interpretala usando la CONVERSACION RECIENTE para identificar el producto. Si el dato no aparece explicitamente, respondé exactamente: "No tengo ese dato en el catalogo, ¿quieres que te derive con una persona de nuestro equipo?"`;

    try {
        const completion = await api.chat.completions.create({
            model: 'gpt-4o-mini',
            temperature: 0.2,
            max_tokens: 320,
            messages: [
                { role: 'system', content: system },
                { role: 'user', content: `CATALOGO:\n${contexto}\n\nPREGUNTAS FRECUENTES:\n${faqTexto}${historial ? `\n\nCONVERSACION RECIENTE:\n${historial}` : ''}\n\nPREGUNTA DEL CLIENTE: ${text}` }
            ]
        }, { timeout: 20000 });
        const reply = completion.choices && completion.choices[0] && completion.choices[0].message && completion.choices[0].message.content;
        if (!reply) return null;
        const limpio = String(reply).trim();
        if (norm(limpio).startsWith('no tengo ese dato en el catalogo')) return null;
        return limpio;
    } catch (e) {
        console.error('[PdfCatalogService] Error respondiendo desde catalogo:', e.message);
        return null;
    }
}

function sanitizarArchivosParaDashboard(archivos) {
    if (!Array.isArray(archivos)) return archivos;
    return archivos.map(a => {
        if (!a || a.tipo !== 'pdf') return a;
        const copia = { ...a };
        delete copia.textoExtraido;
        return copia;
    });
}

module.exports = {
    extraerTextoPdf,
    aplicarExtraccion,
    sincronizarCatalogo,
    reprocesarPdfDesdeDrive,
    armarContextoCatalogo,
    esMensajeNoCatalogo,
    responderDesdeCatalogo,
    sanitizarArchivosParaDashboard,
    PREVIEW_CARACTERES
};
