const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const dgram = require('dgram');
const mediaManager = require('./mediaManager');

let QRCode = null;
try {
    QRCode = require('qrcode');
} catch {}

const config = mediaManager.cargarConfiguracion();
const PORT = config.puerto || 8000;
const HOST = '0.0.0.0';
const ITEMS_PER_PAGE = config.videos_por_pagina || 30;

const STATIC_MIME = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8'
};

let cachedNetworkInfo = { urls: [], primaryUrl: `http://localhost:${PORT}`, qrSvg: '' };

function detectarIpPorRutaUdp(targetHost) {
    return new Promise((resolve) => {
        const socket = dgram.createSocket('udp4');
        const limpiar = (ip) => {
            try { socket.close(); } catch {}
            resolve(ip);
        };
        socket.once('error', () => limpiar(null));
        socket.connect(80, targetHost, () => {
            try {
                const addr = socket.address().address;
                limpiar(addr && addr !== '127.0.0.1' && addr !== '0.0.0.0' ? addr : null);
            } catch {
                limpiar(null);
            }
        });
    });
}

async function obtenerIpsRedLocal() {
    const ips = new Set();

    try {
        const nets = os.networkInterfaces();
        for (const lista of Object.values(nets)) {
            if (!lista) continue;
            for (const net of lista) {
                const esIpv4 = net.family === 'IPv4' || net.family === 4;
                if (esIpv4 && !net.internal && !net.address.startsWith('169.254.')) {
                    ips.add(net.address);
                }
            }
        }
    } catch {}

    for (const probe of ['192.168.1.1', '192.168.43.1', '8.8.8.8', '10.0.0.1']) {
        const ip = await detectarIpPorRutaUdp(probe);
        if (ip) ips.add(ip);
    }

    return [...ips].sort((a, b) => {
        const score = (ip) => ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : 2;
        return score(a) - score(b);
    });
}

function leerJsonBody(req) {
    return new Promise((resolve, reject) => {
        let raw = '';
        req.on('data', chunk => {
            raw += chunk;
            if (raw.length > 1e5) req.destroy();
        });
        req.on('end', () => {
            try {
                resolve(raw ? JSON.parse(raw) : {});
            } catch (e) {
                reject(e);
            }
        });
        req.on('error', reject);
    });
}

function leerBinaryBody(req, maxBytes = 600 * 1024) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        req.on('data', chunk => {
            total += chunk.length;
            if (total > maxBytes) {
                req.destroy();
                return reject(new Error(' Miniatura demasiado grande'));
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

function responderJson(res, status, payload) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
}

function servirEstatico(res, fileName) {
    const filePath = path.join(__dirname, 'public', fileName);
    if (!fs.existsSync(filePath)) {
        res.writeHead(404);
        return res.end('Archivo estático no encontrado');
    }
    const ext = path.extname(fileName).toLowerCase();
    res.writeHead(200, { 'Content-Type': STATIC_MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    try {
        if (pathname === '/' || pathname === '/index.html') return servirEstatico(res, 'index.html');
        if (pathname === '/style.css') return servirEstatico(res, 'style.css');
        if (pathname === '/app.js') return servirEstatico(res, 'app.js');

        if (pathname === '/api/info' && req.method === 'GET') {
            const contadores = await mediaManager.obtenerResumenContadores(config);
            return responderJson(res, 200, {
                ...cachedNetworkInfo,
                ...contadores
            });
        }

        if (pathname === '/api/explorar' && req.method === 'GET') {
            const dir = parsedUrl.searchParams.get('dir') || '';
            const page = Math.max(1, parseInt(parsedUrl.searchParams.get('page'), 10) || 1);
            const mode = parsedUrl.searchParams.get('mode') || 'normal';
            const type = parsedUrl.searchParams.get('type') || 'all';

            let resultado;
            if (mode === 'favorites') {
                resultado = await mediaManager.listarFavoritos(config, page, ITEMS_PER_PAGE, type);
            } else if (mode === 'trash') {
                resultado = await mediaManager.listarPapelera(config, page, ITEMS_PER_PAGE, type);
            } else {
                resultado = await mediaManager.explorarDirectorio(config, dir, page, ITEMS_PER_PAGE, type);
            }
            return responderJson(res, 200, resultado);
        }

        if (pathname === '/api/favorito' && req.method === 'POST') {
            const body = await leerJsonBody(req);
            const data = await mediaManager.toggleFavorito(config, body.rutaVirtual);
            return responderJson(res, 200, data);
        }

        if (pathname === '/api/trash/mover' && req.method === 'POST') {
            const body = await leerJsonBody(req);
            const data = await mediaManager.moverAPapelera(config, body.rutaVirtual);
            return responderJson(res, 200, data);
        }

        if (pathname === '/api/trash/restaurar' && req.method === 'POST') {
            const body = await leerJsonBody(req);
            const data = await mediaManager.restaurarDePapelera(config, body.trashId);
            return responderJson(res, 200, data);
        }

        // Servir miniatura rápida desde caché / FFmpeg
        if (pathname === '/thumb' && req.method === 'GET') {
            const fileParam = parsedUrl.searchParams.get('file');
            const isTrash = parsedUrl.searchParams.get('trash') === '1';
            return await mediaManager.servirMiniatura(config, fileParam, isTrash, req, res);
        }

        // Guardar miniatura generada por el navegador en el caché del servidor
        if (pathname === '/api/thumb' && req.method === 'POST') {
            const fileParam = parsedUrl.searchParams.get('file');
            const isTrash = parsedUrl.searchParams.get('trash') === '1';
            const buffer = await leerBinaryBody(req);
            const ok = await mediaManager.guardarMiniaturaCliente(config, fileParam, isTrash, buffer);
            return responderJson(res, ok ? 200 : 400, { ok });
        }

        if ((pathname === '/media' || pathname === '/stream') && req.method === 'GET') {
            const fileParam = parsedUrl.searchParams.get('file') || parsedUrl.searchParams.get('video');
            const isTrash = parsedUrl.searchParams.get('trash') === '1';
            return await mediaManager.hacerStreaming(config, fileParam, isTrash, req, res);
        }

        res.writeHead(404);
        res.end('No encontrado');
    } catch (err) {
        responderJson(res, 400, { error: err.message || 'Error interno' });
    }
});

server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

server.listen(PORT, HOST, async () => {
    const ips = await obtenerIpsRedLocal();
    const urls = ips.map(ip => `http://${ip}:${PORT}`);
    const primaryUrl = urls[0] || `http://localhost:${PORT}`;

    let qrSvg = '';
    if (QRCode) {
        qrSvg = await QRCode.toString(primaryUrl, {
            type: 'svg',
            margin: 1,
            color: { dark: '#1e2025', light: '#ffffff' }
        });
    }

    cachedNetworkInfo = { urls, primaryUrl, qrSvg };

    console.log('\n================================================');
    console.log('  FastMedia listo');
    console.log(`  Local:      http://localhost:${PORT}`);
    if (urls.length > 0) {
        urls.forEach(u => console.log(`  Red Wi-Fi:  ${u}`));
    }
    setTimeout(() => {
        console.log(`  Miniaturas: ${mediaManager.tieneFfmpeg() ? 'FFmpeg Turbo activo' : 'Modo navegador + caché en disco'}`);
    }, 350);
    console.log('================================================\n');

    if (QRCode && urls.length > 0) {
        const qrTerminal = await QRCode.toString(primaryUrl, { type: 'terminal', small: true });
        console.log('Escanea este QR con tu móvil para entrar directo:\n');
        console.log(qrTerminal);
    }
});
