const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { pipeline } = require('stream');

const STATE_FILE = path.join(__dirname, '.fastmedia-state.json');
const STREAM_CHUNK_SIZE = 512 * 1024; // 512 KB para streaming fluido en red local

const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.m4v']);
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif']);

const MIME_TYPES = {
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.webm': 'video/webm',
    '.mkv': 'video/x-matroska',
    '.mov': 'video/quicktime',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.avif': 'image/avif'
};

// Estado en memoria sincronizado con disco (Favoritos + Papelera sin borrado)
let state = { favorites: [], trash: {} };

function cargarEstadoInicial() {
    try {
        if (fs.existsSync(STATE_FILE)) {
            const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
            state.favorites = Array.isArray(raw.favorites) ? raw.favorites : [];
            state.trash = raw.trash && typeof raw.trash === 'object' ? raw.trash : {};
        }
    } catch (e) {
        console.error('[!] Error leyendo estado inicial, iniciando limpio:', e.message);
    }
}
cargarEstadoInicial();

let guardandoPromesa = Promise.resolve();
function guardarEstado() {
    const tmpFile = STATE_FILE + '.tmp';
    const data = JSON.stringify(state, null, 2);
    guardandoPromesa = guardandoPromesa
        .then(async () => {
            await fsp.writeFile(tmpFile, data, 'utf-8');
            await fsp.rename(tmpFile, STATE_FILE);
        })
        .catch(err => console.error('[!] Error guardando estado:', err.message));
    return guardandoPromesa;
}

function expandirRuta(ruta) {
    if (!ruta) return '';
    if (ruta === '~') return process.env.HOME || process.env.USERPROFILE || ruta;
    if (ruta.startsWith('~/') || ruta.startsWith('~\\')) {
        const home = process.env.HOME || process.env.USERPROFILE || '';
        return path.join(home, ruta.slice(2));
    }
    return ruta;
}

