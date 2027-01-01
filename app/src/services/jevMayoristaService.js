const jevService = require('./jevService');

const CRITERIA = {
    CATALOGO: 'El cliente pregunta por un producto, precio, stock o disponibilidad, o hace un seguimiento sobre un producto ya consultado (ej. "cuanto sale?", "y eso?"). Solo vale si CATALOGO PDF DISPONIBLE es SI.',
    LOCALIDAD: 'El cliente dice de qué localidad es o pregunta por localidades, días de reparto o envíos, sin mencionar un producto concreto.',
    VENTA: 'El cliente saluda o muestra interés inicial en comprar al por mayor, sin preguntar por un producto ni indicar localidad.',
    CHARLA: 'Saludo, agradecimiento o charla general sin intención comercial concreta.',
    PEDIDO: 'El cliente escribe un pedido concreto con productos y cantidades (números, kilos, litros, bidones).',
    DERIVAR: 'El cliente hace una consulta que NO es un pedido, NO puede responderse con el CATALOGO ni con las FAQ y debe pasar a un asesor.',
    REINICIAR: 'El cliente pide cancelar, salir o reiniciar la conversación.'
};

const RUTAS_POR_PASO = {
    sin_flow: ['CATALOGO', 'LOCALIDAD', 'VENTA', 'CHARLA', 'REINICIAR'],
    tomando_pedido: ['PEDIDO', 'CATALOGO', 'DERIVAR', 'REINICIAR']
};

function armarState({ text, flowStep, cfg, contextoPrevio }) {
    const locs = Array.isArray(cfg && cfg.localidadesAtendidas) ? cfg.localidadesAtendidas : [];
    const nombresLoc = locs.map(l => (l && (l.nombre || l.localidad || l)) || '').filter(Boolean).join(', ') || '(ninguna)';
    const archivos = Array.isArray(cfg && cfg.archivos) ? cfg.archivos : [];
    const conTexto = archivos.filter(a => a && a.tipo === 'pdf' && a.estadoExtraccion === 'ok').length;
    const faqs = Array.isArray(cfg && cfg.faqs) ? cfg.faqs.length : 0;
    const historial = Array.isArray(contextoPrevio) && contextoPrevio.length
        ? contextoPrevio.slice(-3).map(t => `Cliente: ${t && t.pregunta || ''} | Bot: ${t && t.respuesta || ''}`).join('\n')
        : '(ninguna)';
    return [
        `MENSAJE DEL CLIENTE: "${String(text || '').slice(0, 300)}"`,
        `PASO ACTUAL: ${flowStep || 'sin_flow'}`,
        `CONVERSACION RECIENTE (catalogo):\n${historial}`,
        `LOCALIDADES ATENDIDAS: ${nombresLoc}`,
        `CATALOGO PDF DISPONIBLE: ${conTexto > 0 ? 'SI (' + conTexto + ' archivos con texto)' : 'NO'}`,
        `FAQ CONFIGURADAS: ${faqs}`
    ].join('\n');
}

async function decidirRuta({ text, flowStep, cfg, contextoPrevio }) {
    const permitidas = RUTAS_POR_PASO[flowStep] || RUTAS_POR_PASO.sin_flow;
    const criteria = {};
    for (const key of permitidas) criteria[key] = CRITERIA[key];
    const state = armarState({ text, flowStep, cfg, contextoPrevio });
    const respuesta = await jevService.consultarJev(state, {
        ruta: {
            type: 'choice',
            instructions: 'Elegí UNA sola ruta para responder este mensaje. Si es un seguimiento sobre un producto ya hablado (por ejemplo "cuanto sale?"), elegí CATALOGO. No elijas CATALOGO si CATALOGO PDF DISPONIBLE es NO.',
            criteria
        }
    });
    const choice = jevService.obtenerChoice(respuesta, 'ruta');
    if (!choice || !criteria[choice.choice]) return null;
    const conf = Number(choice.confidence || 0);
    const umbral = choice.choice === 'DERIVAR' ? jevService.UMBRAL_CONFIANZA : jevService.UMBRAL_NAVEGACION;
    console.log(`[JevMayorista] ruta=${choice.choice} conf=${conf.toFixed(2)} paso=${flowStep || 'sin_flow'} | msg: "${String(text || '').slice(0, 120)}"`);
    if (conf < umbral) return null;
    return { ruta: choice.choice, confianza: conf };
}

async function decidirConfirmacion({ text, resumen }) {
    const state = [
        `RESUMEN DEL PEDIDO:\n${String(resumen || '').slice(0, 1500)}`,
        `RESPUESTA DEL CLIENTE: "${String(text || '').slice(0, 300)}"`
    ].join('\n\n');
    const criteria = {
        CONFIRMAR: 'El cliente acepta, aprueba o confirma el pedido tal cual (ej. "si", "bueno dale", "confirmo", "esta bien").',
        CAMBIAR: 'El cliente quiere corregir, agregar, quitar o reemplazar algo del pedido.',
        DUDA: 'El cliente no confirma ni pide un cambio concreto; está dudando o pide aclaración.'
    };
    const respuesta = await jevService.consultarJev(state, {
        decision: {
            type: 'choice',
            instructions: 'Elegí UNA decisión sobre el resumen del pedido según la respuesta del cliente. Ante duda o mensaje ambiguo, elegí DUDA.',
            criteria
        }
    });
    const choice = jevService.obtenerChoice(respuesta, 'decision');
    if (!choice || !criteria[choice.choice]) return null;
    const conf = Number(choice.confidence || 0);
    const mapa = { CONFIRMAR: 'confirm', CAMBIAR: 'change', DUDA: 'unclear' };
    console.log(`[JevMayorista] decision=${choice.choice} conf=${conf.toFixed(2)} | msg: "${String(text || '').slice(0, 120)}"`);
    if (conf < jevService.UMBRAL_CONFIANZA) return null;
    return { decision: mapa[choice.choice], confianza: conf };
}

module.exports = { decidirRuta, decidirConfirmacion };
