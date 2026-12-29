const { google } = require('googleapis');
const GoogleAuthBase = require('./googleAuthBase');

const GREEN_RGB = { red: 0, green: 188 / 255, blue: 125 / 255 };
const MAX_DATA_ROWS = 2000;
const PEDIDOS_HEADERS = ['Fecha/Hora', 'WhatsApp', 'Nombre', 'Localidad', 'DNI', 'Codigo Postal', 'Direccion', 'Pedido', 'Estado', 'Notas'];
const PEDIDOS_HEADERS_LEGACY = ['Fecha/Hora', 'WhatsApp', 'Items', 'Total', 'Datos del Cliente'];

class OrderService extends GoogleAuthBase {
    constructor() {
        super();
        this.spreadsheetIds = {};
        this.sheetIds = {};
    }

    get sheets() {
        return google.sheets({ version: 'v4', auth: this.getAuthClient() });
    }

    get drive() {
        return google.drive({ version: 'v3', auth: this.getAuthClient() });
    }

    async _getOrInitSheetMeta(clientId) {
        if (this.sheetIds[clientId]) return this.sheetIds[clientId];

        const spreadsheetId = this.spreadsheetIds[clientId] || await this.getPedidosSpreadsheetId(clientId);
        if (!spreadsheetId) return null;

        const spreadsheet = await this.sheets.spreadsheets.get({ spreadsheetId });
        const sheet = spreadsheet.data.sheets[0];
        const meta = {
            spreadsheetId,
            sheetId: sheet.properties.sheetId,
            sheetTitle: sheet.properties.title,
        };
        this.sheetIds[clientId] = meta;
        return meta;
    }

    async getPedidosSpreadsheetId(clientId) {
        if (this.spreadsheetIds[clientId]) return this.spreadsheetIds[clientId];

        const driveService = require('./googleDriveService');
        const folderId = await driveService.getOrCreateFolder('bots');
        const sheetName = `${clientId}_Pedidos`;

        const response = await this.drive.files.list({
            q: `name = '${sheetName}' and mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false and '${folderId}' in parents`,
            fields: 'files(id, name)',
        });

        if (response.data.files.length > 0) {
            this.spreadsheetIds[clientId] = response.data.files[0].id;
        }

        return this.spreadsheetIds[clientId] || null;
    }

    async createPedidosSpreadsheet(clientId) {
        const existingId = await this.getPedidosSpreadsheetId(clientId);
        if (existingId) return existingId;

        const driveService = require('./googleDriveService');
        const folderId = await driveService.getOrCreateFolder('bots');
        const sheetName = `${clientId}_Pedidos`;

        const newFile = await this.drive.files.create({
            resource: {
                name: sheetName,
                mimeType: 'application/vnd.google-apps.spreadsheet',
                parents: [folderId],
            },
            fields: 'id',
        });

        const spreadsheetId = newFile.data.id;
        this.spreadsheetIds[clientId] = spreadsheetId;

        const spreadsheet = await this.sheets.spreadsheets.get({ spreadsheetId });
        const defaultSheetId = spreadsheet.data.sheets[0].properties.sheetId;
        const sheetTitle = this._sanitizeSheetTitle(clientId);

        await this.sheets.spreadsheets.batchUpdate({
            spreadsheetId,
            requestBody: {
                requests: [
                    {
                        updateSheetProperties: {
                            properties: {
                                sheetId: defaultSheetId,
                                title: sheetTitle,
                            },
                            fields: 'title',
                        },
                    },
                ],
            },
        });

        this.sheetIds[clientId] = { spreadsheetId, sheetId: defaultSheetId, sheetTitle };

        await this.sheets.spreadsheets.values.update({
            spreadsheetId,
            range: `${sheetTitle}!A1:E1`,
            valueInputOption: 'USER_ENTERED',
            requestBody: {
                values: [['Fecha/Hora', 'WhatsApp', 'Items', 'Total', 'Datos del Cliente']],
            },
        });

        await this._applyFormatting(spreadsheetId, defaultSheetId, sheetTitle);

        try {
            await this.drive.permissions.create({
                fileId: spreadsheetId,
                resource: {
                    role: 'writer',
                    type: 'anyone',
                },
            });
        } catch (e) {
            console.warn('[OrderService] No se pudo hacer público el Pedidos:', e.message);
        }

        if (process.env.ADMIN_EMAIL) {
            try {
                await this.drive.permissions.create({
                    fileId: spreadsheetId,
                    resource: {
                        role: 'writer',
                        type: 'user',
                        emailAddress: process.env.ADMIN_EMAIL,
                    },
                });
            } catch (e) {
                console.warn('[OrderService] No se pudo compartir Pedidos con admin:', e.message);
            }
        }

        return spreadsheetId;
    }

