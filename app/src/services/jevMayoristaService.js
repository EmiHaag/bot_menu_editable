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

const CRITERIA_ACCION_PEDIDO = {
    CERRAR: 'El cliente da por terminado o confirma el pedido acumulado (ej. "si", "confirmo", "listo", "es todo", "nada mas", "mandalo", "esta bien"). Solo vale si ya hay productos en el pedido acumulado.',
    AGREGAR: 'El cliente quiere sumar uno o mas productos al pedido, incluso usando referencias al producto recien consultado (ej. "sumala al pedido", "agregame el de 9 litros", "sumame el agua destilada", "agregame 2 bidones").',
    CATALOGO: 'El cliente pregunta por un producto, precio, stock o disponibilidad, o hace un seguimiento sobre un producto ya consultado (ej. "tenes agua destilada?", "cuanto sale?", "de cuanto es de 1 litro?"), sin pedir sumarlo ni cerrar.',
    INDECISION: 'El cliente no especifica un pedido ni quiere cerrar: duda, mensaje ambiguo o incompleto (ej. "mm", "no se", "5", "?", "espera").',
    DERIVAR: 'El cliente hace una consulta que NO es un pedido, NO puede responderse con el CATALOGO ni con las FAQ y debe pasar a un asesor.'
};

const RUTAS_POR_PASO = {
    sin_flow: ['CATALOGO', 'LOCALIDAD', 'VENTA', 'CHARLA', 'REINICIAR'],
    tomando_pedido: ['PEDIDO', 'CATALOGO', 'DERIVAR', 'REINICIAR']
};

function armarState({ text, flowStep, cfg, contextoPrevio, pedidoAcumulado }) {
    const locs = Array.isArray(cfg && cfg.localidadesAtendidas) ? cfg.localidadesAtendidas : [];
    const nombresLoc = locs.map(l => (l && (l.nombre || l.localidad || l)) || '').filter(Boolean).join(', ') || '(ninguna)';
    const archivos = Array.isArray(cfg && cfg.archivos) ? cfg.archivos : [];
    const conTexto = archivos.filter(a => a && a.tipo === 'pdf' && a.estadoExtraccion === 'ok').length;
    const faqs = Array.isArray(cfg && cfg.faqs) ? cfg.faqs.length : 0;
    const historial = Array.isArray(contextoPrevio) && contextoPrevio.length
        ? contextoPrevio.slice(-3).map(t => `Cliente: ${t && t.pregunta || ''} | Bot: ${t && t.respuesta || ''}`).join('\n')
        : '(ninguna)';
    const partes = [
        `MENSAJE DEL CLIENTE: "${String(text || '').slice(0, 300)}"`,
        `PASO ACTUAL: ${flowStep || 'sin_flow'}`,
        `CONVERSACION RECIENTE (catalogo):\n${historial}`,
        `LOCALIDADES ATENDIDAS: ${nombresLoc}`,
        `CATALOGO PDF DISPONIBLE: ${conTexto > 0 ? 'SI (' + conTexto + ' archivos con texto)' : 'NO'}`,
        `FAQ CONFIGURADAS: ${faqs}`
    ];
    if (pedidoAcumulado) partes.push(`PEDIDO ACUMULADO:\n${String(pedidoAcumulado).slice(0, 1500)}`);
    return partes.join('\n');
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

async function decidirAccionPedido({ text, flowStep, items, contextoPrevio, cfg }) {
    const pedidoAcumulado = Array.isArray(items) && items.length
        ? items.map(i => i.texto || `- ${i.cantidad || 1} x ${i.descripcion || ''}`).join('\n')
        : '(ningun producto agregado todavia)';
    const state = armarState({ text, flowStep: flowStep || 'tomando_pedido', cfg, contextoPrevio, pedidoAcumulado });
    const respuesta = await jevService.consultarJev(state, {
        accion: {
            type: 'choice',
            instructions: 'Elegí UNA sola acción según el mensaje del cliente y el pedido acumulado. Ante duda, elegí INDECISION. No elijas CERRAR si no hay productos en el pedido acumulado.',
            criteria: CRITERIA_ACCION_PEDIDO
        },
        quiereCerrar: {
            type: 'noul',
            instructions: 'Probabilidad de que el cliente esté pidiendo cerrar, confirmar o finalizar el pedido acumulado.'
        }
    });
    const choice = jevService.obtenerChoice(respuesta, 'accion');
    if (!choice || !CRITERIA_ACCION_PEDIDO[choice.choice]) return null;
    const conf = Number(choice.confidence || 0);
    const umbral = (choice.choice === 'CERRAR' || choice.choice === 'INDECISION')
        ? jevService.UMBRAL_CONFIANZA
        : jevService.UMBRAL_NAVEGACION;
    console.log(`[JevMayorista] accion=${choice.choice} conf=${conf.toFixed(2)} paso=${flowStep || 'tomando_pedido'} | msg: "${String(text || '').slice(0, 120)}"`);
    if (conf < umbral) return null;
    const mapa = { CERRAR: 'cerrar', AGREGAR: 'agregar', CATALOGO: 'catalogo', INDECISION: 'indecision', DERIVAR: 'derivar' };
    return { accion: mapa[choice.choice], confianza: conf, quiereCerrar: jevService.obtenerNoul(respuesta, 'quiereCerrar') };
}

async function decidirConfirmacion({ text, resumen }) {
    const state = [
        `RESUMEN DEL PEDIDO:\n${String(resumen || '').slice(0, 1500)}`,
        `RESPUESTA DEL CLIENTE: "${String(text || '').slice(0, 300)}"`
    ].join('\n\n');
    const criteria = {
        CONFIRMAR: 'El cliente acepta, aprueba o confirma el pedido tal cual (ej. "si", "bueno dale", "confirmo", "esta bien").',
        AGREGAR: 'El cliente quiere sumar otro producto al pedido (ej. "sumame el agua destilada", "agregame 2 baldes", "sumala").',
        CAMBIAR: 'El cliente quiere corregir, quitar o reemplazar algo del pedido, sin agregar un producto nuevo.',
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
    const mapa = { CONFIRMAR: 'confirm', AGREGAR: 'add', CAMBIAR: 'change', DUDA: 'unclear' };
    console.log(`[JevMayorista] decision=${choice.choice} conf=${conf.toFixed(2)} | msg: "${String(text || '').slice(0, 120)}"`);
    if (conf < jevService.UMBRAL_CONFIANZA) return null;
    return { decision: mapa[choice.choice], confianza: conf };
}

module.exports = { decidirRuta, decidirAccionPedido, decidirConfirmacion };
