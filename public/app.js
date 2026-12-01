let currentMode = 'normal'; // 'normal' | 'favorites' | 'trash'
let currentType = 'all';    // 'all' | 'video' | 'image'
let rutaActual = '';
let historialRutas = [];

let paginaActual = 1;
let cargando = false;
let hayMas = true;

// Lista de medios reproducibles actualmente cargados (videos + imágenes)
let playlist = [];
let indiceActual = -1;
let visorAbierto = false;
let autoPasar = localStorage.getItem('fastmedia_autopasar') !== '0';
let fillScreen = false;

const svgCarpeta = `<svg viewBox="0 0 24 24" class="icono-carpeta"><path d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg>`;

const grid = document.getElementById('grid');
const sentinel = document.getElementById('scrollSentinel');
const mainScroll = document.getElementById('mainScroll');
const viewer = document.getElementById('viewer');
const mediaTrack = document.getElementById('mediaTrack');
const swipeHint = document.getElementById('swipeHint');

// ================================
// GENERADOR DE MINIATURAS DE VIDEO (1 POR 1, CERO SATURACIÓN)
// ================================
const thumbCache = new Map();
const thumbQueue = [];
let generandoThumb = false;
const thumbVideo = document.createElement('video');
thumbVideo.muted = true;
thumbVideo.playsInline = true;
thumbVideo.preload = 'metadata';
const thumbCanvas = document.createElement('canvas');

const thumbObserver = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
        if (!entry.isIntersecting) return;
        const img = entry.target;
        thumbObserver.unobserve(img);
        const mediaUrl = img.dataset.videoThumb;
        if (!mediaUrl) return;

        if (thumbCache.has(mediaUrl)) {
            img.src = thumbCache.get(mediaUrl);
            img.classList.remove('hidden');
            return;
        }
        thumbQueue.push({ img, mediaUrl });
        procesarColaThumbs();
    });
}, { root: mainScroll, rootMargin: '150px' });

function abortarThumbActual() {
    thumbVideo.pause();
    thumbVideo.removeAttribute('src');
    thumbVideo.load();
}

function procesarColaThumbs() {
    if (generandoThumb || visorAbierto || thumbQueue.length === 0) return;

    const tarea = thumbQueue.shift();
    if (!document.body.contains(tarea.img)) {
        procesarColaThumbs();
        return;
    }

    generandoThumb = true;

    const finalizar = (dataUrl) => {
        thumbVideo.onloadedmetadata = null;
        thumbVideo.onseeked = null;
        thumbVideo.onerror = null;
        clearTimeout(timer);
        abortarThumbActual();

        if (dataUrl) {
            thumbCache.set(tarea.mediaUrl, dataUrl);
            tarea.img.src = dataUrl;
            tarea.img.classList.remove('hidden');
        }
        generandoThumb = false;
        setTimeout(procesarColaThumbs, 30);
    };

    const timer = setTimeout(() => finalizar(null), 2500);

    thumbVideo.onerror = () => finalizar(null);
    thumbVideo.onloadedmetadata = () => {
        const target = Math.min(0.6, (thumbVideo.duration || 1) * 0.2);
        thumbVideo.currentTime = target;
    };
    thumbVideo.onseeked = () => {
        try {
            const vw = thumbVideo.videoWidth || 320;
            const vh = thumbVideo.videoHeight || 180;
            const w = 320;
            const h = Math.max(120, Math.round((vh / vw) * w));
            thumbCanvas.width = w;
            thumbCanvas.height = h;
            thumbCanvas.getContext('2d').drawImage(thumbVideo, 0, 0, w, h);
            finalizar(thumbCanvas.toDataURL('image/jpeg', 0.68));
        } catch {
            finalizar(null);
        }
    };

    thumbVideo.src = tarea.mediaUrl;
}

