const OpenAI = require('openai');
const { getBotConfig } = require('./botConfigService');
const orderService = require('./orderService');
const pdfCatalogService = require('./pdfCatalogService');
const jevMayoristaService = require('./jevMayoristaService');

let client = null;
function getClient() {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) return null;
    if (!client) client = new OpenAI({ apiKey });
    return client;
}

function norm(s) {
    return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function isAffirmative(text) {
    const n = norm(text);
    return /^(si|sii|sip|dale|ok|okay|bueno|de una|confirmo|confirmar|confirmado|acepto|va|listo|perfecto|obvio|correcto|claro|claro que si|esta bien|bueno dale|dale bueno|si bueno|bueno si|si dale|dale si|va bien|listo dale|perfecto dale|asi es|es asi|si correcto|correcto dale|de una dale)$/.test(n);
}
function isNegative(text) {
    const n = norm(text);
    return /^(no|nop|no gracias|negativo|ahora no|no quiero)$/.test(n);
}
function looksLikeCorrection(text) {
    const n = norm(text);
    return /(cambia|cambiar|agrega|agregar|saca|sacar|quita|quitar|mejor|en vez|en lugar|pero|mas|menos|otro|otra)/.test(n);
}
function esIndecision(text) {
    const n = norm(text);
    return /^(no se|nose|no sabr|mm+|eh+|um+|nada|ninguno|ninguna|ningun|espera|esperame|un momento|que|como|cual|donde|por que|para que|ayuda|ayudame|no entiendo|no entendi|repete|repeti|disculpa|perdon|ok|dale|hola|buenas|gracias|si|no)\b/.test(n);
}

function looksLikeOrder(text) {
    const n = norm(text);
    if (!n) return false;
    if (esIndecision(text)) return false;
    const esPreguntaCatalogo = /(cuanto|cuesta|vale|precio|de que|tamaño|medida|capacidad|peso|tenes|tiene|hay|stock|disponib|marca|presentacion|como es|que es|cual es)/;
    const verboPedido = /(quiero|necesito|pedido|llevo|encargo|mandame|pone|poneme|agrega|agregar|dame|pasame|anota)/;
    if (esPreguntaCatalogo.test(n) && !verboPedido.test(n)) return false;
    if (/\?/.test(text) && !verboPedido.test(n)) return false;
    const tieneCantidad = /\b\d+([.,]\d+)?\b/.test(n);
    const tieneProducto = /(litro|lts|kilo|kg|bidon|balde|unidad|unidades|caja|docena|botella|paquete|bolsa|grs|gramo|tarro|tacho|pote|tubo|rollo|saco|garrafa|damajuana|agua|destilada|jabon|detergente|cloro|suavizante|lavandina|ace|pino|premium|desengrasante|limpiador|escoba|trapo|papel|servilleta|toalla)/.test(n);
    if (tieneCantidad && tieneProducto) return true;
    return verboPedido.test(n) && n.length > 8;
}

function resumenPedidoInvalido(resumen, original) {
    const r = norm(resumen);
    if (!r) return true;
    if (/(no se ha proporcionado|no incluye un pedido|no hay pedido|sin pedido|proporciona|detalles del pedido|no especific|mensaje no incluye|informacion sobre el pedido|no se pued|no puedo identificar)/.test(r)) return true;
    if (!/\d/.test(r) && !/(quiero|necesito|llevo|pedido|agrega|agregar|mas|menos)/.test(r)) return true;
    return false;
}

function fmt(text, vars) {
    let out = String(text || '');
    for (const [k, v] of Object.entries(vars || {})) out = out.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v ?? ''));
    return out;
}

function getMayoristaFlow(stateService, jid) {
    return stateService.getMayoristaFlow(jid) || null;
}
function setMayoristaFlow(stateService, jid, flow) {
    stateService.setMayoristaFlow(jid, flow);
}
function clearMayoristaFlow(stateService, jid) {
    stateService.clearMayoristaFlow(jid);
}

function triggerMatches(text, cfg) {
    const n = norm(text);
    if (!n) return false;
    if (cfg.modoDisparador === 'cualquiera') return true;
    const frases = Array.isArray(cfg.frasesDisparadoras) ? cfg.frasesDisparadoras : [];
    return frases.some(f => {
        const nf = norm(f);
        if (!nf) return false;
        return n === nf || n.includes(nf) || (n.length >= 10 && nf.includes(n));
    });
}

function findLocalidad(text, localidades) {
    const n = norm(text);
    if (!n) return null;
    for (const loc of (Array.isArray(localidades) ? localidades : [])) {
        const nombre = loc && (loc.nombre || loc.localidad || loc);
        const nl = norm(nombre);
        if (!nl) continue;
        if (n === nl || n.includes(nl) || (n.length >= 6 && nl.includes(n))) return { nombre: String(nombre), diasReparto: (loc && (loc.diasReparto || loc.dias)) || '' };
    }
    return null;
}

function findFaqAnswer(text, faqs) {
    const n = norm(text);
    let best = null;
    let bestScore = 0;
    for (const faq of (Array.isArray(faqs) ? faqs : [])) {
        const q = norm(faq && faq.pregunta);
        const a = faq && faq.respuesta;
        if (!q || !a) continue;
        if (n === q || n.includes(q) || (n.length >= 10 && q.includes(n))) return a;
        const qWords = new Set(q.split(' ').filter(w => w.length > 2));
        const nWords = new Set(n.split(' ').filter(w => w.length > 2));
        let score = 0;
        for (const w of qWords) if (nWords.has(w)) score++;
        if (score > bestScore) { bestScore = score; best = a; }
    }
    return bestScore >= 2 ? best : null;
}

function extractLocalidadMencionada(text) {
    const m = String(text || '').match(/(?:env[ií]os?\s+a|lleg[aá]n\s+a|reparto\s+en|env[ií]o\s+a|hacen\s+env[ií]os?\s+a|venden\s+en|est[aá]n\s+en)\s+([a-zA-Z\u00e1\u00e9\u00ed\u00f3\u00fa\u00f1\s]{2,40})/i);
    if (!m) return '';
    return norm(m[1].split(/[.,;!?]|\b(?:y|o|tambi[eé]n|por|para)\b/i)[0]);
}

