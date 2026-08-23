// ==============================
// Ayarlar & durum
// ==============================
let speed = 1.5;
let pitch = 1.0;
let selectedVoiceName = null;
let isActive = true;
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

// ==============================
// Ayar yükleme & mesajlar
// ==============================
chrome.storage.local.get(['speed', 'pitch', 'selectedVoice', 'isActive', 'delayTolerance'], (result) => {
    if (result.speed) speed = parseFloat(result.speed);
    if (result.pitch !== undefined) pitch = parseFloat(result.pitch);
    if (result.selectedVoice) selectedVoiceName = result.selectedVoice;
    if (result.delayTolerance) delayTolerance = result.delayTolerance;
    isActive = result.isActive === true;
});

chrome.runtime.onMessage.addListener((request) => {
    if (request.type === 'updateSettings') {
        const wasActive = isActive;
        speed = parseFloat(request.speed);
        pitch = parseFloat(request.pitch);
        selectedVoiceName = request.voiceName;
        delayTolerance = request.delayTolerance || 'medium';
        isActive = request.isActive;

        if (!isActive) {
            stopAllSpeech();
        } else if (!wasActive && isActive) {
            toggleCaptions(true);
        }
    }
});

function stopAllSpeech() {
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

function toggleCaptions(shouldEnable, attempt = 0) {
    const ccButton = document.querySelector('.ytp-subtitles-button');
    if (ccButton) {
        const isPressed = ccButton.getAttribute('aria-pressed') === 'true';
        if (shouldEnable && !isPressed) ccButton.click();
    } else if (attempt < 10) {
        setTimeout(() => toggleCaptions(shouldEnable, attempt + 1), 1000);
    }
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
    }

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
        console.warn("Speech error:", e);
        cleanup();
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

function handleCaptionUpdate() {
    if (!isActive) return;

    const segments = document.querySelectorAll('.ytp-caption-segment');
    const rawText = Array.from(segments).map(s => s.textContent).join(' ').replace(/\s+/g, ' ').trim();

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

// ==============================
// Video olayları & gözlemci
// ==============================
function resetPlaybackState() {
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

function bindVideoEvents() {
    const video = document.querySelector('video');
    if (!video) {
        setTimeout(bindVideoEvents, 1000);
        return;
    }
    if (video.dataset.subReaderBound) return;
    video.dataset.subReaderBound = "1";

    isVideoPaused = video.paused; // senkronize başlangıç durumu

    video.addEventListener('pause', () => {
        if (isActive) {
            isVideoPaused = true;
            synth.pause();
        }
    });
    video.addEventListener('play', () => {
        if (isActive) {
            isVideoPaused = false;
            synth.resume();
            scheduleSoloFlush();
            processSpeechQueue();
        }
    });
    video.addEventListener('seeked', () => {
        if (isActive) resetPlaybackState();
    });
}

const observer = new MutationObserver(() => {
    handleCaptionUpdate();
});

function startObserving() {
    const player = document.querySelector('.html5-video-player');
    if (player) {
        observer.observe(player, { childList: true, subtree: true, characterData: true });
    } else {
        setTimeout(startObserving, 1000);
    }
}

// YouTube SPA navigasyonu: yeni videoya geçişte durumu temizle, video elementini yeniden bağla
window.addEventListener('yt-navigate-finish', () => {
    resetPlaybackState();
    startObserving();
    bindVideoEvents();
});

startObserving();
bindVideoEvents();
