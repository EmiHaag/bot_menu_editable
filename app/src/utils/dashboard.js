require('dotenv').config();
// Also try loading .env from parent directory (for monorepo local dev)
require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '..', '.env') });
const express = require('express');
const bodyParser = require('body-parser');
const multer = require('multer');
const { MenuDbService } = require('../services/menuDbService');
const userService = require('../services/userService');
const {
    google
} = require('googleapis');

const orderService = require('../services/orderService');
const chatArchiveService = require('../services/chatArchiveService');
const botConfigService = require('../services/botConfigService');
const llmPromptService = require('../services/llmPromptService');
const calendarService = require('../services/googleCalendarService');
const aiUsageService = require('../services/aiUsageService');
const logService = require('../services/logService');
const { helpGuideCSS, helpGuideHTML, helpGuideJS } = require('./helpGuide');
const { askGemini } = require('./geminiHelper');
const { icon } = require('./icons');
const billingService = require('../services/billingService');

function parseHorariosJson(str) {
    try {
        const obj = str ? JSON.parse(str) : {};
        return obj && typeof obj === 'object' ? obj : {};
    } catch (e) {
        return {};
    }
}

class Dashboard {
    constructor() {
        this.services = {};
    }

    async initService(botId, spreadsheetId) {
        const cacheKey = `${botId}`;
        if (!this.services[cacheKey]) {
            this.services[cacheKey] = new MenuDbService({
                clientId: botId
            });
        }
        return this.services[cacheKey];
    }

