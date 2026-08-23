// ==============================
// Ayarlar & durum
// ==============================
let speed = 1.5;
let pitch = 1.0;
let selectedVoiceName = null;
let isActive = false;
let delayTolerance = 'medium'; // 'low' | 'medium' | 'high'

const synth = window.speechSynthesis;

let isSpeaking = false;
let isVideoPaused = false;
let speechQueue = [];
const activeUtterances = new Set();

let lastKnownText = "";
let sentenceBuffer = "";
let bufferFirstAddTime = 0;

let idleFlushTimer = null;
let soloFlushTimer = null;
let captionEmptyTimer = null;

let lastEnqueuedLower = "";
let lastEnqueueTime = 0;

// Son okunan kelimeler (tekrar engelleme için)
let spokenHistory = [];
const HISTORY_LIMIT = 30;

// Çoklu sekme: son aktif sekme kazanır
let currentTabId = null;

const TOLERANCE_CONFIG = {
    low:    { maxQueueSeconds: 4,  maxBoost: 1.5 },
    medium: { maxQueueSeconds: 8,  maxBoost: 1.5 },
    high:   { maxQueueSeconds: 14, maxBoost: 1.25 }
};

const MAX_BUFFER_WORDS = 24;          // buffer bu kelimeye ulaşınca zorla oku
const IDLE_FLUSH_MS = 3500;           // yeni kelime gelmezse buffer'ı boşalt
const SOLO_FLUSH_MS = 1200;           // boru hattı boşsa küçük buffer'ı da çabuk oku
const CAPTION_EMPTY_FINALIZE_MS = 700;// altyazı kaybolunca durumu finalize et
const MERGE_CHAR_LIMIT = 220;         // utterance birleştirme/bölme sınırı (Chrome uzun metin hatasına karşı)
const DUPLICATE_GUARD_MS = 4000;      // aynı metin bu süre içinde tekrar gelirse atla
const WORDS_PER_SECOND = 2.8;         // rate=1 için tahmini okuma hızı

// Ses motoru hata yeniden deneme sınırı (sonsuz döngüyü önler)
let errorRetryCount = 0;
let lastErrorRetryTime = 0;
const ERROR_RETRY_WINDOW_MS = 15000;
const MAX_ERROR_RETRIES = 4;

// ==============================
// Ayar yükleme & mesajlar
// ==============================
// Not: Offscreen dokümanlar chrome.storage'a erişemez; ayarlar background
// service worker'dan mesajla alınır.

function applySettings(s) {
    if (!s) return;
    const wasActive = isActive;

    if (s.speed !== undefined && s.speed !== null && s.speed !== '') speed = parseFloat(s.speed);
    if (s.pitch !== undefined && s.pitch !== null && s.pitch !== '') pitch = parseFloat(s.pitch);
    if (s.voiceName !== undefined) selectedVoiceName = s.voiceName;
    delayTolerance = s.delayTolerance || 'medium';
    isActive = s.isActive === true;

    console.log('[SubReader] Ayarlar:', { isActive, speed, pitch, voice: selectedVoiceName, tolerance: delayTolerance });

    if (!isActive) {
        stopAllSpeech();
    } else if (!wasActive && isActive) {
        scheduleSoloFlush();
        processSpeechQueue();
    }
}

// Açılışta mevcut ayarları iste (background storage'dan okuyup döner)
chrome.runtime.sendMessage({ type: 'SETTINGS_REQUEST' })
    .then((settings) => {
        console.log('[SubReader] Başlangıç ayarları alındı');
        applySettings(settings);
    })
    .catch((e) => console.warn('[SubReader] Ayarlar alınamadı:', e && e.message));

chrome.runtime.onMessage.addListener((request) => {
    if (!request) return;

    switch (request.type) {
        case 'CAPTION_TEXT':
            // Aktif olmayan sekmeden gelen metinler yok sayılır
            if (!claimTab(request.tabId)) break;
            if (isActive) handleCaptionUpdate(request.text || "");
            break;

        case 'VIDEO_STATE':
            if (request.paused === false) {
                // Oynatma sinyali: farklı sekmeden geldiyse aktif sekme değişir
                if (request.tabId !== null && request.tabId !== undefined &&
                    currentTabId !== null && currentTabId !== request.tabId) {
                    console.log('[SubReader] Aktif sekme değişti:', currentTabId, '→', request.tabId);
                    resetPlaybackState();
                }
                noteTab(request.tabId);
                isVideoPaused = false;
                synth.resume();
                scheduleSoloFlush();
                processSpeechQueue();
            } else {
                // Duraklatma YALNIZCA aktif sekmeden uygulanır; aksi halde arka
                // plandaki başka sekmenin pause'u tüm sesi dondurur
                if (!claimTab(request.tabId)) break;
                isVideoPaused = true;
                synth.pause();
            }
            break;

        case 'SEEKED':
            if (!claimTab(request.tabId)) break;
            resetPlaybackState();
            break;

        case 'RESET':
            if (!claimTab(request.tabId)) break;
            resetPlaybackState();
            break;

        case 'SETTINGS':
        case 'updateSettings':
            applySettings(request);
            break;
    }
});

