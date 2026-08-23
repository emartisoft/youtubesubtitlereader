// Content script / popup'tan gelen mesajları offscreen dokümana relay eder.
// Offscreen yoksa (AUDIO_PLAYBACK gerekçesiyle) önce oluşturur.

const RELAY_TYPES = new Set([
    'CAPTION_TEXT',
    'VIDEO_STATE',
    'SEEKED',
    'RESET',
    'updateSettings'
]);

// Popup'ın gönderdiği tip adını offscreen'in beklediği tipe çevir
function normalizeType(type) {
    return type === 'updateSettings' ? 'SETTINGS' : type;
}

const SETTINGS_KEYS = ['speed', 'pitch', 'selectedVoice', 'isActive', 'delayTolerance'];

// chrome.storage değerlerini offscreen'in beklediği kanonik biçime çevir
function mapStoredSettings(result) {
    return {
        speed: result.speed,
        pitch: result.pitch,
        voiceName: result.selectedVoice,
        delayTolerance: result.delayTolerance || 'medium',
        isActive: result.isActive === true
    };
}

function getMappedSettings() {
    return new Promise((resolve) => {
        chrome.storage.local.get(SETTINGS_KEYS, (result) => resolve(mapStoredSettings(result)));
    });
}

async function ensureOffscreenDocument() {
    // getContexts Chrome 116+; yoksa createDocument hatasına düşer
    if (chrome.runtime.getContexts) {
        const contexts = await chrome.runtime.getContexts({
            contextTypes: ['OFFSCREEN_DOCUMENT']
        });
        if (contexts && contexts.length > 0) return;
    }

    try {
        await chrome.offscreen.createDocument({
            url: 'offscreen.html',
            reasons: ['AUDIO_PLAYBACK'],
            justification: 'Reads YouTube subtitles aloud using text-to-speech.'
        });
        console.log('[SubReader SW] Offscreen doküman oluşturuldu');

        // Yeni doküman storage'a erişemediği için mevcut ayarları bildir
        const settings = await getMappedSettings();
        await chrome.runtime.sendMessage({ type: 'SETTINGS', ...settings }).catch(() => {});
    } catch (e) {
        // "Only a single offscreen document may be created" — yarış durumunda zararsız
        console.warn('[SubReader SW] createDocument:', e && e.message);
    }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message) return;

    // Offscreen doküman storage kullanamadığından ayarları biz döndürüyoruz
    if (message.type === 'SETTINGS_REQUEST') {
        getMappedSettings().then(sendResponse);
        return true; // async sendResponse
    }

    if (!RELAY_TYPES.has(message.type)) return;

    const tabId = sender.tab ? sender.tab.id : null;
    const type = normalizeType(message.type);
    console.log('[SubReader SW] relay:', type, 'tab:', tabId);

    ensureOffscreenDocument()
        .catch((e) => console.error('[SubReader SW] ensureOffscreenDocument:', e))
        .finally(() => {
            chrome.runtime.sendMessage({ ...message, type, tabId }).catch(() => {
                // Offscreen henüz hazır değilse mesaj düşer; altyazı akışı yenilerini gönderir
            });
        });
});