// ================================
// CARGA DE GALERÍA Y SCROLL INFINITO
// ================================
function construirUrlMedia(item) {
    const trashFlag = item.esPapelera ? '&trash=1' : '';
    return `/media?file=${encodeURIComponent(item.rutaVirtual)}${trashFlag}`;
}

async function cargarContenido(reiniciar = false) {
    if (cargando) return;
    if (!reiniciar && !hayMas) return;

    if (reiniciar) {
        paginaActual = 1;
        hayMas = true;
        playlist = [];
        thumbQueue.length = 0;
        grid.innerHTML = '';
    }

    cargando = true;
    sentinel.textContent = 'Cargando...';

    try {
        const params = new URLSearchParams({
            dir: rutaActual,
            page: String(paginaActual),
            mode: currentMode,
            type: currentType
        });

        const res = await fetch(`/api/explorar?${params}`);
        const datos = await res.json();

        actualizarContadores(datos.favoritesCount, datos.trashCount);

        if (currentMode === 'normal' && datos.currentDir !== undefined) {
            rutaActual = datos.currentDir;
        }
        actualizarEncabezado(datos.isRoot);

        if (reiniciar && datos.items.length === 0) {
            sentinel.textContent = currentMode === 'trash'
                ? 'La papelera está vacía'
                : currentMode === 'favorites'
                ? 'Aún no tienes favoritos marcados'
                : 'No hay archivos en esta carpeta';
            hayMas = false;
            return;
        }

        const fragment = document.createDocumentFragment();
        datos.items.forEach(item => {
            if (item.tipo !== 'carpeta') {
                item.playIndex = playlist.length;
                playlist.push(item);
            }
            fragment.appendChild(crearTarjeta(item));
        });
        grid.appendChild(fragment);

        hayMas = Boolean(datos.hasMore);
        paginaActual++;
        sentinel.textContent = hayMas ? 'Desliza para cargar más...' : '';
    } catch (e) {
        sentinel.textContent = 'Error de conexión con el servidor';
    } finally {
        cargando = false;
    }
}

function crearTarjeta(item) {
    const div = document.createElement('article');
    div.className = 'tarjeta' + (item.esFavorito ? ' es-favorito' : '');

    if (item.tipo === 'carpeta') {
        div.innerHTML = `
            <div class="miniatura">${svgCarpeta}</div>
            <div class="card-footer">
                <span class="info-nombre" title="${escaparHtml(item.nombre)}">${escaparHtml(item.nombre)}</span>
            </div>
        `;
        div.querySelector('.miniatura').onclick = () => entrarCarpeta(item.rutaVirtual);
        return div;
    }

    const urlMedia = construirUrlMedia(item);
    const esVideo = item.tipo === 'video';

    const previewInterior = esVideo
        ? `<img data-video-thumb="${urlMedia}" class="hidden" alt="">
           <div class="play-overlay">▶</div>
           <span class="badge-tipo">VIDEO</span>`
        : `<img src="${urlMedia}" loading="lazy" decoding="async" alt="">
           <span class="badge-tipo">IMG</span>`;

    const btnFavoritoHtml = !item.esPapelera
        ? `<button class="btn-card-fav ${item.esFavorito ? 'activo' : ''}" title="Favorito">♥</button>`
        : '';

    const btnAccionHtml = item.esPapelera
        ? `<button class="btn-card-action restaurar" title="Devolver a su carpeta original">↩ Devolver</button>`
        : `<button class="btn-card-action" title="Mover a papelera">🗑</button>`;

    div.innerHTML = `
        <div class="miniatura">
            ${previewInterior}
            ${btnFavoritoHtml}
        </div>
        <div class="card-footer">
            <span class="info-nombre" title="${escaparHtml(item.nombre)}">${escaparHtml(item.nombre)}</span>
            ${btnAccionHtml}
        </div>
    `;

    const miniatura = div.querySelector('.miniatura');
    miniatura.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        abrirVisor(item.playIndex);
    });

    if (esVideo) {
        const thumbImg = div.querySelector('img[data-video-thumb]');
        thumbObserver.observe(thumbImg);
    }

    const btnFav = div.querySelector('.btn-card-fav');
    if (btnFav) {
        btnFav.addEventListener('click', async (e) => {
            e.stopPropagation();
            await toggleFavoritoItem(item);
        });
    }

    const btnAccion = div.querySelector('.btn-card-action');
    btnAccion.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (item.esPapelera) {
            await restaurarItem(item);
        } else {
            await moverItemAPapelera(item);
        }
    });

    return div;
}