function heuristicIntencion(text, cfg) {
    const n = norm(text);
    const loc = findLocalidad(text, cfg.localidadesAtendidas || []);
    const mencionada = extractLocalidadMencionada(text);
    if (/(hola|buenas|buen dia|consulta|informacion|precio|precios|producto|productos|comprar|compra|mayorista|envio|envios|donde|estan|ubicacion|localidad|reparto|catalogo|lista| precio| cotizacion)/.test(n)) {
        return { accion: 'venta', localidad: loc ? loc.nombre : null, localidadMencionada: mencionada || null };
    }
    return { accion: 'otro', localidad: loc ? loc.nombre : null, localidadMencionada: mencionada || null };
}

async function clasificarIntencion(text, cfg) {
    const openai = getClient();
    if (!openai) return heuristicIntencion(text, cfg);
    const faqs = (Array.isArray(cfg.faqs) ? cfg.faqs : []).map((f, i) => `${i + 1}. P: ${f && f.pregunta || ''} | R: ${f && f.respuesta || ''}`).join('\n');
    const locs = (Array.isArray(cfg.localidadesAtendidas) ? cfg.localidadesAtendidas : []).map(l => `${l && (l.nombre || l.localidad || '')}${l && (l.diasReparto || l.dias) ? ' (' + (l.diasReparto || l.dias) + ')' : ''}`).join(', ');
    const pasos = [
        '1) Saludo y presentacion',
        '2) Preguntar de que localidad es el cliente',
        '3) Si la localidad es atendida: confirmar localidad y dias de reparto, enviar fotos/PDF, pedir nombre, tomar pedido, resumir y confirmar, guardar pedido, derivar',
        '4) Si la localidad NO es atendida: ofrecer VIA CARGO, si acepta pedir nombre, direccion, DNI, codigo postal y localidad, tomar pedido, resumir y confirmar, guardar pedido, derivar',
        '5) Preguntas frecuentes (FAQ) y derivacion a un asesor'
    ].join('\n');
    try {
        const r = await openai.chat.completions.create({
            model: 'gpt-4o-mini',
            temperature: 0,
            response_format: { type: 'json_object' },
            messages: [
                { role: 'system', content: 'Sos el clasificador comercial de un negocio mayorista. Analizá el mensaje de un cliente que llegó desde publicidad y devolvé SOLO un JSON con: {"accion":"faq|venta|saludo|otro","indice_faq":número o null,"localidad":"nombre de localidad mencionada o null","interes":true/false}. accion=faq si coincide con alguna pregunta frecuente aunque no sea literal; accion=venta si pregunta por envios, localidades, donde estan, precios, productos, quiere comprar o entra en algun paso de la secuencia de ventas; accion=saludo si saluda o muestra interes inicial sin pregunta concreta; accion=otro si no tiene relacion. No inventes datos que no esten en el mensaje.' },
                { role: 'user', content: `Mensaje del cliente: ${text}\n\nLocalidades atendidas: ${locs || '(ninguna configurada)'}\nPreguntas frecuentes:\n${faqs || '(ninguna)'}\nSecuencia de ventas:\n${pasos}` }
            ]
        }, { timeout: 15000 });
        const raw = r.choices?.[0]?.message?.content || '';
        const data = JSON.parse(raw);
        const accion = ['faq', 'venta', 'saludo', 'otro'].includes(data.accion) ? data.accion : 'otro';
        const idx = Number(data.indice_faq);
        return {
            accion,
            indice_faq: Number.isInteger(idx) && idx >= 1 ? idx : null,
            localidad: data.localidad ? norm(data.localidad) : null,
            localidadMencionada: null,
            interes: !!data.interes
        };
    } catch (e) {
        console.error('[MayoristaFlow] Error clasificando intencion:', e.message);
        return heuristicIntencion(text, cfg);
    }
}

async function classifyConfirmation(text, resumen) {
    if (isAffirmative(text) && !looksLikeCorrection(text)) return 'confirm';
    if (looksLikeCorrection(text)) return 'change';
    const n = norm(text);
    if (/(no|espera|todavia|falta)/.test(n) && !isAffirmative(text)) return 'change';
    const openai = getClient();
    if (!openai) return 'unclear';
    try {
        const r = await openai.chat.completions.create({
            model: 'gpt-4o-mini',
            temperature: 0,
            messages: [
                { role: 'system', content: 'Clasifica la respuesta del cliente sobre la confirmacion de un pedido. Responde SOLO una palabra: confirm, change o unclear. confirm = acepta claramente el pedido tal cual. change = quiere modificar/agregar/quitar/corregir. unclear = ambiguo.' },
                { role: 'user', content: `Resumen pendiente:\n${resumen}\n\nRespuesta del cliente: ${text}` }
            ]
        }, { timeout: 15000 });
        const out = norm(r.choices?.[0]?.message?.content || '');
        if (out.includes('confirm')) return 'confirm';
        if (out.includes('change')) return 'change';
        return 'unclear';
    } catch (e) {
        return 'unclear';
    }
}

async function buildOrderSummary(text) {
    const openai = getClient();
    if (!openai) return String(text || '').trim();
    try {
        const r = await openai.chat.completions.create({
            model: 'gpt-4o-mini',
            temperature: 0.2,
            messages: [
                { role: 'system', content: 'Sos un asistente de pedidos mayoristas. Extrae el pedido del mensaje y devolve un resumen corto y claro en texto plano, con una linea por item. Si algo es ambiguo, incluilo igual tal como lo dijo el cliente. No inventes productos.' },
                { role: 'user', content: text }
            ]
        }, { timeout: 20000 });
        return (r.choices?.[0]?.message?.content || text || '').trim();
    } catch (e) {
        return String(text || '').trim();
    }
}