    setupRoutes() {
        const router = express.Router();

        router.use(bodyParser.urlencoded({
            extended: true
        }));
        router.use(bodyParser.json());

        // Upload de imágenes del catálogo (memoria; se optimiza y se sube a Drive)
        const uploadImage = multer({
            storage: multer.memoryStorage(),
            limits: { fileSize: 15 * 1024 * 1024 } // 15 MB máx de entrada
        });

        // Middleware to get the correct service based on logged user and query param
        const getServiceInfo = async (req) => {
            const loggedUser = req.user;
            let botId = req.query.botId || (req.body && req.body.botId);

            // Si no es admin, forzar su propio botId
            if (loggedUser.idCliente !== 'admin') {
                botId = loggedUser.idCliente;
                const service = await this.initService(botId, loggedUser.spreadsheetId);
                return { service, botId, isAdmin: false };
            } else {
                // Es admin
                if (!botId) {
                    const activeClients = await userService.getActiveClients();
                    botId = activeClients.length > 0 ? activeClients[0].idCliente : 'default';
                }
                
                const allUsers = await userService.getUsers();
                const targetUser = allUsers.find(u => u.idCliente === botId);
                const service = await this.initService(botId, targetUser ? targetUser.spreadsheetId : process.env.SPREADSHEET_ID);
                return {
                    service,
                    botId,
                    isAdmin: true
                };
            }
        };

        // --- RUTAS DE ADMINISTRACIÓN DE CLIENTES ---
        
        // Subida de imágenes para un nodo del catálogo (solo plan premium)
        router.post('/api/upload-imagen', uploadImage.array('imagen', 10), async (req, res) => {
            try {
                const { service, botId } = await getServiceInfo(req);

                // Gate premium: solo comercios premium + suscripción activa
                const verificarPlanPremium = require('../services/planService').verificarPlanPremium;
                const esPremium = await verificarPlanPremium(botId).catch(() => false);
                if (!esPremium) {
                    return res.status(403).json({ success: false, error: 'Requiere plan premium' });
                }

                const files = req.files || [];
                if (files.length === 0) {
                    return res.status(400).json({ success: false, error: 'No se recibió ninguna imagen' });
                }

                // Optimizar (sharp): max 1280px, JPEG q<300KB
                const imageOptimizerService = require('../services/imageOptimizerService');
                const GoogleDriveService = require('../services/googleDriveService');
                const folderId = await GoogleDriveService.getOrCreateImagesFolder(botId);

                const subidas = [];
                for (const file of files) {
                    const buffer = await imageOptimizerService.optimizarImagen(file.buffer);
                    const originalName = file.originalname || 'imagen.jpg';
                    const ext = originalName.includes('.') ? originalName.split('.').pop() : 'jpg';
                    const filename = `${Date.now()}_${botId}_${subidas.length + 1}.${ext}`;

                    const subida = await GoogleDriveService.uploadFile(buffer, {
                        filename,
                        mimeType: 'image/jpeg',
                        parentFolderId: folderId
                    });
                    subidas.push({ url: subida.url, driveFileId: subida.fileId, size: subida.size });
                    console.log(`[Dashboard] Imagen subida para ${botId}: ${subida.fileId} (${subida.size} bytes)`);
                }

                res.json({ success: true, subidas });
            } catch (error) {
                console.error('[Dashboard] Error subiendo imagen:', error.message);
                res.status(500).json({ success: false, error: error.message });
            }
        });

        const uploadMayorista = multer({
            storage: multer.memoryStorage(),
            limits: { fileSize: 25 * 1024 * 1024, files: 15 }
        });
        const parseMayoristaUpload = (req, res, next) => {
            uploadMayorista.array('imagen', 15)(req, res, (err) => {
                if (!err) return next();
                console.error('[Dashboard] Error multer upload mayorista:', err.message);
                const msg = err.code === 'LIMIT_FILE_SIZE' ? 'Archivo demasiado grande (m\u00e1x 25 MB)'
                    : err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE' ? 'M\u00e1ximo 15 archivos por vez'
                    : err.message;
                return res.status(400).json({ success: false, error: msg });
            });
        };

        router.post('/api/upload-mayorista-archivo', parseMayoristaUpload, async (req, res) => {
            try {
                const botId = getBotIdFromReq(req);
                if (!assertBotAccess(req, botId)) {
                    return res.status(403).json({ success: false, error: 'Unauthorized' });
                }
                if (botId !== 'cli_854428ee') {
                    return res.status(403).json({ success: false, error: 'No disponible para este cliente' });
                }
                const files = Array.isArray(req.files) ? req.files : [];
                if (!files.length) return res.status(400).json({ success: false, error: 'No se recibi\u00f3 archivo' });
                const GoogleDriveService = require('../services/googleDriveService');
                const imageOptimizerService = require('../services/imageOptimizerService');
                const pdfCatalogService = require('../services/pdfCatalogService');
                const botCfg = await botConfigService.getBotConfig(botId);
                const actuales = Array.isArray(botCfg.mayorista_config && botCfg.mayorista_config.archivos) ? botCfg.mayorista_config.archivos : [];
                let fotos = actuales.filter(a => a.tipo !== 'pdf').length;
                let pdfs = actuales.filter(a => a.tipo === 'pdf').length;
                const folderId = await GoogleDriveService.getOrCreateImagesFolder(botId);
                const archivos = [];
                const errores = [];
                for (const file of files) {
                    const isPdf = file.mimetype === 'application/pdf' || /\.pdf$/i.test(file.originalname || '');
                    if (!isPdf && !/^image\//i.test(file.mimetype)) {
                        errores.push({ nombre: file.originalname, error: 'Solo se permiten fotos y PDF' });
                        continue;
                    }
                    if (isPdf && pdfs >= 5) { errores.push({ nombre: file.originalname, error: 'M\u00e1ximo 5 PDF' }); continue; }
                    if (!isPdf && fotos >= 10) { errores.push({ nombre: file.originalname, error: 'M\u00e1ximo 10 fotos' }); continue; }
                    try {
                        const buffer = isPdf ? file.buffer : await imageOptimizerService.optimizarImagen(file.buffer);
                        const ext = isPdf ? 'pdf' : 'jpg';
                        const filename = `mayorista_${Date.now()}_${Math.floor(Math.random() * 10000)}.${ext}`;
                        const subida = await GoogleDriveService.uploadFile(buffer, {
                            filename,
                            mimeType: isPdf ? 'application/pdf' : 'image/jpeg',
                            parentFolderId: folderId
                        });
                        let item = { url: isPdf ? GoogleDriveService.getPdfViewUrl(subida.fileId) : subida.url, driveFileId: subida.fileId, nombre: file.originalname || filename, tipo: isPdf ? 'pdf' : 'foto', mimeType: isPdf ? 'application/pdf' : 'image/jpeg' };
                        if (isPdf) {
                            const extraccion = await pdfCatalogService.extraerTextoPdf(buffer);
                            item = pdfCatalogService.aplicarExtraccion(item, extraccion);
                        }
                        archivos.push(item);
                        if (isPdf) pdfs++; else fotos++;
                    } catch (e) {
                        errores.push({ nombre: file.originalname, error: e.message });
                    }
                }
                let catalogo = null;
                if (archivos.length > 0) {
                    const cfgActual = botCfg.mayorista_config || {};
                    const todos = [...actuales, ...archivos];
                    catalogo = await pdfCatalogService.sincronizarCatalogo(botId, todos);
                    const guardados = await botConfigService.saveBotConfig(botId, {
                        ...botCfg,
                        mayorista_config: { ...cfgActual, ...(catalogo || {}), archivos: todos }
                    });
                    if (!guardados) console.error('[Dashboard] No se pudo persistir archivos mayoristas en bot_config');
                }
                res.json({ success: archivos.length > 0, archivos: pdfCatalogService.sanitizarArchivosParaDashboard(archivos), catalogoSheetUrl: catalogo && catalogo.catalogoSheetUrl, errores });
            } catch (error) {
                console.error('[Dashboard] Error subiendo archivo mayorista:', error.message);
                res.status(500).json({ success: false, error: error.message });
            }
        });

        router.post('/api/borrar-mayorista-archivo', uploadImage.none(), async (req, res) => {
            try {
                const botId = getBotIdFromReq(req);
                if (!assertBotAccess(req, botId)) {
                    return res.status(403).json({ success: false, error: 'Unauthorized' });
                }
                if (botId !== 'cli_854428ee') {
                    return res.status(403).json({ success: false, error: 'No disponible para este cliente' });
                }
                const ident = String(req.body && (req.body.driveFileId || req.body.url) || '');
                const match = ident.match(/\/d\/([a-zA-Z0-9_-]+)/);
                const driveFileId = (req.body && req.body.driveFileId) || (match && match[1]) || '';
                if (!driveFileId) return res.status(400).json({ success: false, error: 'Falta driveFileId' });
                const GoogleDriveService = require('../services/googleDriveService');
                const pdfCatalogService = require('../services/pdfCatalogService');
                const ok = await GoogleDriveService.deleteFile(driveFileId);
                if (!ok) return res.status(500).json({ success: false, error: 'No se pudo borrar de Drive' });
                const botCfg = await botConfigService.getBotConfig(botId);
                const cfg = botCfg.mayorista_config || {};
                let catalogo = null;
                if (Array.isArray(cfg.archivos) && cfg.archivos.length) {
                    cfg.archivos = cfg.archivos.filter(a => {
                        const m = String(a.url || '').match(/\/d\/([a-zA-Z0-9_-]+)/);
                        const id = a.driveFileId || (m && m[1]) || '';
                        return id !== driveFileId;
                    });
                    catalogo = await pdfCatalogService.sincronizarCatalogo(botId, cfg.archivos);
                    await botConfigService.saveBotConfig(botId, { ...botCfg, mayorista_config: { ...cfg, ...(catalogo || {}) } });
                }
                res.json({ success: true, catalogoSheetUrl: catalogo && catalogo.catalogoSheetUrl });
            } catch (error) {
                console.error('[Dashboard] Error borrando archivo mayorista:', error.message);
                res.status(500).json({ success: false, error: error.message });
            }
        });

        router.get('/api/mayorista-pdf-texto', async (req, res) => {
            try {
                const botId = getBotIdFromReq(req);
                if (!assertBotAccess(req, botId)) return res.status(403).json({ error: 'Unauthorized' });
                if (botId !== 'cli_854428ee') return res.status(403).json({ error: 'No disponible para este cliente' });
                const driveFileId = String(req.query.driveFileId || '');
                const pdfCatalogService = require('../services/pdfCatalogService');
                const botCfg = await botConfigService.getBotConfig(botId);
                const archivos = (botCfg.mayorista_config && botCfg.mayorista_config.archivos) || [];
                const item = archivos.find(a => a && a.driveFileId === driveFileId);
                if (!item || item.tipo !== 'pdf') return res.status(404).json({ error: 'PDF no encontrado' });
                res.json({
                    nombre: item.nombre || 'PDF',
                    estadoExtraccion: item.estadoExtraccion || 'sin_texto',
                    caracteres: item.caracteres || 0,
                    extraidoAt: item.extraidoAt || null,
                    errorExtraccion: item.errorExtraccion || null,
                    texto: String(item.textoExtraido || '').slice(0, pdfCatalogService.PREVIEW_CARACTERES),
                    truncado: String(item.textoExtraido || '').length > pdfCatalogService.PREVIEW_CARACTERES
                });
            } catch (error) {
                console.error('[Dashboard] Error leyendo texto de PDF mayorista:', error.message);
                res.status(500).json({ error: error.message });
            }
        });

        router.post('/api/reprocesar-mayorista-pdf', async (req, res) => {
            try {
                const botId = getBotIdFromReq(req);
                if (!assertBotAccess(req, botId)) return res.status(403).json({ success: false, error: 'Unauthorized' });
                if (botId !== 'cli_854428ee') return res.status(403).json({ success: false, error: 'No disponible para este cliente' });
                const driveFileId = String(req.body && req.body.driveFileId || '');
                if (!driveFileId) return res.status(400).json({ success: false, error: 'Falta driveFileId' });
                const pdfCatalogService = require('../services/pdfCatalogService');
                const botCfg = await botConfigService.getBotConfig(botId);
                const cfg = botCfg.mayorista_config || {};
                const archivos = Array.isArray(cfg.archivos) ? cfg.archivos : [];
                const idx = archivos.findIndex(a => a && a.driveFileId === driveFileId && a.tipo === 'pdf');
                if (idx === -1) return res.status(404).json({ success: false, error: 'PDF no encontrado' });
                const extraccion = await pdfCatalogService.reprocesarPdfDesdeDrive(driveFileId);
                archivos[idx] = pdfCatalogService.aplicarExtraccion(archivos[idx], extraccion);
                const catalogo = await pdfCatalogService.sincronizarCatalogo(botId, archivos);
                await botConfigService.saveBotConfig(botId, {
                    ...botCfg,
                    mayorista_config: { ...cfg, ...(catalogo || {}), archivos }
                });
                res.json({
                    success: true,
                    archivo: pdfCatalogService.sanitizarArchivosParaDashboard([archivos[idx]])[0],
                    catalogoSheetUrl: catalogo && catalogo.catalogoSheetUrl
                });
            } catch (error) {
                console.error('[Dashboard] Error reprocesando PDF mayorista:', error.message);
                res.status(500).json({ success: false, error: error.message });
            }
        });

        // Borra una imagen de Drive (al quitar una imagen subida recién en el modal,
        // antes de guardar el nodo; las ya guardadas se borran al guardar vía updateNode)
        router.post('/api/borrar-imagen', async (req, res) => {
            try {
                const { botId } = await getServiceInfo(req);
                const verificarPlanPremium = require('../services/planService').verificarPlanPremium;
                const esPremium = await verificarPlanPremium(botId).catch(() => false);
                if (!esPremium) {
                    return res.status(403).json({ success: false, error: 'Requiere plan premium' });
                }

                const driveFileId = req.body.driveFileId;
                if (!driveFileId) {
                    return res.status(400).json({ success: false, error: 'Falta driveFileId' });
                }

                const GoogleDriveService = require('../services/googleDriveService');
                const ok = await GoogleDriveService.deleteFile(driveFileId);
                res.json({ success: ok });
            } catch (error) {
                console.error('[Dashboard] Error borrando imagen de Drive:', error.message);
                res.status(500).json({ success: false, error: error.message });
            }
        });

        router.get('/admin', async (req, res) => {
            if (req.user.idCliente !== 'admin') return res.status(403).send('Acceso denegado');
            
            try {
                const clients = await userService.getUsers();
                const filteredClients = clients.filter(c => c.idCliente !== 'admin');
                const bannerHtml = req.query.tokensReset
                    ? '<div style="margin-top:16px;padding:12px 16px;border-radius:8px;background:#ecfdf5;color:#059669;border:1px solid #a7f3d0;font-weight:600;">Tokens del cliente reseteados a 0.</div>'
                    : (req.query.audioReset
                        ? '<div style="margin-top:16px;padding:12px 16px;border-radius:8px;background:#ecfdf5;color:#059669;border:1px solid #a7f3d0;font-weight:600;">Uso de transcripción de audios del cliente reseteado a 0.</div>'
                        : '');
                
                let rowsHtml = filteredClients.map(client => `
                    <tr>
                        <td>${client.idCliente}</td>
                        <td>${client.nombreCliente}</td>
                        <td>${client.user}</td>
                        <td>${client.activo ? '<span style="color: green">Activo</span>' : '<span style="color: red">Inactivo</span>'}</td>
                        <td>${client.plan === 'premium' ? '<span style="display:inline-block;padding:2px 10px;border-radius:12px;background:#ecfdf5;color:#059669;font-weight:700;font-size:11px;">Premium</span>' : '<span style="display:inline-block;padding:2px 10px;border-radius:12px;background:#f1f5f9;color:#64748b;font-weight:600;font-size:11px;">Estándar</span>'}</td>
                        <td><small>${client.spreadsheetId}</small></td>
                        <td style="white-space:nowrap;">
                            <a href="/app/?botId=${client.idCliente}" class="btn-action btn-action-blue" title="Ver Menú">${icon('eye', 'w-4 h-4 inline')} Menú</a>
                            <a href="/app/pedidos/${client.idCliente}" target="_blank" class="btn-action btn-action-green" title="Ver Pedidos">${icon('documentText', 'w-4 h-4 inline')} Pedidos</a>
                            <button onclick="openPlanModal('${client.idCliente}', '${client.plan === 'premium' ? 'premium' : 'estandar'}')" class="btn-action btn-action-blue" title="Cambiar plan">${icon('cog6Tooth', 'w-4 h-4 inline')} Plan</button>
                            <button onclick="resetTokens('${client.idCliente}')" class="btn-action btn-action-blue" title="Resetear tokens IA">${icon('arrowPath', 'w-4 h-4 inline')} Tokens</button>
                            <button onclick="resetAudio('${client.idCliente}')" class="btn-action btn-action-blue" title="Resetear uso de transcripción de audios">${icon('arrowPath', 'w-4 h-4 inline')} Audio</button>
                            <button onclick="deleteClient('${client.idCliente}')" class="btn-action btn-action-red" title="Borrar cliente">${icon('xCircle', 'w-4 h-4 inline')} Borrar</button>
                        </td>
                    </tr>
                `).join('');

                res.send(`
                    <html>
                    <head>
                        <title>Panel de Administración - Bots</title>
                        <meta name="viewport" content="width=device-width, initial-scale=1.0">
                        <style>
                            :root {
                                --primary-color: #00bc7d;
                                --bg-white: #ffffff;
                                --bg-box: #fbfbfb;
                                --border-color: #e7e3e4;
                                --text-main: #333;
                                --error-color: #dc3545;
                            }
                            body { font-family: 'Segoe UI', sans-serif; margin: 40px; background: var(--bg-white); }
                            .header { display: flex; flex-wrap: wrap; margin-right: -15px; margin-left: -15px; }
                            table { width: 100%; border-collapse: collapse; margin-top: 20px; }
                            th, td { padding: 12px; border: 1px solid var(--border-color); text-align: left; }
                            th { background: var(--bg-box); }
                            .btn { padding: 10px 18px; text-decoration: none; border-radius: 6px; cursor: pointer; font-weight: 600; font-size: 13px; transition: all .15s ease; display: inline-flex; align-items: center; gap: 6px; }
                            .btn:hover { opacity: .85; }
                            .btn-green { background: var(--primary-color); color: white; border: none; }
                            .btn-outline { background: white; color: #555; border: 1px solid var(--border-color); }
                            .btn-outline:hover { background: #f5f5f5; }
                            .btn-action { padding: 5px 10px; border-radius: 5px; text-decoration: none; border: 1px solid; font-size: 12px; font-weight: 500; cursor: pointer; transition: all .15s ease; display: inline-flex; align-items: center; gap: 4px; }
                            .btn-action:hover { opacity: .8; }
                            .btn-action-blue { background: #eff6ff; color: #2563eb; border-color: #bfdbfe; }
                            .btn-action-green { background: #ecfdf5; color: #059669; border-color: #a7f3d0; }
                            .btn-action-red { background: #fef2f2; color: #dc2626; border-color: #fecaca; }
                            .modal { display: none; position: fixed; z-index: 100; left: 0; top: 0; width: 100%; height: 100%; background: rgba(0,0,0,0.4); }
                            .modal-content { background: white; margin: 10% auto; padding: 30px; width: 400px; border-radius: 12px; }
                            .form-group { margin-bottom: 15px; }
                            .form-group label { display: block; margin-bottom: 5px; font-weight: bold; }
                            .form-group input { width: 100%; padding: 10px; border: 1px solid var(--border-color); border-radius: 6px; box-sizing: border-box; }
                        @media (max-width: 768px) {
                            body { margin: 16px; }
                            .header { flex-direction: column; align-items: stretch; gap: 12px; }
                            .header > div { justify-content: center; }
                            .header .btn { width: 100%; text-align: center; box-sizing: border-box; }
                            .table-wrap { overflow-x: auto; -webkit-overflow-scrolling: touch; }
                            table { font-size: 12px; min-width: 600px; }
                            th, td { padding: 8px 6px; white-space: nowrap; }
                            .modal-content { width: 95% !important; margin: 5% auto; padding: 20px; box-sizing: border-box; }
                            .form-group input { font-size: 16px; }
                        }
                        </style>
                    </head>
                    <body>
                        ${bannerHtml}
                        <div class="header">
                            <div style="display: flex; align-items: center; gap: 15px; flex-wrap: wrap;">
                                <a href="/" style="display:block;"><img src="/img/wamenu_logo_name.png" alt="WaMenu" style="width:100%;max-width:8em;height:auto;object-fit:contain;"></a>
                                <h2>Administración de Clientes</h2>
                            </div>
                            <div style="display: flex; gap: 8px; flex-wrap: wrap;">
                                <button onclick="document.getElementById('addClientModal').style.display='block'" class="btn btn-green">${icon('plus', 'w-4 h-4 inline')} Nuevo Cliente</button>
                                <a href="/app/admin/logs" class="btn btn-outline">${icon('clipboardDocumentList', 'w-4 h-4 inline')} Logs</a>
                                <a href="/app/admin/events" class="btn btn-outline">${icon('user', 'w-4 h-4 inline')} Eventos</a>
                                <a href="/app/admin/prompts" class="btn btn-outline">${icon('sparkles', 'w-4 h-4 inline')} Prompts IA</a>
                                <a href="/app/" class="btn btn-outline">${icon('arrowLeft', 'w-4 h-4 inline')} Editor</a>
                            </div>
                        </div>

                        <div class="table-wrap">
                        <table>
                            <thead>
                                <tr>
                                    <th>ID Cliente</th>
                                    <th>Nombre</th>
                                    <th>Usuario</th>
                                    <th>Estado</th>
                                    <th>Plan</th>
                                    <th>Spreadsheet ID</th>
                                    <th>Acciones</th>
                                </tr>
                            </thead>
                            <tbody>
                                ${rowsHtml}
                            </tbody>
                        </table>
                        </div>

                            <div style="margin-top: 30px; padding-top: 20px; border-top: 2px solid #e7e3e4;">
                            <h3>${icon('cog6Tooth', 'w-4 h-4 inline')} Configuración General</h3>
                            <div style="display: flex; align-items: center; gap: 12px; margin-top: 12px; flex-wrap: wrap;">
                                <label style="font-weight: 600;">Precio Plan Estándar ($):</label>
                                <input type="number" id="precioInput" style="padding: 8px 12px; border: 1px solid #ccc; border-radius: 6px; width: 120px; font-size: 1rem;">
                                <button onclick="savePrice()" class="btn btn-green">Guardar</button>
                                <span id="priceStatus" style="font-size: 0.85rem; color: #888;"></span>
                            </div>
                        </div>

                        <div id="addClientModal" class="modal">
                            <div class="modal-content">
                                <h3>Crear Nuevo Cliente</h3>
                                <form action="/app/admin/create-client" method="POST">
                                    <div class="form-group">
                                        <label>ID Cliente (ej: pizzeriajuan):</label>
                                        <input type="text" name="idCliente" required>
                                    </div>
                                    <div class="form-group">
                                        <label>Nombre del Negocio:</label>
                                        <input type="text" name="nombreCliente" required>
                                    </div>
                                    <div class="form-group">
                                        <label>Usuario Login:</label>
                                        <input type="text" name="user" required>
                                    </div>
                                    <div class="form-group">
                                        <label>Contraseña Login:</label>
                                        <input type="password" name="password" required>
                                    </div>
                                    <div style="display: flex; gap: 10px;">
                                        <button type="submit" class="btn btn-green" style="flex: 1">Crear</button>
                                        <button type="button" onclick="document.getElementById('addClientModal').style.display='none'" class="btn" style="flex: 1; border: 1px solid #ccc">Cancelar</button>
                                    </div>
                                </form>
                            </div>
                        </div>

                        <div id="planModal" class="modal">
                            <div class="modal-content">
                                <h3>Cambiar Plan del Cliente</h3>
                                <form action="/app/admin/update-plan" method="POST">
                                    <div class="form-group">
                                        <label>ID Cliente:</label>
                                        <input type="text" id="planClientId" name="idCliente" readonly>
                                    </div>
                                    <div class="form-group">
                                        <label>Plan:</label>
                                        <select id="planSelect" name="plan" style="width:100%;padding:10px;border:1px solid var(--border-color);border-radius:6px;">
                                            <option value="estandar">Estándar</option>
                                            <option value="premium">Premium</option>
                                        </select>
                                    </div>
                                    <div style="display: flex; gap: 10px;">
                                        <button type="submit" class="btn btn-green" style="flex: 1">Guardar</button>
                                        <button type="button" onclick="document.getElementById('planModal').style.display='none'" class="btn" style="flex: 1; border: 1px solid #ccc">Cancelar</button>
                                    </div>
                                </form>
                            </div>
                        </div>

                        <script>
                            fetch('/api/config').then(function(r){return r.json()}).then(function(d){
                                document.getElementById('precioInput').value = d.precioEstandar;
                            });
                            function savePrice() {
                                var val = document.getElementById('precioInput').value;
                                var payload = {};
                                if (val) payload.precio_estandar = Number(val);
                                fetch('/api/config', {
                                    method: 'POST',
                                    headers: {'Content-Type': 'application/json'},
                                    body: JSON.stringify(payload)
                                }).then(function(r){return r.json()}).then(function(){
                                    document.getElementById('priceStatus').innerHTML = '${icon('checkCircle', 'w-4 h-4 inline text-green-400')} Guardado';
                                    setTimeout(function(){document.getElementById('priceStatus').textContent = '';}, 3000);
                                });
                            }
                            function openPlanModal(id, plan) {
                                document.getElementById('planClientId').value = id;
                                document.getElementById('planSelect').value = plan;
                                document.getElementById('planModal').style.display = 'block';
                            }
                            function deleteClient(id) {
                                if (confirm('¿Seguro que deseas borrar al cliente ' + id + '? Se eliminará su acceso.')) {
                                    window.location.href = '/app/admin/delete-client/' + id;
                                }
                            }
                            function resetTokens(id) {
                                if (confirm('¿Resetear el consumo de tokens IA de ' + id + '? Su contador volverá a 0.')) {
                                    var form = document.createElement('form');
                                    form.method = 'POST';
                                    form.action = '/app/admin/reset-tokens/' + id;
                                    document.body.appendChild(form);
                                    form.submit();
                                }
                            }
                            function resetAudio(id) {
                                if (confirm('¿Resetear el uso de transcripción de audios de ' + id + '? Su contador volverá a 0.')) {
                                    var form = document.createElement('form');
                                    form.method = 'POST';
                                    form.action = '/app/admin/reset-audio/' + id;
                                    document.body.appendChild(form);
                                    form.submit();
                                }
                            }
                        </script>
                    </body>
                    </html>
                `);
            } catch (error) {
                console.error('Error admin panel:', error);
                res.status(500).send('Error loading admin panel');
            }
        });

        router.post('/admin/create-client', async (req, res) => {
            if (req.user.idCliente !== 'admin') return res.status(403).send('Acceso denegado');
            const { idCliente, nombreCliente, user, password } = req.body;

            try {
                // 1. Registrar la config del bot (fila en `bots`) con el nombre del negocio
                await botConfigService.saveBotConfig(idCliente, {
                    bot_type: 'CARRITO',
                    calendar_config: {},
                    ai_config: {},
                    menu_config: {},
                    audio_config: {}
                });
                await require('../services/menuDbService').sql`
                    UPDATE bots SET nombre_negocio = ${nombreCliente || ''} WHERE id_cliente = ${idCliente}
                `;

                // 2. Crear el nodo root del menú en SQL
                const { MenuDbService } = require('../services/menuDbService');
                const menuSvc = new MenuDbService({ clientId: idCliente });
                await menuSvc.initializeClientSheet();
                await menuSvc.clearCache();

                // 3. Crear Spreadsheet de Pedidos para el cliente (pedidos siguen en Sheets)
                await orderService.createPedidosSpreadsheet(idCliente);

                // 4. Agregar a la lista de usuarios maestra
                await userService.addUser({
                    idCliente,
                    nombreCliente,
                    user,
                    password,
                    spreadsheetId: ''
                });

                res.redirect('/app/admin?success=1');
            } catch (error) {
                console.error('Error creating client:', error);
                res.status(500).send('Error al crear el cliente: ' + error.message);
            }
        });

        router.get('/admin/delete-client/:id', async (req, res) => {
            if (req.user.idCliente !== 'admin') return res.status(403).send('Acceso denegado');
            const id = req.params.id;

            try {
                // 1. Borrar de la lista de usuarios maestra
                await userService.deleteUser(id);

                // 2. Borrar suscripción y facturas
                await billingService.deleteSuscripcionByIdCliente(id);

                // 3. Borrar menú y config del bot en SQL
                await require('../services/menuDbService').sql`
                    DELETE FROM menu_nodos WHERE comercio_id = ${id}
                `;
                await require('../services/menuDbService').sql`
                    DELETE FROM bots WHERE id_cliente = ${id}
                `;

                // 4. Borrar spreadsheet de Pedidos (pedidos siguen en Sheets)
                await orderService.deletePedidosSpreadsheet(id);
                await chatArchiveService.deleteChatSpreadsheet(id);

                res.redirect('/app/admin?deleted=1');
            } catch (error) {
                console.error('Error deleting client:', error);
                res.status(500).send('Error al borrar el cliente');
            }
        });

        router.post('/admin/update-plan', async (req, res) => {
            if (req.user.idCliente !== 'admin') return res.status(403).send('Acceso denegado');
            const { idCliente, plan } = req.body;
            if (!idCliente) return res.status(400).send('Falta idCliente');

            try {
                await userService.updatePlan(idCliente, plan);
                require('../services/planService').invalidarPlanPremium(idCliente);
                res.redirect('/app/admin?planUpdated=1');
            } catch (error) {
                console.error('Error updating plan:', error);
                res.status(500).send('Error al actualizar el plan');
            }
        });

        router.post('/admin/reset-tokens/:id', async (req, res) => {
            if (req.user.idCliente !== 'admin') return res.status(403).send('Acceso denegado');
            const id = req.params.id;
            if (!id) return res.status(400).send('Falta idCliente');

            try {
                const result = await aiUsageService.resetTokens(id);
                if (!result.ok) return res.status(500).send('No se pudieron resetear los tokens');
                res.redirect('/app/admin?tokensReset=1');
            } catch (error) {
                console.error('Error resetting tokens:', error);
                res.status(500).send('Error al resetear los tokens');
            }
        });

        router.post('/admin/reset-audio/:id', async (req, res) => {
            if (req.user.idCliente !== 'admin') return res.status(403).send('Acceso denegado');
            const id = req.params.id;
            if (!id) return res.status(400).send('Falta idCliente');

            try {
                const result = await aiUsageService.resetAudioUsage(id);
                if (!result.ok) return res.status(500).send('No se pudo resetear el uso de audios');
                res.redirect('/app/admin?audioReset=1');
            } catch (error) {
                console.error('Error resetting audio usage:', error);
                res.status(500).send('Error al resetear el uso de audios');
            }
        });

        // Ruta para abrir la hoja de pedidos de un cliente
        router.get('/pedidos/:clientId', async (req, res) => {
            try {
                let sheetId = await orderService.getPedidosSpreadsheetId(req.params.clientId);
                if (!sheetId) {
                    sheetId = await orderService.createPedidosSpreadsheet(req.params.clientId);
                }
                if (sheetId) {
                    return res.redirect(`https://docs.google.com/spreadsheets/d/${sheetId}`);
                }
                res.status(500).send('No se pudo crear la hoja de pedidos.');
            } catch (error) {
                console.error('Error al obtener hoja de pedidos:', error);
                res.status(500).send('Error al obtener la hoja de pedidos.');
            }
        });

        // --- VISOR DE LOGS (Solo admin) ---
        const adminViewerStyle = `
            <style>
                body { font-family: 'Segoe UI', sans-serif; margin: 24px; background: #fafafa; }
                .topbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 18px; }
                .topbar h2 { margin: 0; }
                .filters { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; background: #fff; border: 1px solid #e7e3e4; border-radius: 10px; padding: 10px 12px; margin-bottom: 14px; }
                .filters select, .filters input { padding: 6px 10px; border: 1px solid #ccc; border-radius: 6px; font-size: 13px; }
                .filters .btn { padding: 7px 14px; border: none; border-radius: 6px; background: #0f6b4f; color: #fff; cursor: pointer; font-size: 13px; font-weight: 600; }
                table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #e7e3e4; border-radius: 10px; overflow: hidden; }
                th, td { padding: 9px 10px; border-bottom: 1px solid #f0eeee; text-align: left; vertical-align: top; }
                th { background: #f5f5f5; font-size: 12px; text-transform: uppercase; letter-spacing: 0.4px; color: #555; }
                td { font-size: 13px; }
                .badge { display: inline-block; padding: 2px 8px; border-radius: 20px; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.3px; }
                .badge-info { background: #e0f2fe; color: #0369a1; }
                .badge-warning { background: #fef3c7; color: #92400e; }
                .badge-error { background: #fee2e2; color: #b91c1c; }
                .msg { max-width: 520px; word-break: break-word; font-family: Consolas, monospace; font-size: 12px; color: #333; }
                .meta { max-width: 320px; word-break: break-word; font-family: Consolas, monospace; font-size: 11px; color: #888; }
                .user { font-weight: 600; color: #0f6b4f; }
                .time { white-space: nowrap; color: #666; font-size: 12px; }
                .empty { text-align: center; padding: 30px; color: #888; }
                .back { text-decoration: none; color: #0f6b4f; font-weight: 600; font-size: 13px; }
            </style>
        `;
        const adminViewerJs = `
            <script src="/js/robot-logo.js"></script>
            <script>
                function drawPage() {
                    if (window.__drawDone) return;
                    window.__drawDone = true;
                    var c = document.getElementById('logo');
                    if (c && window.drawRobot) drawRobot('logo');
                }
                drawPage();
            </script>
        `;

        router.get('/admin/logs', async (req, res) => {
            if (req.user.idCliente !== 'admin') return res.status(403).send('Acceso denegado');
            res.send(`
                <html>
                <head>
                    <title>Visor de Logs - Administración</title>
                    <meta name="viewport" content="width=device-width, initial-scale=1.0">
                    ${adminViewerStyle}
                </head>
                <body>
                    <div class="topbar">
                        <div style="display:flex; align-items:center; gap:12px;">
                            <canvas id="logo" width="200" height="200" style="width:44px; height:44px;"></canvas>
                            <h2>${icon('clipboardDocumentList', 'w-4 h-4 inline')} Visor de Logs del Sistema</h2>
                        </div>
                        <div style="display:flex; gap:8px;">
                            <a href="/app/admin/events" class="btn" style="padding:8px 14px; border:1px solid #ccc; border-radius:6px; text-decoration:none; color:#333; font-size:13px;">${icon('user', 'w-4 h-4 inline')} Eventos de Usuarios</a>
                            <a href="/app/admin" class="btn" style="padding:8px 14px; border:1px solid #ccc; border-radius:6px; text-decoration:none; color:#333; font-size:13px;">${icon('arrowLeft', 'w-4 h-4 inline')} Volver al Panel</a>
                        </div>
                    </div>

                    <div class="filters">
                        <select id="fLevel">
                            <option value="">Todas las criticidades</option>
                            <option value="info">Info</option>
                            <option value="warning">Warning</option>
                            <option value="error">Error</option>
                        </select>
                        <select id="fCategory">
                            <option value="">Todas las categorías</option>
                            <option value="system">system</option>
                            <option value="bot">bot</option>
                            <option value="auth">auth</option>
                            <option value="billing">billing</option>
                            <option value="suscripcion">suscripcion</option>
                            <option value="console">console</option>
                        </select>
                        <select id="fUser"><option value="">Todos los usuarios</option></select>
                        <input type="text" id="fSearch" placeholder="Buscar en mensaje / usuario / categoría..." style="flex:1; min-width:200px;">
                        <button class="btn" onclick="loadLogs()">Filtrar</button>
                        <span id="countLabel" style="font-size:12px; color:#888;"></span>
                    </div>

                    <div style="overflow-x:auto;">
                    <table>
                        <thead>
                            <tr>
                                <th>Fecha</th>
                                <th>Criticidad</th>
                                <th>Categoría</th>
                                <th>Usuario</th>
                                <th>Mensaje</th>
                                <th>Detalle</th>
                            </tr>
                        </thead>
                        <tbody id="logsBody">
                            <tr><td colspan="6" class="empty">Cargando logs...</td></tr>
                        </tbody>
                    </table>
                    </div>

                    <script>
                        var autoTimer = null;
                        function fmtTime(iso) {
                            if (!iso) return '-';
                            var d = new Date(iso);
                            if (isNaN(d.getTime())) return iso;
                            return d.toLocaleDateString('es-AR') + ' ' + d.toLocaleTimeString('es-AR');
                        }
                        function badge(level) {
                            var cls = level === 'error' ? 'badge-error' : level === 'warning' ? 'badge-warning' : 'badge-info';
                            var txt = (level === 'warning' ? 'warning' : level) || 'info';
                            return '<span class="badge ' + cls + '">' + txt + '</span>';
                        }
                        function metaHtml(m) {
                            if (!m) return '—';
                            try {
                                var s = typeof m === 'string' ? m : JSON.stringify(m);
                                return '<span class="meta">' + s.slice(0, 400) + '</span>';
                            } catch(e) { return '—'; }
                        }
                        function escapeHtml(s) {
                            return String(s == null ? '' : s).replace(/[&<>"']/g, function(c) {
                                return { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c];
                            });
                        }
                        function loadLogs() {
                            var params = new URLSearchParams();
                            var level = document.getElementById('fLevel').value;
                            var category = document.getElementById('fCategory').value;
                            var user = document.getElementById('fUser').value;
                            var search = document.getElementById('fSearch').value.trim();
                            if (level) params.set('level', level);
                            if (category) params.set('category', category);
                            if (user) params.set('userId', user);
                            if (search) params.set('search', search);
                            fetch('/api/admin/logs?' + params.toString())
                                .then(function(r) { return r.json(); })
                                .then(function(data) {
                                    if (data.users && document.getElementById('fUser').options.length <= 1) {
                                        var sel = document.getElementById('fUser');
                                        data.users.forEach(function(u) {
                                            var o = document.createElement('option');
                                            o.value = u; o.textContent = u;
                                            sel.appendChild(o);
                                        });
                                    }
                                    var tbody = document.getElementById('logsBody');
                                    document.getElementById('countLabel').textContent = data.logs.length + ' registro(s)';
                                    if (!data.logs.length) {
                                        tbody.innerHTML = '<tr><td colspan="6" class="empty">No se encontraron logs con los filtros aplicados.</td></tr>';
                                        return;
                                    }
                                    tbody.innerHTML = data.logs.map(function(l) {
                                        return '<tr>' +
                                            '<td class="time">' + fmtTime(l.created_at) + '</td>' +
                                            '<td>' + badge(l.level) + '</td>' +
                                            '<td>' + escapeHtml(l.category) + '</td>' +
                                            '<td class="user">' + (l.user_id ? escapeHtml(l.user_id) : '—') + '</td>' +
                                            '<td class="msg">' + escapeHtml(l.message) + '</td>' +
                                            '<td>' + metaHtml(l.meta) + '</td>' +
                                            '</tr>';
                                    }).join('');
                                })
                                .catch(function(err) {
                                    document.getElementById('logsBody').innerHTML = '<tr><td colspan="6" class="empty">Error cargando logs (¿sesión expirada?).</td></tr>';
                                });
                        }
                        document.getElementById('fSearch').addEventListener('keydown', function(e) { if (e.key === 'Enter') loadLogs(); });
                        document.getElementById('fLevel').addEventListener('change', loadLogs);
                        document.getElementById('fCategory').addEventListener('change', loadLogs);
                        document.getElementById('fUser').addEventListener('change', loadLogs);
                        var visible = true;
                        document.addEventListener('visibilitychange', function() {
                            visible = !document.hidden;
                            if (visible) { loadLogs(); clearInterval(autoTimer); autoTimer = setInterval(loadLogs, 10000); }
                        });
                        loadLogs();
                        autoTimer = setInterval(loadLogs, 10000);
                    </script>
                    ${adminViewerJs}
                </body>
                </html>
            `);
        });

        router.get('/admin/events', async (req, res) => {
            if (req.user.idCliente !== 'admin') return res.status(403).send('Acceso denegado');
            res.send(`
                <html>
                <head>
                    <title>Eventos de Usuarios - Administración</title>
                    <meta name="viewport" content="width=device-width, initial-scale=1.0">
                    ${adminViewerStyle}
                </head>
                <body>
                    <div class="topbar">
                        <div style="display:flex; align-items:center; gap:12px;">
                            <canvas id="logo" width="200" height="200" style="width:44px; height:44px;"></canvas>
                            <h2>${icon('user', 'w-4 h-4 inline')} Visor de Eventos del Dashboard</h2>
                        </div>
                        <div style="display:flex; gap:8px;">
                            <a href="/app/admin/logs" class="btn" style="padding:8px 14px; border:1px solid #ccc; border-radius:6px; text-decoration:none; color:#333; font-size:13px;">${icon('clipboardDocumentList', 'w-4 h-4 inline')} Logs del Sistema</a>
                            <a href="/app/admin" class="btn" style="padding:8px 14px; border:1px solid #ccc; border-radius:6px; text-decoration:none; color:#333; font-size:13px;">${icon('arrowLeft', 'w-4 h-4 inline')} Volver al Panel</a>
                        </div>
                    </div>

                    <div class="filters">
                        <select id="fUser"><option value="">Todos los usuarios</option></select>
                        <select id="fAction"><option value="">Todas las acciones</option></select>
                        <input type="text" id="fSearch" placeholder="Buscar en mensaje / entidad / usuario..." style="flex:1; min-width:200px;">
                        <button class="btn" onclick="loadEvents()">Filtrar</button>
                        <span id="countLabel" style="font-size:12px; color:#888;"></span>
                    </div>

                    <div style="overflow-x:auto;">
                    <table>
                        <thead>
                            <tr>
                                <th>Fecha</th>
                                <th>Usuario</th>
                                <th>Acción</th>
                                <th>Entidad</th>
                                <th>Mensaje</th>
                                <th>IP</th>
                            </tr>
                        </thead>
                        <tbody id="eventsBody">
                            <tr><td colspan="6" class="empty">Cargando eventos...</td></tr>
                        </tbody>
                    </table>
                    </div>

                    <script>
                        var autoTimer = null;
                        function fmtTime(iso) {
                            if (!iso) return '-';
                            var d = new Date(iso);
                            if (isNaN(d.getTime())) return iso;
                            return d.toLocaleDateString('es-AR') + ' ' + d.toLocaleTimeString('es-AR');
                        }
                        function escapeHtml(s) {
                            return String(s == null ? '' : s).replace(/[&<>"']/g, function(c) {
                                return { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c];
                            });
                        }
                        function loadEvents() {
                            var params = new URLSearchParams();
                            var user = document.getElementById('fUser').value;
                            var action = document.getElementById('fAction').value;
                            var search = document.getElementById('fSearch').value.trim();
                            if (user) params.set('userId', user);
                            if (action) params.set('action', action);
                            if (search) params.set('search', search);
                            fetch('/api/admin/events?' + params.toString())
                                .then(function(r) { return r.json(); })
                                .then(function(data) {
                                    if (data.users && document.getElementById('fUser').options.length <= 1) {
                                        var sel = document.getElementById('fUser');
                                        data.users.forEach(function(u) {
                                            var o = document.createElement('option');
                                            o.value = u; o.textContent = u;
                                            sel.appendChild(o);
                                        });
                                    }
                                    if (data.actions && document.getElementById('fAction').options.length <= 1) {
                                        var selA = document.getElementById('fAction');
                                        data.actions.forEach(function(a) {
                                            var o = document.createElement('option');
                                            o.value = a; o.textContent = a;
                                            selA.appendChild(o);
                                        });
                                    }
                                    var tbody = document.getElementById('eventsBody');
                                    document.getElementById('countLabel').textContent = data.events.length + ' evento(s)';
                                    if (!data.events.length) {
                                        tbody.innerHTML = '<tr><td colspan="6" class="empty">No se encontraron eventos con los filtros aplicados.</td></tr>';
                                        return;
                                    }
                                    tbody.innerHTML = data.events.map(function(e) {
                                        return '<tr>' +
                                            '<td class="time">' + fmtTime(e.created_at) + '</td>' +
                                            '<td class="user">' + escapeHtml(e.user_id) + '</td>' +
                                            '<td><span class="badge badge-info">' + escapeHtml(e.action) + '</span></td>' +
                                            '<td>' + (e.entity ? escapeHtml(e.entity) : '—') + '</td>' +
                                            '<td class="msg">' + escapeHtml(e.message) + '</td>' +
                                            '<td>' + (e.ip ? escapeHtml(e.ip) : '—') + '</td>' +
                                            '</tr>';
                                    }).join('');
                                })
                                .catch(function(err) {
                                    document.getElementById('eventsBody').innerHTML = '<tr><td colspan="6" class="empty">Error cargando eventos (¿sesión expirada?).</td></tr>';
                                });
                        }
                        document.getElementById('fSearch').addEventListener('keydown', function(e) { if (e.key === 'Enter') loadEvents(); });
                        document.getElementById('fUser').addEventListener('change', loadEvents);
                        document.getElementById('fAction').addEventListener('change', loadEvents);
                        var visible = true;
                        document.addEventListener('visibilitychange', function() {
                            visible = !document.hidden;
                            if (visible) { loadEvents(); clearInterval(autoTimer); autoTimer = setInterval(loadEvents, 10000); }
                        });
                        loadEvents();
                        autoTimer = setInterval(loadEvents, 10000);
                    </script>
                    ${adminViewerJs}
                </body>
                </html>
            `);
        });

        // --- EDITOR DE PROMPTS LLM (solo admin) ---

        router.get('/admin/prompts', async (req, res) => {
            if (req.user.idCliente !== 'admin') return res.status(403).send('Acceso denegado');
            try {
                const prompts = await llmPromptService.getAllPrompts();
                const rowsHtml = Object.entries(prompts).map(([key, p]) => `
                    <div style="background:var(--bg-box); border:1px solid var(--border-color); border-radius:8px; padding:16px; margin-bottom:20px;">
                        <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; margin-bottom:8px;">
                            <div>
                                <h3 style="margin:0;">${p.label}</h3>
                                <code style="font-size:12px; color:#888;">${key}</code>
                                ${p.isCustom ? '<span style="display:inline-block;padding:2px 10px;border-radius:12px;background:#fff7ed;color:#c2410c;font-weight:700;font-size:11px;margin-left:6px;">CUSTOM</span>' : '<span style="display:inline-block;padding:2px 10px;border-radius:12px;background:#f1f5f9;color:#64748b;font-weight:600;font-size:11px;margin-left:6px;">DEFAULT</span>'}
                            </div>
                            <div style="display:flex; gap:8px;">
                                <button class="btn btn-green" onclick="savePrompt('${key}')">Guardar</button>
                                <button class="btn btn-outline" onclick="resetPrompt('${key}')">Restablecer default</button>
                            </div>
                        </div>
                        <p style="font-size:12px; color:#777; margin:0 0 8px;">Placeholders disponibles: <code>${p.placeholders.map(h => '{' + h + '}').join(' ')}</code></p>
                        <textarea id="prompt_${key}" rows="12" style="width:100%; padding:10px 12px; border:1px solid var(--border-color); border-radius:6px; font-size:13px; font-family:monospace; box-sizing:border-box; white-space:pre-wrap;">${p.value}</textarea>
                    </div>
                `).join('');

                res.send(`
                    <html>
                    <head>
                        <title>Prompts IA - Administración</title>
                        <meta name="viewport" content="width=device-width, initial-scale=1.0">
                        <style>
                            :root { --primary-color: #00bc7d; --bg-white: #ffffff; --bg-box: #fbfbfb; --border-color: #e7e3e4; }
                            body { font-family: 'Segoe UI', sans-serif; margin: 40px; background: var(--bg-white); }
                            .header { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
                            .btn { padding: 10px 18px; text-decoration: none; border-radius: 6px; cursor: pointer; font-weight: 600; font-size: 13px; transition: all .15s ease; display: inline-flex; align-items: center; gap: 6px; }
                            .btn:hover { opacity: .85; }
                            .btn-green { background: var(--primary-color); color: white; border: none; }
                            .btn-outline { background: white; color: #555; border: 1px solid var(--border-color); }
                            .btn-outline:hover { background: #f5f5f5; }
                            .status { margin-left: 8px; font-size: 13px; }
                            code { background:#f1f5f9; padding:2px 5px; border-radius:4px; }
                            @media (max-width: 768px) { body { margin: 16px; } }
                        </style>
                    </head>
                    <body>
                        <div class="header" style="margin-bottom:20px;">
                            <a href="/" style="display:block;"><img src="/img/wamenu_logo_name.png" alt="WaMenu" style="width:100%;max-width:8em;height:auto;object-fit:contain;"></a>
                            <h2 style="flex:1;">Editor de Prompts IA</h2>
                            <a href="/app/admin" class="btn btn-outline">${icon('arrowLeft', 'w-4 h-4 inline')} Volver al Panel</a>
                        </div>
                        <p style="font-size:13px; color:#555; margin:0 0 20px;">
                            Editás el texto que el LLM usa como instrucciones del sistema y se guarda en Neon (afecta a TODOS los bots).
                            Los cambios se propagan a producción sin redeploy (caché de 30 seg). Cualquier valor se reemplaza en tiempo de ejecución;
                            un placeholder desconocido queda visible en lo que recibe el modelo. Con "Restablecer default" volvés al texto original del código.
                        </p>
                        <div id="globalStatus" class="status" style="display:none;"></div>
                        ${rowsHtml}
                        <script>
                            async function savePrompt(key) {
                                const value = document.getElementById('prompt_' + key).value;
                                const res = await fetch('/app/api/admin/prompts', {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ key, value })
                                });
                                const data = await res.json();
                                showStatus(data.ok ? 'Guardado: ' + key : 'Error: ' + (data.error || 'desconocido'), data.ok);
                                if (data.ok) setTimeout(function(){ location.reload(); }, 400);
                            }
                            async function resetPrompt(key) {
                                if (!confirm('¿Restablecer el prompt "' + key + '" al default del código?')) return;
                                const res = await fetch('/app/api/admin/prompts', {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ key, reset: true })
                                });
                                const data = await res.json();
                                showStatus(data.ok ? 'Restablecido: ' + key : 'Error: ' + (data.error || 'desconocido'), data.ok);
                                if (data.ok) setTimeout(function(){ location.reload(); }, 400);
                            }
                            function showStatus(msg, ok) {
                                const el = document.getElementById('globalStatus');
                                el.style.display = 'block';
                                el.style.color = ok ? 'var(--primary-color)' : '#dc2626';
                                el.textContent = msg;
                                setTimeout(function(){ el.style.display = 'none'; }, 4000);
                            }
                        </script>
                    </body>
                    </html>
                `);
            } catch (err) {
                console.error('[Dashboard] Error en /admin/prompts:', err.message);
                res.status(500).send('Error cargando editor de prompts.');
            }
        });

        // API: Obtener todos los prompts (solo admin)
        router.get('/api/admin/prompts', async (req, res) => {
            if (req.user.idCliente !== 'admin') return res.status(403).json({ error: 'Acceso denegado' });
            try {
                const prompts = await llmPromptService.getAllPrompts();
                res.json({ ok: true, prompts });
            } catch (err) {
                res.status(500).json({ error: 'Error obteniendo prompts' });
            }
        });

        // API: Guardar o restablecer un prompt (solo admin)
        router.post('/api/admin/prompts', async (req, res) => {
            if (req.user.idCliente !== 'admin') return res.status(403).json({ error: 'Acceso denegado' });
            try {
                const { key, value, reset } = req.body || {};
                const ok = reset
                    ? await llmPromptService.resetPrompt(key)
                    : await llmPromptService.setPrompt(key, value);
                if (!ok) return res.status(400).json({ error: 'No se pudo guardar (clave inválida o DB no disponible)' });
                res.json({ ok: true });
            } catch (err) {
                res.status(500).json({ error: 'Error guardando prompts' });
            }
        });

        // --- FIN RUTAS ADMINISTRACIÓN ---

        // API: Obtener logs del sistema (solo admin)
        router.get('/api/admin/logs', async (req, res) => {
            if (req.user.idCliente !== 'admin') return res.status(403).json({ error: 'Acceso denegado' });
            try {
                const { level, category, userId, search, limit, offset } = req.query;
                const logs = await logService.getLogs({
                    level: level || '',
                    category: category || '',
                    userId: userId || '',
                    search: search || '',
                    limit: Math.min(Number(limit) || 200, 500),
                    offset: Number(offset) || 0
                });
                const users = await logService.getLogUsers();
                res.json({ logs, users });
            } catch (err) {
                res.status(500).json({ error: 'Error obteniendo logs' });
            }
        });

        // API: Obtener eventos de usuarios (solo admin)
        router.get('/api/admin/events', async (req, res) => {
            if (req.user.idCliente !== 'admin') return res.status(403).json({ error: 'Acceso denegado' });
            try {
                const { userId, action, search, limit, offset } = req.query;
                const events = await logService.getEvents({
                    userId: userId || '',
                    action: action || '',
                    search: search || '',
                    limit: Math.min(Number(limit) || 200, 500),
                    offset: Number(offset) || 0
                });
                const users = await logService.getEventUsers();
                const actions = await logService.getEventActions();
                res.json({ events, users, actions });
            } catch (err) {
                res.status(500).json({ error: 'Error obteniendo eventos' });
            }
        });

        // Ruta para guardar horarios de atención de un cliente
        router.post('/api/schedule', async (req, res) => {
            try {
                const loggedUser = req.user;
                const botId = req.body.botId || loggedUser.idCliente;
                if (loggedUser.idCliente !== 'admin' && botId !== loggedUser.idCliente) {
                    return res.status(403).json({ error: 'Unauthorized' });
                }

                const online24_7 = !!req.body.online_24_7;
                let horarios = '';
                if (req.body.horarios && typeof req.body.horarios === 'object') {
                    const clean = {};
                    for (const [k, v] of Object.entries(req.body.horarios)) {
                        if (!/^[0-6]$/.test(k) || !Array.isArray(v)) continue;
                        clean[k] = v
                            .filter(r => r && r.desde && r.hasta)
                            .map(r => ({ desde: String(r.desde).slice(0, 5), hasta: String(r.hasta).slice(0, 5) }));
                    }
                    horarios = JSON.stringify(clean);
                }

                const ok = await userService.updateHorarios(botId, online24_7, horarios);
                if (!ok) return res.status(500).json({ error: 'No se pudo guardar' });
                res.json({ success: true });
            } catch (error) {
                console.error('Error saving schedule:', error);
                res.status(500).json({ error: 'Error al guardar' });
            }
        });

        // Ruta para refrescar caché
        router.get('/refresh', async (req, res) => {
            try {
                const {
                    service,
                    botId
                } = await getServiceInfo(req);
                if (service) service.clearCache();
                res.redirect(`/app/?botId=${encodeURIComponent(botId)}`);
            } catch (error) {
                console.error('Error al refrescar:', error);
                res.status(500).send('Error al refrescar la caché.');
            }
        });

        // ─── Configuración de tipo de bot + Google Calendar ───

        const getBotIdFromReq = (req) => {
            const loggedUser = req.user;
            const botId = (req.body && req.body.botId) || (req.query && req.query.botId) || loggedUser.idCliente;
            return botId;
        };

        const assertBotAccess = (req, botId) => {
            const loggedUser = req.user;
            if (loggedUser.idCliente !== 'admin' && botId !== loggedUser.idCliente) {
                return false;
            }
            return true;
        };

        // Obtener configuración del bot (bot_type + calendar_config)
        router.get('/api/bot-config', async (req, res) => {
            try {
                const botId = getBotIdFromReq(req);
                if (!assertBotAccess(req, botId)) {
                    return res.status(403).json({ error: 'Unauthorized' });
                }
                const cfg = await botConfigService.getBotConfig(botId);
                const pdfCatalogService = require('../services/pdfCatalogService');
                const user = await userService.getUserByIdCliente(botId).catch(() => null);
                const may = cfg.mayorista_config || {};
                res.json({
                    botId,
                    bot_type: cfg.bot_type,
                    calendar_config: cfg.calendar_config,
                    ai_config: cfg.ai_config || {},
                    menu_config: cfg.menu_config || {},
                    audio_config: cfg.audio_config || {},
                    chat_config: cfg.chat_config || {},
                    mayorista_config: { ...may, archivos: pdfCatalogService.sanitizarArchivosParaDashboard(may.archivos) },
                    plan: user ? user.plan : 'estandar'
                });
            } catch (error) {
                console.error('Error obteniendo bot config:', error);
                res.status(500).json({ error: 'Error al obtener configuración del bot' });
            }
        });

        // Guardar configuración del bot
        router.post('/api/bot-config', async (req, res) => {
            try {
                const botId = getBotIdFromReq(req);
                if (!assertBotAccess(req, botId)) {
                    return res.status(403).json({ error: 'Unauthorized' });
                }

                const current = await botConfigService.getBotConfig(botId);
                const { bot_type, calendar_config, ai_config, menu_config, audio_config, chat_config, mayorista_config } = req.body || {};

                // Conservar los campos que no vengan en el request (evitar pisar config guardada)
                let nBotType = typeof bot_type !== 'undefined' ? bot_type : current.bot_type;
                if (req.user.idCliente !== 'admin') {
                    const currentIsCustom = typeof current.bot_type === 'string' && current.bot_type.startsWith('custom_');
                    const requestedIsCustom = typeof bot_type === 'string' && bot_type.startsWith('custom_');
                    if (requestedIsCustom || (currentIsCustom && typeof bot_type !== 'undefined' && bot_type !== current.bot_type)) {
                        return res.status(403).json({ error: 'Tipo de bot reservado a administradores' });
                    }
                    if (currentIsCustom) nBotType = current.bot_type;
                }
                if (botId !== 'cli_854428ee' && typeof mayorista_config !== 'undefined') {
                    return res.status(403).json({ error: 'Configuracion mayorista no disponible para este cliente' });
                }
                const nCal = typeof calendar_config !== 'undefined' ? calendar_config : current.calendar_config;
                const nMenu = typeof menu_config !== 'undefined' ? menu_config : current.menu_config;

                const esPremium = await require('../services/planService').verificarPlanPremium(botId).catch(() => false);
                let aiCfg = typeof ai_config !== 'undefined' ? ai_config : current.ai_config;
                if (aiCfg && typeof aiCfg === 'object') {
                    const curAi = current.ai_config || {};
                    // El asistente IA / motor de decisiones (Jev) es exclusivo de premium:
                    // si el comercio no lo es, nunca se deja activado.
                    if (!esPremium) {
                        aiCfg = { ...aiCfg, enabled: false };
                    }
                    // Registrar fecha de activación la primera vez que se enciende
                    if (aiCfg.enabled && !curAi.activadoEn && !aiCfg.activadoEn) {
                        aiCfg = { ...aiCfg, activadoEn: new Date().toISOString() };
                    } else {
                        aiCfg = { ...curAi, ...aiCfg };
                    }
                }

                let nAudio = typeof audio_config !== 'undefined' ? audio_config : current.audio_config;
                if (nAudio && typeof nAudio === 'object') {
                    nAudio = { ...(current.audio_config || {}), ...nAudio, enabled: esPremium ? nAudio.enabled === true : false };
                }

                let nChat = typeof chat_config !== 'undefined' ? chat_config : current.chat_config;
                if (nChat && typeof nChat === 'object') {
                    nChat = { ...(current.chat_config || {}), ...nChat, enabled: esPremium ? nChat.enabled === true : false };
                }

                let nMayorista = current.mayorista_config || {};
                if (typeof mayorista_config !== 'undefined' && mayorista_config && typeof mayorista_config === 'object') {
                    const base = current.mayorista_config || {};
                    const incoming = { ...mayorista_config };
                    delete incoming.archivos;
                    if (Array.isArray(mayorista_config.archivos)) {
                        const basePorId = new Map((Array.isArray(base.archivos) ? base.archivos : [])
                            .filter(a => a && a.driveFileId).map(a => [a.driveFileId, a]));
                        const fotos = mayorista_config.archivos.filter(a => a && a.tipo !== 'pdf').slice(0, 10);
                        const pdfs = mayorista_config.archivos.filter(a => a && a.tipo === 'pdf').slice(0, 5).map(a => {
                            const previo = a && a.driveFileId ? basePorId.get(a.driveFileId) : null;
                            return previo && previo.textoExtraido ? { ...a, textoExtraido: previo.textoExtraido, ...(previo.filasCatalogo ? { filasCatalogo: previo.filasCatalogo } : {}) } : a;
                        });
                        incoming.archivos = [...fotos, ...pdfs];
                    } else if (Object.prototype.hasOwnProperty.call(mayorista_config, 'archivos')) {
                        incoming.archivos = base.archivos || [];
                    } else {
                        incoming.archivos = base.archivos || [];
                    }
                    nMayorista = { ...base, ...incoming };
                }

                const ok = await botConfigService.saveBotConfig(botId, {
                    bot_type: nBotType,
                    calendar_config: nCal,
                    ai_config: aiCfg,
                    menu_config: nMenu,
                    audio_config: nAudio,
                    chat_config: nChat,
                    mayorista_config: nMayorista
                });
                if (!ok) return res.status(500).json({ error: 'No se pudo guardar' });
                res.json({ success: true });
            } catch (error) {
                console.error('Error guardando bot config:', error);
                res.status(500).json({ error: 'Error al guardar configuración del bot' });
            }
        });

        // Probar disponibilidad de un calendario para una fecha (vista previa en el editor)
        router.get('/api/bot-config/disponibilidad', async (req, res) => {
            try {
                const botId = getBotIdFromReq(req);
                if (!assertBotAccess(req, botId)) {
                    return res.status(403).json({ error: 'Unauthorized' });
                }

                const cfg = await botConfigService.getBotConfig(botId);
                const cc = cfg.calendar_config || {};
                if (!cc.calendar_id) {
                    return res.json({ error: 'No hay calendar_id configurado', slots: [] });
                }

                const hoy = new Intl.DateTimeFormat('en-CA', {
                    timeZone: 'America/Argentina/Buenos_Aires',
                    year: 'numeric',
                    month: '2-digit',
                    day: '2-digit'
                }).format(new Date());

                const fecha = req.query.fecha || hoy;
                const slots = await calendarService.consultarDisponibilidad({
                    calendarId: cc.calendar_id,
                    fecha,
                    duracionMin: cc.slot_duration_minutes || 30,
                    businessHours: cc.business_hours || {},
                    minNoticeHours: cc.min_notice_hours || 0
                });
                res.json({ fecha, slots });
            } catch (error) {
                console.error('Error consultando disponibilidad:', error);
                res.status(500).json({ error: error.message, slots: [] });
            }
        });

        // Uso de tokens del Asistente IA
        router.get('/api/bot-config/ai-usage', async (req, res) => {
            try {
                const botId = getBotIdFromReq(req);
                if (!assertBotAccess(req, botId)) {
                    return res.status(403).json({ error: 'Unauthorized' });
                }
                const cfg = await botConfigService.getBotConfig(botId);
                const activadoEn = (cfg.ai_config || {}).activadoEn || null;
                const used = await aiUsageService.getTokensUsed(botId, activadoEn);
                res.json({ used, limit: aiUsageService.LIMIT_TOKENS, windowDays: aiUsageService.WINDOW_DAYS });
            } catch (error) {
                console.error('Error obteniendo uso de IA:', error);
                res.status(500).json({ error: error.message });
            }
        });

        router.get('/api/bot-config/audio-usage', async (req, res) => {
            try {
                const botId = getBotIdFromReq(req);
                if (!assertBotAccess(req, botId)) {
                    return res.status(403).json({ error: 'Unauthorized' });
                }
                const usedSeconds = await aiUsageService.getAudioSecondsUsed(botId);
                const cfg = await botConfigService.getBotConfig(botId);
                const esPremium = await require('../services/planService').verificarPlanPremium(botId).catch(() => false);
                res.json({
                    enabled: esPremium && !!(cfg && cfg.audio_config && cfg.audio_config.enabled === true),
                    usedSeconds,
                    limitSeconds: aiUsageService.LIMIT_AUDIO_SECONDS,
                    limitMinutes: aiUsageService.LIMIT_AUDIO_MINUTES,
                    windowDays: aiUsageService.WINDOW_DAYS
                });
            } catch (error) {
                console.error('Error obteniendo uso de audios:', error);
                res.status(500).json({ error: error.message });
            }
        });

        router.get('/chats/:clientId', async (req, res) => {
            try {
                const botId = req.params.clientId;
                if (!assertBotAccess(req, botId)) {
                    return res.status(403).send('Acceso denegado');
                }
                let sheetId = await chatArchiveService.getChatSpreadsheetId(botId);
                if (!sheetId) {
                    sheetId = await chatArchiveService.createChatSpreadsheet(botId);
                }
                if (sheetId) {
                    return res.redirect(`https://docs.google.com/spreadsheets/d/${sheetId}`);
                }
                res.status(500).send('No se pudo crear la hoja de chats.');
            } catch (error) {
                console.error('Error al obtener hoja de chats:', error);
                res.status(500).send('Error al obtener la hoja de chats.');
            }
        });

        // Vista Principal
        router.get('/', async (req, res) => {
            try {
                const {
                    service,
                    botId,
                    isAdmin
                } = await getServiceInfo(req);

                if (!service) {
                    return res.status(404).send('Bot no encontrado.');
                }

                const menuData = await service.getMenuData();
                const hasMenuContent = menuData.length > 1;
                const activeClients = await userService.getActiveClients();

                const targetUser = (await userService.getUsers()).find(u => u.idCliente === botId);
                // Motor de decisión (Jev) y campo "función" del nodo: exclusivos de premium.
                const esPremiumPlan = !!(targetUser && targetUser.plan === 'premium');
                const scheduleConfig = {
                    online24_7: targetUser ? targetUser.online24_7 !== false : true,
                    horarios: targetUser ? parseHorariosJson(targetUser.horarios) : {}
                };

            let botSelector = '';
            if (isAdmin) {
                let botOptions = activeClients.map(client =>
                    `<option value="${client.idCliente}" ${client.idCliente === botId ? 'selected' : ''}>${client.nombreCliente} (${client.idCliente})</option>`
                ).join('');

                botSelector = `
                    <label style="margin-right: auto; display:inline-flex; align-items:center;">Bot:
                    <select onchange="window.location.href='/app/?botId=' + this.value" style="margin-left:6px;">
                        ${botOptions}
                    </select>
                    </label>
                `;
            } else {
                botSelector = `<span style="background: #e9ecef; padding: 5px 10px; border-radius: 5px; font-weight: bold; color: #495057; margin-right: auto;">${req.user.nombreCliente}</span>`;
            }

            const depthMap = {};
            const ancestorsMap = {};
            const childrenCount = {};
            menuData.forEach(n => {
                if (n.parentId) childrenCount[n.parentId] = (childrenCount[n.parentId] || 0) + 1;
            });
            menuData.forEach(n => {
                let d = 0, cur = n, guard = 0;
                const ancestors = [];
                while (cur.parentId && cur.parentId !== 'root' && guard < 20) {
                    d++;
                    cur = menuData.find(p => p.id === cur.parentId) || {};
                    if (cur && cur.id) ancestors.push(cur.id);
                    guard++;
                }
                depthMap[n.id] = d;
                ancestorsMap[n.id] = ancestors.filter(Boolean);
            });
            // Nodos plegables: categorías (hijos de root, depth 0) y sus
            // subcategorías (depth 1) que tengan hijos. Los más profundos se
            // ocultan/muestran junto con su ancestro plegable.
            const toggleIds = menuData
                .filter(n => n.id !== 'root' && (childrenCount[n.id] || 0) > 0 && (depthMap[n.id] || 0) <= 1)
                .map(n => n.id);
            const toggleSet = new Set(toggleIds);

            let rowsHtml = menuData.map((node, idx) => {
                let displayTrigger = node.trigger;
                let displayTitle = node.title;

                if (node.id === 'root') {
                    displayTrigger = '<span style="color: #999;">-</span>';
                    displayTitle = '<span style="color: #999; font-style: italic;">(Configuración Inicial)</span>';
                }

                const depth = depthMap[node.id] || 0;

                const isOrder = node.message && node.message.includes('##PEDIDO##');
                const isQty = node.message && node.message.includes('##CANTIDAD##');
                const isFinal = node.message && node.message.includes('##FINALIZAR##');
                const isData = node.message && node.message.includes('##DATOS##');
                const isArchivo = node.message && node.message.includes('##ARCHIVO##');
                const isPagar = node.message && node.message.includes('##PAGAR##');
                const cleanMessage = (node.message || "")
                    .replace('##PEDIDO##', '')
                    .replace('##CANTIDAD##', '')
                    .replace('##FINALIZAR##', '')
                    .replace('##DATOS##', '')
                    .replace('##ARCHIVO##', '')
                    .replace('##COMPLETAR##', '')
                    .replace('##PAGAR##', '')
                    .replace('##TURNO##', '')
                    .trim();

                const connector = depth > 0 ? '└─ ' : '';
                const indent = depth > 0 ? ` style="padding-left: ${depth * 16}px;"` : '';
                const parentTitle = node.parentId && node.parentId !== 'root'
                    ? ((menuData.find(p => p.id === node.parentId) || {}).title || '')
                    : '';
                const triggerCell = depth > 0
                    ? (parentTitle
                        ? `<div><span style="color: #999; font-size: 11px; font-style: italic;">[${parentTitle}]</span><br><span class="connector" style="color: #999;">${connector}</span><b>${displayTrigger}</b></div>`
                        : `<span class="connector" style="color: #999;">${connector}</span><b>${displayTrigger}</b>`)
                    : `<b>${displayTrigger}</b>`;
                const ancestorAttr = (ancestorsMap[node.id] || []).join(' ');
                const toggleHtml = toggleSet.has(node.id)
                    ? `<button type="button" class="tree-toggle" data-toggle="${node.id}" onclick="toggleTree(this)" aria-label="Expandir/colapsar" title="Expandir/colapsar">▸</button>`
                    : `<span class="tree-toggle-spacer"></span>`;

                const sinFuncion = esPremiumPlan && (!node.funcion || !String(node.funcion).trim());

                const metaJson = JSON.stringify({
                    id: node.id,
                    trigger: node.trigger,
                    title: node.title,
                    precio: node.price || '',
                    mensaje: cleanMessage,
                    funcion: node.funcion || '',
                    sinFuncion: sinFuncion,
                    parentTitle: parentTitle,
                    redirigirA: node.redirigirA || '',
                    disponible: node.disponible === 'false' ? 'No disponible' : 'Disponible',
                    tags: [isOrder ? 'PEDIDO' : null, isQty ? 'CANTIDAD' : null, isFinal ? 'FINALIZAR' : null, isData ? 'DATOS' : null, isArchivo ? 'ARCHIVO' : null, isPagar ? 'PAGAR' : null].filter(Boolean)
                }).replace(/'/g, '&#39;');

                return `
                <tr${esPremiumPlan ? ` data-meta='${metaJson}'` : ''}${sinFuncion ? ' class="row-sin-funcion"' : ''} data-node-id="${node.id}" data-ancestors="${ancestorAttr}" data-depth="${depth}">
                    <td${indent}>${toggleHtml}${triggerCell}</td>
                    <td>${displayTitle}</td>
                    <td style="max-width: 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${cleanMessage}</td>
                    <td>
                        <div style="display: flex; flex-direction: column; gap: 3px;">
                            <button type="button" onclick="openEditModal(${idx})" class="btn-action btn-orange">Editar</button>
                            <span class="tooltip-hover tooltip-left">
                                <button type="button" onclick="openAddModal(${idx})" class="btn-action btn-blue">+ Hijo</button>
                                <span class="tooltip-bubble" style="width: 200px;">Agrega un nodo hijo debajo de este. El usuario podrá llegar a él escribiendo este disparador. Usalo para crear submenús o subopciones de un item.</span>
                            </span>
                            <button type="button" onclick="confirmDelete(${idx})" class="btn-action btn-red">Borrar</button>
                        </div>
                    </td>
                    <td class="col-precio">${node.price ? '$' + node.price : '-'}</td>
                    <td class="col-pedido" style="text-align: center;">${isOrder ? '<span style="color: var(--primary-color);">' + icon('checkCircle', 'w-4 h-4 inline text-green-400') + '</span>' : '-'}</td>
                    <td class="col-cant" style="text-align: center;">${isQty ? '<span style="color: var(--info-color);">' + icon('hashtag', 'w-4 h-4 inline') + '</span>' : '-'}</td>
                    <td class="col-fin" style="text-align: center;">${isFinal ? '<span style="color: var(--secondary-color);">' + icon('flag', 'w-4 h-4 inline') + '</span>' : '-'}</td>
                    <td class="col-datos" style="text-align: center;">${isData ? '<span style="color: var(--warning-color);">' + icon('documentText', 'w-4 h-4 inline') + '</span>' : '-'}</td>
                    <td class="col-archivo" style="text-align: center;">${isArchivo ? '<span style="color: var(--info-color);">' + icon('paperClip', 'w-4 h-4 inline') + '</span>' : '-'}</td>
                    <td class="col-pagar" style="text-align: center;">${isPagar ? '<span style="color: var(--success-color);">' + icon('creditCard', 'w-4 h-4 inline') + '</span>' : '-'}</td>
                    <td class="col-redirigir" style="text-align: center; max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${node.redirigirA || '<span style="color:#999;">-</span>'}</td>
                    <td class="col-disp" style="text-align: center;">${node.disponible === 'false' ? '<span style="color:#999;" title="No disponible">' + icon('noSymbol', 'w-4 h-4 inline text-red-400') + '</span>' : '<span style="color:var(--primary-color);" title="Disponible">' + icon('checkCircle', 'w-4 h-4 inline text-green-400') + '</span>'}</td>
                </tr>
                `;
            }).join('');
            res.send(`
                <html>
                <head>
                    <title>Editor de Menú de WhatsApp - ${botId}</title>
                    <meta name="viewport" content="width=device-width, initial-scale=1.0">
                    <style>
                        :root {
                            --primary-color: #00bc7d;
                            --primary-hover: #00a56d;
                            --bg-white: #ffffff;
                            --bg-box: #fbfbfb;
                            --border-color: #e7e3e4;
                            --text-main: #333;
                            --text-muted: #666;
                            --error-color: #dc3545;
                            --info-color: #007bff;
                            --warning-color: #fd7e14;
                            --secondary-color: #6f42c1;
                        }

                        body { 
                            font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; 
                            margin: 24px; 
                            background: var(--bg-white); 
                            color: var(--text-main);
                        }

                        .header { 
                            display: flex; 
                            justify-content: space-between; 
                            align-items: center; 
                            margin-bottom: 16px;
                            padding-bottom: 20px;
                            border-bottom: 2px solid var(--border-color);
                            flex-wrap: wrap;
                        }

                        table { 
                            width: 100%; 
                            border-collapse: collapse; 
                            background: var(--bg-box); 
                            margin-top: 12px; 
                            box-shadow: 0 2px 4px rgba(0,0,0,0.02);
                            border: 1px solid var(--border-color);
                            border-radius: 6px;
                            overflow: hidden;
                            font-size: 12px;
                        }

                        th, td { 
                            padding: 4px 6px; 
                            border: 1px solid var(--border-color); 
                            text-align: left; 
                        }

                        tbody tr.row-sin-funcion,
                        tbody tr.row-sin-funcion td {
                            background-color: #efebff !important;
                        }
                        tbody tr.row-sin-funcion:hover,
                        tbody tr.row-sin-funcion:hover td {
                            background-color: #e2dcff !important;
                        }

                        tr.tree-hidden { display: none; }
                        .tree-toggle {
                            display: inline-flex;
                            align-items: center;
                            justify-content: center;
                            width: 18px;
                            height: 18px;
                            margin-right: 4px;
                            padding: 0;
                            border: none;
                            background: transparent;
                            color: var(--text-muted);
                            font-size: 12px;
                            line-height: 1;
                            cursor: pointer;
                            vertical-align: middle;
                            transition: transform .15s ease;
                        }
                        .tree-toggle:hover { color: var(--primary-color); }
                        .tree-toggle.open { transform: rotate(90deg); }
                        .tree-toggle-spacer {
                            display: inline-block;
                            width: 18px;
                            margin-right: 4px;
                        }

                        th { 
                            background: var(--bg-box); 
                            color: var(--text-muted);
                            font-weight: 600;
                            text-transform: uppercase;
                            font-size: 10px;
                            letter-spacing: 0.3px;
                        }
                        th.th-mini {
                            font-size: 8px;
                            letter-spacing: 0;
                        }
                        .col-toggle-wrap { position: relative; }
                        .col-toggle-btn {
                            position: absolute;
                            top: 8px;
                            right: 8px;
                            z-index: 10;
                            background: var(--bg-box);
                            border: 1px solid var(--border-color);
                            border-radius: 6px;
                            padding: 4px 8px;
                            cursor: pointer;
                            font-size: 14px;
                            color: var(--text-muted);
                            line-height: 1;
                            box-shadow: 0 2px 6px rgba(0,0,0,0.08);
                        }
                        .col-toggle-menu {
                            display: none;
                            position: absolute;
                            top: 34px;
                            right: 8px;
                            z-index: 20;
                            background: var(--bg-white);
                            border: 1px solid var(--border-color);
                            border-radius: 8px;
                            box-shadow: 0 8px 24px rgba(0,0,0,0.15);
                            padding: 12px 14px;
                            min-width: 170px;
                        }
                        .col-toggle-menu.open { display: block; }
                        .col-toggle-menu .ctm-title {
                            font-size: 12px;
                            font-weight: 700;
                            color: var(--text-main);
                            margin-bottom: 8px;
                        }
                        .col-toggle-menu label {
                            display:flex;
                            align-items:center;
                            gap: 8px;
                            font-size: 13px;
                            color: var(--text-muted);
                            padding: 4px 0;
                            cursor: pointer;
                        }
                        .col-toggle-menu input[type="checkbox"] { width: 15px; height: 15px; cursor: pointer; }
                        .col-toggle-menu .ctm-sep { height:1px; background:#eee; margin:6px 0; }

                        .table-compact table th,
                        .table-compact table td { padding: 1px 4px !important; line-height: 1.1; vertical-align: middle; }
                        .table-compact .tree-toggle,
                        .table-compact .tree-toggle-spacer { width: 12px; height: 12px; margin-right: 2px; font-size: 10px; }
                        .table-compact .btn-action { padding: 1px 6px !important; font-size: 10px !important; gap: 2px; height: 18px; line-height: 16px; }
                        .table-compact .btn-action svg { width: 10px; height: 10px; }
                        .force-hide { display: none !important; }

                        .toolbar { display: flex; gap: 6px; align-items: center; flex-wrap: wrap;
                            justify-content: flex-end;
                            position: sticky;
                            top: 0;
                            z-index: 100;
                            margin-top: 14px;
                            padding: 12px 16px;
                            border: 1px solid var(--border-color);
                            background: var(--bg-box);
                            border-radius: 12px;
                            box-shadow: 0 2px 8px rgba(0,0,0,0.05);
                            transition: box-shadow 0.3s ease, padding 0.3s ease;
                        }
                        .toolbar.is-stuck {
                            box-shadow: 0 4px 16px rgba(0,0,0,0.12);
                            padding: 8px 16px;
                        }
                        .toolbar .btn { min-width: 0; padding: 4px 8px; font-size: 11px; border-radius: 3px; gap: 4px; }
                        .toolbar select, .toolbar label { font-size: 14px; white-space: nowrap; }
                        .tooltip-hover { position: relative; display: inline-flex; }
                        .tooltip-hover .tooltip-bubble {
                            visibility: hidden;
                            opacity: 0;
                            position: absolute;
                            bottom: calc(100% + 8px);
                            left: 50%;
                            transform: translateX(-50%);
                            width: 260px;
                            background: #333;
                            color: #fff;
                            font-size: 12px;
                            line-height: 1.4;
                            font-weight: 400;
                            text-align: center;
                            padding: 10px 12px;
                            border-radius: 6px;
                            box-shadow: 0 5px 15px rgba(0,0,0,0.2);
                            z-index: 130;
                            transition: opacity 0.2s;
                            pointer-events: none;
                            white-space: normal;
                        }
                        .tooltip-hover .tooltip-bubble::after {
                            content: "";
                            position: absolute;
                            top: 100%;
                            left: 50%;
                            margin-left: -5px;
                            border-width: 5px;
                            border-style: solid;
                            border-color: #333 transparent transparent transparent;
                        }
                        .tooltip-hover:hover .tooltip-bubble { visibility: visible; opacity: 1; }
                        .tooltip-hover.tooltip-below .tooltip-bubble {
                            bottom: auto;
                            top: calc(100% + 8px);
                            transform: translateX(-50%);
                        }
                        .tooltip-hover.tooltip-below .tooltip-bubble::after {
                            top: auto;
                            bottom: 100%;
                            margin-left: -5px;
                            border-color: transparent transparent #333 transparent;
                        }
                        .tooltip-hover.tooltip-left .tooltip-bubble {
                            bottom: auto;
                            top: 50%;
                            left: auto;
                            right: calc(100% + 8px);
                            transform: translateY(-50%);
                        }
                        .tooltip-hover.tooltip-left .tooltip-bubble::after {
                            top: 50%;
                            left: 100%;
                            margin-left: 0;
                            margin-top: -5px;
                            transform: translateY(-50%);
                            border-width: 5px;
                            border-style: solid;
                            border-color: transparent transparent transparent #333;
                        }
                        .status-box {
                            display: inline-flex;
                            align-items: center;
                            gap: 6px;
                            margin-top: 4px;
                            padding: 3px 10px;
                            border: 1px solid var(--border-color);
                            border-radius: 20px;
                            font-size: 11px;
                            color: var(--text-muted);
                            background: var(--bg-box);
                        }
                        .status-dot {
                            display: inline-block;
                            width: 8px;
                            height: 8px;
                            border-radius: 50%;
                            transition: background 0.3s;
                        }
                        .status-dot.on { background: #22c55e; box-shadow: 0 0 4px rgba(34,197,94,0.5); }
                        .status-dot.off { background: #9ca3af; box-shadow: 0 0 4px rgba(156,163,175,0.3); }
                        .status-dot.error { background: #ef4444; box-shadow: 0 0 4px rgba(239,68,68,0.5); }
                        
                        .btn { 
                            padding: 10px 18px; 
                            text-decoration: none; 
                            border-radius: 6px; 
                            border: 1px solid var(--border-color);
                            cursor: pointer; 
                            color: var(--text-muted); 
                            background: var(--bg-box);
                            font-weight: 600; 
                            font-size: 14px; 
                            transition: all 0.2s;
                            display: inline-flex;
                            align-items: center;
                            justify-content: center;
                            white-space: nowrap;
                            min-width: 100px;
                            box-sizing: border-box;
                            font-family: inherit;
                            line-height: 1;
                        }

                        button.btn { padding: 11px 18px; }

                        .btn:hover { 
                            background: var(--primary-color); 
                            color: white;
                            border-color: var(--primary-color);
                        }
                        
                        /* Unified Action Buttons */
                        .btn-action { 
                            padding: 4px 8px; 
                            border: 1px solid var(--border-color); 
                            border-radius: 3px; 
                            cursor: pointer; 
                            color: var(--text-muted); 
                            background: var(--bg-box);
                            font-size: 11px; 
                            font-weight: 600; 
                            transition: all 0.15s; 
                            box-sizing: border-box;
                            font-family: inherit;
                            line-height: 1;
                            width: 62px;
                            display: inline-flex;
                            align-items: center;
                            justify-content: center;
                            height: 26px;
                        }
                        .btn-action:hover { 
                            background: var(--primary-color); 
                            color: white; 
                            border-color: var(--primary-color);
                        }

                        /* Toolbar button colors */
                        .btn-admin { background: #eff6ff; color: #2563eb; border-color: #bfdbfe; }
                        .btn-admin:hover { background: #2563eb; color: white; border-color: #2563eb; }
                        .btn-pagos { background: #ecfdf5; color: #059669; border-color: #a7f3d0; }
                        .btn-pagos:hover { background: #059669; color: white; border-color: #059669; }
                        .btn-visual { background: #f5f3ff; color: #7c3aed; border-color: #ddd6fe; }
                        .btn-visual:hover { background: #7c3aed; color: white; border-color: #7c3aed; }
                        .btn-qr { background: #ecfdf5; color: #00bc7d; border-color: #a7f3d0; }
                        .btn-qr:hover { background: #00bc7d; color: white; border-color: #00bc7d; }
                        .btn-refresh { background: #fff7ed; color: #ea580c; border-color: #fed7aa; }
                        .btn-refresh:hover { background: #ea580c; color: white; border-color: #ea580c; }
                        .btn-sheet { background: #eff6ff; color: #2563eb; border-color: #bfdbfe; }
                        .btn-sheet:hover { background: #2563eb; color: white; border-color: #2563eb; }
                        .btn-calendar { background: #eff6ff; color: #2563eb; border-color: #bfdbfe; }
                        .btn-calendar:hover { background: #2563eb; color: white; border-color: #2563eb; }
                        .btn-red {
                            background: #fef2f2 !important;
                            color: #dc2626 !important;
                            border: 1px solid #fecaca !important;
                        }
                        .btn-red:hover {
                            background: #dc2626 !important;
                            color: white !important;
                            border-color: #dc2626 !important;
                        }
                        .btn-ai {
                            background: linear-gradient(135deg, #8b5cf6, #6366f1) !important;
                            color: white !important;
                            border: none !important;
                        }
                        .btn-ai:hover {
                            background: linear-gradient(135deg, #7c3aed, #4f46e5) !important;
                            box-shadow: 0 2px 8px rgba(99, 102, 241, 0.4);
                        }
                        .btn-ai:disabled {
                            opacity: 0.6;
                            cursor: not-allowed;
                        }
                        
                        select { 
                            padding: 10px; 
                            border-radius: 6px; 
                            border: 1px solid var(--border-color); 
                            font-weight: 600; 
                            background: var(--bg-box);
                            color: var(--text-main);
                        }
                        
                        /* Modal Styles */
                        .modal { display: none; position: fixed; z-index: 100; left: 0; top: 0; width: 100%; height: 100%; background: rgba(0,0,0,0.4); backdrop-filter: blur(2px); overflow-y: auto; padding: 20px 0; }
                        .modal-content { 
                            background: var(--bg-white); 
                            margin: 20px auto; 
                            padding: 18px 20px; 
                            width: 50%; 
                            max-height: calc(100vh - 80px);
                            overflow-y: auto;
                            border-radius: 12px; 
                            box-shadow: 0 10px 25px rgba(0,0,0,0.1);
                            border: 1px solid var(--border-color);
                            position: relative;
                        }
                        .modal-content h2 { margin-top: 0; color: var(--text-main); margin-bottom: 14px; font-size: 18px; }
                        
                        .form-group { margin-bottom: 12px; }
                        .form-group label { display: block; margin-bottom: 4px; font-weight: 600; color: var(--text-muted); font-size: 13px; }
                        .form-group input, .form-group textarea { 
                            width: 100%; 
                            padding: 8px 10px; 
                            border: 1px solid var(--border-color); 
                            border-radius: 6px; 
                            box-sizing: border-box; 
                            font-size: 14px;
                            background: var(--bg-box);
                            color: var(--text-main);
                            transition: border-color 0.2s;
                        }
                        .form-group input:focus, .form-group textarea:focus {
                            outline: none;
                            border-color: var(--primary-color);
                        }
                        
                        .tree ul { padding-top: 20px; position: relative; transition: all 0.5s; display: flex; justify-content: center; }
                        .tree li { text-align: center; list-style-type: none; position: relative; padding: 20px 5px 0 5px; transition: all 0.5s; }
                        .tree li::before, .tree li::after { content: ''; position: absolute; top: 0; right: 50%; border-top: 1px solid var(--border-color); width: 50%; height: 20px; }
                        .tree li::after { right: auto; left: 50%; border-left: 1px solid var(--border-color); }
                        .tree li:only-child::after, .tree li:only-child::before { display: none; }
                        .tree li:only-child { padding-top: 0; }
                        .tree li:first-child::before, .tree li:last-child::after { border: 0 none; }
                        .tree li:last-child::before { border-right: 1px solid var(--border-color); border-radius: 0 5px 0 0; }
                        .tree li:first-child::after { border-radius: 5px 0 0 0; }
                        .tree ul ul::before { content: ''; position: absolute; top: 0; left: 50%; border-left: 1px solid var(--border-color); width: 0; height: 20px; }
                        .tree li div { 
                            border: 1px solid var(--border-color); 
                            padding: 10px 15px; 
                            text-decoration: none; 
                            color: var(--text-muted); 
                            font-size: 12px; 
                            display: inline-block; 
                            border-radius: 6px; 
                            background: var(--bg-box); 
                            box-shadow: 0 2px 4px rgba(0,0,0,0.02);
                        }

                        /* WhatsApp Preview Styles */
                        .modal-body-wrapper { display: flex; gap: 18px; align-items: flex-start; }
                        .form-column { flex: 0 0 65%; }
                        .chat-column { flex: 0 0 35%; position: sticky; top: 0; }

                        .whatsapp-container {
                            background: #e5ddd5;
                            background-image: url('https://user-images.githubusercontent.com/15075759/28719144-86dc0f70-73b1-11e7-911d-60d70fcded21.png');
                            border-radius: 12px;
                            overflow: hidden;
                            border: 1px solid var(--border-color);
                            box-shadow: 0 4px 15px rgba(0,0,0,0.1);
                        }
                        .whatsapp-header {
                            background: #075e54;
                            color: white;
                            padding: 10px 15px;
                            display: flex;
                            align-items: center;
                            gap: 10px;
                        }
                        .whatsapp-body {
                            padding: 15px;
                            height: 350px;
                            overflow-y: auto;
                            display: flex;
                            flex-direction: column;
                            gap: 10px;
                        }
                        .wa-bubble {
                            background: white;
                            padding: 8px 12px;
                            border-radius: 0 10px 10px 10px;
                            max-width: 85%;
                            font-size: 14px;
                            position: relative;
                            box-shadow: 0 1px 2px rgba(0,0,0,0.1);
                            white-space: pre-wrap;
                            word-wrap: break-word;
                            color: #333;
                            line-height: 1.4;
                        }
                        .wa-bubble::before {
                            content: '';
                            position: absolute;
                            left: -10px;
                            top: 0;
                            border: 10px solid transparent;
                            border-top-color: white;
                            border-right-color: white;
                        }
                        .wa-bubble-user {
                            align-self: flex-end;
                            background: #dcf8c6;
                            padding: 8px 12px;
                            border-radius: 10px 0 10px 10px;
                            max-width: 85%;
                            font-size: 14px;
                            position: relative;
                            box-shadow: 0 1px 2px rgba(0,0,0,0.1);
                            color: #333;
                            line-height: 1.4;
                        }
                        .wa-bubble-user::after {
                            content: '';
                            position: absolute;
                            right: -10px;
                            top: 0;
                            border: 10px solid transparent;
                            border-top-color: #dcf8c6;
                            border-left-color: #dcf8c6;
                        }
                        .wa-footer {
                            background: #f0f0f0;
                            padding: 10px;
                            display: flex;
                            align-items: center;
                            gap: 10px;
                        }
                        .wa-input {
                            background: white;
                            flex: 1;
                            height: 35px;
                            border-radius: 20px;
                        }

                        /* Tooltip Styles */
                        .info-icon {
                            display: inline-flex;
                            align-items: center;
                            justify-content: center;
                            width: 16px;
                            height: 16px;
                            background: #e9ecef;
                            color: #6c757d;
                            border-radius: 50%;
                            font-size: 11px;
                            font-weight: bold;
                            cursor: help;
                            margin-left: 5px;
                            position: relative;
                        }
                        .tooltip {
                            visibility: hidden;
                            width: 250px;
                            background-color: #333;
                            color: #fff;
                            text-align: center;
                            border-radius: 6px;
                            padding: 10px;
                            position: absolute;
                            z-index: 101;
                            bottom: 125%;
                            left: 50%;
                            margin-left: -125px;
                            opacity: 0;
                            transition: opacity 0.3s;
                            font-weight: normal;
                            font-size: 12px;
                            line-height: 1.4;
                            pointer-events: none;
                            box-shadow: 0 5px 15px rgba(0,0,0,0.2);
                        }
                        .tooltip::after {
                            content: "";
                            position: absolute;
                            top: 100%;
                            left: 50%;
                            margin-left: -5px;
                            border-width: 5px;
                            border-style: solid;
                            border-color: #333 transparent transparent transparent;
                        }
                        .info-icon:hover .tooltip {
                            visibility: visible;
                            opacity: 1;
                        }

${helpGuideCSS}

                        /* Support Bot */
                        .support-toggle {
                            position: fixed;
                            bottom: 20px;
                            right: 20px;
                            background: white;
                            border-radius: 16px;
                            padding: 10px 14px 8px 14px;
                            box-shadow: 0 4px 20px rgba(0,0,0,0.12);
                            border: 1px solid var(--border-color);
                            cursor: pointer;
                            z-index: 120;
                            display: flex;
                            flex-direction: column;
                            align-items: center;
                            gap: 2px;
                            transition: transform 0.2s, box-shadow 0.2s, all 0.2s;
                            user-select: none;
                        }
                        .support-toggle .support-toggle-min {
                            position: absolute;
                            top: -6px;
                            right: -6px;
                            width: 18px;
                            height: 18px;
                            border-radius: 50%;
                            background: #dc3545;
                            color: white;
                            font-size: 12px;
                            font-weight: 700;
                            line-height: 16px;
                            text-align: center;
                            cursor: pointer;
                            border: 1px solid white;
                            box-shadow: 0 2px 6px rgba(0,0,0,0.2);
                            z-index: 2;
                        }
                        .support-toggle.minimized {
                            width: 24px;
                            height: 24px;
                            padding: 0;
                            border-radius: 50%;
                            background: var(--primary-color);
                            box-shadow: 0 2px 10px rgba(0,0,0,0.2);
                            animation: heartbeat 1.6s ease-in-out infinite;
                        }
                        .support-toggle.minimized:hover { transform: scale(1); box-shadow: 0 2px 10px rgba(0,0,0,0.2); }
                        .support-toggle.minimized img,
                        .support-toggle.minimized .label,
                        .support-toggle.minimized .support-toggle-min { display: none; }
                        @keyframes heartbeat {
                            0%, 100% { transform: scale(1); }
                            20% { transform: scale(1.15); }
                            40% { transform: scale(1); }
                            60% { transform: scale(1.12); }
                            80% { transform: scale(1); }
                        }
                        .support-toggle:hover { transform: scale(1.05); box-shadow: 0 6px 25px rgba(0,0,0,0.15); }
                        .support-toggle img { display: block; }
                        .support-toggle .label {
                            font-size: 11px;
                            color: var(--primary-color);
                            font-weight: 600;
                            letter-spacing: 0.3px;
                        }
                        .support-modal {
                            position: fixed;
                            bottom: 90px;
                            right: 20px;
                            width: 380px;
                            height: 520px;
                            background: var(--bg-white);
                            border-radius: 16px;
                            box-shadow: 0 10px 40px rgba(0,0,0,0.15);
                            border: 1px solid var(--border-color);
                            z-index: 119;
                            display: none;
                            flex-direction: column;
                            overflow: hidden;
                        }
                        .support-modal.open { display: flex; }
                        .support-header {
                            background: var(--primary-color);
                            color: white;
                            padding: 15px 20px;
                            display: flex;
                            align-items: center;
                            gap: 10px;
                        }
                        .support-header h4 { margin: 0; font-size: 15px; flex: 1; }
                        .support-header .sub { font-size: 11px; opacity: 0.8; }
                        .support-body {
                            flex: 1;
                            padding: 15px;
                            overflow-y: auto;
                            display: flex;
                            flex-direction: column;
                            gap: 10px;
                            background: #f8f9fa;
                        }
                        .support-body .sb-bubble {
                            max-width: 85%;
                            padding: 10px 14px;
                            border-radius: 12px;
                            font-size: 14px;
                            line-height: 1.5;
                            white-space: pre-wrap;
                            word-wrap: break-word;
                        }
                        .support-body .sb-bubble.bot {
                            background: white;
                            align-self: flex-start;
                            border-bottom-left-radius: 4px;
                            box-shadow: 0 1px 3px rgba(0,0,0,0.08);
                            color: #333;
                        }
                        .support-body .sb-bubble.user {
                            background: var(--primary-color);
                            color: white;
                            align-self: flex-end;
                            border-bottom-right-radius: 4px;
                        }
                        .support-body .typing {
                            align-self: flex-start;
                            display: flex;
                            gap: 4px;
                            padding: 12px 16px;
                            background: white;
                            border-radius: 12px;
                            border-bottom-left-radius: 4px;
                        }
                        .support-body .typing span {
                            width: 8px;
                            height: 8px;
                            background: #ccc;
                            border-radius: 50%;
                            animation: typing 1.4s infinite;
                        }
                        .support-body .typing span:nth-child(2) { animation-delay: 0.2s; }
                        .support-body .typing span:nth-child(3) { animation-delay: 0.4s; }
                        @keyframes typing { 0%,60%,100% { opacity: 0.3; transform: translateY(0); } 30% { opacity: 1; transform: translateY(-4px); } }
                        .support-footer {
                            padding: 10px 15px;
                            border-top: 1px solid var(--border-color);
                            display: flex;
                            gap: 10px;
                            background: white;
                        }
                        .support-footer input {
                            flex: 1;
                            padding: 10px 14px;
                            border: 1px solid var(--border-color);
                            border-radius: 24px;
                            font-size: 14px;
                            outline: none;
                            transition: border-color 0.2s;
                        }
                        .support-footer input:focus { border-color: var(--primary-color); }
                        .support-footer button {
                            width: 40px;
                            height: 40px;
                            border-radius: 50%;
                            background: var(--primary-color);
                            color: white;
                            border: none;
                            cursor: pointer;
                            font-size: 16px;
                            display: flex;
                            align-items: center;
                            justify-content: center;
                            transition: background 0.2s;
                            flex-shrink: 0;
                        }
                        .support-footer button:hover { background: #6d28d9; }
                        .support-footer button:disabled { background: #ccc; cursor: not-allowed; }
                        .support-footer .suggestion-chips {
                            display: flex;
                            flex-wrap: wrap;
                            gap: 6px;
                            margin-bottom: 8px;
                        }
                        .support-footer .chip {
                            padding: 5px 12px;
                            background: #f3f0ff;
                            color: var(--primary-color);
                            border: 1px solid #ddd6fe;
                            border-radius: 16px;
                            font-size: 12px;
                            cursor: pointer;
                            transition: all 0.2s;
                        }
                        .support-footer .chip:hover { background: var(--primary-color); color: white; border-color: var(--primary-color); }

                        /* Mobile Responsive */
                        @media (max-width: 768px) {
                            body { margin: 12px; }
                            .header { flex-direction: column; align-items: stretch; gap: 12px; }
                            .header > div { justify-content: center; }
                            .header h3 { text-align: center; font-size: 16px; }
                            .toolbar { justify-content: flex-end; position: static; }
                            .toolbar.is-stuck { padding: 12px 16px; border-radius: 12px; box-shadow: none; }
                            .toolbar .btn, .toolbar select { width: 100%; min-width: unset; box-sizing: border-box; }
                            .toolbar .tooltip-hover { width: 100%; box-sizing: border-box; }
                            .toolbar .tooltip-hover .btn { width: 100%; }
                            .toolbar select { font-size: 14px; }
                            .table-wrap { overflow-x: auto; -webkit-overflow-scrolling: touch; margin: 0 -4px; }
                            .table-wrap table { min-width: 680px; }
                            .modal-content { width: 95% !important; max-width: 100% !important; margin: 10px auto; padding: 16px; box-sizing: border-box; }
                            .modal { padding: 10px 0; }
                            .modal-body-wrapper { flex-direction: column; }
                            .form-column { flex: 1 1 auto !important; }
                            .chat-column { flex: 1 1 auto !important; position: static !important; }
                            .chat-column .whatsapp-container { position: static !important; }
                            .whatsapp-body { height: 250px; }
                            #wizardContainer > div { flex-direction: column; }
                            .info-icon .tooltip { width: 200px; margin-left: -100px; font-size: 11px; }
                            #wizardAsk { padding: 20px 10px; }
                            #wizardAsk p { font-size: 16px; }
                            #wizardAsk button { padding: 12px 20px !important; font-size: 14px !important; width: 100%; }
                            .support-modal { right: 10px; bottom: 80px; width: calc(100% - 20px); height: 60vh; }
                            .support-toggle { right: 10px; bottom: 10px; }
                            .btn { min-width: unset; }
                            #editTriggerGroup { flex-direction: column; }
                            #editTriggerGroup .form-group { flex: 1 1 auto; }
                            #addFullForm .modal-body-wrapper .form-column > form > div:first-child { flex-direction: column; }
                            #addFullForm .modal-body-wrapper .form-column > form .tags-flex-row,
                            #editTagsGroup .tags-flex-row { flex-direction: column; }
                            .help-sidebar { width: 280px; left: -280px; }
                            .help-toggle.open { left: 280px; }
                        }
                        @media (max-width: 480px) {
                            body { margin: 8px; }
                            .table-wrap table { font-size: 12px; }
                            .header h3 { font-size: 14px; }
                            .status-box { font-size: 10px; padding: 2px 8px; }
                            .modal-content { padding: 12px; }
                            .form-group input, .form-group textarea { font-size: 16px; padding: 10px; }
                            .form-group label { font-size: 13px; }
                            .whatsapp-body { height: 200px; }
                            .wa-bubble, .wa-bubble-user { max-width: 90%; font-size: 13px; }
                            .support-modal { width: calc(100% - 10px); right: 5px; bottom: 75px; height: 55vh; }
                            .support-toggle { right: 5px; bottom: 5px; padding: 8px 10px 6px 10px; }
                            .support-toggle canvas { width: 32px; height: 32px; }
                            .help-sidebar { width: 240px; left: -240px; }
                            .help-toggle.open { left: 240px; }
                            #wizardAsk button { padding: 10px 16px !important; font-size: 13px !important; }
                        }
                    </style>
                    <script src="/js/robot-logo.js"></script>
                </head>
                <body>
                    <div class="header">
                        <div style="display: flex; align-items: center; gap: 15px;">
                            <a href="/" style="display:block;"><img src="/img/wamenu_logo_name.png" alt="WaMenu Banner" style="width:100%;max-width:10em;height:auto;margin-bottom:10px;display:block;margin-left:auto;margin-right:auto;object-fit:contain;"></a>
                            <div>
                                <h3 style="margin:0;">(Modo: Editor) · Plan ${(((targetUser && targetUser.plan) || (req.user && req.user.plan) || 'estandar') === 'premium') ? 'Premium' : 'Estándar'}</h3>
                                <div class="status-box" id="statusBox"><span class="status-dot off" id="statusDot"></span> <span id="statusLabel">Verificando...</span><span class="status-help" id="statusHelp" style="display:none;position:relative;cursor:pointer;margin-left:6px;font-size:13px;color:#888;border:1px solid #ccc;border-radius:50%;width:18px;height:18px;line-height:18px;text-align:center;font-weight:700;">?<span class="status-help-tip" style="display:none;position:absolute;top:calc(100% + 8px);left:50%;transform:translateX(-50%);background:#333;color:#fff;padding:10px 14px;border-radius:8px;font-size:12px;font-weight:400;line-height:1.5;white-space:normal;width:240px;text-align:left;z-index:9999;box-shadow:0 2px 8px rgba(0,0,0,.15);"></span></span></div>
                            </div>
                        </div>

                        <script>
                        (function(){
                            var help=document.getElementById('statusHelp');
                            if(!help)return;
                            var tip=help.querySelector('.status-help-tip');
                            help.addEventListener('mouseenter',function(){tip.style.display='block';});
                            help.addEventListener('mouseleave',function(){tip.style.display='none';});
                        })();
                        </script>
                    </div>
                    ${!req.user.emailVerified ? '<div style="width:100%;max-width:1000px;padding:12px 20px;margin:0 auto 16px;background:#fff4e5;border:1px solid #ff980040;border-radius:8px;font-size:14px;color:#b45309;text-align:center;">Tu email no está verificado. Revisá tu casilla o <a href="/app/verify-email-sent" style="color:#b45309;text-decoration:underline;font-weight:600;">reenviá el email de verificación</a>.</div>' : ''}
                    ${(() => {
                        if (!targetUser || !targetUser.trialEndDate) return '';
                        const estado = billingService.estadoSuscripcion(targetUser.fechaVencimiento, targetUser.trialEndDate);
                        if (estado !== 'trial') return '';
                        const diasR = billingService.diasRestantesTrial(targetUser.trialEndDate);
                        if (diasR === null || diasR === undefined || diasR < 0) return '';
                        const bannerColor = diasR <= 2 ? '#dc2626' : (diasR <= 5 ? '#b45309' : '#00bc7d');
                        const bannerText = diasR === 0
                            ? 'Tu prueba termina hoy'
                            : 'Te quedan ' + diasR + ' día' + (diasR !== 1 ? 's' : '') + ' de prueba gratuita';
                        return '<div style="width:100%;max-width:1000px;padding:10px 16px;margin:0 auto 16px;background:' + bannerColor + '15;border:1px solid ' + bannerColor + '40;border-radius:8px;font-size:13px;color:' + bannerColor + ';text-align:center;font-weight:600;">' +
                            bannerText + (diasR <= 5 ? ' — <a href="/suscripcion" style="color:' + bannerColor + ';text-decoration:underline;">Activar plan</a>' : '') +
                            '</div>';
                    })()}
                    <div class="toolbar">
                            ${botSelector}
                            ${isAdmin ? `<a href="/app/admin" class="btn btn-admin">${icon('cog6Tooth', 'w-4 h-4 inline')} Admin</a>` : ''}
                            ${isAdmin ? '' : `<button onclick="showMisPagos()" class="btn btn-pagos">${icon('creditCard', 'w-4 h-4 inline')} Mis Pagos</button>`}
                            <button onclick="showVisual()" class="btn btn-visual">${icon('eye', 'w-4 h-4 inline')} Visualizar</button>
                            <a href="/app/qr" class="btn btn-qr">${icon('qrCode', 'w-4 h-4 inline')} WhatsApp QR</a>
                            <a href="/app/refresh?botId=${botId}" class="btn btn-refresh">${icon('arrowPath', 'w-4 h-4 inline')} Refrescar</a>
                            <span class="tooltip-hover tooltip-below">
                                <a href="/app/pedidos/${botId}" target="_blank" class="btn btn-pagos">${icon('documentText', 'w-4 h-4 inline')} Pedidos</a>
                                <span class="tooltip-bubble">Si configurás tu bot como "Bot de catálogo" podrás ver los pedidos en esta base de datos.</span>
                            </span>
                            <a href="https://calendar.google.com/calendar/r" target="_blank" class="btn btn-calendar">${icon('calendar', 'w-4 h-4 inline')} Calendario</a>
                            <a href="/app/logout" class="btn btn-red">${icon('arrowLeft', 'w-4 h-4 inline')} Salir</a>
                    </div>

${helpGuideHTML}

                    <!-- Tipo de Bot + Google Calendar -->
                    <div class="schedule-section">
                        <div class="step-toggle" onclick="toggleStep('step1Body', this)" style="display:flex; align-items:flex-start; justify-content:space-between; gap:10px;">
                            <div>
                                <div style="display:inline-block; background:#0f6b4f; color:#fff; font-size:11px; font-weight:700; letter-spacing:0.5px; padding:4px 10px; border-radius:4px; margin-bottom:8px;">PASO 1 · CONFIGURÁ EL TIPO DE BOT</div>
                                <h3>${icon('sparkles', 'w-4 h-4 inline text-purple-400')} Tipo de Bot</h3>
                            </div>
                            <span class="step-toggle-arrow" style="font-size:14px; color:var(--text-muted); transform:rotate(-90deg);">${icon('chevronDown', 'w-4 h-4 inline')}</span>
                        </div>
                        <div class="step-body" id="step1Body" style="display:none;">
                        <p class="muted">Definí qué tipo de operación maneja este bot. Al elegir <strong>"Gestor de Turnos"</strong> se ocultan los módulos de carrito y se habilita la configuración de Google Calendar.</p>
                        <div class="online-row">
                            <select id="botTypeInput" onchange="onBotTypeChange()" style="padding: 10px 14px; border: 1px solid var(--border-color); border-radius: 8px; font-size: 15px; width: 100%; max-width: 420px;">
                                <option value="CARRITO">${icon('shoppingCart', 'w-4 h-4 inline')} Bot de Catálogo / Carrito de Compras (Ventas, Menú, Productos)</option>
                                <option value="TURNOS">${icon('calendar', 'w-4 h-4 inline')} Bot Gestor de Turnos / Agenda (Reservas, Citas)</option>
                                <option value="FAQ">${icon('questionMarkCircle', 'w-4 h-4 inline')} Bot de Consultas Generales / FAQ</option>
                                ${(isAdmin || botId === 'cli_854428ee') ? '<option value="custom_milton">' + icon('sparkles', 'w-4 h-4 inline') + ' Flujo Mayorista Personalizado (Milton)</option>' : ''}
                            </select>
                        </div>

                        <div id="calendarSection" style="display: none; margin-top: 18px; padding: 16px; background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 10px;">
                            <div onclick="toggleCalendarSection()" style="font-weight: 700; color: #166534; margin-bottom: 12px; display: flex; align-items: center; gap: 6px; cursor: pointer; user-select: none;">${icon('calendar', 'w-4 h-4 inline')} Configuración de Google Calendar
                                <span class="calendar-toggle-arrow" id="calendarToggleArrow" style="display:inline-flex;align-items:center;justify-content:center;font-size:12px;transition:transform 0.2s;transform:rotate(-90deg);">${icon('chevronDown', 'w-4 h-4 inline')}</span>
                                <span onclick="event.stopPropagation(); openCalendarHelp()" style="display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;background:#e9ecef;color:#6c757d;border-radius:50%;font-size:12px;font-weight:bold;cursor:pointer;border:1px solid #ced4da;" title="Cómo conectar tu calendario">?</span>
                                <a href="https://youtu.be/9qY2tMi8gQk" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation();" style="display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;background:#e9ecef;color:#6c757d;border-radius:50%;cursor:pointer;border:1px solid #ced4da;" title="Ver video tutorial">${icon('videoCamera', 'w-3 h-3 inline')}</a>
                            </div>
                            <div id="calendarBody" style="display: none;">
                            <div style="display: flex; flex-direction: column; gap: 12px;">
                                <div style="display: flex; align-items: center; gap: 12px; flex-wrap: wrap;">
                                    <label style="font-weight: 600; min-width: 200px;">Calendar ID:<span class="info-icon" style="margin-left:4px;">i<span class="tooltip" style="width: 320px; margin-left: -160px; text-align: left;">
                                        <strong>¿Cómo obtener el Calendar ID?</strong><br><br>
                                        1. Abrí <strong>Google Calendar</strong> en el navegador.<br>
                                        2. Hacé clic en el engranaje ${icon('cog6Tooth', 'w-4 h-4 inline')} ${icon('arrowRight', 'w-4 h-4 inline')} <strong>Configuración</strong>.<br>
                                        3. En el panel izquierdo, buscá tu calendario y hacé clic en su nombre.<br>
                                        4. En "Integrar calendario" está el <strong>ID del calendario</strong> (ej: <code>tucalendario@gmail.com</code> o <code>...@group.calendar.google.com</code>).<br><br>
                                        <strong>¿Cómo darle permisos de edición al bot?</strong><br><br>
                                        1. En "Configuración del calendario", buscá <strong>Compartir con usuarios específicos</strong>.<br>
                                        2. Agregá la cuenta de Google del bot: <code>${process.env.ADMIN_EMAIL || 'la cuenta de Google vinculada al bot'}</code><br>
                                        3. En el rol, elegí <strong>Realizar cambios en eventos</strong> (no solo "Ver").<br>
                                        4. Aceptá la invitación que llegue a esa cuenta.<br><br>
                                        ${icon('lightBulb', 'w-4 h-4 inline text-yellow-400')} Sin este permiso el bot no podrá crear turnos.
                                    </span></span></label>
                                    <input type="text" id="calendarIdInput" placeholder="xxxx@gmail.com o /c/...@group.calendar.google.com" style="flex: 1; min-width: 260px; padding: 8px 12px; border: 1px solid var(--border-color); border-radius: 6px; font-size: 14px; box-sizing: border-box;">
                                </div>
                                <div style="font-size: 12px; color: #777;">Vinculación: compartí <a href="https://calendar.google.com/" target="_blank" rel="noopener noreferrer" style="color: #166534; text-decoration: underline;">tu calendario</a> con la cuenta de Google vinculada al bot (<code>${process.env.ADMIN_EMAIL || 'cuenta del bot'}</code>) con permisos de edición y pegá su ID. No hay OAuth individual por bot.</div>
                                <div style="display: flex; align-items: center; gap: 12px; flex-wrap: wrap;">
                                    <label style="font-weight: 600; min-width: 200px;">Duración del turno (min):</label>
                                    <input type="number" id="slotDurationInput" value="30" min="5" step="5" style="width: 100px; padding: 8px 12px; border: 1px solid var(--border-color); border-radius: 6px; font-size: 14px;">
                                </div>
                                <div style="display: flex; align-items: center; gap: 12px; flex-wrap: wrap;">
                                    <label style="font-weight: 600; min-width: 200px;">Salto mínimo de reserva (hs):</label>
                                    <input type="number" id="minNoticeInput" value="2" min="0" style="width: 100px; padding: 8px 12px; border: 1px solid var(--border-color); border-radius: 6px; font-size: 14px;">
                                    <small style="color:#777;">No permitir turnos con menos de estas horas de anticipación.</small>
                                </div>
                                <div style="display: flex; align-items: center; gap: 12px; flex-wrap: wrap;">
                                    <label style="font-weight: 600; min-width: 200px;">Recordatorio de turno:</label>
                                    <label style="display:flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" id="reminderEnabledInput" style="width:17px;height:17px;cursor:pointer;"> Activar recordatorios</label>
                                </div>
                                <div style="display: flex; align-items: center; gap: 12px; flex-wrap: wrap;">
                                    <label style="font-weight: 600; min-width: 200px;">Recordar (antes del turno):</label>
                                    <select id="reminderHoursInput" style="width: 120px; padding: 8px 12px; border: 1px solid var(--border-color); border-radius: 6px; font-size: 14px;">
                                        <option value="2">2 horas</option>
                                        <option value="24">24 horas</option>
                                    </select>
                                    <small style="color:#777;">Envía un recordatorio al cliente con opciones confirmar/cancelar (solo 8:00 a 22:00 hs).</small>
                                </div>
                                <div style="display: flex; align-items: center; gap: 12px; flex-wrap: wrap;">
                                    <label style="font-weight: 600; min-width: 200px;">Lista de espera:</label>
                                    <label style="display:flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" id="waitlistEnabledInput" style="width:17px;height:17px;cursor:pointer;"> Activar lista de espera</label>
                                </div>
                                <div style="font-size: 12px; color: #777;">Con la lista de espera activa, los horarios ocupados se muestran tachados "(solicitar si cancela)" y se avisa al primero de la cola si se libera un turno.</div>
                                <div style="display: flex; align-items: center; gap: 12px; flex-wrap: wrap;">
                                    <label style="font-weight: 600; min-width: 200px;">Mis turnos:</label>
                                    <label style="display:flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" id="misTurnosEnabledInput" style="width:17px;height:17px;cursor:pointer;"> Mostrar "Mis turnos" en el menú</label>
                                </div>
                                <div style="display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-left: 8px;">
                                    <label style="font-weight: 600; min-width: 200px;">Cancelación:</label>
                                    <label style="display:flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" id="misTurnosCancelarInput" style="width:17px;height:17px;cursor:pointer;"> Permitir cancelar turno desde "Mis turnos"</label>
                                </div>
                                <div style="font-size: 12px; color: #777;">"Mis turnos" le muestra al cliente sus turnos reservados con opciones de confirmar/cancelar. Se agrega automáticamente al menú principal.</div>
                                <div style="display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-left: 8px;">
                                    <label style="font-weight: 600; min-width: 200px;">Cancelación en recordatorio:</label>
                                    <label style="display:flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" id="recordatorioCancelarInput" style="width:17px;height:17px;cursor:pointer;"> Permitir cancelar turno desde el recordatorio</label>
                                </div>
                                <div style="font-size: 12px; color: #777;">Si está desactivado, el recordatorio solo mostrará la opción de confirmar asistencia, sin poder cancelar el turno.</div>
                                <div style="display: flex; align-items: center; gap: 12px; flex-wrap: wrap;">
                                    <label style="font-weight: 600; min-width: 200px;">Reprogramar:</label>
                                    <label style="display:flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" id="reprogramarEnabledInput" style="width:17px;height:17px;cursor:pointer;"> Ofrecer reprogramar el turno al cancelar</label>
                                </div>
                                <div style="font-size: 12px; color: #777;">Al cancelar un turno, el bot le pregunta al cliente si quiere reprogramar su turno para otro momento (1: Sí / 2: No).</div>
                            </div>

                            <div style="margin-top: 16px;">
                                <div style="font-weight: 700; color: #166534; margin-bottom: 8px;">Días y Horarios de Atención del Negocio</div>
                                <div style="font-size: 12px; color: #777; margin-bottom: 8px;">Estos son los horarios en los que tu <strong>negocio atiende</strong> y hay <strong>turnos disponibles</strong> para reservar. Solo se ofrecerán turnos dentro de estos rangos (hora local de Argentina).<br>
                                <small>${icon('informationCircle', 'w-4 h-4 inline')} <strong>Distinto de</strong> los "Horarios de Atención del Bot" (más arriba), que definen cuándo el bot responde mensajes.</small></div>
                                <table id="businessHoursTable" style="width: 100%; max-width: 560px; border-collapse: collapse; font-size: 14px;">
                                    <thead>
                                        <tr style="text-align:left; color:#166534;">
                                            <th style="padding:4px 8px;">Día</th>
                                            <th style="padding:4px 8px;">Atiende</th>
                                            <th style="padding:4px 8px;">Desde</th>
                                            <th style="padding:4px 8px;">Hasta</th>
                                        </tr>
                                    </thead>
                                    <tbody id="businessHoursBody"></tbody>
                                </table>
                            </div>

                            <div class="schedule-actions">
                                <button class="btn btn-green schedule-save-btn" onclick="probarDisponibilidad()">Probar disponibilidad</button>
                                <span class="schedule-status" id="availStatus"></span>
                            </div>
                            </div>
                        </div>

                        <div class="schedule-actions">
                            <button class="btn btn-green schedule-save-btn" onclick="saveBotTypeConfig()">Guardar tipo de bot</button>
                            <span class="schedule-status" id="botTypeStatus"></span>
                        </div>
                        </div>
                    </div>

                        <!-- Modal Mis Pagos (historial de suscripción) -->
                        <div id="pagosModal" class="modal">
                            <div class="modal-content" style="width: 90%; max-width: 760px;">
                                <span onclick="closeModal('pagosModal')" style="float:right; cursor:pointer; font-size:24px;">&times;</span>
                                <h2>${icon('receiptPercent', 'w-4 h-4 inline')} Mis Pagos</h2>
                                <div id="pagosSuscripcionInfo" style="margin-bottom:16px;"></div>
                                <div id="pagosTableWrap" style="overflow-x:auto;">
                                    <table style="width:100%; border-collapse:collapse; font-size:14px;">
                                        <thead>
                                            <tr style="background:#f3f4f6; text-align:left;">
                                                <th style="padding:8px 10px; border-bottom:2px solid #e5e7eb;">Fecha</th>
                                                <th style="padding:8px 10px; border-bottom:2px solid #e5e7eb;">Concepto</th>
                                                <th style="padding:8px 10px; border-bottom:2px solid #e5e7eb;">Período</th>
                                                <th style="padding:8px 10px; border-bottom:2px solid #e5e7eb; text-align:right;">Monto</th>
                                                <th style="padding:8px 10px; border-bottom:2px solid #e5e7eb;">Factura</th>
                                            </tr>
                                        </thead>
                                        <tbody id="pagosTableBody">
                                            <tr><td colspan="5" style="padding:20px; text-align:center; color:#888;">Cargando...</td></tr>
                                        </tbody>
                                    </table>
                                </div>
                                <p style="color:#777; font-size:12px; line-height:1.5; margin-top:12px;">
                                    ${icon('lightBulb', 'w-4 h-4 inline text-yellow-400')} Estos son los pagos que se acreditaron en tu suscripción. Ante cualquier consulta sobre un pago, escribinos por WhatsApp.
                                </p>
                            </div>
                        </div>

                        <!-- Modal Ayuda Google Calendar -->
                        <div id="calendarHelpModal" class="modal">
                            <div class="modal-content" style="width: 90%; max-width: 760px;">
                                <span onclick="closeModal('calendarHelpModal')" style="float:right; cursor:pointer; font-size:24px;">&times;</span>
                                <h2>${icon('calendar', 'w-4 h-4 inline')} Cómo conectar tu Google Calendar</h2>
                                <p style="color:#555; font-size:14px; line-height:1.6;">Seguí estos pasos para obtener el <strong>Calendar ID</strong> de tu calendario y compartirlo con el bot.</p>
                                <ol style="font-size:14px; color:#333; line-height:1.7; padding-left:20px;">
                                    <li>Abrí <a href="https://calendar.google.com/" target="_blank" rel="noopener">Google Calendar</a> en tu computadora.</li>
                                    <li>Mirá el lado izquierdo de la pantalla.</li>
                                    <li>Buscá la lista <strong>Mis calendarios</strong>.
                                        <div style="margin:8px 0;"><img src="/img/1cap_mis_calendarios.png" alt="Lista Mis calendarios" style="max-width:100%; border:1px solid #ddd; border-radius:8px;"></div>
                                    </li>
                                    <li>Poné el puntero sobre tu calendario (el que vas a usar para tu negocio).</li>
                                    <li>Hacé clic en los tres puntos.</li>
                                    <li>Entrá en <strong>Configuración y uso compartido</strong>.
                                        <div style="margin:8px 0;"><img src="/img/2cap_mis_calendarios.png" alt="Configuración y uso compartido" style="max-width:100%; border:1px solid #ddd; border-radius:8px;"></div>
                                    </li>
                                    <li>Bajá hasta la parte llamada <strong>Integrar calendario</strong>.</li>
                                    <li>Copiá el texto en <strong>ID del calendario</strong>.
                                        <div style="margin:8px 0;"><img src="/img/4cap_mis_calendarios.png" alt="ID del calendario" style="max-width:100%; border:1px solid #ddd; border-radius:8px;"></div>
                                    </li>
                                    <li>Dale permisos de edición a este email: <code style="background:#f0fdf4; padding:2px 6px; border-radius:4px; color:#166534; font-weight:600;">${process.env.ADMIN_EMAIL || 'la cuenta de Google vinculada al bot'}</code></li>
                                </ol>
                                <p style="color:#777; font-size:12px; line-height:1.5;">${icon('lightBulb', 'w-4 h-4 inline text-yellow-400')} Sin permisos de edición el bot no podrá crear turnos en tu calendario. Pegá el ID copiado en el campo <strong>Calendar ID</strong> de esta página.</p>
                            </div>
                        </div>

                    <!-- Horarios de Atención -->
                    <style>
                        .schedule-section { margin-top: 30px; padding: 20px 24px; border-top: 2px solid var(--border-color); background: var(--bg-box); border-radius: 12px; }
                        .schedule-section h3 { margin: 0 0 6px 0; color: var(--text-main); }
                        .schedule-section .muted { color: var(--text-muted); font-size: 13px; margin: 0 0 16px 0; line-height: 1.5; }
                        .may-step-badge { display:inline-block; background:#059669; color:#fff; font-size:11px; font-weight:700; padding:2px 8px; border-radius:999px; margin-right:8px; letter-spacing:0.3px; }
                        .may-var { color:#1e3a8a; font-weight:700; }
                        .may-flow-info { background:#d1fae5; border:1px dashed #10b981; border-radius:8px; padding:14px 16px; margin-top:18px; color:#064e3b; font-size:13px; line-height:1.9; }
                        .step-toggle { cursor: pointer; user-select: none; }
                        .step-toggle:hover h3 { color: var(--primary-color); }
                        .step-toggle .step-toggle-arrow { transition: transform 0.2s; display: inline-flex; }
                        .online-row { display: flex; align-items: center; gap: 10px; font-weight: 600; font-size: 15px; }
                        .online-row input[type="checkbox"] { width: 18px; height: 18px; cursor: pointer; }
                        .day-check { width: 17px; height: 17px; cursor: pointer; }
                        .schedule-days { display: flex; gap: 12px; flex-wrap: wrap; margin-top: 16px; }
                        .schedule-day { flex: 1 1 170px; min-width: 170px; max-width: 250px; border: 1px solid var(--border-color); border-radius: 10px; padding: 12px; background: #fff; }
                        .schedule-day-header { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; font-weight: 700; font-size: 14px; color: var(--text-main); }
                        .schedule-day-header label { margin: 0; cursor: pointer; }
                        .schedule-ranges { display: flex; flex-direction: column; gap: 6px; margin-bottom: 10px; }
                        .range-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
                        .range-row input[type="time"] { padding: 6px 8px; border: 1px solid var(--border-color); border-radius: 6px; font-size: 13px; width: 92px; box-sizing: border-box; }
                        .no-ranges { color: #999; font-style: italic; font-size: 13px; }
                        .schedule-actions { margin-top: 18px; display: flex; align-items: center; gap: 14px; }
                        .schedule-status { font-size: 13px; color: #888; }
                        .schedule-save-btn { background: var(--primary-color) !important; color: white !important; border: none !important; }
                        .schedule-save-btn:hover { background: var(--primary-hover) !important; color: white !important; border: none !important; }
                    </style>
                    <div class="schedule-section">
                        <div class="step-toggle" onclick="toggleStep('step2Body', this)" style="display:flex; align-items:flex-start; justify-content:space-between; gap:10px;">
                            <div>
                                <div style="display:inline-block; background:#0f6b4f; color:#fff; font-size:11px; font-weight:700; letter-spacing:0.5px; padding:4px 10px; border-radius:4px; margin-bottom:8px;">PASO 2 · CONFIGURÁ LOS HORARIOS DE ATENCIÓN DEL BOT</div>
                                <h3>${icon('clock', 'w-4 h-4 inline')} Horarios de Atención del Bot</h3>
                            </div>
                            <span class="step-toggle-arrow" style="font-size:14px; color:var(--text-muted); transform:rotate(-90deg);">${icon('chevronDown', 'w-4 h-4 inline')}</span>
                        </div>
                        <div class="step-body" id="step2Body" style="display:none;">
                        <p class="muted">Estos son los horarios en los que <strong>el bot atiende y responde mensajes</strong>. Si está <strong>"online 24/7"</strong> responde todo el día, todos los días. Si lo destildás, indicá los días y rangos de horario (hora local de Argentina) en los que querés que responda. Se puede agregar más de un rango por día.<br>
                        <small>${icon('informationCircle', 'w-4 h-4 inline')} <strong>Distinto de</strong> los "Días y Horarios de Atención" de la configuración de Google Calendar, que definen cuándo hay turnos disponibles del negocio.</small></p>
                        <div class="online-row">
                            <input type="checkbox" id="online247" onchange="toggleScheduleEditor()">
                            <label for="online247" style="margin:0;cursor:pointer;">Bot online 24/7</label>
                        </div>
                        <div id="scheduleEditor" style="display:none; margin-top:8px;">
                            <div id="scheduleDays" class="schedule-days"></div>
                        </div>
                        <div class="schedule-actions">
                            <button class="btn btn-green schedule-save-btn" onclick="saveSchedule()">Guardar horarios</button>
                            <span class="schedule-status" id="scheduleStatus"></span>
                        </div>
                        </div>
                    </div>

                    <div class="schedule-section" id="step3Section">
                        <div class="step-toggle" onclick="toggleStep('step3Body', this)" style="display:flex; align-items:flex-start; justify-content:space-between; gap:10px;">
                            <div>
                                <div style="display:inline-block; background:#0f6b4f; color:#fff; font-size:11px; font-weight:700; letter-spacing:0.5px; padding:4px 10px; border-radius:4px; margin-bottom:8px;">PASO 3 · EDITÁ TU BOT. COMENZÁ HACIENDO CLIC EN EL BOTÓN "+ HIJO" EN LA COLUMNA DERECHA DE ACCIONES.</div>
                                <h3>${icon('wrenchScrewdriver', 'w-4 h-4 inline')} Editor de Menú</h3>
                            </div>
                            <span class="step-toggle-arrow" style="font-size:14px; color:var(--text-muted); ${hasMenuContent ? '' : 'transform:rotate(-90deg);'}}">${icon('chevronDown', 'w-4 h-4 inline')}</span>
                        </div>
                        <div class="step-body" id="step3Body" style="${hasMenuContent ? '' : 'display:none;'}">
                    <div style="display:flex; align-items:center; gap:12px; flex-wrap:wrap; padding:0 4px 12px; border-bottom:1px solid var(--border-color); margin-bottom:12px;">
                        <label style="font-weight:600; min-width:260px;">Silencio tras finalizar pedido (min):</label>
                        <input type="number" id="silencioPostOrderInput" min="0" step="1" placeholder="0 = desactivado" style="width:120px; padding:8px 12px; border:1px solid var(--border-color); border-radius:6px; font-size:14px; box-sizing:border-box;">
                        <button type="button" onclick="saveMenuSilencio()" style="padding:8px 16px; background:var(--primary-color); color:white; border:none; border-radius:6px; font-size:14px; font-weight:600; cursor:pointer;">Guardar</button>
                        <span id="menuSilencioStatus" style="font-size:13px;"></span>
                        <div style="flex-basis:100%; font-size:12px; color:#777; line-height:1.5;">Tras recibir el comprobante de pago, el bot <strong>no responderá</strong> a mensajes del cliente durante la cantidad de minutos indicada (para que dueño y cliente conversen sin interferencia). Dejalo en <strong>0</strong> o vacío para desactivarlo.</div>
                    </div>
                    <div class="col-toggle-wrap">
                    <button type="button" class="col-toggle-btn" onclick="event.stopPropagation(); toggleColMenu()" title="Columnas visibles">⋮</button>
                    <div class="col-toggle-menu" id="colToggleMenu">
                        <div class="ctm-title">Ver</div>
                        <label><input type="checkbox" checked onchange="if(typeof toggleCol==='function') toggleCol('precio', this.checked)"> Precio</label>
                        <label><input type="checkbox" checked onchange="if(typeof toggleCol==='function') toggleCol('pedido', this.checked)"> Pedido</label>
                        <label><input type="checkbox" checked onchange="if(typeof toggleCol==='function') toggleCol('cant', this.checked)"> Cant.</label>
                        <label><input type="checkbox" checked onchange="if(typeof toggleCol==='function') toggleCol('fin', this.checked)"> Fin</label>
                        <label><input type="checkbox" checked onchange="if(typeof toggleCol==='function') toggleCol('datos', this.checked)"> Datos</label>
                        <label><input type="checkbox" checked onchange="if(typeof toggleCol==='function') toggleCol('archivo', this.checked)"> Archivo</label>
                        <label><input type="checkbox" checked onchange="if(typeof toggleCol==='function') toggleCol('pagar', this.checked)"> Pagar</label>
                        <label><input type="checkbox" checked onchange="if(typeof toggleCol==='function') toggleCol('redirigir', this.checked)"> Redirigir</label>
                        <label><input type="checkbox" checked onchange="if(typeof toggleCol==='function') toggleCol('disp', this.checked)"> Disp.</label>
                        <div class="ctm-sep"></div>
                        <label><input type="checkbox" onchange="if(typeof window.toggleCompact==='function'){try{window.toggleCompact(this.checked)}catch(e){}}"> Vista compacta</label>
                    </div>
                    <div class="table-wrap">
                    <table id="menuTable">
                        <thead>
                            <tr>
                                <th>Disparador</th>
                                <th>Título</th>
                                <th>Mensaje (Resumen)</th>
                                <th>Acciones</th>
                                <th class="th-mini col-precio">Precio</th>
                                <th class="th-mini col-pedido">Pedido</th>
                                <th class="th-mini col-cant">Cant.</th>
                                <th class="th-mini col-fin">Fin</th>
                                <th class="th-mini col-datos">Datos</th>
                                <th class="th-mini col-archivo">Archivo</th>
                                <th class="th-mini col-pagar">Pagar</th>
                                <th class="th-mini col-redirigir">Redirigir</th>
                                <th class="th-mini col-disp">Disp.</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${rowsHtml}
                        </tbody>
                    </table>
                    </div>
                    </div>
                        </div>
                    </div>

                    <!-- Asistente IA (Premium) -->
                    ${(targetUser && targetUser.plan === 'premium') ? `
                    <div class="schedule-section">
                        <div class="step-toggle" onclick="toggleStep('aiBody', this)" style="display:flex; align-items:flex-start; justify-content:space-between; gap:10px;">
                            <div>
                                <div style="display:inline-block; background:#7c3aed; color:#fff; font-size:11px; font-weight:700; letter-spacing:0.5px; padding:4px 10px; border-radius:4px; margin-bottom:8px;">ASISTENTE IA · PLAN PREMIUM</div>
                                <h3>${icon('sparkles', 'w-4 h-4 inline')} Asistente IA con GPT-4o mini</h3>
                            </div>
                            <span class="step-toggle-arrow" style="font-size:14px; color:var(--text-muted); transform:rotate(-90deg);">${icon('chevronDown', 'w-4 h-4 inline')}</span>
                        </div>
                        <div class="step-body" id="aiBody" style="display:none;">
                            <p class="muted">Cuando el asistente está <strong>activado</strong>, el bot atiende a tus clientes en <strong>lenguaje natural</strong> (reserva turnos, responde consultas y arma pedidos) en lugar del menú de opciones numeradas.</p>
                            <div style="display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-top: 8px;">
                                <label style="font-weight: 600; min-width: 200px;">Activar asistente IA:</label>
                                <label style="display:flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" id="aiEnabledInput" style="width:17px;height:17px;cursor:pointer;"> Asistente activo</label>
                            </div>
                            <div style="display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-top: 8px;">
                                <label style="font-weight: 600; min-width: 200px;">Estilo de habla:</label>
                                <select id="aiEstiloInput" onchange="toggleAiCustom()" style="width: 280px; padding: 8px 12px; border: 1px solid var(--border-color); border-radius: 6px; font-size: 14px; box-sizing: border-box;">
                                    <option value="profesional">Profesional y amable</option>
                                    <option value="cercano">Cercano y con emojis</option>
                                    <option value="formal">Formal y breve</option>
                                    <option value="custom">Custom (definir el mío)</option>
                                </select>
                            </div>
                            <div id="aiCustomWrap" style="display:none; margin-top: 8px;">
                                <label style="font-weight: 600; display:block; margin-bottom: 6px;">Instrucciones personalizadas:</label>
                                <textarea id="aiPromptCustomInput" rows="4" placeholder="Escribí el estilo/instrucciones que querés que use el asistente..." style="width:100%; padding:8px 12px; border:1px solid var(--border-color); border-radius:6px; font-size:14px; box-sizing:border-box;"></textarea>
                            </div>
                            <div style="margin-top: 8px;">
                                <label style="font-weight: 600; display:block; margin-bottom: 6px;">Agregar instrucciones a tu asistente</label>
                                <textarea id="aiInstruccionesInput" rows="4" placeholder="Escribí reglas o datos extra que querés que respete el asistente (ej: \"Los jueves no se atiende\", \"Ofrecé descuento del 10% en cortes\", \"El local cierra a las 20hs\")..." style="width:100%; padding:8px 12px; border:1px solid var(--border-color); border-radius:6px; font-size:14px; box-sizing:border-box;"></textarea>
                            </div>
                            <div style="margin-top: 10px;">
                                <label style="display:flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" id="aiSugerirComplementoInput" style="width:17px;height:17px;cursor:pointer;"> Sugerir producto/servicio complementario al finalizar el pedido</label>
                                <p class="muted" style="margin:4px 0 0;">Cuando el cliente va a confirmar su pedido, el asistente analiza el catálogo real y propone un producto/servicio complementario antes del pago. Podés precisar la regla en "Instrucciones" (ej: "al finalizar, sugerí una bebida" o "sugerí un combo"). El cliente puede rechazarlo y pagar igual.</p>
                            </div>
                            <div style="margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--border-color);">
                                <label style="font-weight: 700; display:block; margin-bottom: 6px;">Derivar a un humano (asistentes/vendedores por categoría)</label>
                                <p class="muted" style="margin:0 0 8px;">Opcional: cargá uno o más contactos de derivación. Cada contacto puede tener categorías/áreas (ej: "tecnico, reparaciones"). Cuando el asistente detecte un cliente decidido a comprar o que pide hablar con un asesor, le avisa al contacto cuya categoría coincida (si no coincide ninguna, al primero) por WhatsApp con los datos del cliente y le dice que un asesor lo contactará.</p>
                                <div style="margin-top: 8px;">
                                    <label style="font-weight: 600; display:block; margin-bottom: 6px;">Contactos de derivación:</label>
                                    <div id="vendedorContactosContainer"></div>
                                    <button type="button" onclick="agregarVendedorContacto()" style="margin-top:6px; padding:6px 14px; background:var(--primary-color); color:#fff; border:none; border-radius:6px; cursor:pointer; font-size:13px;">+ Agregar contacto</button>
                                    <p class="muted" style="margin:4px 0 0;">Categorías separadas por coma. El cliente también puede escribir "hablar con un asesor" y el bot lo incluye.</p>
                                </div>
                                <div style="margin-top: 12px;">
                                    <label style="font-weight: 600; display:block; margin-bottom: 6px;">Mensaje que ve el cliente cuando lo derivamos</label>
                                    <textarea id="aiVendedorMensajeInput" rows="3" placeholder="Escribí el mensaje que ve el cliente cuando lo contactás (ej: 'Voy a comunicarte con una persona de nuestro equipo para agilizar tu pedido.')" style="width:100%; padding:8px 12px; border:1px solid var(--border-color); border-radius:6px; font-size:14px; box-sizing:border-box;"></textarea>
                                </div>
                            </div>
                            <div style="margin-top: 12px; font-size: 12px; color:#777;">
                                ${icon('informationCircle', 'w-4 h-4 inline')} Incluidas ~<strong>1.000.000 de tokens</strong> cada 30 días desde la activación (~200-300 conversaciones). Si se agota, el bot vuelve automáticamente al modo menú.
                            </div>
                            <div style="margin-top: 12px; max-width: 480px;">
                                <div style="display:flex; justify-content:space-between; font-size:12px; color:#444; margin-bottom:4px;">
                                    <span>Tokens usados esta ventana</span><span id="aiUsageText">-</span>
                                </div>
                                <div style="height:10px; background:#e9ecef; border-radius:5px; overflow:hidden;">
                                    <div id="aiUsageBar" style="height:100%; width:0%; background:#7c3aed; border-radius:5px;"></div>
                                </div>
                            </div>
                            <div style="margin-top: 14px; padding: 12px 14px; border:1px solid var(--border-color); border-radius:8px; max-width:480px;">
                                <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap;">
                                    <div>
                                        <div style="font-weight:600; font-size:13px;">Transcripción de audios</div>
                                        <div class="muted" style="margin:0; font-size:12px;">Si la habilitás, el bot entiende notas de voz de tus clientes.</div>
                                    </div>
                                    <button type="button" id="audioToggleBtn" class="btn btn-green schedule-save-btn" onclick="toggleAudioEnabled()">Habilitar</button>
                                </div>
                                <span class="schedule-status" id="audioStatus" style="display:block; margin-top:6px;"></span>
                            </div>
                            <div style="margin-top: 12px; max-width: 480px;">
                                <div style="display:flex; justify-content:space-between; font-size:12px; color:#444; margin-bottom:4px;">
                                    <span>Uso de transcripcion de audios</span><span id="audioUsageText">-</span>
                                </div>
                                <div style="height:10px; background:#e9ecef; border-radius:5px; overflow:hidden;">
                                    <div id="audioUsageBar" style="height:100%; width:0%; background:#7c3aed; border-radius:5px;"></div>
                                </div>
                            </div>
                            <div class="schedule-actions">
                                <button class="btn btn-green schedule-save-btn" onclick="saveAiConfig()">Guardar asistente</button>
                                <span class="schedule-status" id="aiStatus"></span>
                            </div>
                        </div>
                    </div>
                    ` : ''}
                    ${(targetUser && targetUser.plan === 'premium') ? `
                    <div class="schedule-section">
                        <div class="step-toggle" onclick="toggleStep('chatBody', this)" style="display:flex; align-items:flex-start; justify-content:space-between; gap:10px;">
                            <div>
                                <div style="display:inline-block; background:#7c3aed; color:#fff; font-size:11px; font-weight:700; letter-spacing:0.5px; padding:4px 10px; border-radius:4px; margin-bottom:8px;">GUARDAR CHAT · PLAN PREMIUM</div>
                                <h3>${icon('chatBubbleOvalLeft', 'w-4 h-4 inline')} Guardar chat en base de datos</h3>
                            </div>
                            <span class="step-toggle-arrow" style="font-size:14px; color:var(--text-muted); transform:rotate(-90deg);">${icon('chevronDown', 'w-4 h-4 inline')}</span>
                        </div>
                        <div class="step-body" id="chatBody" style="display:none;">
                            <p class="muted">Si lo habilitás, se guardan los mensajes de tus clientes y las respuestas del bot en una planilla privada de tu Drive, con una fila por cliente y por día.</p>
                            <p class="muted" style="color:#b45309; font-weight:600;">Las conversaciones se borran cada 30 días automáticamente.</p>
                            <div class="schedule-actions">
                                <button type="button" id="chatToggleBtn" class="btn btn-green schedule-save-btn" onclick="toggleChatEnabled()">Habilitar</button>
                                <span class="schedule-status" id="chatStatus"></span>
                                <a href="/app/chats/${botId}" target="_blank" class="btn btn-pagos" style="margin-left:auto;">${icon('documentText', 'w-4 h-4 inline')} Ver planilla de chats</a>
                            </div>
                        </div>
                    </div>
                    ` : ''}
                    ${(isAdmin || botId === 'cli_854428ee') ? `
                    <div class="schedule-section" id="mayoristaSection" style="display:none; background:#ecfdf5; border:2px solid #86efac; border-radius:12px; padding:20px 24px;">
                        <div class="step-toggle" onclick="toggleStep('mayoristaBody', this)" style="display:flex; align-items:flex-start; justify-content:space-between; gap:10px;">
                            <div>
                                <div style="display:inline-block; background:#059669; color:#fff; font-size:11px; font-weight:700; letter-spacing:0.5px; padding:4px 10px; border-radius:4px; margin-bottom:8px;">FLUJO MAYORISTA PERSONALIZADO</div>
                                <h3 style="color:#065f46;">${icon('sparkles', 'w-4 h-4 inline')} Configuración del flujo mayorista</h3>
                            </div>
                            <span class="step-toggle-arrow" style="font-size:14px; color:#047857; transform:rotate(-90deg);">${icon('chevronDown', 'w-4 h-4 inline')}</span>
                        </div>
                        <div class="step-body" id="mayoristaBody" style="display:none;">
                            <p class="muted" style="color:#065f46;">Editá todos los textos, localidades, archivos, preguntas frecuentes y datos de derivación del flujo mayorista. Los pasos están numerados en el orden en que el bot los recorre.</p>
                            <div style="display:flex; flex-direction:column; gap:12px; max-width:760px;">
                                <label><span class="may-step-badge">Paso 1</span> Nombre del bot (para saludos)<input type="text" id="mayNombreBot" style="width:100%; padding:8px; border:1px solid #a7f3d0; border-radius:6px; margin-top:4px;" /></label>
                                <label><span class="may-step-badge">Paso 2</span> Modo de disparador
                                    <select id="mayModoDisparador" onchange="toggleMayFrases()" style="width:100%; padding:8px; border:1px solid #a7f3d0; border-radius:6px; margin-top:4px;">
                                        <option value="frases">Por frases disparadoras</option>
                                        <option value="cualquiera">Cualquier mensaje</option>
                                    </select>
                                </label>
                                <div id="mayFrasesWrap">
                                    <label><span class="may-step-badge">Paso 3</span> Frases disparadoras (una por línea, opcional "+" en el botón)
                                        <textarea id="mayFrases" rows="4" style="width:100%; padding:8px; border:1px solid #a7f3d0; border-radius:6px; margin-top:4px;"></textarea>
                                    </label>
                                </div>
                                <label><span class="may-step-badge">Paso 4</span> Saludo / presentación inicial (usar <span class="may-var">{nombreBot}</span>)
                                    <textarea id="maySaludo" rows="3" style="width:100%; padding:8px; border:1px solid #a7f3d0; border-radius:6px; margin-top:4px;"></textarea>
                                </label>
                                <label><span class="may-step-badge">Paso 5</span> Localidades atendidas (una por línea: Nombre|Días de reparto)
                                    <textarea id="mayLocalidades" rows="5" style="width:100%; padding:8px; border:1px solid #a7f3d0; border-radius:6px; margin-top:4px;"></textarea>
                                </label>
                                <label><span class="may-step-badge">Paso 6</span> Mensaje localidad atendida (usar <span class="may-var">{localidad}</span>, <span class="may-var">{diasReparto}</span>, <span class="may-var">{nombreBot}</span>)
                                    <textarea id="mayMsjAtendida" rows="3" style="width:100%; padding:8px; border:1px solid #a7f3d0; border-radius:6px; margin-top:4px;"></textarea>
                                </label>
                                <label><span class="may-step-badge">Paso 7</span> Pedir nombre (localidad atendida)
                                    <textarea id="mayPedirNombre" rows="2" style="width:100%; padding:8px; border:1px solid #a7f3d0; border-radius:6px; margin-top:4px;"></textarea>
                                </label>
                                <label><span class="may-step-badge">Paso 8</span> Localidad NO atendida + ofrecer VIA CARGO
                                    <textarea id="mayNoAtendida" rows="3" style="width:100%; padding:8px; border:1px solid #a7f3d0; border-radius:6px; margin-top:4px;"></textarea>
                                </label>
                                <label><span class="may-step-badge">Paso 9</span> Cliente acepta VIA CARGO
                                    <textarea id="mayAceptaCargo" rows="2" style="width:100%; padding:8px; border:1px solid #a7f3d0; border-radius:6px; margin-top:4px;"></textarea>
                                </label>
                                <label><span class="may-step-badge">Paso 10</span> Pedir datos completos (VIA CARGO)
                                    <textarea id="mayPedirDatos" rows="3" style="width:100%; padding:8px; border:1px solid #a7f3d0; border-radius:6px; margin-top:4px;"></textarea>
                                </label>
                                <label><span class="may-step-badge">Paso 11</span> Cliente rechaza VIA CARGO
                                    <textarea id="mayRechazaCargo" rows="2" style="width:100%; padding:8px; border:1px solid #a7f3d0; border-radius:6px; margin-top:4px;"></textarea>
                                </label>
                                <label><span class="may-step-badge">Paso 12</span> Pedir pedido (usar <span class="may-var">{nombre_cliente}</span>)
                                    <textarea id="mayPedirPedido" rows="2" style="width:100%; padding:8px; border:1px solid #a7f3d0; border-radius:6px; margin-top:4px;"></textarea>
                                </label>
                                <label><span class="may-step-badge">Paso 13</span> Resumen y confirmación (usar <span class="may-var">{resumen}</span>, <span class="may-var">{nombre}</span>)
                                    <textarea id="mayResumen" rows="4" style="width:100%; padding:8px; border:1px solid #a7f3d0; border-radius:6px; margin-top:4px;"></textarea>
                                </label>
                                <label><span class="may-step-badge">Paso 14</span> Duda en la confirmación
                                    <textarea id="mayDudaConfirmacion" rows="2" style="width:100%; padding:8px; border:1px solid #a7f3d0; border-radius:6px; margin-top:4px;"></textarea>
                                </label>
                                <div style="font-size:12px; color:#047857; margin-top:4px; margin-bottom:10px;">Una vez confirmado, el bot no responderá por período de 6 horas.</div>
                                <label><span class="may-step-badge">Paso 15</span> Mensaje final tras confirmar
                                    <textarea id="mayMsjFinal" rows="3" style="width:100%; padding:8px; border:1px solid #a7f3d0; border-radius:6px; margin-top:4px;"></textarea>
                                </label>
                                <label><span class="may-step-badge">Paso 16</span> Consulta sin match FAQ (derivación)
                                    <textarea id="mayFaqNoMatch" rows="2" style="width:100%; padding:8px; border:1px solid #a7f3d0; border-radius:6px; margin-top:4px;"></textarea>
                                </label>
                                <label><span class="may-step-badge">Paso 17</span> Teléfono de derivación (sin @, ej 5491123456789)
                                    <input type="text" id="mayTelDerivacion" style="width:100%; padding:8px; border:1px solid #a7f3d0; border-radius:6px; margin-top:4px;" />
                                </label>
                                <label><span class="may-step-badge">Paso 18</span> Preguntas frecuentes (una por línea: Pregunta|Respuesta)
                                    <textarea id="mayFaqs" rows="6" style="width:100%; padding:8px; border:1px solid #a7f3d0; border-radius:6px; margin-top:4px;"></textarea>
                                </label>
                                <div>
                                    <label><span class="may-step-badge">Paso 19</span> Archivos a enviar (máx 10 fotos y 5 PDF)</label>
                                    <div id="mayArchivosList" style="display:flex; flex-wrap:wrap; gap:8px; margin:8px 0;"></div>
                                    <input type="file" id="mayArchivosInput" multiple accept="image/*,application/pdf" onchange="uploadMayoristaArchivos()" />
                                    <span id="mayArchivosStatus" class="muted" style="margin-left:8px;"></span>
                                    <div class="muted" style="font-size:12px; line-height:1.45; margin-top:6px;">
                                        Al subir un PDF, el bot extrae su texto automáticamente para responder consultas de productos y precios. Si reemplazás o actualizás un archivo, se actualiza el texto que usa el bot. Las fotos no se escanean.
                                    </div>
                                    <div id="mayCatalogoWrap" style="margin-top:6px; display:none;">
                                        <a id="mayCatalogoLink" href="#" target="_blank" rel="noopener" style="font-size:12px; font-weight:600; color:#1e3a8a;">Abrir catálogo extraído en Drive</a>
                                    </div>
                                    <div id="mayArchivoTextoPanel" style="display:none; margin-top:8px; border:1px solid var(--border-color); border-radius:6px; padding:10px; background:#f9fafb;">
                                        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
                                            <strong id="mayArchivoTextoTitulo" style="font-size:12px;"></strong>
                                            <button type="button" class="btn btn-sm" onclick="document.getElementById('mayArchivoTextoPanel').style.display='none';">Cerrar</button>
                                        </div>
                                        <pre id="mayArchivoTextoContenido" style="white-space:pre-wrap; word-break:break-word; max-height:260px; overflow:auto; font-size:12px; margin:0;"></pre>
                                    </div>
                                </div>
                                <div class="schedule-actions">
                                    <button type="button" class="btn btn-green schedule-save-btn" onclick="saveMayoristaConfig()">Guardar configuración mayorista</button>
                                    <span class="schedule-status" id="mayStatus"></span>
                                </div>
                                <div class="may-flow-info">
                                    <div style="font-weight:700; color:#065f46; margin-bottom:6px; font-size:14px;">➡️ Secuencia informativa del flujo mayorista</div>
                                    <div>① <b>Disparador / Saludo</b> ➡️ ② <b>Detección de localidad</b> ➡️ ③ <b>¿Atendida?</b> ↳ <b>SI:</b> Pedir nombre y datos ➡️ ④ <b>¿NO?</b> Ofrecer <b>VIA CARGO</b> (✅ acepta → pedir datos completos / ❌ rechaza → derivación)</div>
                                    <div>⑤ Pedir <b>pedido</b> ➡️ ⑥ <b>Resumen y confirmación</b> (❓ duda → aclarar) ➡️ ⑦ <b>✅ Guardar pedido + enviar archivos</b> ➡️ ⑧ <b>Aviso a derivación + mensaje final</b> ➡️ ⑨ <b>Silencio del asesor 6 h</b></div>
                                    <div style="margin-top:6px; color:#047857;">⚠️ Si la consulta no coincide con ninguna FAQ ➡️ se deriva al teléfono configurado (Paso 17). Escribí <b>0 / cancelar / salir</b> para reiniciar el flujo.</div>
                                </div>
                            </div>
                        </div>
                    </div>
                    ` : ''}

                    <div class="schedule-section">
                        <div class="step-toggle" onclick="toggleStep('step4Body', this)" style="display:flex; align-items:flex-start; justify-content:space-between; gap:10px;">
                            <div>
                                <div style="display:inline-block; background:#0f6b4f; color:#fff; font-size:11px; font-weight:700; letter-spacing:0.5px; padding:4px 10px; border-radius:4px; margin-bottom:8px;">PASO 4 · ACTIVÁ TU BOT EN WHATSAPP</div>
                                <h3>${icon('devicePhoneMobile', 'w-4 h-4 inline')} Conectá tu bot a WhatsApp</h3>
                            </div>
                            <span class="step-toggle-arrow" style="font-size:14px; color:var(--text-muted); transform:rotate(-90deg);">${icon('chevronDown', 'w-4 h-4 inline')}</span>
                        </div>
                        <div class="step-body" id="step4Body" style="display:none;">
                        <div id="step4Status" style="font-size:14px; color:#444; line-height:1.6;">Verificando estado del bot...</div>
                        </div>
                    </div>

                    <!-- Visual Modal -->
                    <div id="visualModal" class="modal">
                        <div class="modal-content" style="width: 80%; max-height: 80%; overflow-y: auto; text-align: center;">
                            <span onclick="closeModal('visualModal')" style="float:right; cursor:pointer; font-size:24px;">&times;</span>
                            <h2>Estructura Jerárquica</h2>
                            <div class="tree" id="treeContainer"></div>
                        </div>
                    </div>

                    <!-- Add Child Modal -->
                    <div id="addModal" class="modal">
                        <div class="modal-content" style="width: 90%; max-width: 1100px;">
                            <span onclick="closeModal('addModal')" style="float:right; cursor:pointer; font-size:24px;">&times;</span>
                            <h2 id="addModalTitle">Agregar Nuevo Hijo</h2>
                            
                            <!-- Step 0: Ask if it's an item -->
                            <div id="wizardAsk" style="text-align: center; padding: 30px 20px;">
                                <p id="wizardAskQuestion" style="font-size: 18px; margin-bottom: 30px; color: var(--text-main);">¿Es un item de compra/pedido?</p>
                                <div style="display: flex; gap: 20px; justify-content: center;">
                                    <button id="wizardAskYes" type="button" onclick="startItemWizard()" style="padding: 15px 40px; font-size: 16px; font-weight: 600; background: var(--primary-color); color: white; border: none; border-radius: 8px; cursor: pointer; transition: transform 0.2s;" onmouseover="this.style.transform='scale(1.05)'" onmouseout="this.style.transform='scale(1)'">Sí, es un item</button>
                                    <button id="wizardAskNo" type="button" onclick="showFullForm()" style="padding: 15px 40px; font-size: 16px; font-weight: 600; background: var(--bg-box); color: var(--text-muted); border: 2px solid var(--border-color); border-radius: 8px; cursor: pointer; transition: transform 0.2s;" onmouseover="this.style.transform='scale(1.05)'" onmouseout="this.style.transform='scale(1)'">No, formulario completo</button>
                                </div>
                            </div>

                            <!-- Full form (existing behavior) -->
                            <div id="addFullForm" style="display: none;">
                                <div class="modal-body-wrapper">
                                    <div class="form-column">
                                        <div style="background: #e9ecef; padding: 15px; border-radius: 5px; margin-bottom: 20px; border-left: 5px solid #007bff;">
                                            <small style="color: #666; display: block; margin-bottom: 10px;">Vista previa de la relación:</small>
                                            <div id="addPreview" style="font-family: monospace; white-space: pre-wrap; font-size: 13px; max-height: 120px; overflow-y: auto; overflow-x: hidden;"></div>
                                        </div>

                                        <form action="/app/add" method="POST" onsubmit="applyTagsToMessage('add')">
                                            <input type="hidden" name="botId" value="${botId}">
                                            <input type="hidden" id="addParentId" name="parentId">
                                            <input type="hidden" id="addId" name="id">
                                            <div style="display: flex; gap: 15px;">
                                                <div class="form-group" style="flex: 1;">
                                                    <label>Disparador (Número/Letra):</label>
                                                    <input type="text" id="addTrigger" name="trigger" placeholder="ej: 1" required oninput="updatePreview('add')">
                                                </div>
                                                <div class="form-group" style="flex: 1;">
                                                    <label>Precio ($) <small>(Opcional)</small>:</label>
                                                    <input type="text" id="addPrice" name="price" placeholder="ej: 1500" oninput="updatePreview('add')">
                                                </div>
                                            </div>
                                            <div class="form-group" id="addTitleGroup">
                                                <label>Título (En el menú):</label>
                                                <input type="text" id="addTitle" name="title" placeholder="ej: Hablar con Soporte" required oninput="updatePreview('add')">
                                            </div>
                                            <div class="form-group">
                                                <label style="display: flex; align-items: center;">
                                                    Mensaje (Respuesta):
                                                    <span class="info-icon">i
                                                        <span class="tooltip" id="addMessageTooltip">Esta será la respuesta cuando el usuario escriba el disparador. Si deseas agregar un submenú aquí cierra esta ventana y agrega un "hijo" a esta respuesta.</span>
                                                    </span>
                                                </label>
                                                <textarea id="addMessage" name="message" rows="3" placeholder="Mensaje que enviará el bot..." oninput="updatePreview('add')"></textarea>
                                            </div>
                                            ${esPremiumPlan ? `
                                            <div class="form-group" id="addFuncionGroup">
                                                <label style="display: flex; align-items: center;">
                                                    Qué función cumple esta opción?<span style="color:#dc3545;margin-left:3px;">*</span>
                                                    <span class="info-icon">i
                                                        <span class="tooltip">Ayuda a la IA a entender para qué sirve esta opción (ej: "Mostrar alquileres de autos", "Ficha con fotos de una propiedad"). Obligatorio: escribila o usá "Sugerir con IA".</span>
                                                    </span>
                                                </label>
                                                <div style="display:flex;gap:8px;align-items:flex-start;">
                                                    <textarea id="addFuncion" name="funcion" rows="2" placeholder="ej: Enviar la carta de menús semanales" style="flex:1;" required></textarea>
                                                    <button type="button" class="btn btn-ai" style="padding:8px 14px;white-space:nowrap;min-width:120px;" onclick="sugerirFuncion('add')">✦ Sugerir con IA</button>
                                                </div>
                                                <small id="addFuncionMsg" style="color:#888;"></small>
                                            </div>
                                            ` : ''}
                                            <div class="form-group" style="margin-bottom: 12px;">
                                                <label style="display: flex; align-items: center;">Imágenes del catálogo
                                                    <span class="info-icon">i
                                                        <span class="tooltip">Se enviarán como fotos por WhatsApp al cliente (requiere plan premium). Máx 1280px, JPEG &lt; 300 KB por foto.</span>
                                                    </span>
                                                </label>
                                                <div style="display:flex;gap:8px;align-items:center;">
                                                    <input type="file" id="addImageInput" accept="image/*" multiple placeholder="Elegí una o varias imágenes..." style="flex:1;padding:6px;border:1px solid var(--border-color);border-radius:6px;">
                                                    <button type="button" class="btn btn-green" style="padding:8px 14px;white-space:nowrap;" onclick="uploadNodoImagen('add')">Subir</button>
                                                </div>
                                                <div id="addImagePreview" style="display:flex;flex-wrap:wrap;gap:8px;margin-top:8px;"></div>
                                                <input type="hidden" id="addImagenes" name="imagenes" value="[]">
                                                <small id="addImageMsg" style="color:#888;"></small>
                                            </div>
                                            <div class="form-group" style="margin-bottom: 20px;" id="cartModuleAdd">
                                                <div style="border:1px solid var(--border-color);border-radius:8px;padding:12px 12px 8px 12px;">
                                                    <div style="font-size:12px;font-weight:700;color:var(--text-main);margin-bottom:8px;">Carrito de compras</div>
                                                    <div class="tags-flex-row" style="display:flex;gap:10px;">
                                                        <div style="flex:1;display:flex;align-items:center;gap:10px;background:#f8f9fa;padding:10px;border-radius:6px;border:1px dashed var(--border-color);">
                                                            <input type="checkbox" id="addIsOrder" onchange="toggleOrderTag('add', '##PEDIDO##')" style="width:16px;height:16px;cursor:pointer;">
                                                            <label for="addIsOrder" style="margin-bottom:0;cursor:pointer;font-size:13px;">¿Crear pedido?<span class="info-icon" style="margin-left:4px;">i<span class="tooltip">Agrega "1 x Título" al carrito de compras.</span></span></label>
                                                        </div>
                                                        <div style="flex:1;display:flex;align-items:center;gap:10px;background:#eefbff;padding:10px;border-radius:6px;border:1px dashed #bee5eb;">
                                                            <input type="checkbox" id="addIsQty" onchange="toggleOrderTag('add', '##CANTIDAD##')" style="width:16px;height:16px;cursor:pointer;">
                                                            <label for="addIsQty" style="margin-bottom:0;cursor:pointer;font-size:13px;">¿Pedir cantidad?<span class="info-icon" style="margin-left:4px;">i<span class="tooltip">Pregunta al usuario cuántas unidades quiere llevar.</span></span></label>
                                                        </div>
                                                        <div style="flex:1;display:flex;align-items:center;gap:10px;background:#f3f0ff;padding:10px;border-radius:6px;border:1px dashed #d1d1ff;">
                                                            <input type="checkbox" id="addIsFinal" onchange="toggleOrderTag('add', '##FINALIZAR##')" style="width:16px;height:16px;cursor:pointer;">
                                                            <label for="addIsFinal" style="margin-bottom:0;cursor:pointer;font-size:13px;">¿Finalizar?<span class="info-icon" style="margin-left:4px;">i<span class="tooltip">Muestra el resumen y vacía el carrito. Combinable con otros tags.</span></span></label>
                                                        </div>
                                                    </div>
                                                    <div class="tags-flex-row" style="display:flex;gap:10px;margin-top:6px;">
                                                        <div style="flex:1;display:flex;align-items:center;gap:10px;background:#fff4e5;padding:10px;border-radius:6px;border:1px dashed #ff9800;">
                                                            <input type="checkbox" id="addIsData" onchange="toggleOrderTag('add', '##DATOS##')" style="width:16px;height:16px;cursor:pointer;">
                                                            <label for="addIsData" style="margin-bottom:0;cursor:pointer;font-size:13px;">Capturar dato y continuar<span class="info-icon" style="margin-left:4px;">i<span class="tooltip">Espera que el usuario escriba texto libre (nombre, dirección, etc.).</span></span></label>
                                                        </div>
                                                        <div style="flex:1;display:flex;align-items:center;gap:10px;background:#e8f5e9;padding:10px;border-radius:6px;border:1px dashed #66bb6a;">
                                                            <input type="checkbox" id="addIsArchivo" onchange="toggleOrderTag('add', '##ARCHIVO##')" style="width:16px;height:16px;cursor:pointer;">
                                                            <label for="addIsArchivo" style="margin-bottom:0;cursor:pointer;font-size:13px;">Solicitar archivo<span class="info-icon" style="margin-left:4px;">i<span class="tooltip">Espera que el usuario envíe una imagen o archivo.</span></span></label>
                                                        </div>
                                                    </div>
                                                    <div class="tags-flex-row" style="display:flex;gap:10px;margin-top:6px;">
                                                        <div style="flex:1;display:flex;align-items:center;gap:10px;background:#f0fdf4;padding:10px;border-radius:6px;border:1px dashed #86efac;">
                                                            <input type="checkbox" id="addIsPagar" onchange="toggleOrderTag('add', '##PAGAR##')" style="width:16px;height:16px;cursor:pointer;">
                                                            <label for="addIsPagar" style="margin-bottom:0;cursor:pointer;font-size:13px;">Ir a pagar<span class="info-icon" style="margin-left:4px;">i<span class="tooltip">Muestra "p. Ir a pagar" cuando hay items en el carrito. Al escribir p va al primer hijo con Finalizar.</span></span></label>
                                                        </div>
                                                        <div style="flex:1;"></div>
                                                    </div>
                                                    </div>
                                            </div>
                                            <div class="form-group" style="margin-bottom: 20px;" id="turnoModuleAdd">
                                                <div style="border:1px solid #86efac;border-radius:8px;padding:12px 12px 8px 12px;background:#f0fdf4;">
                                                    <div style="font-size:12px;font-weight:700;color:#166534;margin-bottom:8px;">Reserva de turno</div>
                                                    <div class="tags-flex-row" style="display:flex;gap:10px;margin-top:6px;">
                                                        <div style="flex:1;display:flex;align-items:center;gap:10px;">
                                                            <input type="checkbox" id="addIsTurno" onchange="toggleOrderTag('add', '##TURNO##')" style="width:16px;height:16px;cursor:pointer;">
                                                            <label for="addIsTurno" style="margin-bottom:0;cursor:pointer;font-size:13px;">Reserva de turno<span class="info-icon" style="margin-left:4px;">i<span class="tooltip">Inicia el flujo de reserva: fecha ${icon('arrowRight', 'w-4 h-4 inline')} horario ${icon('arrowRight', 'w-4 h-4 inline')} confirmación (requiere Gestor de Turnos).</span></span></label>
                                                        </div>
                                                    </div>
                                                </div>
                                            </div>
                                            <div class="form-group">
                                                <label>Redirigir a (opcional):</label>
                                                <select id="addRedirigirA" name="redirigirA" style="width:100%;padding:8px;border:1px solid var(--border-color);border-radius:6px;background:white;">
                                                    <option value="">-- Sin redirección --</option>
                                                    ${menuData.filter(n => n.id).map(n => `<option value="${n.id}">${n.title || n.id}${n.price ? ' ($' + n.price + ')' : ''}</option>`).join('')}
                                                </select>
                                                <small style="color:#888;">Al finalizar, irá directamente a este nodo.</small>
                                            </div>
                                            <div class="form-group" style="display:flex;align-items:center;gap:10px;background:#fff3e0;padding:12px;border-radius:6px;border:1px dashed #ffb74d;">
                                                <input type="checkbox" id="addNoDisponible" name="disponible" value="false" style="width:18px;height:18px;cursor:pointer;">
                                                <label for="addNoDisponible" style="margin-bottom:0;cursor:pointer;font-weight:700;color:#e65100;">No disponible (sin stock)</label>
                                            </div>
                                            <button type="submit" class="btn btn-green" style="width: 100%;">Crear Nodo Hijo</button>
                                        </form>
                                    </div>

                                    <div class="chat-column">
                                        <div class="whatsapp-container">
                                            <div class="whatsapp-header">
                                                <div style="width: 30px; height: 30px; background: #ccc; border-radius: 50%;"></div>
                                                <div style="font-weight: bold; font-size: 14px;">Bot WhatsApp</div>
                                            </div>
                                            <div class="whatsapp-body" id="addChatBody">
                                                <!-- Chat content -->
                                            </div>
                                            <div class="wa-footer">
                                                <div class="wa-input"></div>
                                            </div>
                                        </div>
                                        <p style="font-size: 11px; color: #999; text-align: center; margin-top: 10px;">* Simulación de respuesta del bot</p>
                                    </div>
                                </div>
                            </div>

                            <!-- Wizard Container -->
                            <div id="wizardContainer" style="display: none;">
                                <div style="display: flex; gap: 20px; align-items: flex-start;">
                                    <div style="flex: 1;">
                                        <!-- Step indicator -->
                                        <div id="wizardSteps" style="display: flex; gap: 12px; margin-bottom: 20px; align-items: center;">
                                            <span id="wizStepIndicator" style="background: var(--primary-color); color: white; padding: 4px 12px; border-radius: 12px; font-size: 13px; font-weight: 600;">Item #1</span>
                                            <span style="color: var(--text-muted); font-size: 13px;" id="wizItemsCount">0 items agregados</span>
                                        </div>

                                        <!-- Current question -->
                                        <div id="wizQuestion" style="background: var(--bg-box); border: 2px solid var(--border-color); border-radius: 12px; padding: 25px;">
                                            <div id="wizQuestionContent">
                                                <!-- Dynamic content -->
                                            </div>
                                        </div>

                                        <!-- Item list -->
                                        <div id="wizItemsList" style="margin-top: 15px; max-height: 200px; overflow-y: auto;"></div>
                                    </div>

                                    <!-- Wizard preview -->
                                    <div class="chat-column" style="flex: 0 0 35%;">
                                        <div class="whatsapp-container" style="position: sticky; top: 0;">
                                            <div class="whatsapp-header">
                                                <div style="width: 30px; height: 30px; background: #ccc; border-radius: 50%;"></div>
                                                <div style="font-weight: bold; font-size: 14px;">Bot WhatsApp</div>
                                            </div>
                                            <div class="whatsapp-body" id="wizChatBody"></div>
                                            <div class="wa-footer">
                                                <div class="wa-input"></div>
                                            </div>
                                        </div>
                                        <p style="font-size: 11px; color: #999; text-align: center; margin-top: 10px;">* Vista previa del menú</p>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>

                    <!-- Edit Modal -->
                    <div id="editModal" class="modal">
                        <div class="modal-content" style="width: 90%; max-width: 1100px;">
                            <span onclick="closeModal('editModal')" style="float:right; cursor:pointer; font-size:24px;">&times;</span>
                            <h2>Editar Nodo</h2>
                            
                            <div class="modal-body-wrapper">
                                <div class="form-column">
                                    <div style="background: #fff3cd; padding: 10px 12px; border-radius: 5px; margin-bottom: 12px; border-left: 5px solid #ffc107;">
                                        <small style="color: #856404; display: block; margin-bottom: 8px;">Vista previa actual:</small>
                                        <div id="editPreview" style="font-family: monospace; white-space: pre-wrap; font-size: 12px; max-height: 100px; overflow-y: auto; overflow-x: hidden;"></div>
                                    </div>

                                    <form action="/app/save" method="POST" onsubmit="applyTagsToMessage('edit')">
                                        <input type="hidden" name="botId" value="${botId}">
                                        <input type="hidden" id="editIndex" name="index">
                                        <input type="hidden" id="editId" name="id">
                                        <input type="hidden" id="editParentId" name="parentId">
                                        
                                        <div class="form-group" id="strictTriggerGroup" style="display: none; background: #f0fdf4; padding: 10px 12px; border-radius: 6px; border: 1px solid #bbf7d0; margin-bottom: 12px;">
                                            <div style="display: flex; align-items: center; gap: 10px;">
                                                <input type="checkbox" id="editStrictTrigger" name="strictTrigger" value="true" style="width: 18px; height: 18px; cursor: pointer;" onchange="updatePreview('edit')">
                                                <div>
                                                    <label for="editStrictTrigger" style="margin-bottom: 2px; cursor: pointer; color: #166534; font-size: 13px; font-weight: 700;">Activar bot solo con disparador exacto</label>
                                                    <p style="margin: 0; font-size: 11px; color: #15803d;">Si está marcado, el bot solo responderá si el usuario escribe exactamente el disparador inicial. Si no, responderá a cualquier palabra.</p>
                                                </div>
                                            </div>
                                        </div>

                                        <div style="display: flex; gap: 15px;" id="editTriggerGroup">
                                            <div class="form-group" style="flex: 1;">
                                                <label>Disparador (Número/Letra):</label>
                                                <input type="text" id="editTrigger" name="trigger" required oninput="updatePreview('edit')">
                                            </div>
                                            <div class="form-group" style="flex: 1;">
                                                <label>Precio ($) <small>(Opcional)</small>:</label>
                                                <input type="text" id="editPrice" name="price" oninput="updatePreview('edit')">
                                            </div>
                                        </div>
                                        <div class="form-group" id="editTitleGroup">
                                            <label>Título (En el menú):</label>
                                            <input type="text" id="editTitle" name="title" required oninput="updatePreview('edit')">
                                        </div>
                                        <div class="form-group">
                                            <label style="display: flex; align-items: center;">
                                                Mensaje (Respuesta):
                                                <span class="info-icon">i
                                                    <span class="tooltip" id="editMessageTooltip">Esta será la respuesta cuando el usuario escriba el disparador. Si deseas agregar un submenú aquí, en el mensaje agrega 'Elige una opción:' y luego cierra esta ventana y agrega un "hijo" a esta respuesta.</span>
                                                </span>
                                            </label>
                                            <textarea id="editMessage" name="message" rows="4" oninput="updatePreview('edit')"></textarea>
                                        </div>
                                        ${esPremiumPlan ? `
                                        <div class="form-group" id="editFuncionGroup">
                                            <label style="display: flex; align-items: center;">
                                                Qué función cumple esta opción?<span style="color:#dc3545;margin-left:3px;">*</span>
                                                <span class="info-icon">i
                                                    <span class="tooltip">Ayuda a la IA a entender para qué sirve esta opción (ej: "Mostrar alquileres de autos", "Ficha con fotos de una propiedad"). Obligatorio: escribila o usá "Sugerir con IA".</span>
                                                </span>
                                            </label>
                                            <div style="display:flex;gap:8px;align-items:flex-start;">
                                                <textarea id="editFuncion" name="funcion" rows="2" placeholder="ej: Enviar la carta de menús semanales" style="flex:1;" required></textarea>
                                                <button type="button" class="btn btn-ai" style="padding:8px 14px;white-space:nowrap;min-width:120px;" onclick="sugerirFuncion('edit')">✦ Sugerir con IA</button>
                                            </div>
                                            <small id="editFuncionMsg" style="color:#888;"></small>
                                        </div>
                                        ` : ''}
                                        <div class="form-group" style="margin-bottom: 12px;">
                                            <label style="display: flex; align-items: center;">Imágenes del catálogo
                                                <span class="info-icon">i
                                                    <span class="tooltip" id="editImagesTooltip">Se envían como fotos por WhatsApp (requiere plan premium). Se eliminan automáticamente de Drive si se borra el nodo.</span>
                                                </span>
                                            </label>
                                            <div style="display:flex;gap:8px;align-items:center;">
                                                <input type="file" id="editImageInput" accept="image/*" multiple placeholder="Elegí una o varias imágenes..." style="flex:1;padding:6px;border:1px solid var(--border-color);border-radius:6px;">
                                                <button type="button" class="btn btn-green" style="padding:8px 14px;white-space:nowrap;" onclick="uploadNodoImagen('edit')">Subir</button>
                                            </div>
                                            <div id="editImagePreview" style="display:flex;flex-wrap:wrap;gap:8px;margin-top:8px;"></div>
                                            <input type="hidden" id="editImagenes" name="imagenes" value="[]">
                                            <small id="editImageMsg" style="color:#888;"></small>
                                        </div>
                                        <div class="form-group" id="editTagsGroup" style="margin-bottom: 12px;">
                                            <div style="border:1px solid var(--border-color);border-radius:8px;padding:8px 10px 6px 10px;margin:8px;" id="cartModuleEdit">
                                                <div style="font-size:12px;font-weight:700;color:var(--text-main);margin-bottom:6px;">Carrito de compras</div>
                                                <div class="tags-flex-row" style="display:flex;gap:8px;">
                                                    <div style="flex:1;display:flex;align-items:center;gap:8px;background:#fff3cd;padding:6px 8px;border-radius:6px;border:1px dashed #ffc107;">
                                                    <input type="checkbox" id="editIsOrder" onchange="toggleOrderTag('edit', '##PEDIDO##')" style="width:16px;height:16px;cursor:pointer;">
                                                    <label for="editIsOrder" style="margin-bottom:0;cursor:pointer;color:#856404;font-size:13px;">¿Crear pedido?<span class="info-icon" style="margin-left:4px;">i<span class="tooltip">Agrega "1 x Título" al carrito de compras.</span></span></label>
                                                </div>
                                                <div style="flex:1;display:flex;align-items:center;gap:8px;background:#eefbff;padding:6px 8px;border-radius:6px;border:1px dashed #bee5eb;">
                                                    <input type="checkbox" id="editIsQty" onchange="toggleOrderTag('edit', '##CANTIDAD##')" style="width:16px;height:16px;cursor:pointer;">
                                                    <label for="editIsQty" style="margin-bottom:0;cursor:pointer;color:#0c5460;font-size:13px;">¿Pedir cantidad?<span class="info-icon" style="margin-left:4px;">i<span class="tooltip">Pregunta al usuario cuántas unidades quiere llevar.</span></span></label>
                                                </div>
                                                <div style="flex:1;display:flex;align-items:center;gap:8px;background:#f3f0ff;padding:6px 8px;border-radius:6px;border:1px dashed #d1d1ff;">
                                                    <input type="checkbox" id="editIsFinal" onchange="toggleOrderTag('edit', '##FINALIZAR##')" style="width:16px;height:16px;cursor:pointer;">
                                                    <label for="editIsFinal" style="margin-bottom:0;cursor:pointer;color:#5227cc;font-size:13px;">¿Finalizar?<span class="info-icon" style="margin-left:4px;">i<span class="tooltip">Muestra el resumen y vacía el carrito. Combinable con otros tags.</span></span></label>
                                                    </div>
                                                </div>
                                                <div class="tags-flex-row" style="display:flex;gap:8px;margin-top:6px;">
                                                    <div style="flex:1;display:flex;align-items:center;gap:8px;background:#fff4e5;padding:6px 8px;border-radius:6px;border:1px dashed #ff9800;">
                                                        <input type="checkbox" id="editIsData" onchange="toggleOrderTag('edit', '##DATOS##')" style="width:16px;height:16px;cursor:pointer;">
                                                        <label for="editIsData" style="margin-bottom:0;cursor:pointer;color:#856404;font-size:13px;">¿Capturar dato?<span class="info-icon" style="margin-left:4px;">i<span class="tooltip">Espera que el usuario escriba texto libre (nombre, dirección, etc.).</span></span></label>
                                                    </div>
                                                    <div style="flex:1;display:flex;align-items:center;gap:8px;background:#e8f5e9;padding:6px 8px;border-radius:6px;border:1px dashed #66bb6a;">
                                                        <input type="checkbox" id="editIsArchivo" onchange="toggleOrderTag('edit', '##ARCHIVO##')" style="width:16px;height:16px;cursor:pointer;">
                                                        <label for="editIsArchivo" style="margin-bottom:0;cursor:pointer;color:#2e7d32;font-size:13px;">¿Solicitar archivo?<span class="info-icon" style="margin-left:4px;">i<span class="tooltip">Espera que el usuario envíe una imagen o archivo.</span></span></label>
                                                    </div>
                                                </div>
                                                <div class="tags-flex-row" style="display:flex;gap:8px;margin-top:6px;">
                                                    <div style="flex:1;display:flex;align-items:center;gap:8px;background:#f0fdf4;padding:6px 8px;border-radius:6px;border:1px dashed #86efac;">
                                                        <input type="checkbox" id="editIsPagar" onchange="toggleOrderTag('edit', '##PAGAR##')" style="width:16px;height:16px;cursor:pointer;">
                                                        <label for="editIsPagar" style="margin-bottom:0;cursor:pointer;color:#166534;font-size:13px;">Ir a pagar<span class="info-icon" style="margin-left:4px;">i<span class="tooltip">Muestra "p. Ir a pagar" cuando hay items en el carrito. Al escribir p va al primer hijo con Finalizar.</span></span></label>
                                                    </div>
                                                    <div style="flex:1;"></div>
                                                </div>
                                            </div>
                                        </div>
                                        <div class="form-group" style="margin-bottom: 12px;" id="turnoModuleEdit">
                                            <div style="border:1px solid #86efac;border-radius:8px;padding:8px 10px 6px 10px;background:#f0fdf4;">
                                                <div style="font-size:12px;font-weight:700;color:#166534;margin-bottom:6px;">Reserva de turno</div>
                                                <div class="tags-flex-row" style="display:flex;gap:8px;margin-top:6px;">
                                                    <div style="flex:1;display:flex;align-items:center;gap:8px;">
                                                        <input type="checkbox" id="editIsTurno" onchange="toggleOrderTag('edit', '##TURNO##')" style="width:16px;height:16px;cursor:pointer;">
                                                        <label for="editIsTurno" style="margin-bottom:0;cursor:pointer;color:#166534;font-size:13px;">Reserva de turno<span class="info-icon" style="margin-left:4px;">i<span class="tooltip">Inicia el flujo de reserva: fecha ${icon('arrowRight', 'w-4 h-4 inline')} horario ${icon('arrowRight', 'w-4 h-4 inline')} confirmación (requiere Gestor de Turnos).</span></span></label>
                                                    </div>
                                                </div>
                                            </div>
                                        </div>
                                        <div class="form-group">
                                            <label>Redirigir a (opcional):</label>
                                            <select id="editRedirigirA" name="redirigirA" style="width:100%;padding:8px;border:1px solid var(--border-color);border-radius:6px;background:white;">
                                                <option value="">-- Sin redirección --</option>
                                                ${menuData.filter(n => n.id).map(n => `<option value="${n.id}">${n.title || n.id}${n.price ? ' ($' + n.price + ')' : ''}</option>`).join('')}
                                            </select>
                                            <small style="color:#888;">Al finalizar, irá directamente a este nodo.</small>
                                        </div>
                                        <div class="form-group" style="display:flex;align-items:center;gap:10px;background:#fff3e0;padding:8px 10px;border-radius:6px;border:1px dashed #ffb74d;margin-bottom:12px;">
                                            <input type="checkbox" id="editNoDisponible" name="disponible" value="false" style="width:16px;height:16px;cursor:pointer;">
                                            <label for="editNoDisponible" style="margin-bottom:0;cursor:pointer;font-weight:700;color:#e65100;font-size:13px;">No disponible (sin stock)</label>
                                        </div>
                                        <button type="submit" class="btn btn-green" style="width: 100%;">Guardar Cambios</button>
                                    </form>
                                </div>

                                <div class="chat-column">
                                    <div class="whatsapp-container">
                                        <div class="whatsapp-header">
                                            <div style="width: 30px; height: 30px; background: #ccc; border-radius: 50%;"></div>
                                            <div style="font-weight: bold; font-size: 14px;">Bot WhatsApp</div>
                                        </div>
                                        <div class="whatsapp-body" id="editChatBody">
                                            <!-- Chat content -->
                                        </div>
                                        <div class="wa-footer">
                                            <div class="wa-input"></div>
                                        </div>
                                    </div>
                                    <p style="font-size: 11px; color: #999; text-align: center; margin-top: 10px;">* Simulación de respuesta del bot</p>
                                </div>
                            </div>
                        </div>
                    </div>

                    <div id="deleteConfirmModal" class="modal">
                        <div class="modal-content" style="width: 450px; text-align: center; padding: 40px;">
                            <div style="margin-bottom: 25px;">
                                <div style="width: 60px; height: 60px; background: #fff5f5; border-radius: 50%; display: flex; align-items: center; justify-content: center; margin: 0 auto 20px;">
                                    <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="#dc3545" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>
                                </div>
                                <h3 id="deleteConfirmTitle" style="margin: 0 0 10px; color: #333;">¿Eliminar esta opción?</h3>
                                <p id="deleteConfirmMessage" style="color: #666; font-size: 14px; line-height: 1.5; margin: 0;">¿Estás seguro de que deseas borrar esta fila?</p>
                            </div>
                            <div style="display: flex; gap: 12px; justify-content: center;">
                                <button type="button" onclick="closeModal('deleteConfirmModal')" class="btn" style="flex: 1; padding: 12px;">Cancelar</button>
                                <button type="button" id="deleteConfirmBtn" class="btn btn-red" style="flex: 1; padding: 12px;">Eliminar</button>
                            </div>
                        </div>
                    </div>

                    <!-- Support Bot -->
                    <div class="support-toggle minimized" id="supportToggle" onclick="toggleSupport()">
                        <span class="support-toggle-min" id="supportToggleMin" onclick="event.stopPropagation(); minimizeSupport()" title="Minimizar">−</span>
                        <img id="botLogoSupport" src="/img/wamenu_square.png" alt="Asistente" style="width: 40px; height: 40px; object-fit: contain; display: block;">
                        <span class="label">te ayudo?</span>
                    </div>
                    <div class="support-modal" id="supportModal">
                        <div class="support-header">
                            <div>
                                <h4>Asistente del Editor</h4>
                                <div class="sub">Consultá cómo usar el editor</div>
                            </div>
                            <div style="display:flex; align-items:center; gap:6px;">
                                <button onclick="minimizeSupport()" title="Minimizar" style="background:none;border:none;color:white;font-size:18px;cursor:pointer;padding:0 4px;">&minus;</button>
                                <button onclick="toggleSupport()" title="Cerrar" style="background:none;border:none;color:white;font-size:20px;cursor:pointer;">&times;</button>
                            </div>
                        </div>
                        <div class="support-body" id="supportBody">
                            <div class="sb-bubble bot">¡Hola! Soy el asistente del editor de menú. Haceme cualquier pregunta sobre cómo crear o modificar el menú de tu bot de WhatsApp. ${icon('faceSmile', 'w-4 h-4 inline text-yellow-400')}</div>
                        </div>
                        <div class="support-footer">
                            <div style="flex:1;display:flex;flex-direction:column;gap:6px;">
                                <div class="suggestion-chips" id="suggestionChips">
                                    <span class="chip" onclick="sendSuggestion(this)">¿Cómo crear submenús?</span>
                                    <span class="chip" onclick="sendSuggestion(this)">¿Qué son los tags?</span>
                                    <span class="chip" onclick="sendSuggestion(this)">¿Cómo pedir datos?</span>
                                </div>
                                <div style="display:flex;gap:8px;">
                                    <input type="text" id="supportInput" placeholder="Escribí tu pregunta..." onkeydown="if(event.key==='Enter') sendSupportMessage()">
                                    <button id="supportSendBtn" onclick="sendSupportMessage()">${icon('chevronRight', 'w-4 h-4 inline')}</button>
                                </div>
                            </div>
                        </div>
                    </div>

                    <script>
                        const menuData = ${JSON.stringify(menuData)};
                        const botId = "${botId}";
                        // Árbol del editor: ids de categorías/subcategorías plegables.
                        // Arranca colapsado por defecto (solo se ven las de primer nivel).
                        const collapsedTree = new Set(${JSON.stringify(toggleIds)});
                        let currentParent = null;
                        let audioEnabledState = false;
                        let chatEnabledState = false;

                        // driveFileId de imágenes subidas en la sesión actual del modal (aún no guardadas en BD)
                        let imgSubidasSesion = [];

                        // --- Horarios de Atención ---
                        const scheduleConfig = ${JSON.stringify(scheduleConfig)};
                        const DAY_KEYS = ['1', '2', '3', '4', '5', '6', '0'];
                        const DAY_LABELS = ['Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo'];

                        function rangeRowHtml(desde, hasta) {
                            return '<div class="range-row">' +
                                '<span>De</span>' +
                                '<input type="time" class="range-from" value="' + (desde || '') + '">' +
                                '<span>a</span>' +
                                '<input type="time" class="range-to" value="' + (hasta || '') + '">' +
                                '<button type="button" class="btn btn-red" onclick="removeRange(this)" style="padding:4px 8px;">X</button>' +
                                '</div>';
                        }

                        function renderSchedule() {
                            document.getElementById('online247').checked = scheduleConfig.online24_7 !== false;
                            DAY_KEYS.forEach(function(k, i) {
                                const ranges = scheduleConfig.horarios[k] || [];
                                const day = document.createElement('div');
                                day.className = 'schedule-day';
                                day.innerHTML =
                                    '<div class="schedule-day-header">' +
                                        '<input type="checkbox" class="day-check" id="day_' + k + '" ' + (ranges.length ? 'checked' : '') + ' onchange="toggleDay(\\'' + k + '\\')">' +
                                        '<label for="day_' + k + '">' + DAY_LABELS[i] + '</label>' +
                                    '</div>' +
                                    '<div id="ranges_' + k + '" class="schedule-ranges">' +
                                        (ranges.length ? ranges.map(function(r) { return rangeRowHtml(r.desde, r.hasta); }).join('') : '<span class="no-ranges">Cerrado</span>') +
                                    '</div>' +
                                    '<button type="button" class="btn" onclick="addRange(\\'' + k + '\\')" style="padding:6px 12px;font-size:12px;">+ Rango</button>';
                                document.getElementById('scheduleDays').appendChild(day);
                            });
                            toggleScheduleEditor();
                        }

                        function toggleScheduleEditor() {
                            const open = !document.getElementById('online247').checked;
                            document.getElementById('scheduleEditor').style.display = open ? 'block' : 'none';
                        }

                        function toggleDay(k) {
                            const box = document.getElementById('day_' + k);
                            const container = document.getElementById('ranges_' + k);
                            if (!box.checked) {
                                container.innerHTML = '<span class="no-ranges">Cerrado</span>';
                                return;
                            }
                            if (container.querySelector('.range-row')) return;
                            addRange(k);
                        }

                        function addRange(k) {
                            document.getElementById('day_' + k).checked = true;
                            const container = document.getElementById('ranges_' + k);
                            if (container.querySelector('.no-ranges')) container.innerHTML = '';
                            container.insertAdjacentHTML('beforeend', rangeRowHtml('', ''));
                        }

                        function removeRange(btn) {
                            const row = btn.closest('.range-row');
                            const container = row.parentNode;
                            row.remove();
                            if (!container.querySelector('.range-row')) {
                                container.innerHTML = '<span class="no-ranges">Cerrado</span>';
                                const k = container.id.replace('ranges_', '');
                                document.getElementById('day_' + k).checked = false;
                            }
                        }

                        function saveSchedule() {
                            const status = document.getElementById('scheduleStatus');
                            const horarios = {};
                            DAY_KEYS.forEach(function(k) {
                                if (!document.getElementById('day_' + k).checked) return;
                                const ranges = [];
                                document.querySelectorAll('#ranges_' + k + ' .range-row').forEach(function(row) {
                                    const desde = row.querySelector('.range-from').value;
                                    const hasta = row.querySelector('.range-to').value;
                                    if (desde && hasta) ranges.push({ desde: desde, hasta: hasta });
                                });
                                if (ranges.length) horarios[k] = ranges;
                            });

                            status.textContent = 'Guardando...';
                            fetch('/app/api/schedule', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({
                                    botId: botId,
                                    online_24_7: document.getElementById('online247').checked,
                                    horarios: horarios
                                })
                            }).then(function(r) { return r.json(); }).then(function(d) {
                                if (d.success) {
                                    scheduleConfig.online24_7 = document.getElementById('online247').checked;
                                    scheduleConfig.horarios = horarios;
                                    status.innerHTML = '${icon('checkCircle', 'w-4 h-4 inline text-green-400')} Horarios guardados';
                                } else {
                                    status.innerHTML = '${icon('xCircle', 'w-4 h-4 inline text-red-400')} ' + (d.error || 'Error al guardar');
                                }
                                setTimeout(function() { status.textContent = ''; }, 3000);
                            }).catch(function() {
                                status.innerHTML = '${icon('xCircle', 'w-4 h-4 inline text-red-400')} Error de conexión';
                                setTimeout(function() { status.textContent = ''; }, 3000);
                            });
                        }

                        renderSchedule();
                        // --- Fin Horarios ---

                        // --- Tipo de Bot + Google Calendar ---
                        const BOT_TYPE_LABELS = { '1': 'Lunes', '2': 'Martes', '3': 'Miércoles', '4': 'Jueves', '5': 'Viernes', '6': 'Sábado', '0': 'Domingo' };
                        const BOT_TYPE_ORDER = ['1', '2', '3', '4', '5', '6', '0'];
                        let botType = 'CARRITO';
                        let calendarConfig = { calendar_id: '', time_zone: 'America/Argentina/Buenos_Aires', slot_duration_minutes: 30, business_hours: {}, min_notice_hours: 2, reminder_enabled: false, reminder_hours_before: 24, waitlist_enabled: false, mis_turnos_enabled: true, mis_turnos_cancelar: true, recordatorio_cancelar: true, reprogramar_enabled: true };

                        function renderBusinessHours() {
                            const body = document.getElementById('businessHoursBody');
                            if (!body) return;
                            const bh = calendarConfig.business_hours || {};
                            body.innerHTML = BOT_TYPE_ORDER.map(function(k) {
                                const ranges = bh[k] || [];
                                const r = ranges[0] || { desde: '09:00', hasta: '18:00' };
                                return '<tr>' +
                                    '<td style="padding:6px 8px; font-weight:600;">' + BOT_TYPE_LABELS[k] + '</td>' +
                                    '<td style="padding:6px 8px;"><input type="checkbox" id="bh_day_' + k + '" ' + (ranges.length ? 'checked' : '') + ' style="width:17px;height:17px;cursor:pointer;"></td>' +
                                    '<td style="padding:6px 8px;"><input type="time" id="bh_from_' + k + '" value="' + r.desde + '" style="padding:6px 8px;border:1px solid var(--border-color);border-radius:6px;"></td>' +
                                    '<td style="padding:6px 8px;"><input type="time" id="bh_to_' + k + '" value="' + r.hasta + '" style="padding:6px 8px;border:1px solid var(--border-color);border-radius:6px;"></td>' +
                                    '</tr>';
                            }).join('');
                        }

                        function collectBusinessHours() {
                            const bh = {};
                            BOT_TYPE_ORDER.forEach(function(k) {
                                const box = document.getElementById('bh_day_' + k);
                                if (!box || !box.checked) return;
                                const desde = document.getElementById('bh_from_' + k).value;
                                const hasta = document.getElementById('bh_to_' + k).value;
                                if (desde && hasta) bh[k] = [{ desde: desde, hasta: hasta }];
                            });
                            return bh;
                        }

                        let prevBotType = null;

                        function onBotTypeChange() {
                            const type = document.getElementById('botTypeInput').value;
                            document.getElementById('calendarSection').style.display = type === 'TURNOS' ? 'block' : 'none';
                            // Aviso al usuario si pasa de TURNOS a otro tipo (afecta recordatorios)
                            if (prevBotType === 'TURNOS' && type !== 'TURNOS') {
                                const st = document.getElementById('botTypeStatus');
                                if (st) st.innerHTML = '<span style="color:#d32f2f;">${icon('exclamationTriangle', 'w-4 h-4 inline')} Tu bot es de turnos. Si cambiás el tipo, los recordatorios y la lista de espera dejarán de funcionar.</span>';
                            } else if (type === 'TURNOS') {
                                const st = document.getElementById('botTypeStatus');
                                if (st) st.textContent = '';
                            }
                            const maySec = document.getElementById('mayoristaSection');
                            if (maySec) maySec.style.display = (typeof type === 'string' && type.startsWith('custom_')) ? 'block' : 'none';
                            prevBotType = type;
                            toggleCartModules();
                            updateWizardAsk();
                        }

                        function updateWizardAsk() {
                            const el = document.getElementById('wizardAskQuestion');
                            const yes = document.getElementById('wizardAskYes');
                            const no = document.getElementById('wizardAskNo');
                            if (!el) return;
                            const type = document.getElementById('botTypeInput').value;
                            if (type === 'TURNOS') {
                                el.textContent = '¿Es un servicio/turno a reservar?';
                                yes.textContent = 'Sí, es un turno';
                                no.textContent = 'No, formulario completo';
                            } else if (type === 'FAQ') {
                                el.textContent = '¿Es una respuesta de consulta (FAQ)?';
                                yes.textContent = 'Sí, es una consulta';
                                no.textContent = 'No, formulario completo';
                            } else {
                                el.textContent = '¿Es un item de compra/pedido?';
                                yes.textContent = 'Sí, es un item';
                                no.textContent = 'No, formulario completo';
                            }
                        }

                        function toggleCartModules() {
                            const type = document.getElementById('botTypeInput') ? document.getElementById('botTypeInput').value : 'CARRITO';
                            const showCart = type === 'CARRITO';
                            const showTurno = type === 'TURNOS';
                            const cartAdd = document.getElementById('cartModuleAdd');
                            if (cartAdd) cartAdd.style.display = showCart ? '' : 'none';
                            const cartEdit = document.getElementById('cartModuleEdit');
                            if (cartEdit) cartEdit.style.display = showCart ? '' : 'none';
                            const turnoAdd = document.getElementById('turnoModuleAdd');
                            if (turnoAdd) turnoAdd.style.display = showTurno ? '' : 'none';
                            const turnoEdit = document.getElementById('turnoModuleEdit');
                            if (turnoEdit) turnoEdit.style.display = showTurno ? '' : 'none';
                        }

                        function loadBotConfig() {
                            fetch('/app/api/bot-config?botId=' + encodeURIComponent(botId))
                                .then(function(r) { return r.json(); })
                                .then(function(d) {
                                    if (!d || d.error) return;
                                    botType = d.bot_type || 'CARRITO';
                                    calendarConfig = d.calendar_config || calendarConfig;
                                    document.getElementById('botTypeInput').value = botType;
                                    const silencioInput = document.getElementById('silencioPostOrderInput');
                                    if (silencioInput) {
                                        silencioInput.value = (d.menu_config && d.menu_config.silence_after_order_minutes) || 0;
                                    }
                                    document.getElementById('calendarIdInput').value = calendarConfig.calendar_id || '';
                                    document.getElementById('slotDurationInput').value = calendarConfig.slot_duration_minutes || 30;
                                    document.getElementById('minNoticeInput').value = calendarConfig.min_notice_hours || 0;
                                    document.getElementById('reminderEnabledInput').checked = calendarConfig.reminder_enabled === true || calendarConfig.reminder_enabled === 'true';
                                    document.getElementById('reminderHoursInput').value = calendarConfig.reminder_hours_before || 24;
                                    document.getElementById('waitlistEnabledInput').checked = calendarConfig.waitlist_enabled === true || calendarConfig.waitlist_enabled === 'true';
                                    document.getElementById('misTurnosEnabledInput').checked = calendarConfig.mis_turnos_enabled !== false;
                                    document.getElementById('misTurnosCancelarInput').checked = calendarConfig.mis_turnos_cancelar !== false;
                                    document.getElementById('recordatorioCancelarInput').checked = calendarConfig.recordatorio_cancelar !== false;
                                    document.getElementById('reprogramarEnabledInput').checked = calendarConfig.reprogramar_enabled !== false;
                                    if (calendarConfig.calendar_id) {
                                        const btn = document.getElementById('calendarBtn');
                                        if (btn) btn.href = 'https://calendar.google.com/calendar/r?cid=' + encodeURIComponent(calendarConfig.calendar_id);
                                    }
                                    loadMayoristaConfig(d.mayorista_config || {});
                                    renderBusinessHours();
                                    onBotTypeChange();
                                    toggleCartModules();
                                    updateWizardAsk();
                                    loadAiConfig(d);
                                    loadChatConfig(d);
                                })
                                .catch(function(e) { console.error('Error cargando bot config:', e); });
                        }

                        let mayoristaArchivos = [];
                        let mayoristaCatalogoSheetUrl = '';
                        function actualizarCatalogoLink(url) {
                            mayoristaCatalogoSheetUrl = url || '';
                            const wrap = document.getElementById('mayCatalogoWrap');
                            const link = document.getElementById('mayCatalogoLink');
                            if (wrap) wrap.style.display = mayoristaCatalogoSheetUrl ? 'block' : 'none';
                            if (link) link.href = mayoristaCatalogoSheetUrl || '#';
                        }

                        function setMayVal(id, val) {
                            const el = document.getElementById(id);
                            if (el) el.value = val == null ? '' : String(val);
                        }
                        function getMayVal(id) {
                            const el = document.getElementById(id);
                            return el ? el.value : '';
                        }
                        function toggleMayFrases() {
                            const w = document.getElementById('mayFrasesWrap');
                            if (w) w.style.display = getMayVal('mayModoDisparador') === 'cualquiera' ? 'none' : 'block';
                        }
                        function getMayDriveId(a) {
                            return (a && a.driveFileId) || (String((a && a.url) || '').match(/\\/d\\/([a-zA-Z0-9_-]+)/) || [])[1] || '';
                        }
                        async function verTextoPdfMayorista(driveFileId, nombre) {
                            const panel = document.getElementById('mayArchivoTextoPanel');
                            const titulo = document.getElementById('mayArchivoTextoTitulo');
                            const contenido = document.getElementById('mayArchivoTextoContenido');
                            const st = document.getElementById('mayArchivosStatus');
                            if (panel) panel.style.display = 'block';
                            if (titulo) titulo.textContent = 'Texto extraído: ' + (nombre || 'PDF');
                            if (contenido) contenido.textContent = 'Cargando...';
                            try {
                                const r = await fetch('/app/api/mayorista-pdf-texto?driveFileId=' + encodeURIComponent(driveFileId));
                                const d = await r.json();
                                if (!r.ok || !d) throw new Error(d && d.error ? d.error : 'Error al leer texto');
                                let salida = '';
                                if (d.estadoExtraccion === 'ok') {
                                    salida = d.texto || '(sin texto)';
                                } else if (d.estadoExtraccion === 'error') {
                                    salida = 'No se pudo extraer texto: ' + (d.errorExtraccion || 'error desconocido');
                                } else {
                                    salida = 'Sin texto extraído. Si este PDF es un archivo digital, probá reprocesarlo o volver a subirlo.';
                                }
                                if (d.truncado) salida += '\\n\\n... (texto recortado en la vista)';
                                if (contenido) contenido.textContent = salida;
                            } catch (e) {
                                if (contenido) contenido.textContent = 'Error: ' + (e && e.message ? e.message : e);
                            }
                            if (st && st.textContent === 'Cargando...') st.textContent = '';
                        }
                        async function reprocesarPdfMayorista(driveFileId) {
                            const st = document.getElementById('mayArchivosStatus');
                            if (st) st.textContent = 'Reprocesando PDF...';
                            try {
                                const r = await fetch('/app/api/reprocesar-mayorista-pdf', {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ botId: typeof botId !== 'undefined' ? botId : '', driveFileId: driveFileId })
                                });
                                const d = await r.json();
                                if (!r.ok || !d || !d.success) throw new Error(d && d.error ? d.error : 'Error al reprocesar');
                                const idx = mayoristaArchivos.findIndex(function(x) { return getMayDriveId(x) === driveFileId; });
                                if (idx !== -1 && d.archivo) mayoristaArchivos[idx] = d.archivo;
                                actualizarCatalogoLink(d.catalogoSheetUrl);
                                renderMayoristaArchivos();
                                if (st) st.textContent = 'Texto del PDF actualizado.';
                            } catch (e) {
                                if (st) st.textContent = 'Error reprocesando: ' + (e && e.message ? e.message : e);
                            }
                        }
                        function renderMayoristaArchivos() {
                            const box = document.getElementById('mayArchivosList');
                            if (!box) return;
                            box.innerHTML = '';
                            mayoristaArchivos.forEach(function(a, idx) {
                                const div = document.createElement('div');
                                const esPdf = a.tipo === 'pdf';
                                div.style.cssText = 'position:relative; border:1px solid var(--border-color); border-radius:8px; padding:6px; width:' + (esPdf ? '180px' : '140px') + '; text-align:center;';
                                const src = esPdf ? '' : a.url;
                                if (src) {
                                    const img = document.createElement('img');
                                    img.src = src;
                                    img.style.cssText = 'max-width:120px; max-height:90px; display:block; margin:0 auto;';
                                    div.appendChild(img);
                                } else {
                                    const titulo = document.createElement('div');
                                    titulo.textContent = 'PDF: ' + (a.nombre || 'archivo');
                                    titulo.style.cssText = 'font-size:11px; font-weight:600; word-break:break-word; margin-bottom:4px;';
                                    div.appendChild(titulo);
                                    const estado = document.createElement('div');
                                    const estadoTxt = a.estadoExtraccion === 'ok'
                                        ? 'Texto leído (' + (a.caracteres || 0) + ' caracteres)'
                                        : (a.estadoExtraccion === 'error' ? 'Error al extraer' : 'Sin texto extraído');
                                    estado.textContent = estadoTxt;
                                    estado.style.cssText = 'font-size:11px; margin-bottom:6px; color:' + (a.estadoExtraccion === 'ok' ? '#047857' : '#b45309') + ';';
                                    div.appendChild(estado);
                                    const id = getMayDriveId(a);
                                    if (id) {
                                        const abrir = document.createElement('a');
                                        abrir.href = 'https://drive.google.com/file/d/' + encodeURIComponent(id) + '/view?usp=sharing';
                                        abrir.target = '_blank';
                                        abrir.rel = 'noopener noreferrer';
                                        abrir.textContent = 'Abrir PDF';
                                        abrir.style.cssText = 'display:inline-block; font-size:11px; padding:3px 6px; margin:2px; cursor:pointer; border:1px solid #fde68a; background:#fffbeb; border-radius:4px; text-decoration:none; color:#92400e;';
                                        div.appendChild(abrir);
                                    }
                                    const ver = document.createElement('button');
                                    ver.type = 'button';
                                    ver.textContent = 'Ver extraído';
                                    ver.style.cssText = 'font-size:11px; padding:3px 6px; margin:2px; cursor:pointer; border:1px solid #a7f3d0; background:#ecfdf5; border-radius:4px;';
                                    ver.onclick = function() { verTextoPdfMayorista(id, a.nombre); };
                                    div.appendChild(ver);
                                    const repro = document.createElement('button');
                                    repro.type = 'button';
                                    repro.textContent = 'Reprocesar';
                                    repro.style.cssText = 'font-size:11px; padding:3px 6px; margin:2px; cursor:pointer; border:1px solid #bfdbfe; background:#eff6ff; border-radius:4px;';
                                    repro.onclick = function() { reprocesarPdfMayorista(id); };
                                    div.appendChild(repro);
                                }
                                const del = document.createElement('button');
                                del.type = 'button';
                                del.textContent = 'x';
                                del.style.cssText = 'position:absolute; top:-8px; right:-8px; background:#dc2626; color:#fff; border:none; border-radius:50%; width:20px; height:20px; cursor:pointer;';
                                del.onclick = function() {
                                    const st = document.getElementById('mayArchivosStatus');
                                    const id = getMayDriveId(a);
                                    if (st) st.textContent = 'Borrando ' + (a.nombre || 'archivo') + '...';
                                    fetch('/app/api/borrar-mayorista-archivo', {
                                        method: 'POST',
                                        headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify({ botId: typeof botId !== 'undefined' ? botId : '', driveFileId: id, url: a.url || '' })
                                    })
                                        .then(function(r) { return r.json(); })
                                        .then(function(d) {
                                            if (!d || !d.success) throw new Error(d && d.error ? d.error : 'Error al borrar');
                                            mayoristaArchivos.splice(idx, 1);
                                            actualizarCatalogoLink(d.catalogoSheetUrl);
                                            renderMayoristaArchivos();
                                            if (st) st.textContent = 'Archivo borrado de Drive.';
                                        })
                                        .catch(function(e) {
                                            if (st) st.textContent = 'Error borrando: ' + (e && e.message ? e.message : e);
                                        });
                                };
                                div.appendChild(del);
                                box.appendChild(div);
                            });
                        }
                        function loadMayoristaConfig(m) {
                            const d = m || {};
                            setMayVal('mayNombreBot', d.nombreBot || '');
                            setMayVal('mayModoDisparador', d.modoDisparador || 'frases');
                            setMayVal('mayFrases', (d.frasesDisparadoras || []).join('\\n'));
                            setMayVal('maySaludo', d.saludoPresentacion || '');
                            setMayVal('mayLocalidades', (d.localidadesAtendidas || []).map(function(l) {
                                return (l.nombre || '') + (l.diasReparto ? '|' + l.diasReparto : '');
                            }).join('\\n'));
                            setMayVal('mayMsjAtendida', d.mensajeLocalidadAtendida || '');
                            setMayVal('mayPedirNombre', d.mensajePedirDatosAtendida || '');
                            setMayVal('mayNoAtendida', d.mensajeNoAtendidaViaCargo || '');
                            setMayVal('mayAceptaCargo', d.mensajeAceptaViaCargo || '');
                            setMayVal('mayPedirDatos', d.mensajePedirDatosViaCargo || '');
                            setMayVal('mayRechazaCargo', d.mensajeRechazaViaCargo || '');
                            setMayVal('mayPedirPedido', d.mensajePedirPedido || '');
                            setMayVal('mayResumen', d.mensajeResumenConfirmacion || '');
                            setMayVal('mayDudaConfirmacion', d.mensajeDudaConfirmacion || '');
                            setMayVal('mayMsjFinal', d.mensajeFinal || '');
                            setMayVal('mayFaqNoMatch', d.mensajeFaqNoMatchDerivacion || '');
                            setMayVal('mayTelDerivacion', d.telefonoDerivacion || '');
                            setMayVal('mayFaqs', (d.faqs || []).map(function(f) {
                                return (f.pregunta || '') + '|' + (f.respuesta || '');
                            }).join('\\n'));
                            mayoristaArchivos = Array.isArray(d.archivos) ? d.archivos.slice() : [];
                            actualizarCatalogoLink(d.catalogoSheetUrl);
                            renderMayoristaArchivos();
                            toggleMayFrases();
                        }
                        function linesToArray(s) {
                            return String(s || '').split('\\n').map(function(x) { return x.trim(); }).filter(Boolean);
                        }
                        function saveMayoristaConfig() {
                            const status = document.getElementById('mayStatus');
                            if (status) status.textContent = 'Guardando...';
                            const cfg = {
                                nombreBot: getMayVal('mayNombreBot').trim(),
                                modoDisparador: getMayVal('mayModoDisparador'),
                                frasesDisparadoras: linesToArray(getMayVal('mayFrases')),
                                saludoPresentacion: getMayVal('maySaludo'),
                                localidadesAtendidas: linesToArray(getMayVal('mayLocalidades')).map(function(l) {
                                    const p = l.split('|');
                                    return { nombre: p[0].trim(), diasReparto: (p[1] || '').trim() };
                                }),
                                mensajeLocalidadAtendida: getMayVal('mayMsjAtendida'),
                                mensajePedirDatosAtendida: getMayVal('mayPedirNombre'),
                                mensajeNoAtendidaViaCargo: getMayVal('mayNoAtendida'),
                                mensajeAceptaViaCargo: getMayVal('mayAceptaCargo'),
                                mensajePedirDatosViaCargo: getMayVal('mayPedirDatos'),
                                mensajeRechazaViaCargo: getMayVal('mayRechazaCargo'),
                                mensajePedirPedido: getMayVal('mayPedirPedido'),
                                mensajeResumenConfirmacion: getMayVal('mayResumen'),
                                mensajeDudaConfirmacion: getMayVal('mayDudaConfirmacion'),
                                mensajeFinal: getMayVal('mayMsjFinal'),
                                mensajeFaqNoMatchDerivacion: getMayVal('mayFaqNoMatch'),
                                telefonoDerivacion: getMayVal('mayTelDerivacion').trim(),
                                faqs: linesToArray(getMayVal('mayFaqs')).map(function(l) {
                                    const idx = l.indexOf('|');
                                    return idx === -1 ? { pregunta: l, respuesta: '' } : { pregunta: l.slice(0, idx).trim(), respuesta: l.slice(idx + 1).trim() };
                                }),
                                archivos: mayoristaArchivos
                            };
                            fetch('/app/api/bot-config', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ botId: botId, mayorista_config: cfg })
                            }).then(function(r) { return r.json(); }).then(function(d) {
                                if (status) {
                                    status.innerHTML = d.success ? '${icon('checkCircle', 'w-4 h-4 inline text-green-400')} Guardado' : '${icon('xCircle', 'w-4 h-4 inline text-red-400')} ' + (d.error || 'Error');
                                    setTimeout(function() { status.textContent = ''; }, 3000);
                                }
                            }).catch(function() {
                                if (status) status.textContent = 'Error de conexi\u00f3n';
                            });
                        }
                        async function uploadMayoristaArchivos() {
                            const input = document.getElementById('mayArchivosInput');
                            const st = document.getElementById('mayArchivosStatus');
                            if (!input || !input.files || !input.files.length) return;
                            const files = Array.from(input.files);
                            if (files.length > 15) {
                                if (st) st.textContent = 'M\u00e1ximo 15 archivos por vez';
                                input.value = '';
                                return;
                            }
                            const fd = new FormData();
                            fd.append('botId', typeof botId !== 'undefined' ? botId : '');
                            files.forEach(function(f) { fd.append('imagen', f); });
                            if (st) st.textContent = 'Subiendo ' + files.length + ' archivo(s)...';
                            try {
                                const r = await fetch('/app/api/upload-mayorista-archivo', { method: 'POST', body: fd });
                                const raw = await r.text();
                                let d;
                                try { d = JSON.parse(raw); } catch (_) { d = { error: 'Error del servidor (' + r.status + '): ' + raw.slice(0, 200) }; }
                                if (!r.ok || !d || !Array.isArray(d.archivos)) throw new Error(d && d.error ? d.error : 'Error al subir (' + r.status + ')');
                                d.archivos.forEach(function(a) { mayoristaArchivos.push(a); });
                                if (d.catalogoSheetUrl) actualizarCatalogoLink(d.catalogoSheetUrl);
                                renderMayoristaArchivos();
                                const errores = Array.isArray(d.errores) ? d.errores : [];
                                if (st) st.textContent = (d.archivos.length ? d.archivos.length + ' archivo(s) cargado(s).' : '') + (errores.length ? ' Error: ' + errores.map(function(e) { return (e.nombre || 'archivo') + ': ' + e.error; }).join('; ') : '');
                            } catch (e) {
                                if (st) st.textContent = 'Error subiendo: ' + (e && e.message ? e.message : e);
                            }
                            input.value = '';
                        }

                         function renderVendedorContactos(contactos) {
                            const cont = document.getElementById('vendedorContactosContainer');
                            if (!cont) return;
                            const lista = contactos || [];
                            cont.innerHTML = lista.map(function(c, i) {
                                const n = (c && c.nombre) || '';
                                const t = (c && c.telefono) || '';
                                const a = (c && c.areas) || '';
                                return '<div class="vendedor-contacto-row" style="display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin-bottom:6px; background:#f7f7f8; border:1px solid var(--border-color); border-radius:6px; padding:8px;">'
                                    + '<input type="text" class="vc-nombre" placeholder="Nombre (ej: Laura)" value="' + n.replace(/"/g, '&quot;') + '" style="width:180px; padding:7px 10px; border:1px solid var(--border-color); border-radius:6px; font-size:13px; box-sizing:border-box;">'
                                    + '<input type="text" class="vc-telefono" placeholder="WhatsApp (ej: 5491122334455)" value="' + t.replace(/"/g, '&quot;') + '" style="width:200px; padding:7px 10px; border:1px solid var(--border-color); border-radius:6px; font-size:13px; box-sizing:border-box;">'
                                    + '<input type="text" class="vc-areas" placeholder="Categorías/áreas (ej: tecnico, reparaciones)" value="' + a.replace(/"/g, '&quot;') + '" style="flex:1; min-width:220px; padding:7px 10px; border:1px solid var(--border-color); border-radius:6px; font-size:13px; box-sizing:border-box;">'
                                    + '<button type="button" onclick="this.parentNode.parentNode.removeChild(this.parentNode)" title="Quitar contacto" style="padding:5px 10px; background:#fee2e2; color:#b91c1c; border:none; border-radius:6px; cursor:pointer; font-size:14px;">×</button>'
                                    + '</div>';
                            }).join('');
                        }

                        function agregarVendedorContacto() {
                            const cont = document.getElementById('vendedorContactosContainer');
                            if (!cont) return;
                            const div = document.createElement('div');
                            div.className = 'vendedor-contacto-row';
                            div.style.cssText = 'display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin-bottom:6px; background:#f7f7f8; border:1px solid var(--border-color); border-radius:6px; padding:8px;';
                            div.innerHTML = '<input type="text" class="vc-nombre" placeholder="Nombre (ej: Laura)" style="width:180px; padding:7px 10px; border:1px solid var(--border-color); border-radius:6px; font-size:13px; box-sizing:border-box;">'
                                + '<input type="text" class="vc-telefono" placeholder="WhatsApp (ej: 5491122334455)" style="width:200px; padding:7px 10px; border:1px solid var(--border-color); border-radius:6px; font-size:13px; box-sizing:border-box;">'
                                + '<input type="text" class="vc-areas" placeholder="Categorías/áreas (ej: tecnico, reparaciones)" style="flex:1; min-width:220px; padding:7px 10px; border:1px solid var(--border-color); border-radius:6px; font-size:13px; box-sizing:border-box;">'
                                + '<button type="button" onclick="this.parentNode.parentNode.removeChild(this.parentNode)" title="Quitar contacto" style="padding:5px 10px; background:#fee2e2; color:#b91c1c; border:none; border-radius:6px; cursor:pointer; font-size:14px;">×</button>';
                            cont.appendChild(div);
                        }

                         function loadAiConfig(d) {
                            const ai = (d && d.ai_config) || {};
                            const enabled = document.getElementById('aiEnabledInput');
                            const estilo = document.getElementById('aiEstiloInput');
                            const customWrap = document.getElementById('aiCustomWrap');
                            const prompt = document.getElementById('aiPromptCustomInput');
                            const instrucciones = document.getElementById('aiInstruccionesInput');
                            const vMensaje = document.getElementById('aiVendedorMensajeInput');
                            if (enabled) enabled.checked = !!ai.enabled;
                            if (estilo) {
                                estilo.value = ai.estilo || 'profesional';
                                if (customWrap) customWrap.style.display = estilo.value === 'custom' ? 'block' : 'none';
                            }
                            if (prompt) prompt.value = ai.promptCustom || '';
                            if (instrucciones) instrucciones.value = ai.instrucciones || '';
                            const sugerirComplemento = document.getElementById('aiSugerirComplementoInput');
                            if (sugerirComplemento) sugerirComplemento.checked = !!ai.sugerirComplemento;
                            const vendedor = ai.vendedor || {};
                            if (vMensaje) vMensaje.value = vendedor.mensaje || '';
                            let contactosV = (vendedor.contactos && vendedor.contactos.length) ? vendedor.contactos : [];
                            if (contactosV.length === 0 && vendedor.telefono) {
                                contactosV = [{ nombre: vendedor.nombre || 'asesor', telefono: vendedor.telefono, areas: '' }];
                            }
                            renderVendedorContactos(contactosV);
                            loadAiUsage();
                            loadAudioUsage();
                        }

                        function renderAudioToggle() {
                            const btn = document.getElementById('audioToggleBtn');
                            const status = document.getElementById('audioStatus');
                            if (btn) btn.textContent = audioEnabledState ? 'Deshabilitar' : 'Habilitar';
                            if (status) status.textContent = audioEnabledState ? 'Audios habilitados' : 'Audios deshabilitados';
                        }

                        function loadChatConfig(d) {
                            const chat = (d && d.chat_config) || {};
                            chatEnabledState = chat.enabled === true;
                            renderChatToggle();
                        }

                        function renderChatToggle() {
                            const btn = document.getElementById('chatToggleBtn');
                            const status = document.getElementById('chatStatus');
                            if (btn) btn.textContent = chatEnabledState ? 'Deshabilitar' : 'Habilitar';
                            if (status) status.textContent = chatEnabledState ? 'Guardando chats activado' : 'Guardando chats desactivado';
                        }

                        function toggleChatEnabled() {
                            const btn = document.getElementById('chatToggleBtn');
                            const status = document.getElementById('chatStatus');
                            if (btn) btn.disabled = true;
                            if (status) status.textContent = 'Guardando...';
                            fetch('/app/api/bot-config', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ botId: botId, chat_config: { enabled: !chatEnabledState } })
                            })
                                .then(function(r) { return r.json().then(function(d) { return { ok: r.ok, body: d }; }); })
                                .then(function(res) {
                                    if (!res.ok) throw new Error((res.body && res.body.error) || 'Error al guardar');
                                    chatEnabledState = !chatEnabledState;
                                    renderChatToggle();
                                })
                                .catch(function() {
                                    if (status) status.textContent = 'Error al guardar';
                                })
                                .finally(function() {
                                    if (btn) btn.disabled = false;
                                });
                        }

                        function toggleAudioEnabled() {
                            const btn = document.getElementById('audioToggleBtn');
                            const status = document.getElementById('audioStatus');
                            if (btn) btn.disabled = true;
                            if (status) status.textContent = 'Guardando...';
                            fetch('/app/api/bot-config', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ botId: botId, audio_config: { enabled: !audioEnabledState } })
                            })
                                .then(function(r) { return r.json().then(function(d) { return { ok: r.ok, body: d }; }); })
                                .then(function(res) {
                                    if (!res.ok) throw new Error((res.body && res.body.error) || 'Error al guardar');
                                    audioEnabledState = !audioEnabledState;
                                    renderAudioToggle();
                                })
                                .catch(function() {
                                    if (status) status.textContent = 'Error al guardar';
                                })
                                .finally(function() {
                                    if (btn) btn.disabled = false;
                                });
                        }

                        function loadAudioUsage() {
                            const textEl = document.getElementById('audioUsageText');
                            const barEl = document.getElementById('audioUsageBar');
                            if (!textEl) return;
                            fetch('/app/api/bot-config/audio-usage?botId=' + encodeURIComponent(botId))
                                .then(function(r) { return r.json(); })
                                .then(function(d) {
                                    if (d && typeof d.usedSeconds === 'number') {
                                        const pct = Math.min(100, (d.usedSeconds / d.limitSeconds) * 100);
                                        const usedMin = (d.usedSeconds / 60).toFixed(1);
                                        textEl.textContent = usedMin + ' / ' + d.limitMinutes + ' min';
                                        if (barEl) {
                                            barEl.style.width = pct + '%';
                                            barEl.style.background = pct >= 100 ? '#dc2626' : (pct >= 80 ? '#d97706' : '#7c3aed');
                                        }
                                    }
                                    if (d && typeof d.enabled === 'boolean') {
                                        audioEnabledState = d.enabled;
                                        renderAudioToggle();
                                    }
                                })
                                .catch(function() {});
                        }

                        function loadAiUsage() {
                            const textEl = document.getElementById('aiUsageText');
                            const barEl = document.getElementById('aiUsageBar');
                            if (!textEl) return;
                            fetch('/app/api/bot-config/ai-usage?botId=' + encodeURIComponent(botId))
                                .then(function(r) { return r.json(); })
                                .then(function(d) {
                                    if (d && typeof d.used === 'number') {
                                        const pct = Math.min(100, (d.used / d.limit) * 100);
                                        textEl.textContent = d.used.toLocaleString() + ' / ' + d.limit.toLocaleString();
                                        if (barEl) {
                                            barEl.style.width = pct + '%';
                                            barEl.style.background = pct >= 100 ? '#dc2626' : (pct >= 80 ? '#d97706' : '#7c3aed');
                                        }
                                    }
                                })
                                .catch(function() {});
                        }

                        function toggleAiCustom() {
                            const estilo = document.getElementById('aiEstiloInput');
                            const wrap = document.getElementById('aiCustomWrap');
                            if (estilo && wrap) wrap.style.display = estilo.value === 'custom' ? 'block' : 'none';
                        }

                        function saveAiConfig() {
                            const status = document.getElementById('aiStatus');
                            if (!status) return;
                            status.textContent = 'Guardando...';
                            const enabled = document.getElementById('aiEnabledInput').checked;
                            const estilo = document.getElementById('aiEstiloInput').value;
                            const promptCustom = document.getElementById('aiPromptCustomInput').value.trim();
                            const instrucciones = document.getElementById('aiInstruccionesInput').value.trim();
                            const sugerirComplemento = !!document.getElementById('aiSugerirComplementoInput').checked;
                            const vMensaje = (document.getElementById('aiVendedorMensajeInput') || {}).value || '';
                            const contactos = [];
                            const filas = document.querySelectorAll('.vendedor-contacto-row');
                            filas.forEach(function(fila) {
                                const n = (fila.querySelector('.vc-nombre') || {}).value || '';
                                const t = (fila.querySelector('.vc-telefono') || {}).value || '';
                                const ac = (fila.querySelector('.vc-areas') || {}).value || '';
                                if (t.trim()) {
                                    contactos.push({
                                        id: 'contacto-' + (contactos.length + 1),
                                        nombre: n.trim() || ('contacto-' + (contactos.length + 1)),
                                        telefono: t.trim(),
                                        areas: ac.trim()
                                    });
                                }
                            });
                            const payload = {
                                botId: botId,
                                ai_config: {
                                    enabled,
                                    estilo,
                                    promptCustom,
                                    instrucciones,
                                    sugerirComplemento,
                                    vendedor: { mensaje: vMensaje.trim(), contactos: contactos }
                                }
                            };
                            fetch('/app/api/bot-config', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify(payload)
                            }).then(function(r) { return r.json(); }).then(function(d) {
                                if (d.success) {
                                    status.innerHTML = '${icon('checkCircle', 'w-4 h-4 inline text-green-400')} Asistente IA guardado';
                                    loadAiUsage();
                                } else {
                                    status.innerHTML = '${icon('xCircle', 'w-4 h-4 inline text-red-400')} ' + (d.error || 'Error al guardar');
                                }
                                setTimeout(function() { status.textContent = ''; }, 3000);
                            }).catch(function() {
                                status.innerHTML = '${icon('xCircle', 'w-4 h-4 inline text-red-400')} Error de conexión';
                                setTimeout(function() { status.textContent = ''; }, 3000);
                            });
                        }

                        function saveMenuSilencio() {
                            const status = document.getElementById('menuSilencioStatus');
                            if (!status) return;
                            status.textContent = 'Guardando...';
                            const min = Math.max(0, parseInt(document.getElementById('silencioPostOrderInput').value, 10) || 0);
                            const payload = {
                                botId: botId,
                                menu_config: { silence_after_order_minutes: min }
                            };
                            fetch('/app/api/bot-config', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify(payload)
                            }).then(function(r) { return r.json(); }).then(function(d) {
                                if (d.success) {
                                    status.innerHTML = '${icon('checkCircle', 'w-4 h-4 inline text-green-400')} Guardado';
                                } else {
                                    status.innerHTML = '${icon('xCircle', 'w-4 h-4 inline text-red-400')} ' + (d.error || 'Error al guardar');
                                }
                                setTimeout(function() { status.textContent = ''; }, 3000);
                            }).catch(function() {
                                status.innerHTML = '${icon('xCircle', 'w-4 h-4 inline text-red-400')} Error de conexión';
                                setTimeout(function() { status.textContent = ''; }, 3000);
                            });
                        }

                        function saveBotTypeConfig() {
                            const status = document.getElementById('botTypeStatus');
                            if (!status) return;
                            status.textContent = 'Guardando...';
                            const payload = {
                                botId: botId,
                                bot_type: document.getElementById('botTypeInput').value,
                                calendar_config: {
                                    calendar_id: document.getElementById('calendarIdInput').value.trim(),
                                    time_zone: 'America/Argentina/Buenos_Aires',
                                    slot_duration_minutes: parseInt(document.getElementById('slotDurationInput').value, 10) || 30,
                                    min_notice_hours: parseInt(document.getElementById('minNoticeInput').value, 10) || 0,
                                    reminder_enabled: document.getElementById('reminderEnabledInput').checked,
                                    reminder_hours_before: parseInt(document.getElementById('reminderHoursInput').value, 10) || 24,
                                    waitlist_enabled: document.getElementById('waitlistEnabledInput').checked,
                                    mis_turnos_enabled: document.getElementById('misTurnosEnabledInput').checked,
                                    mis_turnos_cancelar: document.getElementById('misTurnosCancelarInput').checked,
                                    recordatorio_cancelar: document.getElementById('recordatorioCancelarInput').checked,
                                    reprogramar_enabled: document.getElementById('reprogramarEnabledInput').checked,
                                    business_hours: collectBusinessHours()
                                }
                            };
                            fetch('/app/api/bot-config', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify(payload)
                            }).then(function(r) { return r.json(); }).then(function(d) {
                                if (d.success) {
                                    botType = payload.bot_type;
                                    calendarConfig = payload.calendar_config;
                                    status.innerHTML = '${icon('checkCircle', 'w-4 h-4 inline text-green-400')} Tipo de bot guardado';
                                } else {
                                    status.innerHTML = '${icon('xCircle', 'w-4 h-4 inline text-red-400')} ' + (d.error || 'Error al guardar');
                                }
                                setTimeout(function() { status.textContent = ''; }, 3000);
                            }).catch(function() {
                                status.innerHTML = '${icon('xCircle', 'w-4 h-4 inline text-red-400')} Error de conexión';
                                setTimeout(function() { status.textContent = ''; }, 3000);
                            });
                        }

                        function probarDisponibilidad() {
                            const status = document.getElementById('availStatus');
                            if (!status) return;
                            status.textContent = 'Consultando...';
                            fetch('/app/api/bot-config/disponibilidad?botId=' + encodeURIComponent(botId))
                                .then(function(r) { return r.json(); })
                                .then(function(d) {
                                    if (d.error) {
                                        status.innerHTML = '${icon('xCircle', 'w-4 h-4 inline text-red-400')} ' + d.error;
                                    } else if (!d.slots || d.slots.length === 0) {
                                        status.innerHTML = '${icon('faceFrown', 'w-4 h-4 inline text-yellow-400')} Sin horarios disponibles para hoy (' + d.fecha + ')';
                                    } else {
                                        status.innerHTML = '${icon('checkCircle', 'w-4 h-4 inline text-green-400')} ' + d.slots.length + ' horarios disponibles hoy: ' + d.slots.map(function(s) { return s.label; }).join(', ');
                                    }
                                    setTimeout(function() { status.textContent = ''; }, 8000);
                                })
                                .catch(function() {
                                    status.innerHTML = '${icon('xCircle', 'w-4 h-4 inline text-red-400')} Error de conexión';
                                    setTimeout(function() { status.textContent = ''; }, 3000);
                                });
                        }

                        loadBotConfig();
                        // --- Fin Tipo de Bot ---

${helpGuideJS}
                        drawRobot('botLogoDash');

                        function checkBotStatus() {
                            const dot = document.getElementById('statusDot');
                            const label = document.getElementById('statusLabel');
                            const help = document.getElementById('statusHelp');
                            if (!dot || !label) return;
                            fetch('/app/api/bot/status/${botId}')
                                .then(r => r.json())
                                .then(data => {
                                    const labels = {
                                        connected: 'Conectado',
                                        waiting_start: 'Sin iniciar',
                                        starting: 'Iniciando',
                                        connecting: 'Conectando',
                                        qr_ready: 'Esperando QR',
                                        disconnected: 'Desconectado',
                                        logged_out: 'Sesión cerrada',
                                        stopped_inactivity: 'Detenido',
                                        timeout_qr: 'QR expiró',
                                        suspended_subscription: 'Detenido (suscripción)',
                                        error: 'Error'
                                    };
                                    const tips = {
                                        waiting_start: 'El bot está configurado pero aún no se inició. Hacé clic en "Iniciar Bot" para conectarlo a WhatsApp.',
                                        disconnected: 'La conexión con WhatsApp se perdió. Iniciá el bot nuevamente para restablecerla.',
                                        logged_out: 'La sesión de WhatsApp fue cerrada. Escaneá el código QR nuevamente para reconectar.',
                                        stopped_inactivity: 'El bot se detuvo automáticamente por inactividad. Iniciarlo cuando lo necesites.',
                                        timeout_qr: 'El código QR expiró sin ser escaneado. Mostrá uno nuevo y escanealo con tu teléfono.',
                                        suspended_subscription: 'El bot está pausado porque la suscripción está vencida. Regularizá el pago para reactivarlo.',
                                        error: 'Ocurrió un error en la conexión. Intentá iniciar el bot nuevamente.'
                                    };
                                    const cls = data.status === 'connected' ? 'on' :
                                        data.status === 'error' || data.status === 'logged_out' || data.status === 'timeout_qr' ? 'error' : 'off';
                                    dot.className = 'status-dot ' + cls;
                                    label.textContent = labels[data.status] || data.status;
                                    if (help) {
                                        const tip = tips[data.status];
                                        if (tip) {
                                            help.style.display = 'inline-block';
                                            help.querySelector('.status-help-tip').textContent = tip;
                                        } else {
                                            help.style.display = 'none';
                                        }
                                    }
                                    const step4 = document.getElementById('step4Status');
                                    if (step4) {
                                        const sub = data.suscripcion;
                                        if (sub && (sub.estado === 'gracia' || sub.estado === 'suspendida')) {
                                            const fechaSusp = sub.fechaSuspension ? new Date(sub.fechaSuspension).toLocaleDateString('es-AR') : '';
                                            if (sub.estado === 'gracia') {
                                                step4.innerHTML = '<div style="background:#fff7ed;border:1px solid #fdba74;border-radius:8px;padding:12px 16px;color:#9a3412;font-size:0.9rem;">${icon('exclamationTriangle', 'w-4 h-4 inline text-yellow-400')} <strong>Tu suscripción venció.</strong> Podés seguir editando tu menú, pero el bot no puede activarse hasta regularizar el pago. El servicio se suspenderá el <strong>' + fechaSusp + '</strong>.</div>';
                                            } else {
                                                step4.innerHTML = '<div style="background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:12px 16px;color:#991b1b;font-size:0.9rem;">${icon('noSymbol', 'w-4 h-4 inline text-red-400')} <strong>Tu suscripción está suspendida.</strong> Regularizá el pago para volver a usar tu bot.</div>';
                                            }
                                        } else if (data.status === 'connected') {
                                            step4.innerHTML = '<span style="color:#2e7d32; font-weight:700;">${icon('checkCircle', 'w-4 h-4 inline text-green-400')} Tu bot se encuentra activo</span>';
                                        } else {
                                            step4.innerHTML = 'Ahora abre la cuenta de <strong>WhatsApp</strong> en la que va a trabajar tu bot asistente. Hacé clic en los <strong>3 puntitos</strong>, elegí <strong>"Vincular dispositivos"</strong> y escaneá el QR de tu bot ingresando acá: <a href="/app/qr" target="_blank" style="color:#0f6b4f; font-weight:700;">${icon('devicePhoneMobile', 'w-4 h-4 inline')} Link de WhatsApp QR</a> y esperá a que diga <strong>activo</strong>. En ese momento el bot ya estará activo y cualquier cambio que realices en la tabla de edición de tu bot se verá reflejado en el bot online. ¡Muchos éxitos! ${icon('sparkles', 'w-4 h-4 inline text-purple-400')}';
                                        }
                                    }
                                })
                                .catch(function(){ dot.className = 'status-dot off'; label.textContent = 'Sin conexión'; });
                        }
                        checkBotStatus();
                        setInterval(checkBotStatus, 10000);

                        function updateTitleState(type, isData) {
                            const idEl = document.getElementById(type + 'Id');
                            const isRoot = idEl && idEl.value === 'root';
                            if (isRoot) return;
                        }
                        
                        function buildTree(parentId) {
                            const children = menuData.filter(n => n.parentId === parentId);
                            if (children.length === 0) return '';
                            
                            // Ordenar por trigger (numérico si es posible)
                            children.sort((a, b) => {
                                const ta = parseFloat(a.trigger) || 0;
                                const tb = parseFloat(b.trigger) || 0;
                                if (ta !== tb) return ta - tb;
                                return String(a.trigger).localeCompare(String(b.trigger));
                            });

                            let html = '<ul>';
                            children.forEach(child => {
                                html += '<li>';
                                html += '<div><b>' + child.trigger + '. ' + child.title + (child.price ? ' ($' + child.price + ')' : '') + '</b></div>';
                                html += buildTree(child.id);
                                html += '</li>';
                            });
                            html += '</ul>';
                            return html;
                        }

                        function showVisual() {
                            const container = document.getElementById('treeContainer');
                            const hasNodes = menuData.some(n => n.parentId === 'root');
                            if (!hasNodes) {
                                container.innerHTML = '<p style="color:#888; font-size:14px; text-align:center; padding:20px;">La estructura del bot aparecerá aquí debajo. Comienza a editarlo primero.</p>';
                            } else {
                                container.innerHTML = buildTree('root');
                            }
                            document.getElementById('visualModal').style.display = "block";
                        }

                        // --- Mis Pagos ---
                        function fmtMoney(n) {
                            return new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS' }).format(Number(n) || 0);
                        }
                        function fmtFechaPago(iso) {
                            if (!iso) return '-';
                            const d = new Date(iso);
                            if (isNaN(d.getTime())) return '-';
                            return d.toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric' });
                        }
                        function fmtPeriodo(f) {
                            if (!f) return '-';
                            const s = String(f);
                            return s.length === 8 ? s.slice(0, 4) + '/' + s.slice(4, 6) + '/' + s.slice(6, 8) : s;
                        }

                        function showMisPagos() {
                            const modal = document.getElementById('pagosModal');
                            const info = document.getElementById('pagosSuscripcionInfo');
                            const tbody = document.getElementById('pagosTableBody');
                            modal.style.display = "block";
                            info.innerHTML = '<p style="color:#888;">Consultando tus pagos...</p>';
                            tbody.innerHTML = '<tr><td colspan="5" style="padding:20px; text-align:center; color:#888;">Cargando...</td></tr>';

                            fetch('/app/api/mis-pagos')
                                .then(function(r) { if (!r.ok) throw new Error('Error de autenticación'); return r.json(); })
                                .then(function(data) {
                                    const facturas = data.facturas || [];
                                    if (facturas.length === 0) {
                                        info.innerHTML = '<p style="color:#777; font-size:14px; background:#f8f9fa; padding:12px 16px; border-radius:8px;">Aún no hay pagos registrados para tu suscripción. Cuando realices tu primer pago, aparecerá acá.</p>';
                                    } else {
                                        info.innerHTML = '<p style="color:#555; font-size:14px; background:#f0fdf4; padding:12px 16px; border-radius:8px;">Se encontraron <strong>' + facturas.length + '</strong> pago(s) acreditado(s) en tu suscripción.</p>';
                                    }

                                    tbody.innerHTML = facturas.map(function(f) {
                                        const tipo = f.tipo === 'INICIAL' ? 'Suscripción inicial' : 'Renovación';
                                        const factura = (f.ptoVta ? f.ptoVta + '-' : '') + (f.cbteNro || '');
                                        return '<tr>' +
                                            '<td style="padding:8px 10px; border-bottom:1px solid #eee;">' + fmtFechaPago(f.createdAt) + '</td>' +
                                            '<td style="padding:8px 10px; border-bottom:1px solid #eee;">' + tipo + '</td>' +
                                            '<td style="padding:8px 10px; border-bottom:1px solid #eee;">' + fmtPeriodo(f.periodoDesde) + ' ' + icon('arrowRight', 'w-4 h-4 inline') + ' ' + fmtPeriodo(f.periodoHasta) + '</td>' +
                                            '<td style="padding:8px 10px; border-bottom:1px solid #eee; text-align:right; font-weight:600;">' + fmtMoney(f.monto) + '</td>' +
                                            '<td style="padding:8px 10px; border-bottom:1px solid #eee;">' + (factura || '—') + '</td>' +
                                            '</tr>';
                                    }).join('');
                                })
                                .catch(function(err) {
                                    console.error('Error cargando mis pagos:', err);
                                    info.innerHTML = '<p style="color:#b91c1c; font-size:14px;">No se pudieron cargar tus pagos. Intentalo nuevamente.</p>';
                                    tbody.innerHTML = '<tr><td colspan="5" style="padding:20px; text-align:center; color:#888;">Sin datos</td></tr>';
                                });
                        }

                        // --- Wizard State ---
                        let wizardState = {
                            parentId: 'root',
                            parentTitle: 'Raíz',
                            items: [],
                            currentItemIdx: 0,
                            step: 0, // 0=titulo, 1=precio, 2=cantidad, 3=another, 4=catName, 5=irAPagar, 6=pedirArchivo, 7=respuestaFAQ
                            prefix: 'menu',
                            nextTrigger: 1,
                            categoryName: '',
                            addPagar: false,
                            addArchivo: false,
                            isTurno: false,
                            isFaq: false
                        };

                        // Genera un node_id único para el prefijo dado, evitando colisiones
                        // con nodos ya existentes o con otros creados en la misma corrida.
                        function siguienteNodeId(prefix, usados) {
                            const base = prefix + '_opcion';
                            const re = new RegExp('^' + base + '([0-9]+)$');
                            let max = 0;
                            (menuData || []).forEach(function (n) {
                                if (!n || !n.id) return;
                                const m = String(n.id).match(re);
                                if (m) max = Math.max(max, parseInt(m[1], 10));
                            });
                            (usados || []).forEach(function (id) {
                                const m = String(id).match(re);
                                if (m) max = Math.max(max, parseInt(m[1], 10));
                            });
                            return base + (max + 1);
                        }

                        // Próximo disparador numérico libre entre los hijos directos del padre.
                        function siguienteTrigger(parentId) {
                            let max = 0;
                            (menuData || []).forEach(function (n) {
                                if (!n || n.parentId !== parentId) return;
                                const t = parseInt(n.trigger, 10);
                                if (!isNaN(t) && t > max) max = t;
                            });
                            return max + 1;
                        }

                        function openAddModal(idx) {
                            imgSubidasSesion = [];
                            const parent = menuData[idx] || { title: 'Raíz', id: 'root' };
                            const parentId = parent.id || 'root';
                            currentParent = parent;

                            // Setup full form
                            document.getElementById('addParentId').value = parentId;
                            const nextNumber = siguienteTrigger(parentId);
                            const prefix = parentId === 'root' ? 'menu' : parentId;
                            const newId = siguienteNodeId(prefix);
                            document.getElementById('addId').value = newId;
                            document.getElementById('addTrigger').value = nextNumber;
                            document.getElementById('addPrice').value = '';
                            document.getElementById('addRedirigirA').value = '';
                            document.getElementById('addNoDisponible').checked = false;
                            document.getElementById('addIsData').checked = false;
                            document.getElementById('addIsArchivo').checked = false;
                            document.getElementById('addIsPagar').checked = false;
                            setNodoImagenes('add', []);
                            updatePreview('add');

                            // Reset wizard state
                            wizardState = {
                                parentId: parentId,
                                parentTitle: parent.title || 'Raíz',
                                items: [],
                                currentItemIdx: 0,
                                step: 0,
                                prefix: prefix,
                                nextTrigger: nextNumber,
                                categoryName: '',
                                addPagar: false,
                                addArchivo: false,
                                isTurno: false,
                                isFaq: false
                            };

                            // Show initial question
                            document.getElementById('addModalTitle').textContent = 'Agregar Nuevo Hijo';
                            document.getElementById('wizardAsk').style.display = 'block';
                            document.getElementById('addFullForm').style.display = 'none';
                            document.getElementById('wizardContainer').style.display = 'none';
                            document.getElementById('addModal').style.display = "block";
                        }

                        function showFullForm() {
                            document.getElementById('addModalTitle').textContent = 'Agregar Nuevo Hijo (Formulario Completo)';
                            document.getElementById('wizardAsk').style.display = 'none';
                            document.getElementById('addFullForm').style.display = 'block';
                            document.getElementById('wizardContainer').style.display = 'none';
                            updatePreview('add');
                        }

                        function startItemWizard() {
                            const botTypeEl = document.getElementById('botTypeInput');
                            const typeVal = botTypeEl ? botTypeEl.value : 'CARRITO';
                            wizardState.isTurno = typeVal === 'TURNOS';
                            wizardState.isFaq = typeVal === 'FAQ';
                            if (wizardState.isTurno) {
                                document.getElementById('addModalTitle').textContent = 'Crear Servicios / Turnos';
                            } else if (wizardState.isFaq) {
                                document.getElementById('addModalTitle').textContent = 'Crear Preguntas / Respuestas (FAQ)';
                            } else {
                                document.getElementById('addModalTitle').textContent = 'Crear Items de Compra';
                            }
                            document.getElementById('wizardAsk').style.display = 'none';
                            document.getElementById('addFullForm').style.display = 'none';
                            document.getElementById('wizardContainer').style.display = 'block';

                            wizardState.items = [];
                            wizardState.currentItemIdx = 0;
                            wizardState.step = 0;
                            showWizardQuestion();
                        }

                        function showWizardQuestion() {
                            const container = document.getElementById('wizQuestionContent');
                            const stepIndicator = document.getElementById('wizStepIndicator');
                            const itemsCount = document.getElementById('wizItemsCount');
                            
                            if (wizardState.step >= 4) {
                                stepIndicator.textContent = 'Finalizar configuraci\u00f3n';
                            } else {
                                stepIndicator.textContent = (wizardState.isFaq ? 'Pregunta #' : (wizardState.isTurno ? 'Turno/Servicio #' : 'Item #')) + (wizardState.currentItemIdx + 1);
                            }
                            itemsCount.textContent = wizardState.items.length + (wizardState.isFaq ? ' preguntas agregadas' : (wizardState.isTurno ? ' turnos/servicios agregados' : ' items agregados'));

                            const qIdx = wizardState.currentItemIdx;

                            if (wizardState.step === 0) {
                                // Ask for title
                                const titleLabel = wizardState.isFaq ? '\u00bfPregunta?' : (wizardState.isTurno ? '\u00bfNombre del turno/servicio?' : '\u00bfT\u00edtulo del item?');
                                const titleHint = wizardState.isFaq
                                    ? 'ej: \u00bfHacen env\u00edos?, \u00bfCu\u00e1les son los horarios?, etc.'
                                    : (wizardState.isTurno
                                        ? 'ej: Pediatria, Cardiologia, Consulta general, etc.'
                                        : 'ej: Pizza Pepperoni, Coca Cola, etc.');
                                const titlePlaceholder = wizardState.isFaq ? 'ej: \u00bfHacen env\u00edos?' : (wizardState.isTurno ? 'ej: Pediatria' : 'ej: Pepperoni');
                                container.innerHTML = \`
                                    <p style="font-size: 16px; font-weight: 600; margin-bottom: 15px; color: var(--text-main);">\${titleLabel}</p>
                                    <p style="font-size: 13px; color: var(--text-muted); margin-bottom: 15px;">\${titleHint}</p>
                                    <input type="text" id="wizTitleInput" placeholder="\${titlePlaceholder}" style="width: 100%; padding: 12px; border: 2px solid var(--border-color); border-radius: 8px; font-size: 15px; box-sizing: border-box;" onkeydown="if(event.key==='Enter') wizNextTitle()" autofocus>
                                    <div style="margin-top: 15px; display: flex; gap: 10px;">
                                        <button type="button" onclick="wizNextTitle()" style="flex: 1; padding: 12px; background: var(--primary-color); color: white; border: none; border-radius: 8px; font-size: 15px; font-weight: 600; cursor: pointer;">Siguiente \u2192</button>
                                    </div>
                                \`;
                                setTimeout(() => document.getElementById('wizTitleInput').focus(), 100);
                            } else if (wizardState.step === 1) {
                                // Ask for price
                                container.innerHTML = \`
                                    <p style="font-size: 16px; font-weight: 600; margin-bottom: 15px; color: var(--text-main);">\u00bfPrecio? (opcional)</p>
                                    <p style="font-size: 13px; color: var(--text-muted); margin-bottom: 15px;">Si tiene precio, escribilo. Si no, dejalo vac\u00edo.</p>
                                    <input type="text" id="wizPriceInput" placeholder="ej: 8000 (o vac\u00edo)" style="width: 100%; padding: 12px; border: 2px solid var(--border-color); border-radius: 8px; font-size: 15px; box-sizing: border-box;" onkeydown="if(event.key==='Enter') wizNextPrice()" autofocus>
                                    <div style="margin-top: 15px; display: flex; gap: 10px;">
                                        <button type="button" onclick="wizBack()" style="flex: 1; padding: 12px; background: var(--bg-box); color: var(--text-muted); border: 2px solid var(--border-color); border-radius: 8px; font-size: 15px; font-weight: 600; cursor: pointer;">\u2190 Atr\u00e1s</button>
                                        <button type="button" onclick="wizNextPrice()" style="flex: 1; padding: 12px; background: var(--primary-color); color: white; border: none; border-radius: 8px; font-size: 15px; font-weight: 600; cursor: pointer;">Siguiente \u2192</button>
                                    </div>
                                \`;
                                setTimeout(() => document.getElementById('wizPriceInput').focus(), 100);
                            } else if (wizardState.step === 2) {
                                // Ask if quantity
                                container.innerHTML = \`
                                    <p style="font-size: 16px; font-weight: 600; margin-bottom: 15px; color: var(--text-main);">\u00bfPedir cantidad al usuario? (Si es un pedido)</p>
                                    <p style="font-size: 13px; color: var(--text-muted); margin-bottom: 15px;">Si marc\u00e1s "S\u00ed", el bot preguntar\u00e1 "\u00bfCu\u00e1ntas unidades?"</p>
                                    <div style="display: flex; gap: 15px;">
                                        <button type="button" onclick="wizSetQty(true)" style="flex: 1; padding: 15px; background: var(--primary-color); color: white; border: none; border-radius: 8px; font-size: 15px; font-weight: 600; cursor: pointer;">S\u00ed, pedir cantidad</button>
                                        <button type="button" onclick="wizSetQty(false)" style="flex: 1; padding: 15px; background: var(--bg-box); color: var(--text-muted); border: 2px solid var(--border-color); border-radius: 8px; font-size: 15px; font-weight: 600; cursor: pointer;">No</button>
                                    </div>
                                \`;
                            } else if (wizardState.step === 3) {
                                // Ask to add another
                                const currentItem = wizardState.items[wizardState.items.length - 1];
                                const itemSummary = currentItem ? 
                                    '<span style="color: var(--primary-color); font-weight: 600;">\u2713 ' + currentItem.title + '</span>' : '';
                                const addedLabel = wizardState.isFaq ? '\u00a1Respuesta guardada!' : (wizardState.isTurno ? '\u00a1Turno/Servicio agregado!' : '\u00a1Item agregado!');
                                const anotherLabel = wizardState.isFaq ? '\u00bfAgregar otra pregunta?' : (wizardState.isTurno ? '\u00bfAgregar otro turno/servicio?' : '\u00bfAgregar otro item?');
                                const anotherYes = wizardState.isFaq ? 'S\u00ed, agregar otra' : (wizardState.isTurno ? 'S\u00ed, agregar otro' : 'S\u00ed, agregar otro');
                                container.innerHTML = \`
                                    <p style="font-size: 16px; font-weight: 600; margin-bottom: 5px; color: var(--text-main);">\${addedLabel}</p>
                                    <p style="font-size: 15px; margin-bottom: 15px;">\${itemSummary}</p>
                                    <p style="font-size: 16px; font-weight: 600; margin-bottom: 15px; color: var(--text-main);">\${anotherLabel}</p>
                                    <div style="display: flex; gap: 15px;">
                                        <button type="button" onclick="wizAddAnother()" style="flex: 1; padding: 15px; background: var(--primary-color); color: white; border: none; border-radius: 8px; font-size: 15px; font-weight: 600; cursor: pointer;">\${anotherYes}</button>
                                        <button type="button" onclick="wizGoFinalSteps()" style="flex: 1; padding: 15px; background: #6f42c1; color: white; border: none; border-radius: 8px; font-size: 15px; font-weight: 600; cursor: pointer;">No, finalizar</button>
                                    </div>
                                \`;
                            } else if (wizardState.step === 4) {
                                // Ask category name (only if parent is root)
                                if (wizardState.parentId === 'root') {
                                    const catHint = wizardState.isFaq
                                        ? 'Ej: Preguntas frecuentes, Consultas, etc.'
                                        : (wizardState.isTurno
                                            ? 'Ej: Reservar turno, Pediatria, Cardiologia, etc.'
                                            : 'Ej: Realizar un pedido, Hacer pedido, Comprar, etc.');
                                    const catPlaceholder = wizardState.isFaq ? 'ej: Preguntas frecuentes' : (wizardState.isTurno ? 'ej: Reservar turno' : 'ej: Realizar un pedido');
                                    container.innerHTML = \`
                                        <p style="font-size: 16px; font-weight: 600; margin-bottom: 15px; color: var(--text-main);">\u00bfNombre de la categor\u00eda?</p>
                                        <p style="font-size: 13px; color: var(--text-muted); margin-bottom: 15px;">\${catHint}</p>
                                        <input type="text" id="wizCategoryInput" placeholder="\${catPlaceholder}" style="width: 100%; padding: 12px; border: 2px solid var(--border-color); border-radius: 8px; font-size: 15px; box-sizing: border-box;" onkeydown="if(event.key==='Enter') wizNextCatName()" autofocus>
                                        <div style="margin-top: 15px; display: flex; gap: 10px;">
                                            <button type="button" onclick="wizBack()" style="flex: 1; padding: 12px; background: var(--bg-box); color: var(--text-muted); border: 2px solid var(--border-color); border-radius: 8px; font-size: 15px; font-weight: 600; cursor: pointer;">\u2190 Atr\u00e1s</button>
                                            <button type="button" onclick="wizNextCatName()" style="flex: 1; padding: 12px; background: var(--primary-color); color: white; border: none; border-radius: 8px; font-size: 15px; font-weight: 600; cursor: pointer;">Siguiente \u2192</button>
                                        </div>
                                    \`;
                                    setTimeout(() => document.getElementById('wizCategoryInput').focus(), 100);
                                } else {
                                    // Not root: skip category question, go straight to pedir archivo
                                    wizardState.step = 6;
                                    showWizardQuestion();
                                }
                            } else if (wizardState.step === 5) {
                                // Ask "Ir a pagar"
                                container.innerHTML = \`
                                    <p style="font-size: 16px; font-weight: 600; margin-bottom: 15px; color: var(--text-main);">\u00bfAgregar bot\u00f3n "Ir a pagar"?</p>
                                    <p style="font-size: 13px; color: var(--text-muted); margin-bottom: 15px;">Agrega un acceso directo a pagar desde el men\u00fa de la categor\u00eda.</p>
                                    <div style="display: flex; gap: 15px;">
                                        <button type="button" onclick="wizSetPagar(true)" style="flex: 1; padding: 15px; background: var(--primary-color); color: white; border: none; border-radius: 8px; font-size: 15px; font-weight: 600; cursor: pointer;">S\u00ed, agregar</button>
                                        <button type="button" onclick="wizSetPagar(false)" style="flex: 1; padding: 15px; background: var(--bg-box); color: var(--text-muted); border: 2px solid var(--border-color); border-radius: 8px; font-size: 15px; font-weight: 600; cursor: pointer;">No</button>
                                    </div>
                                \`;
                            } else if (wizardState.step === 6) {
                                // Ask "Pedir archivo"
                                if (wizardState.isTurno || wizardState.isFaq) {
                                    wizFinish();
                                    return;
                                }
                                container.innerHTML = \`
                                    <p style="font-size: 16px; font-weight: 600; margin-bottom: 15px; color: var(--text-main);">\u00bfPedir comprobante/archivo al finalizar?</p>
                                    <p style="font-size: 13px; color: var(--text-muted); margin-bottom: 15px;">El bot\u00f3n "Finalizar" solicitar\u00e1 un archivo (ej: comprobante de pago).</p>
                                    <div style="display: flex; gap: 15px;">
                                        <button type="button" onclick="wizSetArchivo(true)" style="flex: 1; padding: 15px; background: var(--primary-color); color: white; border: none; border-radius: 8px; font-size: 15px; font-weight: 600; cursor: pointer;">S\u00ed, pedir archivo</button>
                                        <button type="button" onclick="wizSetArchivo(false)" style="flex: 1; padding: 15px; background: var(--bg-box); color: var(--text-muted); border: 2px solid var(--border-color); border-radius: 8px; font-size: 15px; font-weight: 600; cursor: pointer;">No</button>
                                    </div>
                                \`;
                            } else if (wizardState.step === 7) {
                                // FAQ: ask for the answer
                                container.innerHTML = \`
                                    <p style="font-size: 16px; font-weight: 600; margin-bottom: 15px; color: var(--text-main);">\u00bfCu\u00e1l es la respuesta?</p>
                                    <p style="font-size: 13px; color: var(--text-muted); margin-bottom: 15px;">Texto que el bot enviar\u00e1 cuando el usuario elija esta pregunta.</p>
                                    <textarea id="wizAnswerInput" rows="4" placeholder="ej: S\u00ed, hacemos env\u00edos a todo el pa\u00eds..." style="width: 100%; padding: 12px; border: 2px solid var(--border-color); border-radius: 8px; font-size: 15px; box-sizing: border-box; resize: vertical;"></textarea>
                                    <div style="margin-top: 15px; display: flex; gap: 10px;">
                                        <button type="button" onclick="wizBack()" style="flex: 1; padding: 12px; background: var(--bg-box); color: var(--text-muted); border: 2px solid var(--border-color); border-radius: 8px; font-size: 15px; font-weight: 600; cursor: pointer;">\u2190 Atr\u00e1s</button>
                                        <button type="button" onclick="wizNextAnswer()" style="flex: 1; padding: 12px; background: var(--primary-color); color: white; border: none; border-radius: 8px; font-size: 15px; font-weight: 600; cursor: pointer;">Siguiente \u2192</button>
                                    </div>
                                \`;
                                setTimeout(() => document.getElementById('wizAnswerInput').focus(), 100);
                            }

                            updateWizardPreview();
                        }

                        function wizNextTitle() {
                            const title = document.getElementById('wizTitleInput').value.trim();
                            if (!title) { alert('Por favor ingresá un título.'); return; }
                            wizardState.items[wizardState.currentItemIdx] = { title: title, price: '', askQty: false };
                            wizardState.step = wizardState.isTurno ? 3 : (wizardState.isFaq ? 7 : 1);
                            showWizardQuestion();
                        }

                        function wizNextAnswer() {
                            const answer = document.getElementById('wizAnswerInput').value.trim();
                            if (!answer) { alert('Por favor ingres\u00e1 la respuesta.'); return; }
                            if (wizardState.items[wizardState.currentItemIdx]) {
                                wizardState.items[wizardState.currentItemIdx].answer = answer;
                            }
                            wizardState.step = 3;
                            showWizardQuestion();
                        }

                        function wizNextPrice() {
                            const price = document.getElementById('wizPriceInput').value.trim();
                            if (wizardState.items[wizardState.currentItemIdx]) {
                                wizardState.items[wizardState.currentItemIdx].price = price;
                            }
                            wizardState.step = wizardState.isTurno ? 3 : 2;
                            showWizardQuestion();
                        }

                        function wizBack() {
                            if (wizardState.step === 6 && wizardState.parentId !== 'root') {
                                wizardState.step = 3;
                            } else if (wizardState.step === 7) {
                                wizardState.step = 0;
                            } else if (wizardState.step === 3 && wizardState.isFaq) {
                                wizardState.step = 7;
                            } else {
                                wizardState.step--;
                            }
                            showWizardQuestion();
                        }

                        function wizSetQty(askQty) {
                            if (wizardState.items[wizardState.currentItemIdx]) {
                                wizardState.items[wizardState.currentItemIdx].askQty = askQty;
                            }
                            wizardState.step = 3;
                            showWizardQuestion();
                        }

                        function wizAddAnother() {
                            wizardState.currentItemIdx++;
                            wizardState.step = 0;
                            showWizardQuestion();
                        }

                        function wizGoFinalSteps() {
                            wizardState.step = 4;
                            showWizardQuestion();
                        }

                        function wizNextCatName() {
                            const name = document.getElementById('wizCategoryInput').value.trim();
                            if (!name) { alert('Por favor ingres\u00e1 un nombre para la categor\u00eda.'); return; }
                            wizardState.categoryName = name;
                            wizardState.step = (wizardState.isTurno || wizardState.isFaq) ? 6 : 5;
                            showWizardQuestion();
                        }

                        function wizSetPagar(addPagar) {
                            wizardState.addPagar = addPagar;
                            wizardState.step = 6;
                            showWizardQuestion();
                        }

                        function wizSetArchivo(addArchivo) {
                            wizardState.addArchivo = addArchivo;
                            wizFinish();
                        }

                        async function wizFinish() {
                            const btnContainer = document.getElementById('wizQuestionContent');
                            btnContainer.innerHTML = '<p style="text-align: center; font-size: 16px; color: var(--text-muted);">Creando items... <span id="wizProgress"></span></p>';

                            const items = wizardState.items;
                            let parentId = wizardState.parentId;
                            const prefix = wizardState.prefix;
                            let trigger = wizardState.nextTrigger;
                            const usados = [];

                            // If parent is root, create category node first
                            if (wizardState.parentId === 'root') {
                                const catId = siguienteNodeId(prefix, usados);
                                usados.push(catId);
                                document.getElementById('wizProgress').textContent = 'Creando categor\u00eda...';
                                let catMessage = '';
                                if (wizardState.addPagar) {
                                    catMessage = '##PAGAR##';
                                }
                                try {
                                    await fetch('/app/api/add-node', {
                                        method: 'POST',
                                        headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify({
                                            botId: botId,
                                            id: catId,
                                            parentId: 'root',
                                            trigger: String(trigger),
                                            title: wizardState.categoryName,
                                            message: catMessage,
                                            price: '',
                                            redirigirA: '',
                                            disponible: 'true'
                                        })
                                    });
                                } catch (e) {
                                    console.error('Error creating category:', e);
                                }
                                parentId = catId;
                                trigger++;
                            }

                            for (let i = 0; i < items.length; i++) {
                                const item = items[i];
                                const nodeId = siguienteNodeId(prefix, usados);
                                usados.push(nodeId);
                                document.getElementById('wizProgress').textContent = '(' + (i+1) + '/' + (items.length) + ')';

                                let message;
                                if (wizardState.isTurno) message = '##TURNO##';
                                else if (wizardState.isFaq) message = item.answer || '';
                                else message = item.askQty ? '##CANTIDAD##' : '##PEDIDO##';

                                try {
                                    await fetch('/app/api/add-node', {
                                        method: 'POST',
                                        headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify({
                                            botId: botId,
                                            id: nodeId,
                                            parentId: parentId,
                                            trigger: String(trigger),
                                            title: item.title,
                                            message: message,
                                            price: item.price,
                                            redirigirA: '',
                                            disponible: 'true'
                                        })
                                    });
                                } catch (e) {
                                    console.error('Error creating item:', e);
                                }
                                trigger++;
                            }

                            // Check if parent already has a FINALIZAR node (avoid duplicates)
                            // Solo aplica al flujo de carrito: TURNOS y FAQ no crean nodo Finalizar
                            const isCartFlow = !wizardState.isTurno && !wizardState.isFaq;
                            const existingFinal = isCartFlow ? menuData.find(function(n) {
                                return n.parentId === parentId && n.message && n.message.indexOf('##FINALIZAR##') !== -1;
                            }) : null;
                            if (isCartFlow && !existingFinal) {
                                document.getElementById('wizProgress').textContent = '(' + (items.length + 1) + '/' + (items.length + 1) + ') - Creando Finalizar...';
                                const finalId = siguienteNodeId(prefix, usados);
                                usados.push(finalId);
                                let finalMessage = '##FINALIZAR##';
                                if (wizardState.addArchivo) {
                                    finalMessage = 'Enviame captura de comprobante de pago por favor.\\n\\n##FINALIZAR##\\n\\n##ARCHIVO##';
                                }
                                try {
                                    await fetch('/app/api/add-node', {
                                        method: 'POST',
                                        headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify({
                                            botId: botId,
                                            id: finalId,
                                            parentId: parentId,
                                            trigger: String(trigger),
                                            title: '\u2705 Finalizar',
                                            message: finalMessage,
                                            price: '',
                                            redirigirA: '',
                                            disponible: 'true'
                                        })
                                    });
                                } catch (e) {
                                    console.error('Error creating finalizar node:', e);
                                }
                            }

                            // Redirect to refresh
                            window.location.href = '/app/?botId=' + encodeURIComponent(botId);
                        }

                        function updateWizardPreview() {
                            const chatBody = document.getElementById('wizChatBody');
                            let content = '';
                            
                            const parentTitle = wizardState.parentTitle || 'Menú';
                            content += '<div class="wa-bubble" style="font-weight: 600;">' + parentTitle + '</div>\\n';

                            const items = wizardState.items;
                            for (let i = 0; i < items.length; i++) {
                                const item = items[i];
                                const num = wizardState.nextTrigger + i;
                                let line = '*' + num + '*. ' + item.title;
                                if (item.price) line += ' ($' + item.price + ')';
                                content += '<div class="wa-bubble">' + line + '</div>\\n';
                                if (wizardState.isFaq && item.answer) {
                                    content += '<div class="wa-bubble" style="background: #f8f9fa;">' + item.answer + '</div>\\n';
                                }
                            }

                            // Show preview if there are items
                            if (items.length > 0) {
                                const nextNum = wizardState.nextTrigger + items.length;
                                if (wizardState.isTurno) {
                                    content += '<div class="wa-bubble" style="background: #f0fdf4; border: 1px dashed #86efac;">' + icon('calendar', 'w-4 h-4 inline') + ' Reservar turno (' + nextNum + ')</div>\\n';
                                } else if (!wizardState.isFaq) {
                                    content += '<div class="wa-bubble" style="background: #f3f0ff; border: 1px dashed #d1d1ff;">' + icon('checkCircle', 'w-4 h-4 inline text-green-400') + ' Finalizar (' + nextNum + ')</div>\\n';
                                }
                            }

                            chatBody.innerHTML = content;
                            chatBody.scrollTop = chatBody.scrollHeight;

                            // Update item list
                            const listContainer = document.getElementById('wizItemsList');
                            if (items.length === 0) {
                                listContainer.innerHTML = '<p style="color: var(--text-muted); font-size: 13px; text-align: center; padding: 20px;">No hay items todavía</p>';
                            } else {
                                let listHtml = '<div style="background: var(--bg-box); border: 1px solid var(--border-color); border-radius: 8px; padding: 10px;">';
                                listHtml += '<div style="font-size: 12px; font-weight: 600; color: var(--text-muted); margin-bottom: 8px;">' + (wizardState.isFaq ? 'Preguntas agregadas:' : 'Items agregados:') + '</div>';
                                items.forEach((item, i) => {
                                    const num = wizardState.nextTrigger + i;
                                    const isCurrent = i === wizardState.currentItemIdx;
                                    const qtyBadge = item.askQty ? ' <span style="background: #eefbff; padding: 1px 6px; border-radius: 4px; font-size: 10px;">' + icon('hashtag', 'w-4 h-4 inline') + ' cant.</span>' : '';
                                    listHtml += '<div style="display: flex; align-items: center; gap: 8px; padding: 6px 0; ' + (isCurrent ? 'background: #f0fdf4; margin: 0 -8px; padding: 6px 8px; border-radius: 6px;' : '') + '">' +
                                        '<span style="background: ' + (isCurrent ? 'var(--primary-color)' : '#e9ecef') + '; color: ' + (isCurrent ? 'white' : '#666') + '; padding: 2px 8px; border-radius: 4px; font-size: 11px; font-weight: 600;">' + num + '</span>' +
                                        '<span style="flex: 1; font-size: 13px;">' + item.title + '</span>' +
                                        (item.price ? '<span style="font-size: 12px; color: var(--text-muted);">$' + item.price + '</span>' : '') +
                                        qtyBadge +
                                        '</div>';
                                });
                                if (!wizardState.isFaq) {
                                    listHtml += '<div style="border-top: 1px dashed var(--border-color); margin-top: 6px; padding-top: 6px; display: flex; align-items: center; gap: 8px;">' +
                                        '<span style="background: #e9ecef; padding: 2px 8px; border-radius: 4px; font-size: 11px; font-weight: 600; color: #666;">' + (wizardState.nextTrigger + items.length) + '</span>' +
                                        '<span style="flex: 1; font-size: 13px; color: ' + (wizardState.isTurno ? '#166534' : '#6f42c1') + ';">' + (wizardState.isTurno ? icon('calendar', 'w-4 h-4 inline') + ' Reservar turno (auto)' : icon('checkCircle', 'w-4 h-4 inline text-green-400') + ' Finalizar (auto)') + '</span>' +
                                        '</div>';
                                }
                                listHtml += '</div>';
                                listContainer.innerHTML = listHtml;
                            }
                        }

                        async function sugerirFuncion(type) {
                            const msgEl = document.getElementById(type + 'FuncionMsg');
                            const ta = document.getElementById(type + 'Funcion');
                            const btn = event && event.currentTarget;
                            if (btn) btn.disabled = true;
                            if (msgEl) msgEl.textContent = 'Generando sugerencia con IA...';

                            const parentId = (document.getElementById(type + 'ParentId') || {}).value || '';
                            const parentNode = menuData.find(function(n) { return n.id === parentId; }) || null;
                            const siblings = menuData
                                .filter(function(n) { return n.parentId === parentId && n.id !== 'root'; })
                                .map(function(n) { return (n.title || n.trigger || '') + (n.funcion ? ' (' + n.funcion + ')' : ''); })
                                .filter(Boolean);

                            const payload = {
                                type: type,
                                botId: botId,
                                id: (document.getElementById(type + 'Id') || {}).value || '',
                                parentId: parentId,
                                trigger: (document.getElementById(type + 'Trigger') || {}).value || '',
                                title: (document.getElementById(type + 'Title') || {}).value || '',
                                price: (document.getElementById(type + 'Price') || {}).value || '',
                                message: stripTagsFromMessage((document.getElementById(type + 'Message') || {}).value || ''),
                                rawMessage: (document.getElementById(type + 'Message') || {}).value || '',
                                categoria: parentNode ? parentNode.title : '',
                                catFuncion: parentNode ? (parentNode.funcion || '') : '',
                                hermanos: siblings
                            };

                            try {
                                const res = await fetch('/app/api/suggest-funcion', {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify(payload)
                                });
                                const data = await res.json();
                                if (!res.ok || !data.suggestion) {
                                    throw new Error(data.error || 'Sin sugerencia');
                                }
                                ta.value = data.suggestion;
                                if (msgEl) msgEl.textContent = 'Sugerencia generada. Podés editarla o guardarla.';
                            } catch (err) {
                                console.error('Error al sugerir función:', err);
                                if (msgEl) msgEl.textContent = 'No se pudo generar la sugerencia. ' + (err.message || '');
                            } finally {
                                if (btn) btn.disabled = false;
                            }
                            updatePreview(type);
                        }

                        function hideNodeMetaTooltip() {
                            const tip = document.getElementById('nodeMetaTooltip');
                            if (tip) tip.style.display = 'none';
                        }

                        function positionNodeMetaTooltip(e, tip) {
                            const pad = 14;
                            tip.style.left = Math.min(e.clientX + pad, window.innerWidth - tip.offsetWidth - pad) + 'px';
                            tip.style.top = Math.min(e.clientY + pad, window.innerHeight - tip.offsetHeight - pad) + 'px';
                        }

                        document.addEventListener('mouseover', function(e) {
                            const tr = e.target && e.target.closest && e.target.closest('tr[data-meta]');
                            if (!tr) { hideNodeMetaTooltip(); return; }
                            let meta = null;
                            try { meta = JSON.parse(tr.getAttribute('data-meta') || 'null'); } catch (err) { meta = null; }
                            if (!meta) { hideNodeMetaTooltip(); return; }
                            let tip = document.getElementById('nodeMetaTooltip');
                            if (!tip) {
                                tip = document.createElement('div');
                                tip.id = 'nodeMetaTooltip';
                                tip.style.cssText = 'position:fixed; z-index:99999; background:#1f2937; color:#f9fafb; padding:10px 12px; border-radius:8px; font-size:12px; line-height:1.5; max-width:340px; box-shadow:0 8px 24px rgba(0,0,0,0.25); pointer-events:none; display:none; white-space:pre-wrap;';
                                document.body.appendChild(tip);
                            }
                            tip.style.border = meta.sinFuncion ? '2px solid #a78bfa' : 'none';
                            tip.textContent = meta.sinFuncion
                                ? '⚠️ Falta indicar el motivo de este mensaje, hacé clic en Editar.'
                                : (meta.funcion || '—');
                            tip.style.display = 'block';
                            positionNodeMetaTooltip(e, tip);
                        });

                        document.addEventListener('mousemove', function(e) {
                            const tip = document.getElementById('nodeMetaTooltip');
                            if (tip && tip.style.display === 'block' && e.target && e.target.closest && e.target.closest('tr[data-meta]')) {
                                positionNodeMetaTooltip(e, tip);
                            }
                        });

                        document.addEventListener('mouseout', function(e) {
                            const tr = e.target && e.target.closest && e.target.closest('tr[data-meta]');
                            if (!tr) hideNodeMetaTooltip();
                        });

                        function openEditModal(idx) {
                            imgSubidasSesion = [];
                            const node = menuData[idx];
                            if (!node) return;

                            const isOrder = node.message && node.message.includes('##PEDIDO##');
                            const isQty = node.message && node.message.includes('##CANTIDAD##');
                            const isFinal = node.message && node.message.includes('##FINALIZAR##');
                            const isData = node.message && node.message.includes('##DATOS##');
                            const isArchivo = node.message && node.message.includes('##ARCHIVO##');
                            const isPagar = node.message && node.message.includes('##PAGAR##');

                            document.getElementById('editIndex').value = node.rowIndex;
                            document.getElementById('editId').value = node.id;
                            document.getElementById('editParentId').value = node.parentId;
                            document.getElementById('editTrigger').value = (node.id === 'root' && (node.trigger === '' || node.trigger === '0' || !node.trigger)) ? 'Hola' : node.trigger;
                            document.getElementById('editTitle').value = node.title;
                            document.getElementById('editMessage').value = stripTagsFromMessage(node.message || '');
                            document.getElementById('editPrice').value = node.price || '';
                            const editFuncionEl = document.getElementById('editFuncion');
                            if (editFuncionEl) editFuncionEl.value = node.funcion || '';
                            const editFuncionMsgEl = document.getElementById('editFuncionMsg');
                            if (editFuncionMsgEl) editFuncionMsgEl.textContent = '';
                            document.getElementById('editIsOrder').checked = isOrder;
                            document.getElementById('editIsQty').checked = isQty;
                            document.getElementById('editIsFinal').checked = isFinal;
                            document.getElementById('editIsData').checked = isData;
                            document.getElementById('editIsArchivo').checked = isArchivo;
                            document.getElementById('editIsPagar').checked = isPagar;
                            const editIsTurno = document.getElementById('editIsTurno');
                            if (editIsTurno) editIsTurno.checked = node.message && node.message.includes('##TURNO##');
                            setNodoImagenes('edit', node.imagenes || []);

                            const strictGroup = document.getElementById('strictTriggerGroup');
                            const strictCheckbox = document.getElementById('editStrictTrigger');
                            const titleInput = document.getElementById('editTitle');
                            const editTriggerGroup = document.getElementById('editTriggerGroup');
                            const editTitleGroup = document.getElementById('editTitleGroup');
                            const editTagsGroup = document.getElementById('editTagsGroup');

                            if (node.id === 'root') {
                                strictGroup.style.display = 'block';
                                strictCheckbox.checked = node.strictTrigger === 'true';
                                editTriggerGroup.style.display = 'flex'; 
                                editTitleGroup.style.display = 'none';
                                editTagsGroup.style.display = 'none';
                                titleInput.readOnly = true;
                                titleInput.style.background = '#eee';
                                const turnoModuleEditEl = document.getElementById('turnoModuleEdit');
                                if (turnoModuleEditEl) turnoModuleEditEl.style.display = 'none';
                            } else {
                                strictGroup.style.display = 'none';
                                strictCheckbox.checked = false;
                                editTriggerGroup.style.display = 'flex';
                                editTitleGroup.style.display = 'block';
                                editTagsGroup.style.display = 'flex';
                                titleInput.readOnly = false;
                                titleInput.style.background = 'var(--bg-box)';
                                toggleCartModules();
                            }

                            // Aplicamos el estado del título basado en si es DATOS después de la lógica de root
                            updateTitleState('edit', isData);

                            const parentInput = document.getElementById('editParentId');
                            if (node.id === 'root') {
                                parentInput.required = false;
                                parentInput.readOnly = true;
                                parentInput.style.background = '#eee';
                                parentInput.placeholder = '(Sin padre - Nodo Raíz)';
                            } else {
                                parentInput.required = true;
                                parentInput.readOnly = false;
                                parentInput.style.background = 'var(--bg-box)';
                                parentInput.placeholder = '';
                            }

                            document.getElementById('editRedirigirA').value = node.redirigirA || '';
                            document.getElementById('editNoDisponible').checked = node.disponible === 'false';
                            currentParent = menuData.find(n => n.id === node.parentId) || { title: 'Raíz', id: 'root' };
                            document.getElementById('editModal').style.display = "block";
                            updatePreview('edit');
                        }

                        function updatePreview(type) {
                            const id = document.getElementById(type + 'Id').value || '...';
                            const trigger = document.getElementById(type + 'Trigger').value || '?';
                            const title = document.getElementById(type + 'Title').value || 'Nuevo Título';
                            const message = document.getElementById(type + 'Message').value || '';
                            const price = document.getElementById(type + 'Price').value;
                            const parentId = type === 'edit' ? document.getElementById('editParentId').value : document.getElementById('addParentId').value;

                            const parent = menuData.find(n => n.id === parentId) || { title: 'Raíz', id: 'root' };
                            const grandparent = parent.parentId ? (menuData.find(n => n.id === parent.parentId) || (parent.parentId === 'root' ? { title: 'Raíz', id: 'root' } : null)) : null;

                            // Preparar lista de items para mostrar (incluyendo el actual)
                            let displayItems = menuData
                                .filter(n => n.parentId === parent.id && n.id !== (type === 'edit' ? document.getElementById('editId').value : '') && n.id !== 'root')
                                .map(n => ({ ...n, isCurrent: false }));
                            
                            if (id !== 'root') {
                                displayItems.push({
                                    id: id,
                                    trigger: trigger,
                                    title: title,
                                    price: price,
                                    isCurrent: true
                                });
                            }

                            // Ordenar por trigger (numérico si es posible)
                            displayItems.sort((a, b) => {
                                const ta = parseFloat(a.trigger) || 0;
                                const tb = parseFloat(b.trigger) || 0;
                                if (ta !== tb) return ta - tb;
                                return String(a.trigger).localeCompare(String(b.trigger));
                            });

                            let itemsHtml = '';
                            const indent = grandparent ? '      ' : '  ';
                            
                            displayItems.forEach((item, index) => {
                                const isLast = index === displayItems.length - 1;
                                const connector = isLast ? '└── ' : '├── ';
                                let itemLine = \`[ \${item.trigger}. \${item.title}\${item.price ? ' ($' + item.price + ')' : ''} ]\`;
                                
                                if (item.isCurrent) {
                                    itemLine = \`<span style="color: var(--primary-color); font-weight: bold;">\${itemLine}</span>\`;
                                }
                                
                                itemsHtml += \`\${indent}\${connector}\${itemLine}\\n\`;
                            });

                            let headerText = '';
                            if (grandparent) {
                                headerText = \`[ \${grandparent.title} ]\\n  └── \`;
                            }

                            const preview = document.getElementById(type + 'Preview');
                            preview.innerHTML = \`\${headerText}[ \${parent.title} ]\\n\${itemsHtml}\`;

                            // --- Tooltip Dynamic Update ---
                            const tooltip = document.getElementById(type + 'MessageTooltip');
                            if (tooltip) {
                                const triggerVal = trigger || '?';
                                let triggerText = \`"\${triggerVal}"\`;
                                
                                if (id === 'root') {
                                    const isStrict = document.getElementById('editStrictTrigger').checked;
                                    if (isStrict) {
                                        triggerText = \`exactamente "\${triggerVal}"\`;
                                    } else {
                                        triggerText = \`cualquier palabra (o "\${triggerVal}")\`;
                                    }
                                }
                                
                                tooltip.innerText = \`Esta será la respuesta cuando el usuario escriba \${triggerText}. Si deseas agregar un submenú aquí, agrega al mensaje 'Elige una opción:' y luego cierra esta ventana y agrega un "hijo" a esta respuesta.\`;
                            }

                            // --- WhatsApp Chat Preview ---
                            const chatBody = document.getElementById(type + 'ChatBody');
                            
                            // 1. Mensaje del Padre (Contexto)
                            let parentHtml = '';
                            if (parent && id !== 'root') {
                            let parentContent = (parent.message || '')
                                .replace('##PEDIDO##', '')
                                .replace('##CANTIDAD##', '')
                                .replace('##FINALIZAR##', '')
                                .replace('##DATOS##', '')
                                .replace('##ARCHIVO##', '')
                                .replace('##COMPLETAR##', '')
                                .replace('##PAGAR##', '')
                                .replace('##TURNO##', '')
                                .replace('_Este es el nodo de inicio, su mensaje no se muestra directamente en el bot._', '')
                                .trim();

                                // Usar los mismos displayItems ordenados para la lista de opciones
                                let optionsList = '';
                                displayItems.forEach(item => {
                                    const itemPrice = item.isCurrent ? price : item.price;
                                    const priceText = itemPrice ? ' ($' + itemPrice + ')' : '';
                                    if (item.isCurrent) {
                                        optionsList += \`*\${trigger}*. \${title}\${priceText}\\n\`;
                                    } else {
                                        optionsList += \`*\${item.trigger}*. \${item.title}\${priceText}\\n\`;
                                    }
                                });

                                if (optionsList) {
                                    parentContent += (parentContent ? '\\n\\n' : '') + optionsList;
                                }

                                if (parentContent) {
                                    parentHtml = \`<div class="wa-bubble">\${parentContent.replace(/\\n/g, '<br>')}</div>\`;
                                }
                            }

                            // 2. Acción del Usuario (El trigger)
                            const userHtml = \`<div class="wa-bubble-user">\${trigger}</div>\`;

                            // 3. Respuesta Actual (Lo que se está editando)
                            const hasDataTag = message.includes('##DATOS##') || message.includes('##ARCHIVO##');
                            let chatContent = (message || '_Sin mensaje configurado_')
                                .replace('##PEDIDO##', '')
                                .replace('##CANTIDAD##', '')
                                .replace('##FINALIZAR##', '')
                                .replace('##DATOS##', '')
                                .replace('##ARCHIVO##', '')
                                .replace('##COMPLETAR##', '')
                                .replace('##PAGAR##', '')
                                .replace('##TURNO##', '')
                                .replace('_Este es el nodo de inicio, su mensaje no se muestra directamente en el bot._', '')
                                .trim();
                            
                            const subOptions = menuData.filter(n => n.parentId === id);
                            if (subOptions.length > 0 && !hasDataTag) {
                                chatContent += '\\n\\n';
                                subOptions.forEach(opt => {
                                    const optPrice = opt.price ? ' ($' + opt.price + ')' : '';
                                    chatContent += \`*\${opt.trigger}*. \${opt.title}\${optPrice}\\n\`;
                                });
                                if (id !== 'root') {
                                    chatContent += \`\\n---\\n*v*. Volver atrás\\n*0*. Menú Principal\`;
                                }
                            }
                            const botHtml = \`<div class="wa-bubble">\${chatContent.replace(/\\n/g, '<br>')}</div>\`;

                            chatBody.innerHTML = parentHtml + userHtml + botHtml;
                            chatBody.scrollTop = chatBody.scrollHeight;
                        }

                        function confirmDelete(idx) {
                            const node = menuData[idx];
                            if (!node) return;
                            const nodeId = node.id;
                            const index = node.rowIndex;

                            const hasChildren = menuData.some(n => n.parentId === nodeId);
                            const title = document.getElementById('deleteConfirmTitle');
                            const message = document.getElementById('deleteConfirmMessage');
                            const confirmBtn = document.getElementById('deleteConfirmBtn');

                            if (hasChildren) {
                                title.innerText = '¿Eliminar opción y sub-menús?';
                                message.innerText = 'Esta opción tiene sub-menús. Si la borras, también se borrarán todos sus hijos. ¿Deseas continuar?';
                            } else {
                                title.innerText = '¿Eliminar esta opción?';
                                message.innerText = '¿Estás seguro de que deseas borrar esta fila?';
                            }

                            confirmBtn.onclick = function() {
                                window.location.href = '/app/delete/' + index + '?botId=' + encodeURIComponent(botId) + '&nodeId=' + encodeURIComponent(nodeId);
                            };

                            document.getElementById('deleteConfirmModal').style.display = "block";
                        }

                        function openCalendarHelp() {
                            document.getElementById('calendarHelpModal').style.display = "block";
                        }

                        function toggleCalendarSection() {
                            const body = document.getElementById('calendarBody');
                            const arrow = document.getElementById('calendarToggleArrow');
                            if (!body) return;
                            const hidden = body.style.display === 'none';
                            body.style.display = hidden ? '' : 'none';
                            if (arrow) arrow.style.transform = hidden ? '' : 'rotate(-90deg)';
                        }

                        function toggleStep(stepId, headerEl) {
                            const body = document.getElementById(stepId);
                            if (!body) return;
                            const hidden = body.style.display === 'none';
                            body.style.display = hidden ? '' : 'none';
                            const arrow = headerEl ? headerEl.querySelector('.step-toggle-arrow') : null;
                            if (arrow) arrow.style.transform = hidden ? '' : 'rotate(-90deg)';
                        }

                        function toggleColMenu() {
                            const menu = document.getElementById('colToggleMenu');
                            if (menu) menu.classList.toggle('open');
                        }

                        function toggleCol(col, show, persist) {
                            document.querySelectorAll('.col-' + col).forEach(function(el) {
                                el.classList.toggle('force-hide', !show);
                                el.style.display = show ? '' : 'none';
                            });
                            if (persist !== false) saveMenuTablePrefs();
                        }

                        function _colCheckbox(col) {
                            const boxes = document.querySelectorAll('#colToggleMenu input[type="checkbox"]');
                            for (const cb of boxes) {
                                const oc = cb.getAttribute('onchange') || '';
                                if (oc.indexOf("'" + col + "'") !== -1) return cb;
                            }
                            return null;
                        }

                        function toggleCompact(checked) {
                            const table = document.getElementById('menuTable');
                            if (table) table.classList.toggle('table-compact', !!checked);
                            const wrap = document.querySelector('.table-wrap');
                            if (wrap) wrap.classList.toggle('table-compact', !!checked);
                            ['precio', 'pedido', 'cant', 'fin', 'datos', 'archivo', 'pagar', 'redirigir', 'disp'].forEach(function(col) {
                                const cb = _colCheckbox(col);
                                document.querySelectorAll('.col-' + col).forEach(function(el) {
                                    if (checked) {
                                        el.classList.add('force-hide');
                                        el.style.display = 'none';
                                    } else {
                                        el.classList.remove('force-hide');
                                        el.style.display = (cb && cb.checked) ? '' : 'none';
                                    }
                                });
                                if (cb) {
                                    if (checked) {
                                        cb.dataset.prevChecked = cb.checked ? '1' : '0';
                                        cb.checked = false;
                                        cb.disabled = true;
                                    } else {
                                        cb.disabled = false;
                                        if (cb.dataset.prevChecked !== undefined) {
                                            cb.checked = cb.dataset.prevChecked === '1';
                                        }
                                    }
                                }
                            });
                            saveMenuTablePrefs();
                        }
                        window.toggleCompact = toggleCompact;

                        function _compactCheckbox() {
                            const boxes = document.querySelectorAll('#colToggleMenu input[type="checkbox"]');
                            for (const cb of boxes) {
                                const oc = cb.getAttribute('onchange') || '';
                                if (oc.indexOf('toggleCompact') !== -1) return cb;
                            }
                            return null;
                        }

                        function saveMenuTablePrefs() {
                            try {
                                const table = document.getElementById('menuTable');
                                const compact = !!(table && table.classList.contains('table-compact'));
                                const cols = {};
                                ['precio', 'pedido', 'cant', 'fin', 'datos', 'archivo', 'pagar', 'redirigir', 'disp'].forEach(function(col) {
                                    const cb = _colCheckbox(col);
                                    cols[col] = cb ? cb.checked : true;
                                });
                                localStorage.setItem('menuEditorPrefs_' + botId, JSON.stringify({ compact: compact, cols: cols }));
                            } catch (e) {}
                        }

                        function loadMenuTablePrefs() {
                            try {
                                const raw = localStorage.getItem('menuEditorPrefs_' + botId);
                                if (!raw) return;
                                const prefs = JSON.parse(raw);
                                if (prefs.compact) {
                                    const cbCompact = _compactCheckbox();
                                    if (cbCompact) cbCompact.checked = true;
                                    window.toggleCompact(true);
                                    return;
                                }
                                if (prefs.cols) {
                                    Object.keys(prefs.cols).forEach(function(col) {
                                        const cb = _colCheckbox(col);
                                        if (cb) {
                                            cb.checked = !!prefs.cols[col];
                                            toggleCol(col, !!prefs.cols[col], false);
                                        }
                                    });
                                }
                            } catch (e) {}
                        }
                        window.loadMenuTablePrefs = loadMenuTablePrefs;
                        window.saveMenuTablePrefs = saveMenuTablePrefs;

                        // --- Árbol de filas (plegable por categoría padre) ---
                        function applyTreeState() {
                            document.querySelectorAll('tbody tr[data-node-id]').forEach(function (tr) {
                                const ancestors = (tr.getAttribute('data-ancestors') || '').split(' ').filter(Boolean);
                                const hidden = ancestors.some(function (id) { return collapsedTree.has(id); });
                                tr.classList.toggle('tree-hidden', hidden);
                            });
                            document.querySelectorAll('.tree-toggle').forEach(function (btn) {
                                const id = btn.getAttribute('data-toggle');
                                btn.classList.toggle('open', !collapsedTree.has(id));
                            });
                        }

                        function toggleTree(btn) {
                            const id = btn.getAttribute('data-toggle');
                            if (!id) return;
                            if (collapsedTree.has(id)) collapsedTree.delete(id);
                            else collapsedTree.add(id);
                            applyTreeState();
                        }

                        if (document.readyState === 'loading') {
                            document.addEventListener('DOMContentLoaded', function() {
                                applyTreeState();
                                if (typeof loadMenuTablePrefs === 'function') loadMenuTablePrefs();
                            });
                        } else {
                            applyTreeState();
                            if (typeof loadMenuTablePrefs === 'function') loadMenuTablePrefs();
                        }

                        document.addEventListener('click', function (e) {
                            const menu = document.getElementById('colToggleMenu');
                            if (menu && menu.classList.contains('open') && !e.target.closest('.col-toggle-wrap')) {
                                menu.classList.remove('open');
                            }
                        });

                        function closeModal(modalId) {
                            // Al cerrar addModal/editModal, borrar de Drive las imágenes
                            // subidas en esta sesión y nunca guardadas (huérfanos)
                            if ((modalId === 'addModal' || modalId === 'editModal') && imgSubidasSesion.length > 0) {
                                const pendientes = imgSubidasSesion.splice(0);
                                pendientes.forEach(driveFileId => {
                                    fetch('/app/api/borrar-imagen', {
                                        method: 'POST',
                                        headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify({ driveFileId, botId: (typeof botId !== 'undefined' ? botId : '') })
                                    }).catch(() => {});
                                });
                            }
                            const el = document.getElementById(modalId);
                            if (el) el.style.display = "none";
                        }

                        // Cerrar modal al hacer click fuera del contenido
                        document.addEventListener('click', function(e) {
                            document.querySelectorAll('.modal').forEach(function(m) {
                                if (m.style.display === 'block' && e.target === m) {
                                    closeModal(m.id);
                                }
                            });
                        });

                        // Cerrar modal al presionar Escape
                        document.addEventListener('keydown', function(e) {
                            if (e.key === 'Escape') {
                                document.querySelectorAll('.modal').forEach(function(m) {
                                    if (m.style.display === 'block') {
                                        closeModal(m.id);
                                    }
                                });
                            }
                        });

                        // --- Support Bot ---
                        function toggleSupport() {
                            const modal = document.getElementById('supportModal');
                            const toggle = document.getElementById('supportToggle');
                            if (toggle.classList.contains('minimized')) {
                                toggle.classList.remove('minimized');
                                return;
                            }
                            modal.classList.toggle('open');
                            toggle.classList.toggle('open');
                            if (modal.classList.contains('open')) {
                                setTimeout(() => document.getElementById('supportInput').focus(), 300);
                            }
                        }

                        function minimizeSupport() {
                            const modal = document.getElementById('supportModal');
                            const toggle = document.getElementById('supportToggle');
                            modal.classList.remove('open');
                            toggle.classList.remove('open');
                            toggle.classList.add('minimized');
                        }

                        function sendSuggestion(el) {
                            document.getElementById('supportInput').value = el.textContent;
                            sendSupportMessage();
                        }

                        function getCurrentRowContext() {
                            const editModal = document.getElementById('editModal');
                            if (!editModal || editModal.style.display === 'none') return '';

                            const id = document.getElementById('editId').value;
                            const trigger = document.getElementById('editTrigger').value;
                            const title = document.getElementById('editTitle').value;
                            const price = document.getElementById('editPrice').value;
                            const message = document.getElementById('editMessage').value;
                            const isOrder = document.getElementById('editIsOrder').checked;
                            const isQty = document.getElementById('editIsQty').checked;
                            const isFinal = document.getElementById('editIsFinal').checked;
                            const isData = document.getElementById('editIsData').checked;
                            const isArchivo = document.getElementById('editIsArchivo').checked;
                            const isPagar = document.getElementById('editIsPagar').checked;

                            const tags = [];
                            if (isOrder) tags.push('##PEDIDO##');
                            if (isQty) tags.push('##CANTIDAD##');
                            if (isFinal) tags.push('##FINALIZAR##');
                            if (isData) tags.push('##DATOS##');
                            if (isArchivo) tags.push('##ARCHIVO##');
                            if (isPagar) tags.push('##PAGAR##');

                            const parentId = document.getElementById('editParentId').value;
                            const parent = menuData.find(n => n.id === parentId);
                            const parentStr = parent ? parent.title + ' (' + parent.id + ')' : 'Raiz';

                            const parts = [];
                            parts.push('--- NODO EN EDICION ---');
                            parts.push('ID: ' + id);
                            parts.push('Trigger: ' + trigger);
                            parts.push('Titulo: ' + title);
                            parts.push('Precio: ' + (price || 'sin precio'));
                            parts.push('Mensaje: ' + (message || '(vacio)'));
                            parts.push('Tags: ' + (tags.length ? tags.join(', ') : 'ninguno'));
                            parts.push('Padre: ' + parentStr);

                            return parts.join('\\n');
                        }

                        async function sendSupportMessage() {
                            const input = document.getElementById('supportInput');
                            const msg = input.value.trim();
                            if (!msg) return;

                            const context = getCurrentRowContext();

                            const body = document.getElementById('supportBody');
                            const sendBtn = document.getElementById('supportSendBtn');

                            body.innerHTML += '<div class="sb-bubble user">' + escapeHtml(msg) + (context ? '<div style="font-size:11px;opacity:0.6;margin-top:4px;">incluye contexto del nodo</div>' : '') + '</div>';
                            input.value = '';
                            sendBtn.disabled = true;

                            const typing = document.createElement('div');
                            typing.className = 'typing';
                            typing.innerHTML = '<span></span><span></span><span></span>';
                            typing.id = 'typingIndicator';
                            body.appendChild(typing);
                            body.scrollTop = body.scrollHeight;

                            try {
                                const res = await fetch('/app/api/support/ask', {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ message: msg, context: context })
                                });
                                const data = await res.json();
                                document.getElementById('typingIndicator')?.remove();
                                body.innerHTML += '<div class="sb-bubble bot">' + data.response + '</div>';
                            } catch (err) {
                                document.getElementById('typingIndicator')?.remove();
                                body.innerHTML += '<div class="sb-bubble bot">Error de conexion. Verifica que el servidor este funcionando.</div>';
                            }

                            body.scrollTop = body.scrollHeight;
                            sendBtn.disabled = false;
                        }

                        function escapeHtml(text) {
                            const div = document.createElement('div');
                            div.textContent = text;
                            return div.innerHTML;
                        }

                        function toggleOrderTag(type, tag) {
                            const isOrderCheckbox = document.getElementById(type === 'edit' ? 'editIsOrder' : 'addIsOrder');
                            const isQtyCheckbox = document.getElementById(type === 'edit' ? 'editIsQty' : 'addIsQty');
                            const isFinalCheckbox = document.getElementById(type === 'edit' ? 'editIsFinal' : 'addIsFinal');
                            const isDataCheckbox = document.getElementById(type === 'edit' ? 'editIsData' : 'addIsData');
                            const isArchivoCheckbox = document.getElementById(type === 'edit' ? 'editIsArchivo' : 'addIsArchivo');
                            const isPagarCheckbox = document.getElementById(type === 'edit' ? 'editIsPagar' : 'addIsPagar');
                            const turnoCheckbox = document.getElementById(type === 'edit' ? 'editIsTurno' : 'addIsTurno');

                            // Los checkboxes son la fuente de verdad del tag; el textarea solo guarda texto limpio.
                            // Los tags activos se re-anexan al mensaje recién en applyTagsToMessage() (al enviar el form).
                            if (tag === '##PEDIDO##' && isOrderCheckbox.checked) {
                                isQtyCheckbox.checked = false;
                                isDataCheckbox.checked = false;
                                isArchivoCheckbox.checked = false;
                                if (turnoCheckbox) turnoCheckbox.checked = false;
                            } else if (tag === '##CANTIDAD##' && isQtyCheckbox.checked) {
                                isOrderCheckbox.checked = false;
                                isDataCheckbox.checked = false;
                                isArchivoCheckbox.checked = false;
                                if (turnoCheckbox) turnoCheckbox.checked = false;
                            } else if (tag === '##DATOS##' && isDataCheckbox.checked) {
                                isOrderCheckbox.checked = false;
                                isQtyCheckbox.checked = false;
                                isArchivoCheckbox.checked = false;
                                if (turnoCheckbox) turnoCheckbox.checked = false;
                            } else if (tag === '##ARCHIVO##' && isArchivoCheckbox.checked) {
                                isOrderCheckbox.checked = false;
                                isQtyCheckbox.checked = false;
                                isDataCheckbox.checked = false;
                                if (turnoCheckbox) turnoCheckbox.checked = false;
                            } else if (tag === '##TURNO##' && turnoCheckbox && turnoCheckbox.checked) {
                                isOrderCheckbox.checked = false;
                                isQtyCheckbox.checked = false;
                                isDataCheckbox.checked = false;
                                isArchivoCheckbox.checked = false;
                            }
                            updatePreview(type);
                        }

                        // --- Imágenes del catálogo (premium) ---
                        function getNodoImagenes(type) {
                            const el = document.getElementById(type + 'Imagenes');
                            try { return JSON.parse(el.value || '[]'); } catch (e) { return []; }
                        }

                        function setNodoImagenes(type, arr) {
                            const list = Array.isArray(arr) ? arr.filter(i => i && i.url) : [];
                            document.getElementById(type + 'Imagenes').value = JSON.stringify(list);
                            const preview = document.getElementById(type + 'ImagePreview');
                            const msg = document.getElementById(type + 'ImageMsg');
                            if (msg) msg.textContent = list.length ? list.length + ' imagen(es) configurada(s)' : '';
                            preview.innerHTML = list.map(function(img, i) {
                                return '<div style="position:relative;display:inline-block;">' +
                                    '<img src="' + img.url + '" style="width:64px;height:64px;object-fit:cover;border-radius:6px;border:1px solid var(--border-color);">' +
                                    '<button type="button" onclick="quitarNodoImagen(&quot;' + type + '&quot;,' + i + ')" style="position:absolute;top:-6px;right:-6px;background:#dc2626;color:white;border:none;border-radius:50%;width:18px;height:18px;font-size:11px;line-height:1;cursor:pointer;padding:0;">&#10005;</button>' +
                                    '</div>';
                            }).join('');
                        }

                        function quitarNodoImagen(type, idx) {
                            const list = getNodoImagenes(type);
                            const quitada = list[idx];
                            list.splice(idx, 1);
                            setNodoImagenes(type, list);
                            // Si la imagen se subió en esta sesión del modal (nunca se guardó en la BD),
                            // borrarla de Drive ya mismo para no dejar archivos huérfanos.
                            if (quitada && quitada.driveFileId && imgSubidasSesion.indexOf(quitada.driveFileId) !== -1) {
                                fetch('/app/api/borrar-imagen', {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ driveFileId: quitada.driveFileId, botId: (typeof botId !== 'undefined' ? botId : '') })
                                }).then(r => r.json()).then(d => {
                                    const msg = document.getElementById(type + 'ImageMsg');
                                    if (msg && !d.success) msg.textContent = 'No se pudo borrar de Drive: ' + (d.error || '');
                                }).catch(() => {});
                            }
                        }

                        async function uploadNodoImagen(type) {
                            const fileInput = document.getElementById(type + 'ImageInput');
                            const msg = document.getElementById(type + 'ImageMsg');
                            if (!fileInput.files || fileInput.files.length === 0) {
                                if (msg) msg.textContent = 'Elegí al menos una imagen primero.';
                                return;
                            }
                            const archivos = Array.from(fileInput.files);
                            if (archivos.length > 10) {
                                if (msg) msg.textContent = 'Máximo 10 imágenes por subida.';
                                return;
                            }
                            const list = getNodoImagenes(type);
                            const formData = new FormData();
                            archivos.forEach(f => formData.append('imagen', f));
                            formData.append('botId', typeof botId !== 'undefined' ? botId : '');
                            if (msg) msg.textContent = 'Subiendo y optimizando ' + archivos.length + ' imagen(es)...';
                            try {
                                const res = await fetch('/app/api/upload-imagen', { method: 'POST', body: formData });
                                const data = await res.json();
                                if (!res.ok) {
                                    throw new Error(data.error || 'Error al subir las imágenes');
                                }
                                if (Array.isArray(data.subidas)) {
                                    data.subidas.forEach(s => {
                                        list.push({ url: s.url, driveFileId: s.driveFileId });
                                        imgSubidasSesion.push(s.driveFileId);
                                    });
                                }
                                setNodoImagenes(type, list);
                                fileInput.value = '';
                            } catch (err) {
                                if (msg) msg.textContent = 'Error: ' + err.message;
                            }
                        }

                        function stripTagsFromMessage(msg) {
                            let out = msg || '';
                            ['##PEDIDO##', '##CANTIDAD##', '##FINALIZAR##', '##DATOS##', '##ARCHIVO##', '##PAGAR##', '##TURNO##', '##MISTURNOS##'].forEach(function(t) {
                                while (out.indexOf(t) !== -1) { out = out.replace(t, ''); }
                            });
                            return out.trim();
                        }

                        // Re-anexa los tags activos (segun checkboxes) al mensaje limpio del textarea.
                        // Se ejecuta al enviar los forms de agregar/editar para que el tag se guarde
                        // sin que el usuario lo vea en el box de mensaje.
                        function applyTagsToMessage(type) {
                            const msgEl = document.getElementById(type + 'Message');
                            if (!msgEl) return;
                            const checks = [
                                [type + 'IsOrder', '##PEDIDO##'],
                                [type + 'IsQty', '##CANTIDAD##'],
                                [type + 'IsData', '##DATOS##'],
                                [type + 'IsTurno', '##TURNO##'],
                                [type + 'IsArchivo', '##ARCHIVO##'],
                                [type + 'IsFinal', '##FINALIZAR##'],
                                [type + 'IsPagar', '##PAGAR##']
                            ];
                            const clean = stripTagsFromMessage(msgEl.value);
                            const tags = [];
                            checks.forEach(function(pair) {
                                const cb = document.getElementById(pair[0]);
                                if (cb && cb.checked) tags.push(pair[1]);
                            });
                            const suffix = tags.join('\\n\\n');
                            msgEl.value = clean + (clean && suffix ? '\\n\\n' : '') + suffix;
                        }

                        (function () {
                            const hasContent = ${hasMenuContent};
                            const toolbar = document.querySelector('.toolbar');
                            if (toolbar) {
                                let ticking = false;
                                function onScroll() {
                                    if (ticking) return;
                                    ticking = true;
                                    requestAnimationFrame(function () {
                                        const rect = toolbar.getBoundingClientRect();
                                        const stuck = rect.top <= 0;
                                        toolbar.classList.toggle('is-stuck', stuck);
                                        if (stuck) toolbar.style.borderRadius = '0';
                                        else toolbar.style.borderRadius = '12px';
                                        ticking = false;
                                    });
                                }
                                window.addEventListener('scroll', onScroll, { passive: true });
                                onScroll();
                            }
                            if (!hasContent) return;
                            const target = document.getElementById('step3Section');
                            if (!target) return;
                            window.addEventListener('load', function () {
                                window.scrollTo({ top: target.getBoundingClientRect().top + window.scrollY - 10, behavior: 'smooth' });
                            });
                        })();
                    </script>
                </body>
                </html>
            `);
            } catch (error) {
                console.error('Error en vista principal:', error);
                res.status(500).send('Error al cargar el dashboard.');
            }
        });

        // Ruta para Borrar
        router.get('/delete/:index', async (req, res) => {
            try {
                const {
                    service,
                    botId
                } = await getServiceInfo(req);
                const index = req.params.index;
                const nodeId = req.query.nodeId;
                
                if (nodeId) {
                    await service.deleteNodeAndChildren(nodeId);
                } else {
                    await service.deleteRow(index);
                }
                res.redirect(`/app/?botId=${encodeURIComponent(botId)}`);
            } catch (error) {
                console.error('Error al borrar en la base de datos:', error);
                res.status(500).send('Error al borrar la fila.');
            }
        });

        // Ruta para Guardar
        router.post('/save', async (req, res) => {
            try {
                const {
                    service,
                    botId
                } = await getServiceInfo(req);
                const {
                    index,
                    id,
                    parentId,
                    trigger,
                    title,
                    message,
                    price,
                    strictTrigger,
                    redirigirA,
                    disponible,
                    imagenes,
                    funcion
                } = req.body;

                // El campo "función" es una ayuda para la IA (Jev), solo premium.
                const esPremium = await require('../services/planService').verificarPlanPremium(botId).catch(() => false);
                if (esPremium && (!funcion || !String(funcion).trim())) {
                    return res.status(400).send('El campo "Qué función cumple esta opción?" es obligatorio. Escribila o usá "Sugerir con IA".');
                }

                await service.updateNode(index, {
                    id,
                    parentId,
                    title,
                    message,
                    trigger,
                    price,
                    strictTrigger,
                    redirigirA,
                    disponible: disponible || 'true',
                    imagenes,
                    funcion: (funcion && String(funcion).trim()) || funcionPorDefecto({ ...req.body })
                });
                res.redirect(`/app/?botId=${encodeURIComponent(botId)}`);
            } catch (error) {
                console.error('Error al guardar en la base de datos:', error);
                res.status(500).send('Error al guardar los datos.');
            }
        });

        // Ruta JSON API para agregar nodo (usado por el wizard)
        const funcionPorDefecto = (data) => {
            const msg = (data && data.message) || '';
            const title = ((data && data.title) || '').trim();
            if (msg.includes('##TURNO##')) return title ? `Reservar turno para ${title}` : 'Reservar un turno';
            if (msg.includes('##FINALIZAR##')) return msg.includes('##ARCHIVO##') ? 'Finalizar el pedido y pagar (con comprobante)' : 'Finalizar el pedido y pagar';
            if (msg.includes('##ARCHIVO##')) return 'Recibir comprobante o archivo del cliente';
            if (msg.includes('##DATOS##')) return 'Capturar datos del cliente';
            if (msg.includes('##PAGAR##')) return 'Ir a pagar el pedido';
            if (msg.includes('##CANTIDAD##')) return `Agregar ${title || 'el item'} al pedido (preguntando cantidad)`;
            if (msg.includes('##PEDIDO##')) return `Agregar ${title || 'el item'} al pedido`;
            if (data && data.parentId === 'root') return `Navegar a la sección ${title || 'principal'}`;
            const textoLimpio = msg.replace(/##[A-Z_]+##/g, '').trim();
            if (textoLimpio) return textoLimpio.slice(0, 60);
            return title ? `Mostrar ${title}` : 'Opción del menú';
        };

        router.post('/api/add-node', async (req, res) => {
            try {
                const { service } = await getServiceInfo(req);
                const { id, parentId, trigger, title, message, price, redirigirA, disponible, imagenes, funcion } = req.body;

                await service.addNode({
                    id,
                    parentId,
                    trigger,
                    title,
                    message,
                    price,
                    redirigirA,
                    disponible: disponible || 'true',
                    imagenes,
                    funcion: (funcion && String(funcion).trim()) || funcionPorDefecto({ ...req.body })
                });

                res.json({ success: true });
            } catch (error) {
                console.error('Error al agregar nodo via API:', error);
                res.status(500).json({ success: false, error: error.message });
            }
        });

        // Ruta JSON API para sugerir la "función" de un nodo con IA (campo de metadatos)
        router.post('/api/suggest-funcion', async (req, res) => {
            try {
                // La sugerencia de "función" alimenta a la IA clasificadora (Jev): solo premium.
                const { service, botId } = await getServiceInfo(req);
                const esPremium = await require('../services/planService').verificarPlanPremium(botId).catch(() => false);
                if (!esPremium) {
                    return res.status(403).json({ success: false, error: 'Requiere plan premium' });
                }
                const { title, trigger, price, message, rawMessage, categoria, catFuncion, hermanos } = req.body;
                const texto = [title, message, categoria, rawMessage].filter(Boolean).join(' ').trim();
                if (!texto) {
                    return res.status(400).json({ success: false, error: 'Completá al menos el título o el mensaje para poder sugerir.' });
                }

                const contexto = [];
                if (title) contexto.push(`Título: ${title}`);
                if (trigger) contexto.push(`Disparador: ${trigger}`);
                if (price) contexto.push(`Precio: ${price}`);
                if (categoria) contexto.push(`Sección padre: ${categoria}${catFuncion ? ` (sirve para: ${catFuncion})` : ''}`);
                if (rawMessage) contexto.push(`Mensaje del bot: ${rawMessage}`);
                if (hermanos && hermanos.length) contexto.push(`Opciones hermanas del mismo nivel: ${hermanos.join(' | ')}`);

                const systemPrompt = [
                    'Sos un asistente de un editor de menús de WhatsApp para comercios.',
                    'Generás el campo "función" de una opción del menú: una frase corta (máximo 12 palabras, en español) que describe QUÉ HACE esa opción para el cliente.',
                    'Ejemplos: "Mostrar alquileres de autos disponibles", "Enviar la carta de menús semanales", "Ficha con fotos de la propiedad y su precio".',
                    'La función se le muestra a la IA clasificadora para que entienda el propósito de la opción.',
                    'Reglas:',
                    '- Máximo 12 palabras, una sola frase, sin punto final.',
                    '- Describí la acción concreta, no el texto del mensaje (si el nodo tiene tags ##PEDIDO##/##CANTIDAD##/##FINALIZAR##, describí su efecto real).',
                    '- Si tiene precio y no es una sección, es un producto: indicá qué es o su variante si se deduce del contexto.',
                    '- No inventes información que no esté en el contexto.',
                    '- Respondé ÚNICAMENTE con la frase, sin comillas ni prefijos.'
                ].join('\n');

                const { chat } = require('../services/llmChatService');
                const result = await chat({
                    systemPrompt,
                    messages: [{ role: 'user', content: 'Escribí la función de esta opción del menú:\n' + contexto.join('\n') }],
                    tools: [],
                    temperature: 0.3
                });

                const suggestion = (result.content || '').trim();
                if (!suggestion) {
                    return res.status(500).json({ success: false, error: 'No se pudo generar una sugerencia.' });
                }
                res.json({ success: true, suggestion });
            } catch (error) {
                console.error('[SuggestFuncion] Error:', error.message);
                res.status(500).json({ success: false, error: error.message });
            }
        });

        // Ruta para Agregar
        router.post('/add', async (req, res) => {
            try {
                const {
                    service,
                    botId
                } = await getServiceInfo(req);
                const {
                    id,
                    parentId,
                    trigger,
                    title,
                    message,
                    price,
                    redirigirA,
                    disponible,
                    imagenes,
                    funcion
                } = req.body;

                // El campo "función" es una ayuda para la IA (Jev), solo premium.
                const esPremium = await require('../services/planService').verificarPlanPremium(botId).catch(() => false);
                if (esPremium && (!funcion || !String(funcion).trim())) {
                    return res.status(400).send('El campo "Qué función cumple esta opción?" es obligatorio. Escribila o usá "Sugerir con IA".');
                }

                await service.addNode({
                    id,
                    parentId,
                    trigger,
                    title,
                    message,
                    price,
                    redirigirA,
                    disponible: disponible || 'true',
                    imagenes,
                    funcion: (funcion && String(funcion).trim()) || funcionPorDefecto({ ...req.body })
                });

                res.redirect(`/app/?botId=${encodeURIComponent(botId)}`);
            } catch (error) {
                console.error('Error al agregar a la base de datos:', error);
                res.status(500).send('Error al agregar los datos.');
            }
        });

        // POST /api/support/ask — Bot de soporte interno del editor
        router.post('/api/support/ask', async (req, res) => {
            try {
                const { message, context } = req.body;

                if (!message || typeof message !== 'string' || message.trim().length === 0) {
                    return res.status(400).json({ response: 'Escribí una pregunta válida.' });
                }

                let fullMessage = message.trim();
                if (context && typeof context === 'string' && context.trim()) {
                    fullMessage = '[CONTEXTO - Nodo en edicion]:\n' + context.trim() + '\n\n[CONSULTA]:\n' + fullMessage;
                }

                const response = await askGemini(fullMessage);
                res.json({ response });
            } catch (error) {
                console.error('[SupportBot] Error en endpoint:', error.message);
                res.status(500).json({ response: 'Error interno del servidor. Intentá de nuevo.' });
            }
        });

        return router;
    }
}

module.exports = new Dashboard();
