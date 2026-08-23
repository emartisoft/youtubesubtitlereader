// ==============================
// MAIN world enjeksiyonu: oyuncunun kendi timedtext yanıtını yakalar.
// Sekme arka planda altyazı DOM'u donduğunda devreye giren clock-poller
// bu cue listesini kullanır. (İzole world'den erişilemez; CustomEvent ile iletilir.)
// ==============================
(function () {
    if (window.__subReaderHooked) return;
    window.__subReaderHooked = true;

    function emit(payload) {
        try {
            window.dispatchEvent(new CustomEvent('yt-sub-reader-cues', { detail: payload }));
        } catch (e) { /* yoksay */ }
    }

    function handleTimedText(text) {
        try {
            const data = JSON.parse(text);
            const events = (data.events || [])
                .filter(e => e.segs && e.tStartMs !== undefined)
                .map(e => ({
                    start: e.tStartMs / 1000,
                    end: (e.tStartMs + (e.dDurationMs || 0)) / 1000,
                    text: e.segs.map(s => s.utf8 || '').join('').replace(/\s+/g, ' ').trim()
                }))
                .filter(e => e.text);
            if (events.length) emit(JSON.stringify(events));
        } catch (e) { /* XML/srv formatı ya da boş yanıt: yoksay */ }
    }

    // fetch hook
    const origFetch = window.fetch;
    window.fetch = function (...args) {
        let url = '';
        try {
            url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
        } catch (e) { /* yoksay */ }
        const promise = origFetch.apply(this, args);
        if (url.includes('/api/timedtext')) {
            promise.then(res => {
                try {
                    res.clone().text().then(handleTimedText).catch(() => {});
                } catch (e) { /* yoksay */ }
            }).catch(() => {});
        }
        return promise;
    };

    // XHR hook
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
        this.__subReaderUrl = String(url || '');
        return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
        if (this.__subReaderUrl && this.__subReaderUrl.includes('/api/timedtext')) {
            this.addEventListener('load', () => {
                try { handleTimedText(this.responseText); } catch (e) { /* yoksay */ }
            });
        }
        return origSend.apply(this, arguments);
    };
})();
