/* ============================================================
   1) URL DE TU STREAM DE AUDIO (servidor propio Icecast)
   Opción gratis (PC del estudio + Cloudflare Tunnel): carpeta /streaming-pc
   Opción con VPS (Icecast + Caddy en Docker):         carpeta /streaming-server
   - STREAM_URL:       enlace del audio que escuchan los oyentes.
   - STATUS_URL:       JSON de Icecast con el nombre de la canción.
   Si algún día cambias de servidor, solo cambia STREAM_BASE y MOUNT.
   ============================================================ */
const STREAM_BASE = "https://stream.altosfm.com";
const STREAM_MOUNT = "/radio";
const STREAM_URL = STREAM_BASE + STREAM_MOUNT;
const STATUS_URL = STREAM_BASE + "/status-json.xsl";
const METADATA_POLL_MS = 15000;

const DEFAULT_COVER = "./cover-altos.png";
const DEFAULT_TEXT = "Altos FM";

const audio = new Audio(STREAM_URL);
audio.preload = "none";
audio.crossOrigin = "anonymous";
audio.volume = 1;

const playBtn = document.getElementById("masterPlay");
const playIcon = document.getElementById("mainIcon");
const playerStatus = document.getElementById("player-status");
const playerCard = document.querySelector(".player-card");
const installBtn = document.getElementById("installBtn");
const volumeSlider = document.getElementById("volumeSlider");
const trackDisplay = document.getElementById("track-name");
const trackHost = document.getElementById("track-host");
const albumCover = document.getElementById("album-cover");

let hasAudioStarted = false;
let isConnecting = false;
let isUserPaused = true;
let deferredPrompt = null;
let currentSong = "";
let activeProgram = null;
let activeProgramKey = "";
let metadataSource = null;

/* ============================================================
   SIRIWAVE (onda de audio animada)
   ============================================================ */
/* Si la librería de la onda no carga (CDN caído), la radio sigue funcionando */
const noopWave = { setAmplitude() {}, setSpeed() {} };
const siriWave = typeof SiriWave === "undefined" ? noopWave : new SiriWave({
  container: document.getElementById("wave-container"),
  width: 260,
  height: 46,
  style: "ios9",
  amplitude: 0.2,
  speed: 0.07,
  color: "#ffffff",
  autostart: true
});

function setWaveForState(state) {
  switch (state) {
    case "playing":
      siriWave.setAmplitude(1);
      siriWave.setSpeed(0.14);
      break;
    case "connecting":
      siriWave.setAmplitude(0.9);
      siriWave.setSpeed(0.12);
      break;
    case "error":
      siriWave.setAmplitude(0.15);
      siriWave.setSpeed(0.05);
      break;
    default:
      siriWave.setAmplitude(0.2);
      siriWave.setSpeed(0.07);
  }
}

function setStatus(message) {
  playerStatus.textContent = `Estado: ${message}`;
}

function setCardState(...states) {
  playerCard.classList.remove("is-playing", "is-paused", "is-idle", "is-loading", "is-error");
  playerCard.classList.add(...states);
}

function setPlayUI(isPlaying) {
  playBtn.setAttribute("aria-pressed", String(isPlaying));
  playBtn.setAttribute("aria-label", isPlaying ? "Pausar radio en vivo" : "Reproducir radio en vivo");
  playIcon.classList.remove("fa-play", "fa-pause");
  playIcon.classList.add(isPlaying ? "fa-pause" : "fa-play");
}

function syncVisualState() {
  if (isConnecting) {
    setCardState("is-loading");
    setStatus("conectando a la transmisión");
    setWaveForState("connecting");
    return;
  }
  if (!audio.paused && hasAudioStarted) {
    setPlayUI(true);
    setCardState("is-playing");
    setStatus("reproduciendo en vivo");
    setWaveForState("playing");
    return;
  }
  setPlayUI(false);
  setCardState("is-idle");
  setStatus(isUserPaused ? "pausado" : "listo para reproducir");
  setWaveForState("idle");
}

function setupVolumeControl() {
  if (!volumeSlider) return;
  const saved = localStorage.getItem("altosfmVolume");
  const initial = saved !== null && !Number.isNaN(parseFloat(saved))
    ? Math.min(1, Math.max(0, parseFloat(saved)))
    : 1;

  volumeSlider.value = String(initial);
  audio.volume = initial;
  audio.muted = initial === 0;

  const update = () => {
    const v = Math.min(1, Math.max(0, parseFloat(volumeSlider.value)));
    audio.volume = v;
    audio.muted = v === 0;
    localStorage.setItem("altosfmVolume", String(v));
  };
  volumeSlider.addEventListener("input", update);
  volumeSlider.addEventListener("change", update);
}