// Sekme üyeliği: bilinen bir aktif sekme varken diğer sekmelerin sıradan
// mesajları reddedilir; yalnızca 'play' sinyali aktif sekmeyi devralır.
function claimTab(tabId) {
    if (tabId === null || tabId === undefined) return true; // popup/sw kaynaklı
    if (currentTabId === null || currentTabId === tabId) {
        currentTabId = tabId;
        return true;
    }
    return false;
}

function noteTab(tabId) {
    if (tabId === null || tabId === undefined) return;
    currentTabId = tabId;
}

function stopAllSpeech() {
    console.log('[SubReader] stopAllSpeech (kapatma/reset)');
    synth.cancel();
    speechQueue = [];
    sentenceBuffer = "";
    lastKnownText = "";
    spokenHistory = [];
    activeUtterances.clear();
    clearFlushTimers();
    clearTimeout(captionEmptyTimer);
    captionEmptyTimer = null;
    isSpeaking = false;
    bufferFirstAddTime = 0;
}

function getVoiceByName(name) {
    const voices = synth.getVoices();
    return voices.find(v => v.name === name) || null;
}

// ==============================
// Yardımcılar
// ==============================
function getWords(text) {
    if (!text) return [];
    return text.trim().split(/\s+/).filter(Boolean);
}

function estimateSeconds(text, rate) {
    const r = rate && rate > 0 ? rate : 1;
    const words = getWords(text).length;
    if (!words) return 0;
    return words / (WORDS_PER_SECOND * r) + 0.3;
}

function queueBacklogSeconds() {
    let total = 0;
    for (const t of speechQueue) total += estimateSeconds(t, speed);
    return total;
}

function toleranceConfig() {
    return TOLERANCE_CONFIG[delayTolerance] || TOLERANCE_CONFIG.medium;
}

// Kuyruk biriktikçe tempo kademeli artar (kullanıcı ayarı * maxBoost ile sınırlı)
function dynamicRate() {
    const cfg = toleranceConfig();
    const backlog = queueBacklogSeconds();
    const steps = Math.min(6, Math.floor(backlog / 2));
    const multiplier = Math.min(cfg.maxBoost, 1 + 0.1 * steps);
    return Math.min(3, Math.max(0.5, speed * multiplier));
}

// Gecikme toleransını aşan eski kuyruk öğelerini at
function dropStaleQueuedItems() {
    const cfg = toleranceConfig();
    let total = queueBacklogSeconds();
    while (speechQueue.length > 1 && total > cfg.maxQueueSeconds) {
        const removed = speechQueue.shift();
        total -= estimateSeconds(removed, speed);
    }
}

function extractOverlapLength(oldText, newText) {
    const oldWords = getWords(oldText);
    const newWords = getWords(newText);
    if (oldWords.length === 0 || newWords.length === 0) return 0;

    const maxOverlap = Math.min(oldWords.length, newWords.length);
    for (let len = maxOverlap; len >= 1; len--) {
        let match = true;
        for (let i = 0; i < len; i++) {
            if (oldWords[oldWords.length - len + i].toLowerCase() !== newWords[i].toLowerCase()) {
                match = false;
                break;
            }
        }
        if (match) return len;
    }
    return 0;
}

function extractNewWords(oldText, newText) {
    if (!oldText) return newText;
    if (newText === oldText) return "";

    const overlapLen = extractOverlapLength(oldText, newText);
    if (overlapLen > 0) {
        const newWords = getWords(newText);
        return newWords.slice(overlapLen).join(" ");
    }
    return newText;
}

// Yeni metnin başı, son konuşulan kelimelerle eşleşiyorsa kırp (pencere kayması tekrarlarını önler)
function trimSpokenOverlap(text) {
    const words = getWords(text);
    if (!words.length || !spokenHistory.length) return text;

    const maxOverlap = Math.min(spokenHistory.length, words.length);
    for (let len = maxOverlap; len >= 1; len--) {
        let match = true;
        for (let i = 0; i < len; i++) {
            if (spokenHistory[spokenHistory.length - len + i] !== words[i].toLowerCase()) {
                match = false;
                break;
            }
        }
        if (match) return words.slice(len).join(" ");
    }
    return text;
}