function cargarConfiguracion() {
    const configPath = path.join(__dirname, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    cfg.carpetas_de_videos = (cfg.carpetas_de_videos || []).map(c => path.resolve(expandirRuta(c)));
    return cfg;
}

function detectarTipoArchivo(nombre) {
    const ext = path.extname(nombre).toLowerCase();
    if (VIDEO_EXTS.has(ext)) return 'video';
    if (IMAGE_EXTS.has(ext)) return 'imagen';
    return null;
}

function esSubrutaSegura(basePath, targetPath) {
    const rel = path.relative(basePath, targetPath);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolverRutaDetalles(config, rutaVirtual) {
    if (rutaVirtual === null || rutaVirtual === undefined || rutaVirtual === '') return null;

    const normalizada = String(rutaVirtual).replace(/\\/g, '/');
    const partes = normalizada.split('/').filter(Boolean);
    if (partes.length === 0) return null;

    const rootIndex = parseInt(partes[0], 10);
    if (isNaN(rootIndex) || rootIndex < 0 || rootIndex >= config.carpetas_de_videos.length) {
        return null;
    }

    const rootPath = config.carpetas_de_videos[rootIndex];
    const subPath = partes.slice(1).join('/');
    const fullPath = path.resolve(rootPath, subPath);

    if (!esSubrutaSegura(rootPath, fullPath)) return null;

    // Bloquear acceso directo a la carpeta oculta .trash desde rutas normales
    if (partes.slice(1).some(p => p === '.trash')) return null;

    return {
        rootIndex,
        rootPath,
        subPath,
        fullPath,
        rutaVirtual: partes.join('/')
    };
}

async function obtenerResumenContadores(config) {
    const trashTotal = await contarPapelera(config);
    return {
        favoritesCount: state.favorites.length,
        trashCount: trashTotal
    };
}

async function explorarDirectorio(config, rutaVirtual, pagina, itemsPorPag, tipoFiltro = 'all') {
    const favSet = new Set(state.favorites);
    let rutaEfectiva = rutaVirtual || '';

    // Si solo hay 1 carpeta configurada en config.json, entramos directo sin clic extra
    if (!rutaEfectiva && config.carpetas_de_videos.length === 1) {
        rutaEfectiva = '0';
    }

    const esRaiz = !rutaEfectiva || (rutaEfectiva === '0' && config.carpetas_de_videos.length === 1);

    if (!rutaEfectiva) {
        const raices = config.carpetas_de_videos.map((carpeta, index) => ({
            tipo: 'carpeta',
            nombre: path.basename(carpeta) || carpeta,
            rutaVirtual: String(index),
            esFavorito: false
        }));
        const contadores = await obtenerResumenContadores(config);
        return {
            items: raices,
            hasMore: false,
            total: raices.length,
            currentDir: '',
            isRoot: true,
            ...contadores
        };
    }

    const info = resolverRutaDetalles(config, rutaEfectiva);
    if (!info) {
        return { items: [], hasMore: false, total: 0, currentDir: rutaEfectiva, isRoot: esRaiz };
    }

    let dirents;
    try {
        dirents = await fsp.readdir(info.fullPath, { withFileTypes: true });
    } catch {
        return { items: [], hasMore: false, total: 0, currentDir: info.rutaVirtual, isRoot: esRaiz };
    }

    const promesas = dirents.map(async (dirent) => {
        if (dirent.name.startsWith('.')) return null; // Ocultar .trash y ocultos

        const itemFullPath = path.join(info.fullPath, dirent.name);
        const itemVirtual = `${info.rutaVirtual}/${dirent.name}`;

        try {
            const stat = await fsp.stat(itemFullPath);
            if (stat.isDirectory()) {
                if (tipoFiltro !== 'all') return null;
                return {
                    tipo: 'carpeta',
                    nombre: dirent.name,
                    rutaVirtual: itemVirtual,
                    esFavorito: false,
                    fecha: stat.mtimeMs
                };
            }

            if (stat.isFile()) {
                const tipo = detectarTipoArchivo(dirent.name);
                if (!tipo) return null;
                if (tipoFiltro === 'video' && tipo !== 'video') return null;
                if (tipoFiltro === 'image' && tipo !== 'imagen') return null;

                return {
                    tipo,
                    nombre: dirent.name,
                    rutaVirtual: itemVirtual,
                    esFavorito: favSet.has(itemVirtual),
                    tamano: stat.size,
                    fecha: stat.mtimeMs
                };
            }
        } catch {
            return null;
        }
        return null;
    });

    const todos = (await Promise.all(promesas)).filter(Boolean);

    // Orden: 1° Favoritos arriba, 2° Carpetas, 3° Más recientes primero
    todos.sort((a, b) => {
        if (a.esFavorito !== b.esFavorito) return a.esFavorito ? -1 : 1;
        if (a.tipo === 'carpeta' && b.tipo !== 'carpeta') return -1;
        if (a.tipo !== 'carpeta' && b.tipo === 'carpeta') return 1;
        return (b.fecha || 0) - (a.fecha || 0);
    });

    const inicio = (pagina - 1) * itemsPorPag;
    const paginados = todos.slice(inicio, inicio + itemsPorPag);
    const contadores = await obtenerResumenContadores(config);

    return {
        items: paginados,
        hasMore: inicio + itemsPorPag < todos.length,
        total: todos.length,
        currentDir: info.rutaVirtual,
        isRoot: esRaiz,
        ...contadores
    };
}

async function listarFavoritos(config, pagina, itemsPorPag, tipoFiltro = 'all') {
    const rutas = [...state.favorites].reverse();
    const validos = [];
    const rutasExistentes = new Set();

    for (const rv of state.favorites) {
        const info = resolverRutaDetalles(config, rv);
        if (!info) continue;
        try {
            const stat = await fsp.stat(info.fullPath);
            if (stat.isFile()) {
                rutasExistentes.add(info.rutaVirtual);
            }
        } catch {
            // Si fue movido fuera de la app, no mostrar roto
        }
    }

    for (const rv of rutas) {
        if (!rutasExistentes.has(rv)) continue;
        const info = resolverRutaDetalles(config, rv);
        const nombre = path.basename(info.fullPath);
        const tipo = detectarTipoArchivo(nombre);
        if (!tipo) continue;
        if (tipoFiltro === 'video' && tipo !== 'video') continue;
        if (tipoFiltro === 'image' && tipo !== 'imagen') continue;

        const stat = await fsp.stat(info.fullPath);
        validos.push({
            tipo,
            nombre,
            rutaVirtual: info.rutaVirtual,
            esFavorito: true,
            tamano: stat.size,
            fecha: stat.mtimeMs
        });
    }

    const inicio = (pagina - 1) * itemsPorPag;
    const contadores = await obtenerResumenContadores(config);

    return {
        items: validos.slice(inicio, inicio + itemsPorPag),
        hasMore: inicio + itemsPorPag < validos.length,
        total: validos.length,
        currentDir: '',
        isRoot: true,
        ...contadores
    };
}

async function contarPapelera(config) {
    let total = 0;
    for (let i = 0; i < config.carpetas_de_videos.length; i++) {
        const trashDir = path.join(config.carpetas_de_videos[i], '.trash');
        try {
            const files = await fsp.readdir(trashDir);
            for (const f of files) {
                if (detectarTipoArchivo(f)) total++;
            }
        } catch {
            // Aún no existe .trash en esta raíz
        }
    }
    return total;
}

async function listarPapelera(config, pagina, itemsPorPag, tipoFiltro = 'all') {
    const items = [];

    for (let rootIndex = 0; rootIndex < config.carpetas_de_videos.length; rootIndex++) {
        const trashDir = path.join(config.carpetas_de_videos[rootIndex], '.trash');
        let files = [];
        try {
            files = await fsp.readdir(trashDir);
        } catch {
            continue;
        }

        for (const fileName of files) {
            const tipo = detectarTipoArchivo(fileName);
            if (!tipo) continue;
            if (tipoFiltro === 'video' && tipo !== 'video') continue;
            if (tipoFiltro === 'image' && tipo !== 'imagen') continue;

            const fullPath = path.join(trashDir, fileName);
            try {
                const stat = await fsp.stat(fullPath);
                if (!stat.isFile()) continue;

                const trashId = `${rootIndex}::${fileName}`;
                const meta = state.trash[trashId];

                items.push({
                    tipo,
                    nombre: meta ? meta.originalName : fileName,
                    rutaVirtual: trashId,
                    trashId,
                    origen: meta ? meta.originalSubPath : fileName,
                    esPapelera: true,
                    esFavorito: false,
                    tamano: stat.size,
                    fecha: meta ? meta.trashedAt : stat.mtimeMs
                });
            } catch {
                // Ignorar errores de lectura aislados
            }
        }
    }

    items.sort((a, b) => (b.fecha || 0) - (a.fecha || 0));
    const inicio = (pagina - 1) * itemsPorPag;

    return {
        items: items.slice(inicio, inicio + itemsPorPag),
        hasMore: inicio + itemsPorPag < items.length,
        total: items.length,
        currentDir: '',
        isRoot: true,
        favoritesCount: state.favorites.length,
        trashCount: items.length
    };
}

async function toggleFavorito(config, rutaVirtual) {
    const info = resolverRutaDetalles(config, rutaVirtual);
    if (!info || !info.subPath) {
        throw new Error('Ruta inválida');
    }

    const idx = state.favorites.indexOf(info.rutaVirtual);
    let esFavorito;
    if (idx >= 0) {
        state.favorites.splice(idx, 1);
        esFavorito = false;
    } else {
        state.favorites.push(info.rutaVirtual);
        esFavorito = true;
    }

    await guardarEstado();
    return { esFavorito, favoritesCount: state.favorites.length };
}

async function resolverDestinoUnico(dir, nombreOriginal) {
    const ext = path.extname(nombreOriginal);
    const base = path.basename(nombreOriginal, ext);
    let candidato = path.join(dir, nombreOriginal);
    let contador = 1;

    while (true) {
        try {
            await fsp.access(candidato);
            candidato = path.join(dir, `${base} (${contador})${ext}`);
            contador++;
        } catch {
            return candidato;
        }
    }
}

// Mueve a .trash sin eliminar jamás ningún archivo
async function moverAPapelera(config, rutaVirtual) {
    const info = resolverRutaDetalles(config, rutaVirtual);
    if (!info || !info.subPath) {
        throw new Error('Archivo inválido');
    }

    const stat = await fsp.stat(info.fullPath);
    if (!stat.isFile()) {
        throw new Error('Solo se pueden mover archivos multimedia a la papelera');
    }

    const trashDir = path.join(info.rootPath, '.trash');
    await fsp.mkdir(trashDir, { recursive: true });

    const originalName = path.basename(info.fullPath);
    const trashFileName = `${Date.now()}_${originalName}`;
    const destinoTrash = path.join(trashDir, trashFileName);

    await fsp.rename(info.fullPath, destinoTrash);

    const favIdx = state.favorites.indexOf(info.rutaVirtual);
    const wasFavorite = favIdx >= 0;
    if (wasFavorite) {
        state.favorites.splice(favIdx, 1);
    }

    const trashId = `${info.rootIndex}::${trashFileName}`;
    state.trash[trashId] = {
        rootIndex: info.rootIndex,
        trashFileName,
        originalSubPath: info.subPath,
        originalName,
        wasFavorite,
        trashedAt: Date.now()
    };

    await guardarEstado();
    const contadores = await obtenerResumenContadores(config);
    return { ok: true, ...contadores };
}

// Devuelve el archivo desde .trash a su carpeta original sin sobrescribir nada
async function restaurarDePapelera(config, trashId) {
    if (!trashId || !String(trashId).includes('::')) {
        throw new Error('Identificador de papelera inválido');
    }

    const sepIdx = trashId.indexOf('::');
    const rootIndex = parseInt(trashId.slice(0, sepIdx), 10);
    const trashFileName = path.basename(trashId.slice(sepIdx + 2));

    if (isNaN(rootIndex) || rootIndex < 0 || rootIndex >= config.carpetas_de_videos.length) {
        throw new Error('Raíz no encontrada');
    }

    const rootPath = config.carpetas_de_videos[rootIndex];
    const sourceTrashPath = path.join(rootPath, '.trash', trashFileName);

    await fsp.access(sourceTrashPath);

    const meta = state.trash[trashId];
    const subPathRel = meta && meta.originalSubPath ? meta.originalSubPath : trashFileName;
    let targetFull = path.resolve(rootPath, subPathRel);

    if (!esSubrutaSegura(rootPath, targetFull)) {
        targetFull = path.join(rootPath, meta ? meta.originalName : trashFileName);
    }

    const targetDir = path.dirname(targetFull);
    await fsp.mkdir(targetDir, { recursive: true });

    const finalTarget = await resolverDestinoUnico(targetDir, path.basename(targetFull));
    await fsp.rename(sourceTrashPath, finalTarget);

    const relRestored = path.relative(rootPath, finalTarget).split(path.sep).join('/');
    const restoredVirtual = `${rootIndex}/${relRestored}`;

    if (meta && meta.wasFavorite && !state.favorites.includes(restoredVirtual)) {
        state.favorites.push(restoredVirtual);
    }

    delete state.trash[trashId];
    await guardarEstado();

    const contadores = await obtenerResumenContadores(config);
    return { ok: true, restoredTo: restoredVirtual, ...contadores };
}

function resolverArchivoParaStream(config, fileParam, isTrash) {
    if (!fileParam) return null;

    if (isTrash) {
        const sepIdx = fileParam.indexOf('::');
        if (sepIdx < 0) return null;
        const rootIndex = parseInt(fileParam.slice(0, sepIdx), 10);
        const trashFileName = path.basename(fileParam.slice(sepIdx + 2));
        if (isNaN(rootIndex) || rootIndex < 0 || rootIndex >= config.carpetas_de_videos.length) {
            return null;
        }
        const trashDir = path.join(config.carpetas_de_videos[rootIndex], '.trash');
        const fullPath = path.resolve(trashDir, trashFileName);
        return esSubrutaSegura(trashDir, fullPath) ? fullPath : null;
    }

    const info = resolverRutaDetalles(config, fileParam);
    return info ? info.fullPath : null;
}

async function hacerStreaming(config, fileParam, isTrash, req, res) {
    const filePath = resolverArchivoParaStream(config, fileParam, isTrash);
    if (!filePath) {
        res.writeHead(404);
        return res.end('No encontrado');
    }

    let stat;
    try {
        stat = await fsp.stat(filePath);
        if (!stat.isFile()) throw new Error('No es archivo');
    } catch {
        res.writeHead(404);
        return res.end('No encontrado');
    }

    // Desactivar algoritmo de Nagle para respuesta inmediata en Wi-Fi al adelantar/deslizar
    if (req.socket) {
        req.socket.setNoDelay(true);
    }

    const fileSize = stat.size;
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const etag = `"${fileSize}-${Math.floor(stat.mtimeMs)}"`;
    const range = req.headers.range;

    if (range) {
        const parts = range.replace(/bytes=/, '').split('-');
        const start = parseInt(parts[0], 10);
        const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;

        if (isNaN(start) || isNaN(end) || start >= fileSize || start > end || start < 0) {
            res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
            return res.end();
        }

        const contentLength = (end - start) + 1;
        res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${fileSize}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': contentLength,
            'Content-Type': contentType,
            'ETag': etag,
            'Cache-Control': 'public, max-age=3600'
        });

        const stream = fs.createReadStream(filePath, {
            start,
            end,
            highWaterMark: STREAM_CHUNK_SIZE
        });

        pipeline(stream, res, () => {});
    } else {
        if (req.headers['if-none-match'] === etag) {
            res.writeHead(304);
            return res.end();
        }

        res.writeHead(200, {
            'Content-Length': fileSize,
            'Accept-Ranges': 'bytes',
            'Content-Type': contentType,
            'ETag': etag,
            'Cache-Control': 'public, max-age=86400'
        });

        const stream = fs.createReadStream(filePath, { highWaterMark: STREAM_CHUNK_SIZE });
        pipeline(stream, res, () => {});
    }
}

module.exports = {
    cargarConfiguracion,
    explorarDirectorio,
    listarFavoritos,
    listarPapelera,
    toggleFavorito,
    moverAPapelera,
    restaurarDePapelera,
    obtenerResumenContadores,
    hacerStreaming
};