    async _applyFormatting(spreadsheetId, sheetId, sheetTitle) {
        await this.sheets.spreadsheets.batchUpdate({
            spreadsheetId,
            requestBody: {
                requests: [
                    {
                        repeatCell: {
                            range: {
                                sheetId,
                                startRowIndex: 0,
                                endRowIndex: 1,
                                startColumnIndex: 0,
                                endColumnIndex: 5,
                            },
                            cell: {
                                userEnteredFormat: {
                                    backgroundColor: GREEN_RGB,
                                    textFormat: {
                                        bold: true,
                                        foregroundColor: { red: 0, green: 0, blue: 0 },
                                    },
                                    horizontalAlignment: 'CENTER',
                                },
                            },
                            fields: 'userEnteredFormat(backgroundColor,textFormat,horizontalAlignment)',
                        },
                    },
                    {
                        addBanding: {
                            bandedRange: {
                                range: {
                                    sheetId,
                                    startRowIndex: 0,
                                    endRowIndex: MAX_DATA_ROWS,
                                    startColumnIndex: 0,
                                    endColumnIndex: 5,
                                },
                                rowProperties: {
                                    headerColor: GREEN_RGB,
                                    firstBandColor: { red: 1, green: 1, blue: 1 },
                                    secondBandColor: { red: 245 / 255, green: 245 / 255, blue: 245 / 255 },
                                },
                            },
                        },
                    },
                    {
                        updateBorders: {
                            range: {
                                sheetId,
                                startRowIndex: 0,
                                endRowIndex: MAX_DATA_ROWS,
                                startColumnIndex: 0,
                                endColumnIndex: 5,
                            },
                            top: { style: 'SOLID', color: { red: 0.8, green: 0.8, blue: 0.8 } },
                            bottom: { style: 'SOLID', color: { red: 0.8, green: 0.8, blue: 0.8 } },
                            left: { style: 'SOLID', color: { red: 0.8, green: 0.8, blue: 0.8 } },
                            right: { style: 'SOLID', color: { red: 0.8, green: 0.8, blue: 0.8 } },
                        },
                    },
                    {
                        updateDimensionProperties: {
                            range: {
                                sheetId,
                                dimension: 'COLUMNS',
                                startIndex: 2,
                                endIndex: 3,
                            },
                            properties: {
                                pixelSize: 250,
                            },
                            fields: 'pixelSize',
                        },
                    },
                    {
                        updateDimensionProperties: {
                            range: {
                                sheetId,
                                dimension: 'COLUMNS',
                                startIndex: 3,
                                endIndex: 4,
                            },
                            properties: {
                                pixelSize: 80,
                            },
                            fields: 'pixelSize',
                        },
                    },
                    {
                        updateDimensionProperties: {
                            range: {
                                sheetId,
                                dimension: 'COLUMNS',
                                startIndex: 4,
                                endIndex: 5,
                            },
                            properties: {
                                pixelSize: 250,
                            },
                            fields: 'pixelSize',
                        },
                    },
                ],
            },
        });
    }

    async deletePedidosSpreadsheet(clientId) {
        const spreadsheetId = this.spreadsheetIds[clientId] || await this.getPedidosSpreadsheetId(clientId);
        if (!spreadsheetId) return false;

        const driveService = require('./googleDriveService');
        const result = await driveService.deleteFile(spreadsheetId);
        delete this.spreadsheetIds[clientId];
        delete this.sheetIds[clientId];
        return result;
    }