function recordSpokenWords(text) {
    const words = getWords(text).map(w => w.toLowerCase());
    spokenHistory.push(...words);
    if (spokenHistory.length > HISTORY_LIMIT) {
        spokenHistory = spokenHistory.slice(-HISTORY_LIMIT);
    }
}

function splitIntoChunks(text, limit) {
    const words = text.split(/\s+/).filter(Boolean);
    const chunks = [];
    let cur = "";
    for (const w of words) {
        if (cur && (cur.length + 1 + w.length) > limit) {
            chunks.push(cur);
            cur = w;
        } else {
            cur = cur ? cur + " " + w : w;
        }
    }
    if (cur) chunks.push(cur);
    return chunks;
}

// ==============================
// Kuyruk & seslendirme
// ==============================
function enqueueText(text) {
    text = (text || "").replace(/\s+/g, " ").trim();
    if (!text) return;

    text = trimSpokenOverlap(text);
    if (!text) return;

    const lower = text.toLowerCase();
    const now = Date.now();
    if (lower === lastEnqueuedLower && (now - lastEnqueueTime) < DUPLICATE_GUARD_MS) return;
    lastEnqueuedLower = lower;
    lastEnqueueTime = now;

    // Parçaları tek tek değil, mümkünse son öğeyle birleştirerek kuyruğa ekle (akıcılık)
    const chunks = splitIntoChunks(text, MERGE_CHAR_LIMIT);
    for (const chunk of chunks) {
        const last = speechQueue[speechQueue.length - 1];
        if (last && (last.length + 1 + chunk.length) <= MERGE_CHAR_LIMIT) {
            speechQueue[speechQueue.length - 1] = last + " " + chunk;
        } else {
            speechQueue.push(chunk);
        }
    }

    dropStaleQueuedItems();
    processSpeechQueue();
}

function processSpeechQueue() {
    if (!isActive || isVideoPaused || isSpeaking || speechQueue.length === 0) return;

    if (synth.paused) synth.resume();

    const textToSpeak = speechQueue.shift();
    if (!textToSpeak) return;

    isSpeaking = true;
    const utterance = new SpeechSynthesisUtterance(textToSpeak);
    utterance.rate = dynamicRate();
    utterance.pitch = pitch;

    if (selectedVoiceName && selectedVoiceName !== 'SYSTEM_DEFAULT') {
        const voice = getVoiceByName(selectedVoiceName);
        if (voice) utterance.voice = voice;
        else console.warn('[SubReader] Ses bulunamadı:', selectedVoiceName, '— varsayılan kullanılıyor');
    }

    console.log(`[SubReader] Konuşuyor (rate=${utterance.rate.toFixed(2)}, kuyruk=${speechQueue.length}):`, `"${String(textToSpeak).slice(0, 60)}"`);

    activeUtterances.add(utterance);

    let hasEnded = false;
    const cleanup = () => {
        if (hasEnded) return;
        hasEnded = true;
        clearTimeout(watchdog);
        activeUtterances.delete(utterance);
        recordSpokenWords(textToSpeak);
        isSpeaking = false;
        scheduleSoloFlush();
        setTimeout(processSpeechQueue, 30);
    };

    // onend bazı durumlarda tetiklenmeyebilir; bekçi zamanlayıcı kilidi önler
    const watchdog = setTimeout(
        cleanup,
        estimateSeconds(textToSpeak, utterance.rate) * 1000 * 1.7 + 6000
    );

    utterance.onend = cleanup;
    utterance.onerror = (e) => {
        const kind = e && e.error ? e.error : 'unknown';
        // stopAllSpeech/resetPlaybackState kaynaklı iptaller beklenen durum
        const benign = kind === 'canceled' || kind === 'interrupted';
        if (!benign) {
            console.warn(`Speech error [${kind}] text: "${String(textToSpeak).slice(0, 80)}"`);
            cleanup();

            // Geçici ses motoru hatalarında aynı metni yeniden dene (döngüye karşı sınırlı)
            const now = Date.now();
            if (now - lastErrorRetryTime > ERROR_RETRY_WINDOW_MS) errorRetryCount = 0;
            lastErrorRetryTime = now;
            if (errorRetryCount < MAX_ERROR_RETRIES && isActive && !isVideoPaused) {
                errorRetryCount++;
                speechQueue.unshift(textToSpeak);
                setTimeout(processSpeechQueue, 300);
            }
        } else {
            cleanup();
        }
    };

    try {
        synth.speak(utterance);
    } catch (e) {
        console.error("Synth speak error:", e);
        cleanup();
    }
}