/* ============================================================
   METADATA EN VIVO (Icecast) + PORTADA DE ÁLBUM (iTunes)
   ============================================================ */
/* Textos que el programa de transmisión manda cuando NO hay nombre de canción
   (por ejemplo RocketBroadcaster envía "updinfo"). No se muestran en la web. */
const JUNK_TITLES = ["updinfo", "-", "unknown", "untitled"];

function normalizeTrack(track) {
  const clean = String(track || "").replace(/\s+/g, " ").trim();
  return JUNK_TITLES.includes(clean.toLowerCase()) ? "" : clean;
}

function splitTrack(track) {
  const normalized = normalizeTrack(track).replace(/[–—]/g, "-");
  const parts = normalized.split(" - ");
  if (parts.length >= 2) {
    return { artist: parts[0].trim(), title: parts.slice(1).join(" - ").trim() };
  }
  return { artist: "", title: normalized };
}

function setCover(src, alt) {
  albumCover.src = src;
  albumCover.alt = alt;
}

/* Si una imagen (de programa o de iTunes) no carga, vuelve a la imagen por defecto */
albumCover.addEventListener("error", () => {
  if (!albumCover.src.endsWith(DEFAULT_COVER.replace("./", ""))) {
    setCover(DEFAULT_COVER, "Imagen referencial de la emisora");
  }
});

