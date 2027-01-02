const pdfParse = require('pdf-parse');
const PDFJS = require('pdf-parse/lib/pdf.js/v1.10.100/build/pdf.js');
const OpenAI = require('openai');
const GoogleDriveService = require('./googleDriveService');

PDFJS.disableWorker = true;

const MAX_TEXTO_POR_PDF = 60000;
const MAX_TEXTO_CONTEXTO = 30000;
const MIN_TEXTO_UTIL = 30;
const PREVIEW_CARACTERES = 4000;
const MAX_FILAS_CATALOGO = 800;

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

function urlImagenDirecta(url) {
    const m = String(url || '').match(/drive\.google\.com\/file\/d\/([A-Za-z0-9_-]+)/);
    return m ? `https://lh3.googleusercontent.com/d/${m[1]}` : null;
}

function quitarEncabezados(texto) {
    let desc = limpiarTexto(texto).replace(/\s+/g, ' ').trim();
    let cambio = true;
    while (cambio) {
        cambio = false;
        desc = desc.replace(/^(?:valid[oó] por \d+ d[ií]as|alias:\s*\S+|art[ií]culo|codprecioimagen|imagen\s*ampliada|imagen|descripcioncodigopreciostock|productos qu[ií]micos|\d{1,2}\/\d{1,2}\/\d{2,4})\b\s*/i, () => { cambio = true; return ''; });
    }
    return desc.trim();
}