// Scroll infinito automático
const scrollObserver = new IntersectionObserver((entries) => {
    if (entries[0].isIntersecting && hayMas && !cargando) {
        cargarContenido(false);
    }
}, { root: mainScroll, rootMargin: '300px' });
scrollObserver.observe(sentinel);

// ================================
// NAVEGACIÓN Y FILTROS
// ================================
function entrarCarpeta(nuevaRuta) {
    historialRutas.push(rutaActual);
    rutaActual = nuevaRuta;
    cargarContenido(true);
}

function irAtras() {
    if (historialRutas.length > 0) {
        rutaActual = historialRutas.pop();
        cargarContenido(true);
    }
}

function actualizarEncabezado(isRoot) {
    const btnVolver = document.getElementById('btnVolver');
    const rutaTexto = document.getElementById('rutaTexto');

    const mostrarVolver = currentMode === 'normal' && historialRutas.length > 0 && !isRoot;
    btnVolver.classList.toggle('hidden', !mostrarVolver);

    if (currentMode === 'favorites') {
        rutaTexto.textContent = 'Tus favoritos';
    } else if (currentMode === 'trash') {
        rutaTexto.textContent = 'Papelera (nada se borra, puedes devolver todo)';
    } else {
        const partes = (rutaActual || '').split('/').slice(1);
        rutaTexto.textContent = partes.length > 0 ? partes.join(' / ') : 'Carpeta principal';
    }
}

function actualizarContadores(favs, trash) {
    if (favs !== undefined) document.getElementById('favBadge').textContent = favs;
    if (trash !== undefined) document.getElementById('trashBadge').textContent = trash;
}

document.querySelector('.chips-bar').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;

    document.querySelectorAll('.chip').forEach(c => c.classList.remove('active'));
    chip.classList.add('active');

    currentMode = chip.dataset.mode;
    currentType = chip.dataset.type;
    cargarContenido(true);
});

// ================================
// FAVORITOS Y PAPELERA (SIN BORRADO)
// ================================
async function toggleFavoritoItem(item) {
    try {
        const res = await fetch('/api/favorito', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ rutaVirtual: item.rutaVirtual })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);

        item.esFavorito = data.esFavorito;
        actualizarContadores(data.favoritesCount, undefined);
        mostrarToast(data.esFavorito ? '★ Subido a favoritos' : 'Quitado de favoritos');

        // Recargamos la cuadrícula para que los favoritos salgan arriba inmediatamente
        if (!visorAbierto) {
            await cargarContenido(true);
        } else {
            sincronizarBotonesVisor();
        }
    } catch {
        mostrarToast('No se pudo actualizar favorito');
    }
}

async function moverItemAPapelera(item) {
    try {
        const res = await fetch('/api/trash/mover', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ rutaVirtual: item.rutaVirtual })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);

        actualizarContadores(data.favoritesCount, data.trashCount);
        mostrarToast('Movido a papelera');

        if (visorAbierto) {
            quitarActualDePlaylistYAvanzar();
        } else {
            await cargarContenido(true);
        }
    } catch {
        mostrarToast('Error moviendo a papelera');
    }
}