async function fetchAlbumCover(track) {
  const { artist, title } = splitTrack(track);
  const query = [artist, title].filter(Boolean).join(" ").trim();

  if (!query || !albumCover) {
    setCover(DEFAULT_COVER, "Imagen referencial de la emisora");
    return;
  }

  let coverUrl = DEFAULT_COVER;
  let coverAlt = "Imagen referencial de la emisora";

  try {
    const response = await fetch(
      `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=song&limit=1`,
      { cache: "no-store" }
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const data = await response.json();
    if (data.results?.length && data.results[0].artworkUrl100) {
      coverUrl = data.results[0].artworkUrl100.replace("100x100", "600x600");
      coverAlt = `Portada del álbum de ${track}`;
    }
  } catch (error) {
    console.error("No se pudo obtener la portada:", error);
  }

  // Si mientras tanto empezó un programa o cambió la canción, no pisar la pantalla
  if (activeProgram || track !== currentSong) return;
  setCover(coverUrl, coverAlt);
}

/* ============================================================
   PROGRAMACIÓN DE LA EMISORA
   Edita esta lista para cambiar horarios, nombres o imágenes.
   - days: 0 = domingo, 1 = lunes ... 6 = sábado
   - start / end: hora de Venezuela en formato 24h ("06:30", "14:00")
   - image: nombre del archivo dentro de la carpeta /programas
   - Para un bloque de solo música usa { ...MUSICA, days, start, end }
   ============================================================ */
const SCHEDULE_TZ = "America/Caracas";
const PROGRAM_IMAGE_DIR = "./programas/";
const WEEKDAYS = [1, 2, 3, 4, 5];

/* Bloque de música: sale en la parrilla, pero en el reproductor se ve la canción que suena */
const MUSICA = { name: "Programación musical", host: "", tagline: "La mejor música de Altos FM", image: "../cover-altos.png", music: true };

const CIRCUITO_X = { name: "Circuito X", host: "", tagline: "Conectados con Circuito X", image: "circuito-x.png" };

const SCHEDULE = [
  { name: "Punto Informativo", host: "José Savogal", days: WEEKDAYS, start: "06:30", end: "08:00", image: "punto-informativo.png" },
  { ...CIRCUITO_X, days: WEEKDAYS, start: "08:00", end: "10:00" },
  { ...MUSICA, days: WEEKDAYS, start: "10:00", end: "12:00" },
  { ...CIRCUITO_X, days: WEEKDAYS, start: "12:00", end: "14:00" },
  { name: "Cultivando la gaita", host: "Erick Paez", days: WEEKDAYS, start: "14:00", end: "16:00", image: "cultivando-la-gaita.png" },
  { ...CIRCUITO_X, days: WEEKDAYS, start: "16:00", end: "18:00" },
  { name: "Italianissima", host: "Maribel Abate", days: [0], start: "10:00", end: "12:00", image: "italianissima.png" }
];

const DAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function toMinutes(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

function getVenezuelaNow(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: SCHEDULE_TZ,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return {
    day: DAY_INDEX[get("weekday")],
    minutes: (parseInt(get("hour"), 10) % 24) * 60 + parseInt(get("minute"), 10)
  };
}

function findCurrentProgram(date = new Date()) {
  const { day, minutes } = getVenezuelaNow(date);
  return (
    SCHEDULE.find(
      (p) => !p.music && p.days.includes(day) && minutes >= toMinutes(p.start) && minutes < toMinutes(p.end)
    ) || null
  );
}

function renderNowPlaying() {
  if (activeProgram) {
    const subtitle = activeProgram.host ? `con ${activeProgram.host}` : activeProgram.tagline || "";
    trackDisplay.textContent = activeProgram.name;
    trackHost.textContent = subtitle;
    trackHost.hidden = !subtitle;
    setCover(
      PROGRAM_IMAGE_DIR + activeProgram.image,
      `${activeProgram.name}${activeProgram.host ? " con " + activeProgram.host : ""}`
    );
    return;
  }

  trackHost.hidden = true;
  trackHost.textContent = "";

  if (currentSong) {
    trackDisplay.textContent = currentSong;
    fetchAlbumCover(currentSong);
  } else {
    trackDisplay.textContent = DEFAULT_TEXT;
    setCover(DEFAULT_COVER, "Imagen referencial de la emisora");
  }
}

/* ============================================================
   PARRILLA DE PROGRAMACIÓN (sección animada)
   Se arma sola con la lista SCHEDULE de arriba.
   ============================================================ */
const DAY_TABS = [
  { day: 1, short: "Lun", long: "Lunes" },
  { day: 2, short: "Mar", long: "Martes" },
  { day: 3, short: "Mié", long: "Miércoles" },
  { day: 4, short: "Jue", long: "Jueves" },
  { day: 5, short: "Vie", long: "Viernes" },
  { day: 6, short: "Sáb", long: "Sábado" },
  { day: 0, short: "Dom", long: "Domingo" }
];
const gridTabs = document.getElementById("grid-tabs");
const gridList = document.getElementById("grid-list");
const gridClock = document.getElementById("grid-clock");
let gridDay = null;         // día que eligió el oyente (null = hoy)
let gridRenderedKey = "";

function formatHour(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  const mm = String(m).padStart(2, "0");
  if (h === 12 && m === 0) return "12:00 m";
  const suffix = h < 12 ? "am" : "pm";
  return `${h % 12 || 12}:${mm} ${suffix}`;
}

function formatMinutes(total) {
  const h = Math.floor(total / 60);
  const m = total % 60;
  return formatHour(`${h}:${m}`);
}

function renderGridTabs(today, selected) {
  if (!gridTabs) return;
  gridTabs.innerHTML = "";
  DAY_TABS.forEach(({ day, short, long }) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "grid-tab";
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", String(day === selected));
    btn.setAttribute("aria-label", long + (day === today ? " (hoy)" : ""));
    btn.textContent = short;
    if (day === today) btn.classList.add("is-today");
    btn.addEventListener("click", () => {
      gridDay = day === today ? null : day;
      renderGrid(true);
    });
    gridTabs.appendChild(btn);
  });
}

function renderGrid(animate = false) {
  if (!gridList) return;
  const { day: today, minutes: now } = getVenezuelaNow();
  const selected = gridDay === null ? today : gridDay;
  const isToday = selected === today;
  if (gridClock) gridClock.textContent = `Hora de Venezuela · ${formatMinutes(now)}`;

  const programs = SCHEDULE.filter((p) => p.days.includes(selected)).sort(
    (a, b) => toMinutes(a.start) - toMinutes(b.start)
  );

  // Solo se vuelve a dibujar si cambió el día o el programa al aire
  const liveIndex = isToday
    ? programs.findIndex((p) => now >= toMinutes(p.start) && now < toMinutes(p.end))
    : -1;
  const nextIndex = isToday
    ? programs.findIndex((p) => toMinutes(p.start) > now)
    : -1;
  const key = `${today}|${selected}|${liveIndex}|${nextIndex}`;

  if (key !== gridRenderedKey || animate) {
    gridRenderedKey = key;
    renderGridTabs(today, selected);
    gridList.innerHTML = "";
    gridList.classList.toggle("is-animated", animate || !gridList.dataset.ready);
    gridList.dataset.ready = "1";

    if (!programs.length) {
      const li = document.createElement("li");
      li.className = "grid-empty";
      li.style.setProperty("--i", 0);
      li.innerHTML =
        '<i class="fas fa-music" aria-hidden="true"></i>' +
        "<span>Música continua todo el día con lo mejor de Altos FM 🎶</span>";
      gridList.appendChild(li);
    }

    programs.forEach((p, i) => {
      const li = document.createElement("li");
      li.className = "grid-item";
      li.style.setProperty("--i", i);
      if (i === liveIndex) li.classList.add("is-live");
      else if (i === nextIndex) li.classList.add("is-next");
      if (isToday && now >= toMinutes(p.end)) li.classList.add("is-past");

      const img = document.createElement("img");
      img.className = "grid-thumb";
      img.src = PROGRAM_IMAGE_DIR + p.image;
      img.alt = "";
      img.loading = "lazy";
      img.addEventListener("error", () => { img.src = DEFAULT_COVER; }, { once: true });

      const info = document.createElement("div");
      info.className = "grid-info";
      const time = document.createElement("p");
      time.className = "grid-time";
      time.textContent = `${formatHour(p.start)} – ${formatHour(p.end)}`;
      const name = document.createElement("p");
      name.className = "grid-name";
      name.textContent = p.name;
      const host = document.createElement("p");
      host.className = "grid-host";
      host.textContent = p.host ? `con ${p.host}` : p.tagline || "";
      info.append(time, name);
      if (host.textContent) info.appendChild(host);

      if (li.classList.contains("is-live")) {
        const bar = document.createElement("div");
        bar.className = "grid-progress";
        bar.innerHTML = "<span></span>";
        info.appendChild(bar);
      }

      li.append(img, info);

      if (li.classList.contains("is-live") || li.classList.contains("is-next")) {
        const badge = document.createElement("span");
        badge.className = "grid-badge";
        badge.innerHTML = li.classList.contains("is-live")
          ? '<span class="grid-eq" aria-hidden="true"><i></i><i></i><i></i></span>Al aire'
          : "A continuación";
        li.appendChild(badge);
      }
      gridList.appendChild(li);
    });

    // Que el programa al aire quede visible dentro de la lista
    const live = gridList.querySelector(".is-live");
    if (live && gridList.scrollHeight > gridList.clientHeight) {
      gridList.scrollTop = live.offsetTop - gridList.offsetTop - 8;
    }
  }

  // Barra de avance del programa al aire
  if (liveIndex !== -1) {
    const p = programs[liveIndex];
    const pct = ((now - toMinutes(p.start)) / (toMinutes(p.end) - toMinutes(p.start))) * 100;
    const fill = gridList.querySelector(".grid-progress span");
    if (fill) fill.style.width = `${Math.max(2, Math.min(100, pct))}%`;
  }
}

function updateSchedule() {
  renderGrid();
  const program = findCurrentProgram();
  const key = program ? `${program.name}|${program.start}|${program.days.join(",")}` : "";
  if (key === activeProgramKey) return;

  activeProgramKey = key;
  activeProgram = program;
  renderNowPlaying();
}

async function applyNowPlaying(rawTitle) {
  const clean = normalizeTrack(rawTitle);
  if (clean === currentSong) return;

  currentSong = clean;
  if (activeProgram) return; // mientras hay un programa al aire, manda el programa
  renderNowPlaying();
}

/* Lee el título actual desde Icecast (status-json.xsl).
   "source" puede ser un objeto o una lista si hay varios montajes. */
async function fetchIcecastTitle() {
  try {
    const response = await fetch(`${STATUS_URL}?_=${Date.now()}`, { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    let sources = data?.icestats?.source || [];
    if (!Array.isArray(sources)) sources = [sources];
    const source =
      sources.find((s) => String(s.listenurl || "").endsWith(STREAM_MOUNT)) || sources[0];
    if (!source) return;
    const title = source.title || [source.artist, source.title].filter(Boolean).join(" - ");
    if (title) applyNowPlaying(title);
  } catch (error) {
    console.error("No se pudo leer la metadata del servidor:", error);
  }
}

function startMetadataStream() {
  if (!STATUS_URL || metadataSource) return;
  fetchIcecastTitle();
  metadataSource = setInterval(fetchIcecastTitle, METADATA_POLL_MS);
}

function stopMetadataStream() {
  if (metadataSource) {
    clearInterval(metadataSource);
    metadataSource = null;
  }
}

/* ============================================================
   REPRODUCCIÓN
   ============================================================ */
async function startPlayback() {
  try {
    isUserPaused = false;
    isConnecting = true;
    syncVisualState();

    await audio.play();

    hasAudioStarted = true;
    isConnecting = false;
    syncVisualState();
    startMetadataStream();
  } catch (error) {
    isConnecting = false;
    hasAudioStarted = false;
    setPlayUI(false);
    setCardState("is-error");
    setStatus("no fue posible reproducir la señal");
    setWaveForState("error");
    console.error("Error reproduciendo stream:", error);
  }
}

function stopPlayback() {
  isUserPaused = true;
  isConnecting = false;
  audio.pause();
  stopMetadataStream();
  syncVisualState();
}

async function togglePlayback() {
  if (audio.paused) {
    await startPlayback();
  } else {
    stopPlayback();
  }
}

playBtn.addEventListener("click", togglePlayback);

audio.addEventListener("playing", () => {
  hasAudioStarted = true;
  isConnecting = false;
  syncVisualState();
});
audio.addEventListener("pause", syncVisualState);
audio.addEventListener("waiting", () => {
  if (!audio.paused) {
    isConnecting = true;
    syncVisualState();
  }
});
audio.addEventListener("canplay", () => {
  if (!audio.paused || hasAudioStarted) {
    isConnecting = false;
    syncVisualState();
  }
});
audio.addEventListener("stalled", () => {
  if (!audio.paused) setStatus("reconectando transmisión");
});
audio.addEventListener("error", () => {
  isConnecting = false;
  setPlayUI(false);
  setCardState("is-error");
  setStatus("no fue posible reproducir la señal");
  setWaveForState("error");
  console.error("Error en el elemento de audio. Revisa STREAM_URL en app.js");
});

/* PWA INSTALL */
function isIOS() {
  return /iphone|ipad|ipod/i.test(window.navigator.userAgent);
}
function isInStandaloneMode() {
  return window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
}
function showInstallButton(label = "Instalar app") {
  if (!installBtn) return;
  installBtn.hidden = false;
  const span = installBtn.querySelector("span");
  if (span) span.textContent = label;
}
function hideInstallButton() {
  if (installBtn) installBtn.hidden = true;
}
function showIOSInstallHelp() {
  if (!installBtn) return;
  showInstallButton("Cómo instalar en iPhone");
  installBtn.onclick = () => {
    alert(
      "Para instalar la app en iPhone:\n\n1. Abre esta página en Safari\n2. Pulsa el botón Compartir\n3. Elige 'Añadir a pantalla de inicio'"
    );
  };
}

if ("serviceWorker" in navigator) {
  // Cuando llega una versión nueva del service worker, recarga la página una vez
  let recargado = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (recargado) return;
    recargado = true;
    location.reload();
  });

  window.addEventListener("load", async () => {
    try {
      const registration = await navigator.serviceWorker.register("./sw.js", {
        updateViaCache: "none"
      });
      await registration.update();
    } catch (error) {
      console.error("Error registrando Service Worker:", error);
    }
  });
}

window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredPrompt = e;
  showInstallButton("Instalar app");
  if (installBtn) {
    installBtn.onclick = async () => {
      if (!deferredPrompt) return;
      deferredPrompt.prompt();
      await deferredPrompt.userChoice;
      deferredPrompt = null;
      hideInstallButton();
    };
  }
});

window.addEventListener("appinstalled", () => {
  deferredPrompt = null;
  hideInstallButton();
});

window.addEventListener("load", () => {
  if (isInStandaloneMode()) {
    hideInstallButton();
    return;
  }
  if (isIOS()) {
    showIOSInstallHelp();
  }
});

window.addEventListener("beforeunload", () => {
  stopMetadataStream();
  audio.pause();
});

/* Despliega el botón de WhatsApp con el mensaje al cargar la página */
window.addEventListener("load", () => {
  const waButton = document.querySelector(".whatsapp-float");
  if (waButton) {
    setTimeout(() => waButton.classList.add("is-expanded"), 1000);
  }
});

/* INIT */
setCardState("is-idle");
setStatus("listo para reproducir");
setPlayUI(false);
setWaveForState("idle");
setupVolumeControl();
updateSchedule();
setInterval(updateSchedule, 30000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) updateSchedule();
});