function parseDatosViaCargo(text) {
    const raw = String(text || '').trim();
    const parts = raw.split(/[\n,;]+/).map(s => s.trim()).filter(Boolean);
    const labeled = {};
    for (const p of parts) {
        const m = p.match(/^(nombre|direccion|direcciÃ³n|dni|cp|codigo postal|cÃ³digo postal|localidad)\s*[:\-]\s*(.+)$/i);
        if (m) {
            const k = norm(m[1]).replace(/codigo postal/g, 'cp').replace(/direccion/g, 'direccion');
            labeled[k] = m[2].trim();
        }
    }
    const dni = labeled.dni || (raw.match(/\b\d{7,9}\b/) || [''])[0];
    const cp = labeled.cp || (raw.match(/\b(?:cp\s*)?([A-Za-z]?\d{4}[A-Za-z]{0,3})\b/i) || ['', ''])[1] || '';
    return {
        nombre: labeled.nombre || parts[0] || '',
        direccion: labeled.direccion || parts[1] || '',
        dni: dni,
        codigoPostal: cp,
        localidad: labeled.localidad || parts[4] || parts[parts.length - 1] || ''
    };
}

function missingViaCargo(datos) {
    const miss = [];
    if (!datos.nombre) miss.push('nombre');
    if (!datos.direccion) miss.push('direccion');
    if (!datos.dni) miss.push('DNI');
    if (!datos.codigoPostal) miss.push('codigo postal');
    if (!datos.localidad) miss.push('localidad');
    return miss;
}

const typingSessions = new Map();

async function sendPresence(sock, jid, presenceJid, type) {
    try {
        if (typeof sock.sendPresenceUpdate !== 'function') return;
        let target = presenceJid || jid;
        if (target && target.endsWith('@lid') && sock.signalRepository && sock.signalRepository.lidMapping && sock.signalRepository.lidMapping.getPNsForLIDs) {
            const pairs = await sock.signalRepository.lidMapping.getPNsForLIDs([target]).catch(() => null);
            const pn = pairs && pairs[0] && pairs[0].pn;
            if (pn) target = pn;
        }
        await sock.sendPresenceUpdate(type, target).catch(() => {});
        if (target !== jid) await sock.sendPresenceUpdate(type, jid).catch(() => {});
    } catch (e) {}
}

async function beginMayoristaTyping(sock, jid, presenceJid) {
    const espera = Math.max(4500, Number(process.env.TIEMPO_ESPERA_RESPUESTA) || 4500);
    const escribiendo = Math.max(4000, Number(process.env.TIEMPO_BOT_ESTA_ESCRIBIENDO) || 4000);
    await sendPresence(sock, jid, presenceJid, 'paused');
    await new Promise(r => setTimeout(r, espera));
    await sendPresence(sock, jid, presenceJid, 'composing');
    await new Promise(r => setTimeout(r, escribiendo));
}

async function keepTyping(sock, jid) {
    const session = typingSessions.get(jid);
    if (session) {
        await session.ready.catch(() => {});
        await sendPresence(sock, session.target, null, 'composing');
    } else {
        await beginMayoristaTyping(sock, jid, null);
        await sendPresence(sock, jid, null, 'composing');
    }
    await new Promise(r => setTimeout(r, 150));
    const actual = typingSessions.get(jid);
    if (actual) actual.lastSentAt = Date.now();
}

async function prepareReplyTyping(sock, jid) {
    const session = typingSessions.get(jid);
    const enRafaga = !!(session && session.lastSentAt && Date.now() - session.lastSentAt < 1200);
    await keepTyping(sock, jid);
    if (enRafaga) {
        const escribiendo = Math.max(3500, Number(process.env.TIEMPO_BOT_ESTA_ESCRIBIENDO) || 4000);
        const actual = typingSessions.get(jid);
        await sendPresence(sock, (actual && actual.target) || jid, null, 'composing');
        await new Promise(r => setTimeout(r, escribiendo));
        if (actual) actual.lastSentAt = Date.now();
    }
}

async function endMayoristaTyping(sock, jid) {
    const session = typingSessions.get(jid);
    if (!session) return;
    session.ended = true;
    if (session.timer) clearInterval(session.timer);
    typingSessions.delete(jid);
    await session.ready.catch(() => {});
    if (session.timer) clearInterval(session.timer);
    await sendPresence(sock, session.target, null, 'paused');
}

async function sendFiles(sock, jid, cfg, menuController) {
    const archivos = Array.isArray(cfg.archivos) ? cfg.archivos : [];
    for (const a of archivos.slice(0, 15)) {
        if (!a || !a.url) continue;
        const isPdf = (a.mimeType || '').includes('pdf') || /\.pdf(\?|$)/i.test(a.url) || a.tipo === 'pdf';
        try {
            await keepTyping(sock, jid);
            if (isPdf) {
                await sock.sendMessage(jid, { document: { url: a.url }, mimetype: a.mimeType || 'application/pdf', fileName: a.nombre || 'archivo.pdf' });
            } else {
                await sock.sendMessage(jid, { image: { url: a.url }, caption: a.nombre || '' });
            }
        } catch (e) {
            console.error('[MayoristaFlow] Error enviando archivo:', e.message);
        }
    }
}

const ERROR_DERIVACION = 'hubo un error al intentar derivar esta conversación, aguarda a que veamos este mensaje por favor';

function getTelefonosDerivacion(cfg, aiCfg) {
    const raw = [
        cfg && cfg.telefonoDerivacion,
        aiCfg && aiCfg.vendedor && aiCfg.vendedor.telefono,
        ...((aiCfg && aiCfg.vendedor && Array.isArray(aiCfg.vendedor.contactos) ? aiCfg.vendedor.contactos : []) || []).map(c => c && c.telefono)
    ];
    return [...new Set(raw.map(t => String(t || '').replace(/\D/g, '')).filter(Boolean))];
}

function getTelefonoDerivacion(cfg, aiCfg) {
    return getTelefonosDerivacion(cfg, aiCfg)[0] || '';
}

