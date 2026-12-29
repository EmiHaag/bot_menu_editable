const { google } = require('googleapis');
const GoogleAuthBase = require('./googleAuthBase');

const HEADERS = ['Fecha', 'Teléfono', 'Nombre', 'Mensajes'];
const FLUSH_INTERVAL_MS = 60 * 1000;
const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RETENTION_DAYS = 30;
const MAX_MESSAGE_CHARS = 2000;

class ChatArchiveService extends GoogleAuthBase {
    constructor() {
        super();
        this.spreadsheetIds = {};
        this.sheetMeta = {};
        this.buffer = new Map();
        this.flushing = false;
        this.started = false;
    }

    get sheets() {
        return google.sheets({ version: 'v4', auth: this.getAuthClient() });
    }

    get drive() {
        return google.drive({ version: 'v3', auth: this.getAuthClient() });
    }

    _sanitizeSheetTitle(title) {
        return String(title || 'Chats').replace(/[\\/?*\[\]']/g, '_').slice(0, 100);
    }

    _dateKey(date = new Date()) {
        const y = date.getFullYear();
        const m = String(date.getMonth() + 1).padStart(2, '0');
        const d = String(date.getDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
    }

    _timeLabel(date = new Date()) {
        const h = String(date.getHours()).padStart(2, '0');
        const m = String(date.getMinutes()).padStart(2, '0');
        return `${h}:${m}`;
    }

    async isEnabled(clientId) {
        if (!clientId) return false;
        const esPremium = await require('./planService').verificarPlanPremium(clientId).catch(() => false);
        if (!esPremium) return false;
        const cfg = await require('./botConfigService').getBotConfig(clientId).catch(() => ({ chat_config: {} }));
        return !!(cfg && cfg.chat_config && cfg.chat_config.enabled === true);
    }

    recordMessage(clientId, { jid, pushName, text, direction }) {
        if (!clientId || !jid || !text) return;
        const clean = String(text).replace(/[\r\n]+/g, ' ').trim().slice(0, MAX_MESSAGE_CHARS);
        if (!clean) return;
        const phone = String(jid).split('@')[0];
        if (!phone) return;
        const now = new Date();
        const fecha = this._dateKey(now);
        const key = `${clientId}:${phone}:${fecha}`;
        const label = direction === 'bot' ? 'Bot' : 'Cliente';
        const line = `[${this._timeLabel(now)}] ${label}: ${clean}`;
        let entry = this.buffer.get(key);
        if (!entry) {
            entry = { clientId, phone, fecha, nombre: String(pushName || '').trim(), lines: [] };
            this.buffer.set(key, entry);
        }
        if (!entry.nombre && pushName) entry.nombre = String(pushName).trim();
        entry.lines.push(line);
    }

    async _getMeta(clientId) {
        if (this.sheetMeta[clientId]) return this.sheetMeta[clientId];
        const spreadsheetId = this.spreadsheetIds[clientId] || await this.getChatSpreadsheetId(clientId);
        if (!spreadsheetId) return null;
        const spreadsheet = await this.sheets.spreadsheets.get({ spreadsheetId });
        const sheet = spreadsheet.data.sheets[0];
        const meta = {
            spreadsheetId,
            sheetId: sheet.properties.sheetId,
            sheetTitle: sheet.properties.title
        };
        this.sheetMeta[clientId] = meta;
        return meta;
    }

    async getChatSpreadsheetId(clientId) {
        if (!clientId) return null;
        if (this.spreadsheetIds[clientId]) return this.spreadsheetIds[clientId];
        const driveService = require('./googleDriveService');
        const folderId = await driveService.getOrCreateFolder('bots');
        const sheetName = `${clientId}_Chats`;
        const response = await this.drive.files.list({
            q: `name = '${sheetName}' and mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false and '${folderId}' in parents`,
            fields: 'files(id, name)'
        });
        if (response.data.files.length > 0) {
            this.spreadsheetIds[clientId] = response.data.files[0].id;
        }
        return this.spreadsheetIds[clientId] || null;
    }

    async createChatSpreadsheet(clientId) {
        const existingId = await this.getChatSpreadsheetId(clientId);
        if (existingId) return existingId;

        const driveService = require('./googleDriveService');
        const folderId = await driveService.getOrCreateFolder('bots');
        const sheetName = `${clientId}_Chats`;
        const newFile = await this.drive.files.create({
            resource: {
                name: sheetName,
                mimeType: 'application/vnd.google-apps.spreadsheet',
                parents: [folderId]
            },
            fields: 'id'
        });

        const spreadsheetId = newFile.data.id;
        this.spreadsheetIds[clientId] = spreadsheetId;

        const spreadsheet = await this.sheets.spreadsheets.get({ spreadsheetId });
        const defaultSheetId = spreadsheet.data.sheets[0].properties.sheetId;
        const sheetTitle = this._sanitizeSheetTitle(`${clientId}_Chats`);

        await this.sheets.spreadsheets.batchUpdate({
            spreadsheetId,
            requestBody: {
                requests: [{
                    updateSheetProperties: {
                        properties: { sheetId: defaultSheetId, title: sheetTitle },
                        fields: 'title'
                    }
                }]
            }
        });

        this.sheetMeta[clientId] = { spreadsheetId, sheetId: defaultSheetId, sheetTitle };

        await this.sheets.spreadsheets.values.update({
            spreadsheetId,
            range: `${sheetTitle}!A1:D1`,
            valueInputOption: 'RAW',
            requestBody: { values: [HEADERS] }
        });

        await this.sheets.spreadsheets.batchUpdate({
            spreadsheetId,
            requestBody: {
                requests: [
                    {
                        repeatCell: {
                            range: { sheetId: defaultSheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 4 },
                            cell: {
                                userEnteredFormat: {
                                    backgroundColor: { red: 0, green: 188 / 255, blue: 125 / 255 },
                                    textFormat: { bold: true, foregroundColor: { red: 1, green: 1, blue: 1 } }
                                }
                            },
                            fields: 'userEnteredFormat(backgroundColor,textFormat)'
                        }
                    },
                    {
                        updateDimensionProperties: {
                            range: { sheetId: defaultSheetId, dimension: 'COLUMNS', startIndex: 0, endIndex: 4 },
                            properties: { pixelSize: 180 },
                            fields: 'pixelSize'
                        }
                    },
                    {
                        updateDimensionProperties: {
                            range: { sheetId: defaultSheetId, dimension: 'COLUMNS', startIndex: 3, endIndex: 4 },
                            properties: { pixelSize: 700 },
                            fields: 'pixelSize'
                        }
                    }
                ]
            }
        });

        if (process.env.ADMIN_EMAIL) {
            try {
                await this.drive.permissions.create({
                    fileId: spreadsheetId,
                    resource: { role: 'writer', type: 'user', emailAddress: process.env.ADMIN_EMAIL }
                });
            } catch (e) {
                console.warn('[ChatArchiveService] No se pudo compartir con admin:', e.message);
            }
        }

        return spreadsheetId;
    }

    async deleteChatSpreadsheet(clientId) {
        try {
            const spreadsheetId = await this.getChatSpreadsheetId(clientId);
            if (!spreadsheetId) return false;
            await this.drive.files.delete({ fileId: spreadsheetId });
            delete this.spreadsheetIds[clientId];
            delete this.sheetMeta[clientId];
            return true;
        } catch (e) {
            console.error('[ChatArchiveService] Error borrando planilla:', e.message);
            return false;
        }
    }

    async flush() {
        if (this.flushing || this.buffer.size === 0) return;
        this.flushing = true;
        try {
            const byClient = new Map();
            for (const [key, entry] of this.buffer.entries()) {
                let list = byClient.get(entry.clientId);
                if (!list) {
                    list = [];
                    byClient.set(entry.clientId, list);
                }
                list.push({ key, entry });
            }

            for (const [clientId, items] of byClient.entries()) {
                const habilitado = await this.isEnabled(clientId);
                if (!habilitado) {
                    for (const { key } of items) this.buffer.delete(key);
                    continue;
                }
                try {
                    const meta = await this._getMeta(clientId) || await this.createChatSpreadsheet(clientId);
                    const range = await this.sheets.spreadsheets.values.get({
                        spreadsheetId: meta.spreadsheetId,
                        range: `${meta.sheetTitle}!A2:D`
                    });
                    const rows = range.data.values || [];

                    for (const { key, entry } of items) {
                        const idx = rows.findIndex(r => r[0] === entry.fecha && String(r[1] || '') === entry.phone);
                        const newLines = entry.lines.join('\n');
                        if (idx >= 0) {
                            const rowNumber = idx + 2;
                            const existing = rows[idx][3] ? `${rows[idx][3]}\n` : '';
                            const nombre = String(rows[idx][2] || '').trim() || entry.nombre;
                            await this.sheets.spreadsheets.values.update({
                                spreadsheetId: meta.spreadsheetId,
                                range: `${meta.sheetTitle}!C${rowNumber}:D${rowNumber}`,
                                valueInputOption: 'RAW',
                                requestBody: { values: [[nombre, existing + newLines]] }
                            });
                            rows[idx][2] = nombre;
                            rows[idx][3] = existing + newLines;
                        } else {
                            await this.sheets.spreadsheets.batchUpdate({
                                spreadsheetId: meta.spreadsheetId,
                                requestBody: {
                                    requests: [{
                                        insertDimension: {
                                            range: { sheetId: meta.sheetId, dimension: 'ROWS', startIndex: 1, endIndex: 2 },
                                            inheritFromBefore: false
                                        }
                                    }]
                                }
                            });
                            await this.sheets.spreadsheets.values.update({
                                spreadsheetId: meta.spreadsheetId,
                                range: `${meta.sheetTitle}!A2:D2`,
                                valueInputOption: 'RAW',
                                requestBody: { values: [[entry.fecha, entry.phone, entry.nombre, newLines]] }
                            });
                            rows.unshift([entry.fecha, entry.phone, entry.nombre, newLines]);
                        }
                        this.buffer.delete(key);
                    }
                } catch (err) {
                    console.error(`[ChatArchiveService] Error guardando chats de ${clientId}:`, err.message);
                    delete this.spreadsheetIds[clientId];
                    delete this.sheetMeta[clientId];
                }
            }
        } finally {
            this.flushing = false;
        }
    }

    async cleanupOldRows() {
        try {
            const driveService = require('./googleDriveService');
            const folderId = await driveService.getOrCreateFolder('bots');
            const response = await this.drive.files.list({
                q: `'${folderId}' in parents and name contains '_Chats' and mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false`,
                fields: 'files(id, name)'
            });
            const cutoff = new Date();
            cutoff.setDate(cutoff.getDate() - RETENTION_DAYS);
            const cutoffKey = this._dateKey(cutoff);

            for (const file of response.data.files || []) {
                try {
                    const spreadsheet = await this.sheets.spreadsheets.get({ spreadsheetId: file.id });
                    const sheet = spreadsheet.data.sheets[0];
                    const sheetId = sheet.properties.sheetId;
                    const sheetTitle = sheet.properties.title;
                    const range = await this.sheets.spreadsheets.values.get({
                        spreadsheetId: file.id,
                        range: `${sheetTitle}!A2:A`
                    });
                    const rows = range.data.values || [];
                    const toDelete = [];
                    for (let i = 0; i < rows.length; i++) {
                        const fecha = String(rows[i][0] || '').trim();
                        if (/^\d{4}-\d{2}-\d{2}$/.test(fecha) && fecha < cutoffKey) {
                            toDelete.push(i + 1);
                        }
                    }
                    if (toDelete.length === 0) continue;

                    const ranges = [];
                    let start = toDelete[0];
                    let end = toDelete[0];
                    for (let i = 1; i <= toDelete.length; i++) {
                        if (i < toDelete.length && toDelete[i] === end + 1) {
                            end = toDelete[i];
                        } else {
                            ranges.push({ startIndex: start, endIndex: end + 1 });
                            if (i < toDelete.length) start = end = toDelete[i];
                        }
                    }
                    await this.sheets.spreadsheets.batchUpdate({
                        spreadsheetId: file.id,
                        requestBody: {
                            requests: ranges.reverse().map(r => ({
                                deleteDimension: {
                                    range: { sheetId, dimension: 'ROWS', startIndex: r.startIndex, endIndex: r.endIndex }
                                }
                            }))
                        }
                    });
                    console.log(`[ChatArchiveService] Borradas ${toDelete.length} filas antiguas de ${file.name}`);
                } catch (err) {
                    console.error(`[ChatArchiveService] Error limpiando ${file.name}:`, err.message);
                }
            }
        } catch (err) {
            console.error('[ChatArchiveService] Error en limpieza de chats antiguos:', err.message);
        }
    }

    start() {
        if (this.started) return;
        this.started = true;
        setInterval(() => { this.flush().catch(() => {}); }, FLUSH_INTERVAL_MS);
        setInterval(() => { this.cleanupOldRows().catch(() => {}); }, CLEANUP_INTERVAL_MS).unref?.();
        setTimeout(() => { this.cleanupOldRows().catch(() => {}); }, 60000).unref?.();
    }
}

module.exports = new ChatArchiveService();