// ==============================
// Buffer & flush stratejisi
// ==============================
function clearFlushTimers() {
    clearTimeout(idleFlushTimer);
    clearTimeout(soloFlushTimer);
}

function flushBuffer() {
    clearFlushTimers();
    const textToSpeak = sentenceBuffer.trim();
    sentenceBuffer = "";
    bufferFirstAddTime = 0;
    if (textToSpeak) enqueueText(textToSpeak);
}

function armIdleFlush() {
    clearTimeout(idleFlushTimer);
    idleFlushTimer = setTimeout(() => {
        if (sentenceBuffer) flushBuffer();
    }, IDLE_FLUSH_MS);
}

// Boru hattı boşsa küçük parçaları da gecikmeden oku; yoğun akışta biriktirip birleştir
function scheduleSoloFlush() {
    clearTimeout(soloFlushTimer);
    if (!sentenceBuffer || !isActive) return;
    if (isSpeaking || speechQueue.length) return;

    soloFlushTimer = setTimeout(() => {
        if (sentenceBuffer && !isSpeaking && !speechQueue.length) flushBuffer();
    }, SOLO_FLUSH_MS);
}

function scheduleCaptionEmptyFinalize() {
    if (captionEmptyTimer) return;
    captionEmptyTimer = setTimeout(() => {
        captionEmptyTimer = null;
        if (lastKnownText || sentenceBuffer) {
            flushBuffer();
            lastKnownText = "";
        }
    }, CAPTION_EMPTY_FINALIZE_MS);
}

function cancelCaptionEmptyFinalize() {
    clearTimeout(captionEmptyTimer);
    captionEmptyTimer = null;
}

function handleCaptionUpdate(rawText) {
    rawText = (rawText || "").replace(/\s+/g, ' ').trim();

    if (!rawText) {
        // Altyazı temizlendi: yarım cümleyi finalize et, durumu sıfırla
        scheduleCaptionEmptyFinalize();
        return;
    }
    cancelCaptionEmptyFinalize();

    let processedText = rawText.replace(/\[.*?\]/g, "");
    processedText = processedText.replace(/\bc\+\+\b/gi, "si plas plas")
                                 .replace(/\bC\b/g, "si")
                                 .replace(/\+\+/g, " plus plus ");

    const cleanText = processedText.replace(/[.,\/#!$%\^&\*;:{}=\-_`~()"]/g, " ").replace(/\s+/g, " ").trim();

    if (!cleanText || cleanText === lastKnownText) return;

    console.log('[SubReader] Altyazı geldi:', `"${cleanText.slice(0, 60)}"`);

    const addedPart = extractNewWords(lastKnownText, cleanText);

    // Caption bloğu değiştiğinde anında flush yok: biriktir.
    // Zaten konuşulmuş kısımlar enqueue sırasında geçmiş eşleşmesiyle kırpılır.
    lastKnownText = cleanText;

    if (addedPart) {
        sentenceBuffer += (sentenceBuffer ? " " : "") + addedPart;
        if (!bufferFirstAddTime) bufferFirstAddTime = Date.now();
    }

    // Cümle sonu kontrolü SADECE yeni eklenen ham kısımda yapılır
    const newWordCount = getWords(addedPart).length;
    const rawTokens = rawText.split(/\s+/);
    const rawAddedTail = rawTokens.slice(Math.max(0, rawTokens.length - newWordCount)).join(" ");
    const endsSentence = newWordCount > 0 && /[.!?]/.test(rawAddedTail);

    if (endsSentence) {
        flushBuffer();
    } else if (getWords(sentenceBuffer).length >= MAX_BUFFER_WORDS) {
        flushBuffer();
    } else {
        armIdleFlush();
        scheduleSoloFlush();
    }
}

function resetPlaybackState() {
    console.log('[SubReader] resetPlaybackState');
    synth.cancel();
    speechQueue = [];
    sentenceBuffer = "";
    lastKnownText = "";
    spokenHistory = [];
    lastEnqueuedLower = "";
    bufferFirstAddTime = 0;
    clearFlushTimers();
    clearTimeout(captionEmptyTimer);
    captionEmptyTimer = null;
    isSpeaking = false;
    activeUtterances.clear();
}
