let speed = 1.5;
let pitch = 1.0;
let selectedVoiceName = null;
let isActive = true;
const synth = window.speechSynthesis;

let isSpeaking = false;
let speechQueue = [];
const activeUtterances = new Set();

let lastKnownText = "";
let sentenceBuffer = "";
let flushTimer = null;

chrome.storage.local.get(['speed', 'pitch', 'selectedVoice', 'isActive'], (result) => {
    if (result.speed) speed = parseFloat(result.speed);
    if (result.pitch !== undefined) pitch = parseFloat(result.pitch);
    if (result.selectedVoice) selectedVoiceName = result.selectedVoice;
    isActive = result.isActive === true;
});

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.type === 'updateSettings') {
        const wasActive = isActive;
        speed = parseFloat(request.speed);
        pitch = parseFloat(request.pitch);
        selectedVoiceName = request.voiceName;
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
    activeUtterances.clear();
    clearTimeout(flushTimer);
    isSpeaking = false;
}

function toggleCaptions(shouldEnable) {
    const ccButton = document.querySelector('.ytp-subtitles-button');
    if (ccButton) {
        const isPressed = ccButton.getAttribute('aria-pressed') === 'true';
        if (shouldEnable && !isPressed) ccButton.click();
    } else {
        setTimeout(() => toggleCaptions(shouldEnable), 1000);
    }
}

function getVoiceByName(name) {
    const voices = synth.getVoices();
    return voices.find(v => v.name === name) || null;
}

function processSpeechQueue() {
    if (!isActive || isSpeaking || speechQueue.length === 0) return;

    if (synth.paused) {
        synth.resume();
    }

    const textToSpeak = speechQueue.shift();
    if (!textToSpeak) return;

    isSpeaking = true;
    const utterance = new SpeechSynthesisUtterance(textToSpeak);
    utterance.rate = speed;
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
        activeUtterances.delete(utterance);
        isSpeaking = false;
        setTimeout(processSpeechQueue, 50);
    };

    utterance.onend = () => {
        cleanup();
    };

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

function flushBuffer() {
    clearTimeout(flushTimer);
    const textToSpeak = sentenceBuffer.trim();
    sentenceBuffer = ""; 
    if (textToSpeak) {
        speechQueue.push(textToSpeak);
        processSpeechQueue();
    }
}

function getWords(text) {
    if (!text) return [];
    return text.trim().split(/\s+/).filter(Boolean);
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

function handleCaptionUpdate() {
    if (!isActive) return;

    const segments = document.querySelectorAll('.ytp-caption-segment');
    let fullText = Array.from(segments).map(s => s.textContent).join(' ');
    
    if (!fullText) return;

    let processedText = fullText.replace(/\[.*?\]/g, "");
    processedText = processedText.replace(/\bc\+\+/gi, "si plas plas")
                               .replace(/\bC\b/g, "si")
                               .replace(/\+\+/g, " plus plus ");
    
    const cleanText = processedText.replace(/[.,\/#!$%\^&\*;:{}=\-_`~()]/g, " ").replace(/\s+/g, " ").trim();
    
    if (!cleanText || cleanText === lastKnownText) return;

    const overlapLen = extractOverlapLength(lastKnownText, cleanText);
    const addedPart = extractNewWords(lastKnownText, cleanText);

    if (lastKnownText && overlapLen === 0) {
        flushBuffer();
    }

    lastKnownText = cleanText;

    if (addedPart) {
        sentenceBuffer += (sentenceBuffer ? " " : "") + addedPart;
    }

    clearTimeout(flushTimer);

    if (/[.!?;\n]/.test(processedText)) {
        flushBuffer();
    } else {
        flushTimer = setTimeout(flushBuffer, 2500);
    }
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

startObserving();
