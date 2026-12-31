const OpenAI = require('openai');
const { getBotConfig } = require('./botConfigService');
const userService = require('./userService');
const orderService = require('./orderService');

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
    return /^(si|sii|sip|dale|ok|okay|bueno|de una|confirmo|confirmar|acepto|va|listo|perfecto|obvio)$/.test(n);
}
function isNegative(text) {
    const n = norm(text);
    return /^(no|nop|no gracias|negativo|ahora no|no quiero)$/.test(n);
}
function looksLikeCorrection(text) {
    const n = norm(text);
    return /(cambia|cambiar|agrega|agregar|saca|sacar|quita|quitar|mejor|en vez|en lugar|pero|mas|menos|otro|otra)/.test(n);
}
function looksLikeOrder(text) {
    const n = norm(text);
    if (!n) return false;
    if (/\d/.test(n)) return true;
    return /(quiero|necesito|pedido|llevo|encargo|mandame|pone|poneme|kilo|litro|unidad|unidades|bidon|bidones|jabon|detergente|cloro|suavizante|lavandina|ace|premium|pino)/i.test(text);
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

async function typing(sock, jid, menuController) {
    if (menuController && typeof menuController.sendPresenceTyping === 'function') {
        await menuController.sendPresenceTyping(sock, jid);
    } else {
        await sock.sendPresenceUpdate('composing', jid).catch(() => {});
        await new Promise(r => setTimeout(r, 1200));
    }
}

async function sendFiles(sock, jid, cfg, menuController) {
    const archivos = Array.isArray(cfg.archivos) ? cfg.archivos : [];
    for (const a of archivos.slice(0, 15)) {
        if (!a || !a.url) continue;
        const isPdf = (a.mimeType || '').includes('pdf') || /\.pdf(\?|$)/i.test(a.url) || a.tipo === 'pdf';
        try {
            await typing(sock, jid, menuController);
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

function getTelefonoDerivacion(cfg, aiCfg) {
    return String(cfg.telefonoDerivacion || (aiCfg && aiCfg.vendedor && aiCfg.vendedor.contactos && aiCfg.vendedor.contactos[0] && aiCfg.vendedor.contactos[0].telefono) || (aiCfg && aiCfg.vendedor && aiCfg.vendedor.telefono) || '').replace(/\D/g, '');
}

async function notifyDerivacion(sock, cfg, aiCfg, payload) {
    const tel = getTelefonoDerivacion(cfg, aiCfg);
    if (!tel) {
        console.error('[MayoristaFlow] Derivacion omitida: no hay telefono configurado');
        return false;
    }
    const jidV = tel.includes('@') ? tel : `${tel}@s.whatsapp.net`;
    const msg = `Nuevo pedido mayorista confirmado\nNegocio: ${payload.negocio}\nCliente: ${payload.nombre || '-'}\nTelefono: ${payload.telefono || '-'}\nLocalidad: ${payload.localidad || '-'}\nDNI: ${payload.dni || '-'}\nCP: ${payload.codigoPostal || '-'}\nDireccion: ${payload.direccion || '-'}\nVia cargo: ${payload.viaCargo ? 'SI' : 'NO'}\n\nPedido:\n${payload.pedido}`;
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

async function handleMayoristaMessage({ sock, jid, text, pushName, idCliente, stateService, aiConfig, menuController }) {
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

    if (tn === '0' || tn === 'cancelar' || tn === 'salir') {
        clearMayoristaFlow(stateService, jid);
        stateService.resetUserState(jid);
        return { handled: true, reply: 'Conversacion reiniciada. Escribi tu mensaje para comenzar.' };
    }

    if (!flow) {
        if (!triggerMatches(t, cfg)) return { handled: false };
        flow = { step: 'esperando_localidad', startedAt: Date.now() };
        setMayoristaFlow(stateService, jid, flow);
        const saludo = fmt(cfg.saludoPresentacion || 'Hola! Mi nombre es {nombreBot}. Â¿De quÃ© localidad sos?', { nombreBot });
        return { handled: true, reply: saludo };
    }

    if (flow.step === 'esperando_localidad') {
        const loc = findLocalidad(t, cfg.localidadesAtendidas || []);
        if (loc) {
            flow.step = 'esperando_nombre_atendida';
            flow.localidad = loc.nombre;
            flow.diasReparto = loc.diasReparto || '';
            flow.viaCargo = false;
            flow.datos = { localidad: loc.nombre };
            setMayoristaFlow(stateService, jid, flow);
            const msg = fmt(cfg.mensajeLocalidadAtendida || 'Perfecto, llegamos a {localidad}.', { nombreBot, localidad: loc.nombre, diasReparto: loc.diasReparto || '' });
            if (msg) { await typing(sock, jid, menuController); await sock.sendMessage(jid, { text: msg }).catch(() => {}); }
            await sendFiles(sock, jid, cfg, menuController);
            const pedir = fmt(cfg.mensajePedirDatosAtendida || 'Decime tu nombre para continuar.', { nombreBot, localidad: loc.nombre });
            return { handled: true, reply: pedir };
        }
        flow.step = 'esperando_decision_via_cargo';
        flow.localidadIntentada = t;
        setMayoristaFlow(stateService, jid, flow);
        return { handled: true, reply: cfg.mensajeNoAtendidaViaCargo || 'Por el momento no llegamos a esa localidad. Podemos enviar por VIA CARGO (a confirmar). Â¿Queres coordinar envio por VIA CARGO? Responde SI o NO.' };
    }

    if (flow.step === 'esperando_decision_via_cargo') {
        if (isAffirmative(t)) {
            flow.step = 'esperando_datos_via_cargo';
            flow.viaCargo = true;
            flow.datos = { localidad: flow.localidadIntentada || '' };
            setMayoristaFlow(stateService, jid, flow);
            const acepta = cfg.mensajeAceptaViaCargo || 'Perfecto, coordinamos por VIA CARGO (a confirmar).';
            const atendida = fmt(cfg.mensajeLocalidadAtendida || '', { nombreBot, localidad: flow.localidadIntentada || 'tu localidad', diasReparto: '' });
            if (acepta) { await typing(sock, jid, menuController); await sock.sendMessage(jid, { text: acepta }).catch(() => {}); }
            if (atendida) { await typing(sock, jid, menuController); await sock.sendMessage(jid, { text: atendida }).catch(() => {}); }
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
        return { handled: true, reply: cfg.mensajePedirPedido || 'Escribime tu pedido en un mensaje.' };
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
        return { handled: true, reply: cfg.mensajePedirPedido || 'Gracias. Escribime tu pedido en un mensaje.' };
    }

    if (flow.step === 'tomando_pedido') {
        if (!looksLikeOrder(t)) {
            const faq = findFaqAnswer(t, cfg.faqs || []);
            if (faq) return { handled: true, reply: faq };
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
        const resumen = await buildOrderSummary(t);
        flow.step = 'esperando_confirmacion';
        flow.resumenPedido = resumen;
        flow.pedidoTextoOriginal = t;
        setMayoristaFlow(stateService, jid, flow);
        const msg = fmt(cfg.mensajeResumenConfirmacion || 'Este es tu pedido:\n{resumen}\n\nÂ¿Lo confirmas? Responde SI para confirmar, o escribime que queres cambiar.', { resumen, nombre: (flow.datos && flow.datos.nombre) || '' });
        return { handled: true, reply: msg };
    }

    if (flow.step === 'esperando_confirmacion') {
        const decision = await classifyConfirmation(t, flow.resumenPedido || '');
        if (decision === 'confirm') {
            const negocio = ((await userService.getUserByIdCliente(idCliente).catch(() => null)) || {}).nombreCliente || idCliente;
            const resumen = flow.resumenPedido || flow.pedidoTextoOriginal || t;
            await guardarPedido(stateService, idCliente, jid, flow, resumen);
            const derivado = await notifyDerivacion(sock, cfg, aiCfg, {
                negocio,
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
        if (decision === 'change') {
            const resumen = await buildOrderSummary(t);
            flow.resumenPedido = resumen;
            flow.pedidoTextoOriginal = t;
            setMayoristaFlow(stateService, jid, flow);
            const msg = fmt(cfg.mensajeResumenConfirmacion || 'Este es tu pedido:\n{resumen}\n\nÂ¿Lo confirmas? Responde SI para confirmar, o escribime que queres cambiar.', { resumen });
            return { handled: true, reply: msg };
        }
        return { handled: true, reply: cfg.mensajeDudaConfirmacion || 'Â¿Lo confirmo asi? Responde SI para confirmar, o escribime que queres cambiar.' };
    }

    clearMayoristaFlow(stateService, jid);
    return { handled: false };
}

module.exports = { handleMayoristaMessage, getMayoristaFlow };