    async _ensureHeaders(spreadsheetId, sheetTitle) {
        try {
            const res = await this.sheets.spreadsheets.values.get({ spreadsheetId, range: `${sheetTitle}!A1:J1` });
            const row = (res.data.values && res.data.values[0]) || [];
            const same = PEDIDOS_HEADERS.every((h, i) => String(row[i] || '').trim() === h);
            if (same) return;
            const isEmpty = row.every(c => !String(c || '').trim());
            const isLegacy = PEDIDOS_HEADERS_LEGACY.every((h, i) => String(row[i] || '').trim() === h);
            if (!isEmpty && !isLegacy) return; // no tocar formatos desconocidos
            await this.sheets.spreadsheets.values.update({
                spreadsheetId,
                range: `${sheetTitle}!A1:J1`,
                valueInputOption: 'USER_ENTERED',
                requestBody: { values: [PEDIDOS_HEADERS] }
            });
        } catch (e) {
            console.warn('[OrderService] No se pudieron asegurar headers:', e.message);
        }
    }

    async saveOrder(clientId, jid, items, datos = {}) {
        let spreadsheetId = this.spreadsheetIds[clientId] || await this.getPedidosSpreadsheetId(clientId);
        if (!spreadsheetId) {
            spreadsheetId = await this.createPedidosSpreadsheet(clientId);
        }

        const meta = await this._getOrInitSheetMeta(clientId);
        if (!meta) return;

        const { sheetId, sheetTitle, spreadsheetId: sid } = meta;
        await this._ensureHeaders(sid, sheetTitle);

        const rawPhone = jid ? String(jid).split('@')[0] : 'desconocido';
        const phone = (datos && datos.maskPhone === false) ? rawPhone : this._maskPhone(rawPhone);

        const itemsArr = Array.isArray(items) ? items : [];
        const itemsText = itemsArr.map(item => {
            if (typeof item === 'string') return item;
            const priceStr = item.price > 0 ? ` ($${item.price * item.quantity})` : '';
            return `${item.quantity} x ${item.text}${priceStr}`;
        }).join('\n');

        let total = 0;
        for (const item of itemsArr) {
            if (typeof item === 'object' && item) {
                total += (Number(item.price) || 0) * (Number(item.quantity) || 0);
            }
        }

        const d = new Date();
        const now = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} ${d.getDate()}/${d.getMonth() + 1}/${String(d.getFullYear()).slice(-2)}`;

        const info = (datos && typeof datos === 'object') ? datos : { pedido: String(datos || '') };
        const pedidoTexto = info.pedido || itemsText || '';
        const row = [
            now,
            phone,
            info.nombre || '',
            info.localidad || '',
            info.dni || '',
            info.codigoPostal || info.cp || '',
            info.direccion || '',
            pedidoTexto,
            info.estado || 'Confirmado',
            info.notas || (total > 0 ? `Total: $${total}` : '')
        ];

        try {
            await this.sheets.spreadsheets.batchUpdate({
                spreadsheetId: sid,
                requestBody: {
                    requests: [
                        {
                            insertDimension: {
                                range: {
                                    sheetId,
                                    dimension: 'ROWS',
                                    startIndex: 1,
                                    endIndex: 2,
                                },
                                inheritFromBefore: false,
                            },
                        },
                    ],
                },
            });

            await this.sheets.spreadsheets.values.update({
                spreadsheetId: sid,
                range: `${sheetTitle}!A2:J2`,
                valueInputOption: 'USER_ENTERED',
                requestBody: {
                    values: [row],
                },
            });

            console.log(`[OrderService] Pedido guardado para ${clientId} - Total: $${total}`);
        } catch (error) {
            console.error('[OrderService] Error guardando pedido:', error.message);
        }
    }

    _maskPhone(phone) {
        const cleaned = phone.replace(/^\+/, '');
        const withoutCode = cleaned.slice(3);
        if (withoutCode.length <= 4) return withoutCode;
        const last4 = withoutCode.slice(-4);
        return '*'.repeat(withoutCode.length - 4) + last4;
    }

    _sanitizeSheetTitle(title) {
        return String(title).replace(/[\/\\\?\*\[\]']/g, '_').slice(0, 100);
    }
}

module.exports = new OrderService();