function esMensajeAutomatico(text) {
    const n = norm(text);
    if (!n) return false;
    return /(respuesta automatica|mensaje automatico|auto respuesta|automatic (reply|message)|automated (reply|message)|out of office|fuera de la oficina|fuera de servicio|mensaje de ausencia|estoy ausente|actualmente estoy ausente|estoy de vacaciones|de vacaciones hasta|no puedo responder en este momento|no estoy disponible en este momento|en este momento no puedo responder|volvere pronto|regresare pronto|i am away|i'm away|currently away|back soon|will be back)/.test(n);
}

async function notifyDerivacion(sock, cfg, aiCfg, payload) {
    const tel = getTelefonoDerivacion(cfg, aiCfg);
    if (!tel) {
        console.error('[MayoristaFlow] Derivacion omitida: no hay telefono configurado');
        return false;
    }
    const jidV = tel.includes('@') ? tel : `${tel}@s.whatsapp.net`;
    const msg = `Nuevo pedido mayorista confirmado\nCliente: ${payload.nombre || '-'}\nTelefono: ${payload.telefono || '-'}\nLocalidad: ${payload.localidad || '-'}\nDNI: ${payload.dni || '-'}\nCP: ${payload.codigoPostal || '-'}\nDireccion: ${payload.direccion || '-'}\nVia cargo: ${payload.viaCargo ? 'SI' : 'NO'}\n\nPedido:\n${payload.pedido}`;
    try {
        await sock.sendMessage(jidV, { text: msg });
        return true;
    } catch (e) {
        console.error('[MayoristaFlow] Error avisando derivacion:', e.message);
        return false;
    }
}

async function guardarPedido(stateService, idCliente, jid, flow, resumen) {
    const telefono = String(jid || '').split('@')[0];
    const datos = flow.datos || {};
    const notas = flow.viaCargo ? 'VIA CARGO' : 'Localidad atendida';
    await orderService.saveOrder(idCliente, jid, [], {
        nombre: datos.nombre || flow.nombre || '',
        localidad: datos.localidad || flow.localidad || '',
        dni: datos.dni || '',
        codigoPostal: datos.codigoPostal || '',
        direccion: datos.direccion || '',
        pedido: resumen,
        estado: 'Confirmado',
        notas,
        telefono: telefono,
        maskPhone: false
    });
}

async function iniciarConLocalidadAtendida({ sock, jid, cfg, menuController, stateService, flow, loc, nombreBot }) {
    flow.step = 'esperando_nombre_atendida';
    flow.localidad = loc.nombre;
    flow.diasReparto = loc.diasReparto || '';
    flow.viaCargo = false;
    flow.datos = { localidad: loc.nombre };
    setMayoristaFlow(stateService, jid, flow);
    const msg = fmt(cfg.mensajeLocalidadAtendida || 'Perfecto, llegamos a {localidad}.', { nombreBot, localidad: loc.nombre, diasReparto: loc.diasReparto || '' });
    if (msg) { await keepTyping(sock, jid); await sock.sendMessage(jid, { text: msg }).catch(() => {}); }
    await sendFiles(sock, jid, cfg, menuController);
    return { handled: true, reply: fmt(cfg.mensajePedirDatosAtendida || 'Decime tu nombre para continuar.', { nombreBot, localidad: loc.nombre }) };
}

function guardarTurnoCatalogo(stateService, jid, contextoPrevio, pregunta, respuesta, producto) {
    const turno = { pregunta, respuesta };
    if (producto) turno.producto = producto;
    stateService.setCatalogoContexto(jid, [...(Array.isArray(contextoPrevio) ? contextoPrevio : []), turno].slice(-3));
}

function esAgregarAlPedido(text) {
    const n = norm(text);
    return /\b(suma|sumame|sumala|sumalo|sumar|agrega|agregame|agregala|agregalo|agregar|anota|anotame|anotala|anotalo|pone|poneme|ponela|ponelo|mete|meteme|metele|inclui|incluye|aniade|anadime)\b/.test(n);
}

function extraerCantidadAgregada(text) {
    const n = norm(text);
    let m = n.match(/\b(\d{1,3})\s*(?:x|unidades?|cajas?|docenas?|bolsas?|botellas?|bidones?|baldes?|potes?|tarros?)\b/);
    if (m) return Math.max(1, Math.min(999, Number(m[1])));
    m = n.match(/^(?:ok|dale|si)?\s*(?:suma|sumame|sumala|sumalo|agrega|agregame|agregala|agregalo|anota|anotame|pone|poneme)\s+(?:me\s+)?(\d{1,3})\s+/);
    if (m) return Math.max(1, Math.min(999, Number(m[1])));
    return 1;
}

function formatearItem(item) {
    const cantidad = item.cantidad || 1;
    const codigo = item.codigo ? ` (código ${item.codigo})` : '';
    const precio = item.precio && item.precio !== '#N/A' ? ` a ${String(item.precio).replace(/\s+/g, ' ').trim()}` : '';
    return `${cantidad} x ${item.descripcion}${codigo}${precio}`;
}

function formatearListaPedido(items) {
    return (Array.isArray(items) ? items : []).map(i => `- ${i.texto || formatearItem(i)}`).join('\n');
}

function agregarItemAlPedido(flow, item) {
    const items = Array.isArray(flow.items) ? [...flow.items] : [];
    const existente = items.find(i => norm(i.descripcion) === norm(item.descripcion) && String(i.codigo || '') === String(item.codigo || ''));
    const agregado = item.texto || formatearItem(item);
    if (existente) {
        existente.cantidad = (existente.cantidad || 1) + (item.cantidad || 1);
        existente.texto = formatearItem(existente);
    } else {
        items.push({ ...item, cantidad: item.cantidad || 1, texto: agregado });
    }
    flow.items = items;
    return { items, agregado };
}

function replyAgregado({ agregado, items }) {
    const lista = formatearListaPedido(items);
    return `Listo, sumé ${agregado} a tu pedido.\n\nTu pedido hasta ahora:\n${lista}\n\n¿Queres sumar algo más? Si ya está completo, responde SI para confirmar.`;
}

async function intentarAgregarAlPedido({ t, cfg, stateService, jid, flow, sock, forzar }) {
    if (!forzar && !esAgregarAlPedido(t)) return null;
    const contextoPrevio = stateService.getCatalogoContexto(jid);
    const match = await pdfCatalogService.matchDeterministaCatalogo({ text: t, cfg, contextoPrevio });
    if (!match) return null;
    const cantidad = extraerCantidadAgregada(t);
    const { items, agregado } = agregarItemAlPedido(flow, {
        descripcion: match.fila.descripcion,
        codigo: match.fila.codigo,
        precio: match.fila.precio,
        cantidad
    });
    const reply = replyAgregado({ agregado, items });
    guardarTurnoCatalogo(stateService, jid, contextoPrevio, t, reply, match.fila.descripcion);
    setMayoristaFlow(stateService, jid, flow);
    return { handled: true, reply };
}

function replyIndecisionEnPedido({ cfg, flow }) {
    if (Array.isArray(flow.items) && flow.items.length) {
        return { handled: true, reply: `Tu pedido hasta ahora:\n${formatearListaPedido(flow.items)}\n\n¿Queres sumar algo más? Si ya está completo, responde SI para confirmar.` };
    }
    return { handled: true, reply: fmt(cfg.mensajePedirPedido || 'Escribime tu pedido en un mensaje.', { nombre_cliente: (flow.datos && flow.datos.nombre) || '', nombre: (flow.datos && flow.datos.nombre) || '' }) };
}

async function derivarConsultaSinMatch({ sock, jid, idCliente, pushName, cfg, aiCfg, flow, t }) {
    const tel = getTelefonoDerivacion(cfg, aiCfg);
    let derivado = false;
    if (tel) {
        try {
            const jidV = tel.includes('@') ? tel : `${tel}@s.whatsapp.net`;
            await sock.sendMessage(jidV, { text: `Consulta mayorista sin match FAQ\nNegocio: ${idCliente}\nCliente: ${pushName || (flow.datos && flow.datos.nombre) || '-'}\nTelefono: ${String(jid).split('@')[0]}\nMensaje: ${t}` });
            derivado = true;
        } catch (e) { console.error('[MayoristaFlow] Error derivando consulta:', e.message); }
    } else {
        console.error('[MayoristaFlow] Derivacion omitida: no hay telefono configurado');
    }
    return { handled: true, reply: derivado ? (cfg.mensajeFaqNoMatchDerivacion || 'Te voy a derivar con una persona de nuestro equipo para ayudarte.') : ERROR_DERIVACION };
}

async function responderCatalogoEnPedido({ sock, jid, cfg, nombreBot, stateService, t, permitirRutaJev }) {
    const faq = findFaqAnswer(t, cfg.faqs || []);
    if (faq) return { handled: true, reply: faq };
    const contextoPrevio = stateService.getCatalogoContexto(jid);
    const responder = async () => {
        const respuestaCatalogo = await pdfCatalogService.responderDesdeCatalogoConImagen({ text: t, cfg, nombreBot, contextoPrevio, sock, jid });
        if (respuestaCatalogo && respuestaCatalogo.texto) {
            guardarTurnoCatalogo(stateService, jid, contextoPrevio, t, respuestaCatalogo.texto, respuestaCatalogo.producto);
            return { handled: true, reply: respuestaCatalogo.texto, silentReply: !!respuestaCatalogo.sent };
        }
        return null;
    };
    const matchCatalogoPrevio = await pdfCatalogService.matchDeterministaCatalogo({ text: t, cfg, contextoPrevio });
    if (matchCatalogoPrevio) {
        const respuesta = await responder();
        if (respuesta) return respuesta;
    }
    if (permitirRutaJev) {
        const rutaJev = await jevMayoristaService.decidirRuta({ text: t, flowStep: 'tomando_pedido', cfg, contextoPrevio });
        if (rutaJev && rutaJev.ruta === 'DERIVAR') return null;
    }
    return await responder();
}

async function confirmarPedidoFinal({ sock, jid, pushName, idCliente, stateService, cfg, aiCfg, flow, resumen }) {
    await guardarPedido(stateService, idCliente, jid, flow, resumen);
    const derivado = await notifyDerivacion(sock, cfg, aiCfg, {
        nombre: (flow.datos && flow.datos.nombre) || pushName || '',
        telefono: String(jid || '').split('@')[0],
        localidad: (flow.datos && flow.datos.localidad) || flow.localidad || '',
        dni: (flow.datos && flow.datos.dni) || '',
        codigoPostal: (flow.datos && flow.datos.codigoPostal) || '',
        direccion: (flow.datos && flow.datos.direccion) || '',
        viaCargo: !!flow.viaCargo,
        pedido: resumen
    });
    clearMayoristaFlow(stateService, jid);
    stateService.resetUserState(jid);
    stateService.setSilencioAsesor(jid, 6 * 60 * 60);
    return { handled: true, reply: derivado ? (cfg.mensajeFinal || 'Ya derivamos tu pedido y lo estamos revisando para que este todo bien.') : ERROR_DERIVACION };
}

function intentDesdeRutaJev(ruta, text, cfg) {
    if (ruta === 'LOCALIDAD') {
        const locMencionada = extractLocalidadMencionada(text) || norm(text).replace(/^(soy de|estoy en|vivo en|me queda|en)\s+/, '');
        return { accion: 'otro', localidad: null, localidadMencionada: locMencionada || null };
    }
    if (ruta === 'VENTA') return { accion: 'venta', localidad: null, localidadMencionada: extractLocalidadMencionada(text) || null };
    if (ruta === 'CHARLA') return { accion: 'saludo', localidad: null, localidadMencionada: null };
    return null;
}

async function handleMensajeSinDisparador({ sock, jid, text, pushName, idCliente, stateService, cfg, aiCfg, menuController }) {
    const nombreBot = cfg.nombreBot || 'Jimena';
    const t = String(text || '').trim();
    const n = norm(t);

    const faqMatch = findFaqAnswer(t, cfg.faqs || []);
    if (faqMatch) return { handled: true, reply: faqMatch };

    const contextoPrevio = stateService.getCatalogoContexto(jid);
    const matchCatalogoPrevio = await pdfCatalogService.matchDeterministaCatalogo({ text: t, cfg, contextoPrevio });
    if (matchCatalogoPrevio) {
        const respuestaCatalogo = await pdfCatalogService.responderDesdeCatalogoConImagen({ text: t, cfg, nombreBot, contextoPrevio, sock, jid });
        if (respuestaCatalogo && respuestaCatalogo.texto) {
            guardarTurnoCatalogo(stateService, jid, contextoPrevio, t, respuestaCatalogo.texto, respuestaCatalogo.producto);
            return { handled: true, reply: respuestaCatalogo.texto, silentReply: !!respuestaCatalogo.sent };
        }
    }

    const rutaJev = await jevMayoristaService.decidirRuta({ text: t, flowStep: 'sin_flow', cfg, contextoPrevio });
    if (!rutaJev || rutaJev.ruta === 'CATALOGO') {
        const respuestaCatalogo = await pdfCatalogService.responderDesdeCatalogoConImagen({ text: t, cfg, nombreBot, contextoPrevio, sock, jid });
        if (respuestaCatalogo && respuestaCatalogo.texto) {
            guardarTurnoCatalogo(stateService, jid, contextoPrevio, t, respuestaCatalogo.texto, respuestaCatalogo.producto);
            return { handled: true, reply: respuestaCatalogo.texto, silentReply: !!respuestaCatalogo.sent };
        }
    }

    const locDirecta = findLocalidad(t, cfg.localidadesAtendidas || []);
    if (locDirecta) {
        const flow = { step: 'esperando_localidad', startedAt: Date.now() };
        return await iniciarConLocalidadAtendida({ sock, jid, cfg, menuController, stateService, flow, loc: locDirecta, nombreBot });
    }

    const intent = intentDesdeRutaJev(rutaJev && rutaJev.ruta, t, cfg) || await clasificarIntencion(t, cfg);

    if (intent.accion === 'faq' && intent.indice_faq) {
        const faq = (Array.isArray(cfg.faqs) ? cfg.faqs : [])[intent.indice_faq - 1];
        if (faq && faq.respuesta) return { handled: true, reply: faq.respuesta };
    }
    if (intent.accion === 'faq') {
        const faqPorIa = findFaqAnswer(t, cfg.faqs || []);
        if (faqPorIa) return { handled: true, reply: faqPorIa };
    }

    const locMencionada = intent.localidad || intent.localidadMencionada || extractLocalidadMencionada(t);
    if (locMencionada) {
        const locConfirmada = findLocalidad(locMencionada, cfg.localidadesAtendidas || []);
        if (locConfirmada) {
            const flow = { step: 'esperando_localidad', startedAt: Date.now() };
            return await iniciarConLocalidadAtendida({ sock, jid, cfg, menuController, stateService, flow, loc: locConfirmada, nombreBot });
        }
        const flow = { step: 'esperando_decision_via_cargo', localidadIntentada: locMencionada, startedAt: Date.now() };
        setMayoristaFlow(stateService, jid, flow);
        return { handled: true, reply: fmt(cfg.mensajeNoAtendidaViaCargo || 'Por el momento no llegamos a esa localidad. Podemos enviar por VIA CARGO (a confirmar). ¿Queres coordinar envio por VIA CARGO? Responde SI o NO.', { nombreBot, localidad: locMencionada }) };
    }

    if (intent.accion === 'venta' || intent.accion === 'saludo') {
        const flow = { step: 'esperando_localidad', startedAt: Date.now() };
        setMayoristaFlow(stateService, jid, flow);
        let saludo = fmt(cfg.saludoPresentacion || 'Hola! Mi nombre es {nombreBot}. ¿De qué localidad sos?', { nombreBot });
        if (/(donde|estan|ubicacion|localidades|reparto)/.test(n) && Array.isArray(cfg.localidadesAtendidas) && cfg.localidadesAtendidas.length) {
            const lista = cfg.localidadesAtendidas.map(l => `• ${(l && (l.nombre || l.localidad)) || ''}${l && (l.diasReparto || l.dias) ? ' (' + (l.diasReparto || l.dias) + ')' : ''}`).join('\n');
            saludo += `\n\nLocalidades con reparto:\n${lista}`;
            if (!/localidad/i.test(saludo)) saludo += '\n\n¿De qué localidad sos?';
        }
        return { handled: true, reply: saludo };
    }

    return { handled: true, reply: `Hola! Soy ${nombreBot}. ¿Te interesa comprar al por mayor? Contame qué estás buscando o de qué localidad sos.` };
}

async function handleMayoristaMessage({ sock, jid, text, pushName, idCliente, stateService, aiConfig, menuController, presenceJid }) {
    const botCfg = await getBotConfig(idCliente);
    const cfg = botCfg.mayorista_config || {};
    const aiCfg = botCfg.ai_config || aiConfig || {};
    let flow = getMayoristaFlow(stateService, jid);
    const nombreBot = cfg.nombreBot || 'Jimena';
    const t = String(text || '').trim();
    const tn = norm(t);

    if (stateService.getSilencioAsesor(jid)) {
        return { handled: true, reply: null };
    }

    const target = presenceJid || jid;
    const session = { target, timer: null, ready: null };
    session.ready = beginMayoristaTyping(sock, target, null).then(() => {
        if (typingSessions.get(jid) === session && !session.ended) {
            session.timer = setInterval(() => {
                if (typingSessions.get(jid) === session && !session.ended) void sendPresence(sock, target, null, 'composing');
            }, 2500);
        }
    });
    typingSessions.set(jid, session);

    if (tn === '0' || tn === 'cancelar' || tn === 'salir') {
        clearMayoristaFlow(stateService, jid);
        stateService.resetUserState(jid);
        if (stateService.clearCatalogoContexto) stateService.clearCatalogoContexto(jid);
        return { handled: true, reply: 'Conversacion reiniciada. Escribi tu mensaje para comenzar.' };
    }

    if (!flow) {
        if (!triggerMatches(t, cfg)) {
            return await handleMensajeSinDisparador({ sock, jid, text: t, pushName, idCliente, stateService, cfg, aiCfg, menuController });
        }
        flow = { step: 'esperando_localidad', startedAt: Date.now() };
        setMayoristaFlow(stateService, jid, flow);
        const saludo = fmt(cfg.saludoPresentacion || 'Hola! Mi nombre es {nombreBot}. Â¿De quÃ© localidad sos?', { nombreBot });
        return { handled: true, reply: saludo };
    }

    if (flow.step === 'esperando_localidad') {
        const loc = findLocalidad(t, cfg.localidadesAtendidas || []);
        if (loc) {
            return await iniciarConLocalidadAtendida({ sock, jid, cfg, menuController, stateService, flow, loc, nombreBot });
        }
        flow.step = 'esperando_decision_via_cargo';
        flow.localidadIntentada = t;
        setMayoristaFlow(stateService, jid, flow);
        return { handled: true, reply: fmt(cfg.mensajeNoAtendidaViaCargo || 'Por el momento no llegamos a esa localidad. Podemos enviar por VIA CARGO (a confirmar). Â¿Queres coordinar envio por VIA CARGO? Responde SI o NO.', { nombreBot, localidad: t }) };
    }

    if (flow.step === 'esperando_decision_via_cargo') {
        if (isAffirmative(t)) {
            flow.step = 'esperando_datos_via_cargo';
            flow.viaCargo = true;
            flow.datos = { localidad: flow.localidadIntentada || '' };
            setMayoristaFlow(stateService, jid, flow);
            const acepta = cfg.mensajeAceptaViaCargo || 'Perfecto, coordinamos por VIA CARGO (a confirmar).';
            const atendida = fmt(cfg.mensajeLocalidadAtendida || '', { nombreBot, localidad: flow.localidadIntentada || 'tu localidad', diasReparto: '' });
            if (acepta) { await keepTyping(sock, jid); await sock.sendMessage(jid, { text: acepta }).catch(() => {}); }
            if (atendida) { await keepTyping(sock, jid); await sock.sendMessage(jid, { text: atendida }).catch(() => {}); }
            await sendFiles(sock, jid, cfg, menuController);
            return { handled: true, reply: cfg.mensajePedirDatosViaCargo || 'Necesito estos datos: nombre, direccion, DNI, codigo postal y localidad.' };
        }
        if (isNegative(t) || tn.length > 0) {
            clearMayoristaFlow(stateService, jid);
            stateService.resetUserState(jid);
            return { handled: true, reply: cfg.mensajeRechazaViaCargo || 'Gracias por escribirnos. Cuando quieras, estamos a disposicion.' };
        }
    }

    if (flow.step === 'esperando_nombre_atendida') {
        flow.datos = { ...(flow.datos || {}), nombre: t, localidad: flow.localidad || (flow.datos || {}).localidad || '' };
        flow.step = 'tomando_pedido';
        setMayoristaFlow(stateService, jid, flow);
        return { handled: true, reply: fmt(cfg.mensajePedirPedido || 'Escribime tu pedido en un mensaje.', { nombre_cliente: (flow.datos && flow.datos.nombre) || '', nombre: (flow.datos && flow.datos.nombre) || '' }) };
    }

    if (flow.step === 'esperando_datos_via_cargo') {
        const datos = parseDatosViaCargo(t);
        if (!datos.localidad) datos.localidad = flow.localidadIntentada || (flow.datos && flow.datos.localidad) || '';
        const miss = missingViaCargo(datos);
        if (miss.length > 0) {
            flow.datosParciales = { ...(flow.datosParciales || {}), ...Object.fromEntries(Object.entries(datos).filter(([, v]) => v)) };
            setMayoristaFlow(stateService, jid, flow);
            return { handled: true, reply: `Me faltan estos datos: ${miss.join(', ')}. Enviamelos asi:\nNombre, direccion, DNI, codigo postal, localidad` };
        }
        flow.datos = datos;
        flow.step = 'tomando_pedido';
        setMayoristaFlow(stateService, jid, flow);
        return { handled: true, reply: fmt(cfg.mensajePedirPedido || 'Gracias. Escribime tu pedido en un mensaje.', { nombre_cliente: (flow.datos && flow.datos.nombre) || '', nombre: (flow.datos && flow.datos.nombre) || '' }) };
    }

    if (flow.step === 'tomando_pedido') {
        const argsConsulta = { sock, jid, cfg, nombreBot, stateService, t };
        const argsDerivacion = { sock, jid, idCliente, pushName, cfg, aiCfg, flow, t };
        const contextoPrevio = stateService.getCatalogoContexto(jid);
        const accionJev = await jevMayoristaService.decidirAccionPedido({ text: t, flowStep: 'tomando_pedido', items: flow.items, contextoPrevio, cfg });
        if (accionJev) {
            if (accionJev.accion === 'cerrar') {
                if (Array.isArray(flow.items) && flow.items.length) {
                    return await confirmarPedidoFinal({ sock, jid, pushName, idCliente, stateService, cfg, aiCfg, flow, resumen: formatearListaPedido(flow.items) });
                }
                return replyIndecisionEnPedido({ cfg, flow });
            }
            if (accionJev.accion === 'agregar') {
                const agregado = await intentarAgregarAlPedido({ t, cfg, stateService, jid, flow, sock, forzar: true });
                if (agregado) return agregado;
            } else if (accionJev.accion === 'indecision') {
                return replyIndecisionEnPedido({ cfg, flow });
            } else if (accionJev.accion === 'derivar') {
                return await derivarConsultaSinMatch(argsDerivacion);
            }
            const sinPedido = await responderCatalogoEnPedido({ ...argsConsulta, permitirRutaJev: false });
            return sinPedido || await derivarConsultaSinMatch(argsDerivacion);
        }
        const agregado = await intentarAgregarAlPedido({ t, cfg, stateService, jid, flow, sock });
        if (agregado) return agregado;
        if (isAffirmative(t) && Array.isArray(flow.items) && flow.items.length) {
            return await confirmarPedidoFinal({ sock, jid, pushName, idCliente, stateService, cfg, aiCfg, flow, resumen: formatearListaPedido(flow.items) });
        }
        let resumen = null;
        if (looksLikeOrder(t)) {
            const candidato = await buildOrderSummary(t);
            if (!resumenPedidoInvalido(candidato, t)) resumen = candidato;
        }
        if (!resumen) {
            if (esIndecision(t)) return replyIndecisionEnPedido({ cfg, flow });
            const sinPedido = await responderCatalogoEnPedido({ ...argsConsulta, permitirRutaJev: true });
            if (sinPedido) return sinPedido;
            return await derivarConsultaSinMatch(argsDerivacion);
        }
        if (Array.isArray(flow.items) && flow.items.length) {
            const { items, agregado } = agregarItemAlPedido(flow, { descripcion: resumen, texto: resumen, cantidad: 1 });
            const reply = replyAgregado({ agregado: resumen, items });
            setMayoristaFlow(stateService, jid, flow);
            return { handled: true, reply };
        }
        flow.step = 'esperando_confirmacion';
        flow.resumenPedido = resumen;
        flow.pedidoTextoOriginal = t;
        setMayoristaFlow(stateService, jid, flow);
        const msg = fmt(cfg.mensajeResumenConfirmacion || 'Este es tu pedido:\n{resumen}\n\nÂ¿Lo confirmas? Responde SI para confirmar, o escribime que queres cambiar.', { resumen, nombre: (flow.datos && flow.datos.nombre) || '' });
        return { handled: true, reply: msg };
    }

    if (flow.step === 'esperando_confirmacion') {
        let decision = null;
        if (!isAffirmative(t) && !isNegative(t)) {
            const decisionJev = await jevMayoristaService.decidirConfirmacion({ text: t, resumen: flow.resumenPedido || '' });
            if (decisionJev) decision = decisionJev.decision;
        }
        if (decision === 'add') {
            const agregado = await intentarAgregarAlPedido({ t, cfg, stateService, jid, flow, sock, forzar: true });
            if (agregado) {
                flow.resumenPedido = formatearListaPedido(flow.items);
                flow.pedidoTextoOriginal = [flow.pedidoTextoOriginal, t].filter(Boolean).join(' | ');
                setMayoristaFlow(stateService, jid, flow);
                return agregado;
            }
            decision = null;
        }
        const agregado = await intentarAgregarAlPedido({ t, cfg, stateService, jid, flow, sock });
        if (agregado) {
            flow.resumenPedido = formatearListaPedido(flow.items);
            flow.pedidoTextoOriginal = [flow.pedidoTextoOriginal, t].filter(Boolean).join(' | ');
            setMayoristaFlow(stateService, jid, flow);
            return agregado;
        }
        if (!decision) decision = await classifyConfirmation(t, flow.resumenPedido || '');
        if (decision === 'confirm') {
            const resumen = flow.resumenPedido || flow.pedidoTextoOriginal || t;
            if (resumenPedidoInvalido(resumen, flow.pedidoTextoOriginal || t)) {
                return { handled: true, reply: cfg.mensajeDudaConfirmacion || '¿Lo confirmo asi? Responde SI para confirmar, o escribime que queres cambiar.' };
            }
            return await confirmarPedidoFinal({ sock, jid, pushName, idCliente, stateService, cfg, aiCfg, flow, resumen });
        }
        if (decision === 'change') {
            if (!looksLikeCorrection(t) && !looksLikeOrder(t)) {
                return { handled: true, reply: cfg.mensajeDudaConfirmacion || '¿Lo confirmo asi? Responde SI para confirmar, o escribime que queres cambiar.' };
            }
            const resumenCandidato = await buildOrderSummary(t);
            if (resumenPedidoInvalido(resumenCandidato, t)) {
                return { handled: true, reply: cfg.mensajeDudaConfirmacion || '¿Lo confirmo asi? Responde SI para confirmar, o escribime que queres cambiar.' };
            }
            if (Array.isArray(flow.items) && flow.items.length) {
                const { items } = agregarItemAlPedido(flow, { descripcion: resumenCandidato, texto: resumenCandidato, cantidad: 1 });
                flow.resumenPedido = formatearListaPedido(items);
                flow.pedidoTextoOriginal = [flow.pedidoTextoOriginal, t].filter(Boolean).join(' | ');
                setMayoristaFlow(stateService, jid, flow);
                return { handled: true, reply: replyAgregado({ agregado: resumenCandidato, items }) };
            }
            const resumen = resumenCandidato;
            flow.resumenPedido = resumen;
            flow.pedidoTextoOriginal = t;
            setMayoristaFlow(stateService, jid, flow);
            const msg = fmt(cfg.mensajeResumenConfirmacion || 'Este es tu pedido:\n{resumen}\n\n¿Lo confirmas? Responde SI para confirmar, o escribime que queres cambiar.', { resumen, nombre: (flow.datos && flow.datos.nombre) || '' });
            return { handled: true, reply: msg };
        }
        return { handled: true, reply: cfg.mensajeDudaConfirmacion || 'Â¿Lo confirmo asi? Responde SI para confirmar, o escribime que queres cambiar.' };
    }

    clearMayoristaFlow(stateService, jid);
    return { handled: false };
}

module.exports = { handleMayoristaMessage, getMayoristaFlow, refreshMayoristaTyping: prepareReplyTyping, endMayoristaTyping, getTelefonosDerivacion, esMensajeAutomatico };





