const speedRange = document.getElementById('speedRange');
const speedValue = document.getElementById('speedValue');
const pitchRange = document.getElementById('pitchRange');
const pitchValue = document.getElementById('pitchValue');
const voiceSelect = document.getElementById('voiceSelect');
const toleranceSelect = document.getElementById('toleranceSelect');
const toggleSwitch = document.getElementById('toggleSwitch');
const statusText = document.getElementById('statusText');

// Sesleri yükle
function loadVoices() {
    const voices = window.speechSynthesis.getVoices();
    voiceSelect.innerHTML = '';
    
    // Add System Default option
    const defaultOption = document.createElement('option');
    defaultOption.textContent = 'System default';
    defaultOption.value = 'SYSTEM_DEFAULT';
    voiceSelect.appendChild(defaultOption);

    voices.forEach((voice) => {
        const option = document.createElement('option');
        option.textContent = `${voice.name} (${voice.lang})`;
        option.value = voice.name;
        voiceSelect.appendChild(option);
    });

    // Kayıtlı ayarları yükle
    chrome.storage.local.get(['selectedVoice', 'speed', 'pitch', 'isActive', 'delayTolerance'], (result) => {
        if (result.selectedVoice) {
            voiceSelect.value = result.selectedVoice;
        } else {
            voiceSelect.value = 'SYSTEM_DEFAULT';
        }
        if (result.speed) {
            speedRange.value = result.speed;
            speedValue.textContent = result.speed;
        }
        if (result.pitch !== undefined) {
            pitchRange.value = result.pitch;
            pitchValue.textContent = result.pitch;
        }
        if (result.delayTolerance) {
            toleranceSelect.value = result.delayTolerance;
        } else {
            toleranceSelect.value = 'medium';
        }
        toggleSwitch.checked = result.isActive === true; // Varsayılan: Pasif
        statusText.textContent = toggleSwitch.checked ? "ON" : "OFF";
    });
}

// Sesler yüklendiğinde veya değiştiğinde
window.speechSynthesis.onvoiceschanged = loadVoices;
loadVoices();

// Ayar değiştiğinde gönder
function updateSettings() {
    const speed = speedRange.value;
    const pitch = pitchRange.value;
    const selectedVoice = voiceSelect.value;
    const delayTolerance = toleranceSelect.value;
    const isActive = toggleSwitch.checked;

    console.log("Subtitle Reader: Updating settings", { speed, pitch, selectedVoice, delayTolerance, isActive });

    statusText.textContent = isActive ? "ON" : "OFF";
    speedValue.textContent = speed;
    pitchValue.textContent = pitch;
    chrome.storage.local.set({ speed: speed, pitch: pitch, selectedVoice: selectedVoice, delayTolerance: delayTolerance, isActive: isActive });

    chrome.tabs.query({active: true, currentWindow: true}, (tabs) => {
        if (tabs.length === 0) return;
        chrome.tabs.sendMessage(tabs[0].id, {
            type: 'updateSettings',
            speed: speed,
            pitch: pitch,
            voiceName: selectedVoice,
            delayTolerance: delayTolerance,
            isActive: isActive
        }).catch(() => {
            // Silently ignore connection errors
        });
    });
}

speedRange.addEventListener('input', updateSettings);
pitchRange.addEventListener('input', updateSettings);
voiceSelect.addEventListener('change', updateSettings);
toleranceSelect.addEventListener('change', updateSettings);
toggleSwitch.addEventListener('change', updateSettings);

