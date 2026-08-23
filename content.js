// ==============================
// Content script: altyazıyı oku, offscreen dokümana ilet.
// TTS mantığı extension'ın offscreen dokümanında çalışır;
// böylece sekme arka plana geçse bile seslendirme devam eder.
// ==============================

let isActive = false;
let lastSentRawText = "";

function sendToOffscreen(type, extra = {}) {
    chrome.runtime.sendMessage({ type, ...extra }).catch(() => {
        // Background/offscreen hazır değilse sessizce yoksay
    });
}

chrome.storage.local.get(['isActive'], (result) => {
    isActive = result.isActive === true;
    if (isActive && document.visibilityState === 'visible') toggleCaptions(true);
});

chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.isActive) return;
    const wasActive = isActive;
    isActive = changes.isActive.newValue === true;
    // Popup yalnızca aktif sekme üzerinde açılır; görünen sekmede altyazıyı aç
    if (!wasActive && isActive && document.visibilityState === 'visible') {
        toggleCaptions(true);
    }
});

function toggleCaptions(shouldEnable, attempt = 0) {
    const ccButton = document.querySelector('.ytp-subtitles-button');
    if (ccButton) {
        const isPressed = ccButton.getAttribute('aria-pressed') === 'true';
        if (shouldEnable && !isPressed) ccButton.click();
    } else if (attempt < 10) {
        setTimeout(() => toggleCaptions(shouldEnable, attempt + 1), 1000);
    }
}

// ==============================
// Altyazı gözlemcisi
// ==============================
const observer = new MutationObserver(() => {
    // Gizliyken altyazı DOM'u donar; o durumda beslemeyi clock poller yapar
    if (document.visibilityState !== 'visible') return;

    const segments = document.querySelectorAll('.ytp-caption-segment');
    const rawText = Array.from(segments).map(s => s.textContent).join(' ').replace(/\s+/g, ' ').trim();

    // Player UI mutasyonlarında gereksiz mesaj göndermemek için
    if (rawText === lastSentRawText) return;
    lastSentRawText = rawText;

    sendToOffscreen('CAPTION_TEXT', { text: rawText });
});

function startObserving() {
    const player = document.querySelector('.html5-video-player');
    if (player) {
        observer.observe(player, { childList: true, subtree: true, characterData: true });
    } else {
        setTimeout(startObserving, 1000);
    }
}

// ==============================
// Video olayları
// ==============================
function bindVideoEvents() {
    const video = document.querySelector('video');
    if (!video) {
        setTimeout(bindVideoEvents, 1000);
        return;
    }
    if (video.dataset.subReaderBound) return;
    video.dataset.subReaderBound = "1";

    sendToOffscreen('VIDEO_STATE', { paused: video.paused });

    video.addEventListener('pause', () => sendToOffscreen('VIDEO_STATE', { paused: true }));
    video.addEventListener('play', () => sendToOffscreen('VIDEO_STATE', { paused: false }));
    video.addEventListener('seeked', () => sendToOffscreen('SEEKED'));
}

// YouTube SPA navigasyonu: yeni videoya geçişte offscreen state'ini temizle
window.addEventListener('yt-navigate-finish', () => {
    lastSentRawText = "";
    captionEvents = [];
    sendToOffscreen('RESET');
    bindVideoEvents();
});

// ==============================
// Arka plan altyazı kaynağı (clock poller + yakalanan cue listesi)
// ==============================
// Sekme gizlendiğinde YouTube oynatıcı döngüsü (rAF) durduğu için altyazı
// DOM'u donar ve MutationObserver tetiklenmez. Ayrıca timedtext API'sine
// doğrudan istek POT token kısıtı nedeniyle boş yanıt döndürür.
// Çözüm: inject.js, oyuncunun KENDİ timedtext isteğini yakalayıp cue
// listesini buraya iletir; gizliyken video.currentTime ile besleriz.

let captionEvents = []; // { start, end, text } — saniye cinsinden

window.addEventListener('yt-sub-reader-cues', (e) => {
    try {
        const events = JSON.parse(e.detail);
        if (Array.isArray(events) && events.length) captionEvents = events;
    } catch (err) { /* yoksay */ }
});

function sendClockCaption(rawText) {
    if (rawText === lastSentRawText) return;
    lastSentRawText = rawText;
    sendToOffscreen('CAPTION_TEXT', { text: rawText });
}

setInterval(() => {
    // Görünürken MutationObserver hassas çalışır; bu poller sadece gizliyken devrede
    if (document.visibilityState !== 'hidden' || !captionEvents.length) return;

    const video = document.querySelector('video');
    if (!video || video.paused) return;

    const t = video.currentTime;
    const active = captionEvents.filter(ev => t >= ev.start && t <= ev.end)
                                .map(ev => ev.text)
                                .join(' ')
                                .trim();
    sendClockCaption(active); // boş metin offscreen'de finalize tetikler
}, 1000);

// Görünür duruma dönüşte MO'nun taze DOM metniyle senkronize olması için sıfırla
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') lastSentRawText = "";
});

startObserving();
bindVideoEvents();