async function restaurarItem(item) {
    try {
        const res = await fetch('/api/trash/restaurar', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ trashId: item.trashId || item.rutaVirtual })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);

        actualizarContadores(data.favoritesCount, data.trashCount);
        mostrarToast('Devuelto a su carpeta original');

        if (visorAbierto) {
            quitarActualDePlaylistYAvanzar();
        } else {
            await cargarContenido(true);
        }
    } catch {
        mostrarToast('No se pudo devolver el archivo');
    }
}

function quitarActualDePlaylistYAvanzar() {
    playlist.splice(indiceActual, 1);
    if (playlist.length === 0) {
        cerrarVisor();
        cargarContenido(true);
        return;
    }
    if (indiceActual >= playlist.length) indiceActual = 0;
    mostrarEnVisor(indiceActual);
}

// ================================
// REPRODUCTOR PANTALLA COMPLETA + SWIPE + AUTO-PASAR
// ================================
function actualizarBotonAutoNext() {
    const btn = document.getElementById('btnAutoNext');
    btn.classList.toggle('active', autoPasar);
}
actualizarBotonAutoNext();

function toggleAutoNext() {
    autoPasar = !autoPasar;
    localStorage.setItem('fastmedia_autopasar', autoPasar ? '1' : '0');
    actualizarBotonAutoNext();
    mostrarToast(autoPasar ? 'Auto-pasar activado' : 'Auto-pasar desactivado');
}

function toggleFitMode() {
    fillScreen = !fillScreen;
    viewer.classList.toggle('fill-screen', fillScreen);
}

function limpiarReproductorActivo() {
    const vid = mediaTrack.querySelector('video');
    if (vid) {
        vid.pause();
        vid.removeAttribute('src');
        vid.load(); // Libera la conexión HTTP inmediatamente en Android/iOS
    }
    mediaTrack.innerHTML = '';
}

function abrirVisor(index) {
    if (index < 0 || index >= playlist.length) return;
    visorAbierto = true;
    abortarThumbActual(); // 100% del Wi-Fi dedicado al reproductor
    viewer.classList.remove('hidden');
    mostrarEnVisor(index);
}

function cerrarVisor() {
    visorAbierto = false;
    limpiarReproductorActivo();
    viewer.classList.add('hidden');
    cargarContenido(true);
}

function mostrarEnVisor(index) {
    indiceActual = index;
    const item = playlist[indiceActual];
    if (!item) return;

    // Si estamos cerca del final de los cargados, pre-cargamos la siguiente página en silencio
    if (indiceActual >= playlist.length - 3 && hayMas && !cargando) {
        cargarContenido(false);
    }

    limpiarReproductorActivo();
    mediaTrack.style.transition = 'none';
    mediaTrack.style.transform = 'translateX(0)';

    const url = construirUrlMedia(item);
    document.getElementById('viewerCounter').textContent = `${indiceActual + 1} / ${playlist.length}`;
    document.getElementById('viewerTitle').textContent = item.nombre;
    sincronizarBotonesVisor();

    if (item.tipo === 'video') {
        const video = document.createElement('video');
        video.src = url;
        video.controls = true;
        video.autoplay = true;
        video.playsInline = true;
        video.preload = 'auto';

        video.addEventListener('ended', () => {
            if (autoPasar && playlist.length > 1) {
                cambiarMedia(1);
            }
        });

        mediaTrack.appendChild(video);
        video.play().catch(() => {});
    } else {
        const img = document.createElement('img');
        img.src = url;
        img.alt = item.nombre;
        mediaTrack.appendChild(img);
    }
}

function sincronizarBotonesVisor() {
    const item = playlist[indiceActual];
    if (!item) return;

    const btnFav = document.getElementById('btnViewerFav');
    const btnTrash = document.getElementById('btnViewerTrash');

    btnFav.classList.toggle('hidden', Boolean(item.esPapelera));
    btnFav.classList.toggle('fav-on', Boolean(item.esFavorito));
    btnTrash.textContent = item.esPapelera ? '↩' : '🗑';
}