function parsearFilasPagina(textoPagina, links) {
    const filas = [];
    let buffer = '';
    let indiceLink = 0;
    const lineas = String(textoPagina || '').split('\n').map(l => limpiarTexto(l).replace(/\s+/g, ' ').trim()).filter(Boolean);
    for (const linea of lineas) {
        buffer = buffer ? `${buffer} ${linea}` : linea;
        const conImagen = /ver imagen\s*$/i.test(linea);
        const conStock = /disponible\s*$/i.test(linea);
        if (!conImagen && !conStock) continue;
        const m = buffer.match(/^(.*?)(\d{2,4})\s*(\$\s*[\d.]+|#n\/a)\s*(?:ver imagen|disponible)\s*$/i);
        if (m) {
            const descripcion = quitarEncabezados(m[1]).slice(0, 220);
            if (descripcion) {
                let imagenUrl = null;
                if (conImagen && indiceLink < links.length) {
                    imagenUrl = links[indiceLink];
                    indiceLink++;
                }
                filas.push({
                    descripcion,
                    codigo: m[2],
                    precio: m[3],
                    stock: conStock ? 'DISPONIBLE' : '',
                    imagenUrl
                });
            }
        }
        buffer = '';
    }
    return filas;
}

async function extraerPagina(page) {
    const render_options = { normalizeWhitespace: false, disableCombineTextItems: false };
    const textContent = await page.getTextContent(render_options);
    let lastY;
    let text = '';
    for (const item of textContent.items) {
        text += (lastY === item.transform[5] || !lastY ? '' : '\n') + item.str;
        lastY = item.transform[5];
    }
    const annotations = await page.getAnnotations().catch(() => []);
    const links = annotations
        .filter(a => a && a.subtype === 'Link' && a.url && urlImagenDirecta(a.url))
        .map(a => ({ y: a.rect && Number(a.rect[3]), url: urlImagenDirecta(a.url) }))
        .filter(x => Number.isFinite(x.y))
        .sort((a, b) => b.y - a.y)
        .map(x => x.url);
    return { text, links };
}

async function extraerTextoPdf(buffer) {
    try {
        if (!buffer || !Buffer.isBuffer(buffer) || !buffer.length) {
            return { texto: '', estado: 'sin_texto', caracteres: 0, paginas: 0 };
        }
        const datos = new Uint8Array(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
        const doc = await PDFJS.getDocument(datos);
        const paginas = doc.numPages;
        const paginasTexto = [];
        const filas = [];
        for (let i = 1; i <= paginas; i++) {
            const page = await doc.getPage(i);
            const { text, links } = await extraerPagina(page);
            paginasTexto.push(text);
            if (filas.length < MAX_FILAS_CATALOGO) {
                filas.push(...parsearFilasPagina(text, links).slice(0, MAX_FILAS_CATALOGO - filas.length));
            }
        }
        doc.destroy();
        const texto = limpiarTexto(paginasTexto.join('\n\n')).slice(0, MAX_TEXTO_POR_PDF);
        if (texto.replace(/\s/g, '').length < MIN_TEXTO_UTIL) {
            return { texto: '', estado: 'sin_texto', caracteres: 0, paginas, filas: [] };
        }
        return { texto, estado: 'ok', caracteres: texto.length, paginas, filas };
    } catch (e) {
        try {
            const datos = new Uint8Array(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
            const data = await pdfParse(datos);
            const texto = limpiarTexto(data && data.text).slice(0, MAX_TEXTO_POR_PDF);
            const paginas = (data && data.numpages) || 0;
            if (texto.replace(/\s/g, '').length < MIN_TEXTO_UTIL) {
                return { texto: '', estado: 'sin_texto', caracteres: 0, paginas, filas: [] };
            }
            return { texto, estado: 'ok', caracteres: texto.length, paginas, filas: [] };
        } catch (_) {
            return { texto: '', estado: 'error', caracteres: 0, paginas: 0, filas: [], errorExtraccion: String((e && e.message) || e).slice(0, 200) };
        }
    }
}

function aplicarExtraccion(item, extraccion) {
    const salida = { ...item };
    delete salida.textoExtraido;
    delete salida.filasCatalogo;
    salida.estadoExtraccion = extraccion.estado;
    salida.caracteres = extraccion.caracteres || 0;
    salida.paginas = extraccion.paginas || 0;
    salida.extraidoAt = extraccion.estado === 'ok' ? new Date().toISOString() : null;
    if (extraccion.errorExtraccion) salida.errorExtraccion = extraccion.errorExtraccion;
    else delete salida.errorExtraccion;
    if (extraccion.estado === 'ok') {
        salida.textoExtraido = extraccion.texto;
        if (Array.isArray(extraccion.filas) && extraccion.filas.length) salida.filasCatalogo = extraccion.filas;
    }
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

function formatearFilaContexto(fila) {
    const precio = fila.precio && fila.precio !== '#N/A' ? ` a ${String(fila.precio).replace(/\s+/g, ' ').trim()}` : '';
    const codigo = fila.codigo ? ` (código ${fila.codigo})` : '';
    const stock = fila.stock ? ` Stock: ${fila.stock}.` : '';
    return `${fila.descripcion || ''}${codigo}${precio}.${stock}`;
}

function armarContextoCatalogo(cfg) {
    const archivos = cfg && Array.isArray(cfg.archivos) ? cfg.archivos : [];
    const partes = [];
    let total = 0;
    for (const a of archivos) {
        if (!a || a.tipo !== 'pdf' || a.estadoExtraccion !== 'ok') continue;
        const filas = Array.isArray(a.filasCatalogo) ? a.filasCatalogo : [];
        const contenido = filas.length ? filas.map(formatearFilaContexto).join('\n') : a.textoExtraido;
        if (!contenido) continue;
        const resto = MAX_TEXTO_CONTEXTO - total;
        if (resto <= 0) break;
        const encabezado = `=== CATALOGO: ${nombreArchivoSeguro(a.nombre)} ===\n`;
        const chunk = (encabezado + contenido).slice(0, resto);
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
    if (/^(soy de|estoy en|vivo en|me queda|en|desde|de)\s+(?!(?:cuanto|cuesta|vale|precio|de que|que|cual|donde|tamaño|medida|capacidad|peso|litros?|kilos?|marca|presentacion|stock|hay|tenes|tiene|formato|volumen)\b)/.test(n) && n.length <= 45) return true;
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
    const system = `Sos el asistente de ventas mayoristas${nombreBot ? ' de ' + nombreBot : ''}. Respondé en español, de forma breve y cercana (máximo 6 líneas), usando EXCLUSIVAMENTE la informacion del CATALOGO y las PREGUNTAS FRECUENTES que te pasan. No inventes ni infieras precios, productos ni stock. Si la pregunta actual NOMBRA un producto (ej. "trapos?", "trapos de piso?", "tenes balde de 10 litros?"), buscá ese producto en el CATALOGO y NO lo interpretes como un seguimiento del producto anterior. La CONVERSACION RECIENTE solo se usa si la pregunta actual NO nombra ningun producto y es un seguimiento corto (por ejemplo "cuanto sale?", "y eso?", "cuanto pesa?", "tenes stock?"). Si aun asi el dato no aparece explicitamente en el CATALOGO, respondé exactamente: "No tengo ese dato en el catalogo, ¿quieres que te derive con una persona de nuestro equipo?"`;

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

const STOPWORDS_CATALOGO = new Set([
    'tenes', 'tiene', 'tienen', 'hay', 'cuanto', 'cuesta', 'vale', 'precio', 'precios', 'sale', 'salida',
    'de', 'del', 'la', 'las', 'el', 'los', 'un', 'una', 'unos', 'unas', 'por', 'para', 'con', 'sin', 'x',
    'es', 'son', 'que', 'cual', 'donde', 'como', 'me', 'lo', 'le', 'se', 'y', 'o', 'en', 'a', 'al',
    'stock', 'disponible', 'disponibilidad', 'producto', 'productos', 'catalogo', 'lista', 'quiero',
    'necesito', 'pedido', 'dame', 'pasame', 'mandame', 'llevo', 'eso', 'este', 'esta', 'ese', 'esa',
    'tamaño', 'medida', 'capacidad', 'peso', 'marca', 'presentacion', 'formato', 'volumen', 'nuevo', 'nueva',
    'litro', 'litros', 'lts', 'lts.', 'kilo', 'kilos', 'kg', 'kgs', 'grs', 'gramos', 'unidad', 'unidades', 'cm', 'mts',
    'suma', 'sumame', 'sumala', 'sumalo', 'sumar', 'agrega', 'agregame', 'agregala', 'agregalo', 'agregar',
    'anota', 'anotame', 'anotala', 'anotalo', 'pone', 'poneme', 'ponela', 'ponelo', 'mete', 'meteme', 'metele',
    'inclui', 'incluye', 'aniade', 'anadime', 'ok', 'dale', 'si', 'al', 'del', 'lo', 'la', 'el'
]);

const cacheImagenes = new Map();

function normalizarTokenProducto(w) {
    const t = norm(w);
    return (t.length >= 4 && t.endsWith('s') && !t.endsWith('ss')) ? t.slice(0, -1) : t;
}

function tokensProducto(text) {
    return norm(text).split(' ')
        .filter(w => w.length >= 2 && !STOPWORDS_CATALOGO.has(w) && !/^\d+$/.test(w))
        .map(normalizarTokenProducto);
}

function extraerTamanos(text) {
    const salida = [];
    const re = /(\d+(?:[.,]\d+)?)\s*(lts?|litros?|kgs?|kilos?|grs?|gramos?|cm|mts?|unidades?)/gi;
    let m;
    while ((m = re.exec(String(text || ''))) !== null) {
        const numero = m[1].replace(',', '.');
        const u = norm(m[2]).replace(/^litros?$/, 'lts').replace(/^kilos?$/, 'kg').replace(/^gramos?$/, 'grs');
        salida.push(`${numero}${u}`);
        salida.push(`${numero} ${u}`);
    }
    return [...new Set(salida)];
}

function formatearFila(fila) {
    const precio = fila.precio && fila.precio !== '#N/A' ? ` a ${String(fila.precio).replace(/\s+/g, ' ').trim()}` : ' (precio no disponible en el catálogo)';
    const codigo = fila.codigo ? ` (código ${fila.codigo})` : '';
    const stock = fila.stock ? ` Stock: ${fila.stock}.` : '';
    return `Tenemos ${fila.descripcion}${codigo}${precio}.${stock}`;
}

function buscarFilaProducto({ text, cfg, contextoPrevio }) {
    const archivos = Array.isArray(cfg && cfg.archivos) ? cfg.archivos : [];
    const filas = [];
    for (const a of archivos) {
        if (a && a.tipo === 'pdf' && a.estadoExtraccion === 'ok' && Array.isArray(a.filasCatalogo)) {
            filas.push(...a.filasCatalogo);
        }
    }
    if (!filas.length) return null;
    const contexto = Array.isArray(contextoPrevio) ? contextoPrevio : [];
    const ultimo = contexto.length ? contexto[contexto.length - 1] : null;
    const tamanos = extraerTamanos(text);
    let tokens = tokensProducto(text);
    const baseConsulta = ultimo && ultimo.producto
        ? tokensProducto(ultimo.producto)
        : (ultimo ? [...tokensProducto(ultimo.pregunta), ...tokensProducto(ultimo.respuesta)] : []);
    if (!tokens.some(t => t.length >= 4) && baseConsulta.length) {
        tokens = [...new Set([...baseConsulta, ...tokens])];
    }
    if (!tokens.length && tamanos.length && ultimo && ultimo.producto) {
        tokens = tokensProducto(ultimo.producto);
    }
    if (!tokens.length) return null;
    const evaluados = [];
    for (const fila of filas) {
        const nf = norm(fila.descripcion);
        if (!nf) continue;
        let score = 0;
        for (const token of tokens) {
            if (new RegExp(`(^|\\s)${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(nf)) {
                score += token.length >= 4 ? 2 : 1;
            }
        }
        const coincideTamano = tamanos.length ? tamanos.some(t => nf.includes(t)) : false;
        if (tamanos.length) {
            if (coincideTamano) score += 4;
            else if (/\b\d+(?:[.,]\d+)?\s*(?:lts?|litros?|kgs?|kilos?|grs?|gramos?|cm|mts?|unidades?)\b/i.test(nf)) score -= 3;
        }
        if (score >= 3) evaluados.push({ fila, score, coincideTamano });
    }
    if (!evaluados.length) return null;
    let candidatos = evaluados;
    if (tamanos.length) {
        const conTamano = evaluados.filter(e => e.coincideTamano);
        if (conTamano.length) {
            candidatos = conTamano;
        } else {
            // Si el catálogo no especifica tamaños para estos candidatos, no rechazar por tamaño.
            const algunoConTamano = evaluados.some(e => /\b\d+(?:[.,]\d+)?\s*(?:lts?|litros?|kgs?|kilos?|grs?|gramos?|cm|mts?|unidades?)\b/i.test(norm(e.fila.descripcion)));
            if (algunoConTamano) return null;
        }
    }
    candidatos.sort((a, b) => b.score - a.score);
    if (candidatos.length > 1 && candidatos[0].score === candidatos[1].score) return null;
    const fila = candidatos[0].fila;
    return { fila, texto: formatearFila(fila), imagenUrl: fila.imagenUrl || null };
}

async function verificarImagenDisponible(url) {
    if (!url) return false;
    if (cacheImagenes.has(url)) return cacheImagenes.get(url);
    let disponible = false;
    try {
        const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(5000) });
        disponible = res.ok && /^image\//i.test(res.headers.get('content-type') || '');
    } catch (_) {
        disponible = false;
    }
    cacheImagenes.set(url, disponible);
    if (cacheImagenes.size > 500) cacheImagenes.clear();
    return disponible;
}

async function responderDesdeCatalogoConImagen({ text, cfg, nombreBot, contextoPrevio, sock, jid }) {
    if (cfg && cfg.catalogoRespuestaHabilitada === false) return null;
    if (esMensajeNoCatalogo(text, cfg)) return null;
    const match = buscarFilaProducto({ text, cfg, contextoPrevio });
    if (match) {
        let imagenUrl = null;
        let sent = false;
        if (match.imagenUrl && sock && jid && await verificarImagenDisponible(match.imagenUrl)) {
            try {
                await sock.sendMessage(jid, { image: { url: match.imagenUrl }, caption: match.texto });
                imagenUrl = match.imagenUrl;
                sent = true;
            } catch (e) {
                console.error('[PdfCatalogService] Error enviando imagen del catalogo:', e.message);
            }
        }
        return { texto: match.texto, imagenUrl, sent, producto: match.fila.descripcion };
    }
    const texto = await responderDesdeCatalogo({ text, cfg, nombreBot, contextoPrevio });
    return texto ? { texto, imagenUrl: null, sent: false, producto: null } : null;
}

async function matchDeterministaCatalogo({ text, cfg, contextoPrevio }) {
    if (cfg && cfg.catalogoRespuestaHabilitada === false) return null;
    if (esMensajeNoCatalogo(text, cfg)) return null;
    return buscarFilaProducto({ text, cfg, contextoPrevio });
}

function sanitizarArchivosParaDashboard(archivos) {
    if (!Array.isArray(archivos)) return archivos;
    return archivos.map(a => {
        if (!a || a.tipo !== 'pdf') return a;
        const copia = { ...a };
        delete copia.textoExtraido;
        delete copia.filasCatalogo;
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
    responderDesdeCatalogoConImagen,
    matchDeterministaCatalogo,
    buscarFilaProducto,
    verificarImagenDisponible,
    sanitizarArchivosParaDashboard,
    PREVIEW_CARACTERES
};