function cambiarMedia(delta) {
    if (playlist.length === 0) return;
    const nuevo = (indiceActual + delta + playlist.length) % playlist.length;
    mostrarEnVisor(nuevo);
}

function accionFavoritoActual() {
    const item = playlist[indiceActual];
    if (item && !item.esPapelera) toggleFavoritoItem(item);
}

function accionPapeleraActual() {
    const item = playlist[indiceActual];
    if (!item) return;
    if (item.esPapelera) restaurarItem(item);
    else moverItemAPapelera(item);
}

// Gestos táctiles para deslizar rápido en móvil (izquierda/derecha cambia, abajo cierra)
let touchStartX = 0;
let touchStartY = 0;
let swiping = false;

const stage = document.getElementById('viewerStage');

stage.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    touchStartX = e.touches[0].clientX;
    touchStartY = e.touches[0].clientY;
    swiping = true;
    mediaTrack.style.transition = 'none';
}, { passive: true });

stage.addEventListener('touchmove', (e) => {
    if (!swiping || e.touches.length !== 1) return;
    const dx = e.touches[0].clientX - touchStartX;
    const dy = e.touches[0].clientY - touchStartY;

    if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 18) {
        mediaTrack.style.transform = `translateX(${dx * 0.65}px)`;
        swipeHint.classList.remove('hidden');
        swipeHint.textContent = dx > 0 ? '⏭ Siguiente' : '⏮ Anterior';
    }
}, { passive: true });

stage.addEventListener('touchend', (e) => {
    if (!swiping) return;
    swiping = false;
    swipeHint.classList.add('hidden');

    const touch = e.changedTouches[0];
    const dx = touch.clientX - touchStartX;
    const dy = touch.clientY - touchStartY;

    mediaTrack.style.transition = 'transform 0.18s ease-out';
    mediaTrack.style.transform = 'translateX(0)';

    // Deslizar hacia la derecha pasa al siguiente rápido; hacia la izquierda vuelve al anterior
    if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy)) {
        if (dx > 0) cambiarMedia(1);
        else cambiarMedia(-1);
    } else if (dy > 110 && Math.abs(dy) > Math.abs(dx) * 1.5) {
        cerrarVisor();
    }
}, { passive: true });

window.addEventListener('keydown', (e) => {
    if (!visorAbierto) return;
    if (e.key === 'ArrowRight') cambiarMedia(1);
    if (e.key === 'ArrowLeft') cambiarMedia(-1);
    if (e.key === 'Escape') cerrarVisor();
});

// ================================
// MODAL QR E IP LOCAL
// ================================
async function abrirModalQr() {
    const modal = document.getElementById('qrModal');
    const qrBox = document.getElementById('qrContainer');
    const ipList = document.getElementById('ipList');
    modal.classList.remove('hidden');

    try {
        const res = await fetch('/api/info');
        const info = await res.json();

        qrBox.innerHTML = info.qrSvg || '<p style="color:#222;padding-top:70px">Ejecuta npm install</p>';
        const urls = info.urls && info.urls.length > 0 ? info.urls : [info.primaryUrl];
        ipList.innerHTML = urls
            .map(u => `<div class="ip-pill" onclick="copiarTexto('${u}')">${escaparHtml(u)} (toca para copiar)</div>`)
            .join('');
    } catch {
        ipList.innerHTML = '<div class="ip-pill">No se pudo obtener la IP</div>';
    }
}

function cerrarModalQr(e) {
    if (!e || e.target.id === 'qrModal') {
        document.getElementById('qrModal').classList.add('hidden');
    }
}

function copiarTexto(texto) {
    navigator.clipboard?.writeText(texto);
    mostrarToast('Enlace copiado');
}

// ================================
// UTILIDADES
// ================================
let toastTimer = null;
function mostrarToast(msg) {
    const t = document.getElementById('toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), 2000);
}

function escaparHtml(str) {
    const d = document.createElement('div');
    d.textContent = str;
    return d.innerHTML;
}

cargarContenido(true);
