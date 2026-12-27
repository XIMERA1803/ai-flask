const form = document.getElementById("chat-form");
const input = document.getElementById("text");
const messages = document.getElementById("messages");
const sendButton = document.getElementById("send-button");
const micButton = document.getElementById("mic-button");

const ASR_URL = "ws://127.0.0.1:8013/ws/asr/ctc";
const ASR_RATE = 16000;
const CHUNK_SAMPLES = 4800; // 300 ms at 16 kHz

let recording = false;
let socket = null;
let audioContext = null;
let mediaStream = null;
let sourceNode = null;
let processorNode = null;
let pcmBuffer = [];
let recognizedText = "";
let voiceBaseText = "";
let voiceCommittedText = "";
let voiceCurrentText = "";
let voiceSessionStarted = false;

function appendSpeech(base, next) {
    const a = String(base || "").trim();
    const b = String(next || "").trim();
    if (!b) return a;
    if (!a) return b;
    if (b === a || a.endsWith(b)) return a;
    if (b.startsWith(a)) return b;
    return a + " " + b;
}

function getCurrentUtterance(text) {
    const value = String(text || "").trim();
    const committed = voiceCommittedText.trim();
    if (committed && value.startsWith(committed)) {
        return value.slice(committed.length).trim();
    }
    return value;
}

function renderVoiceText() {
    input.value = [voiceBaseText, voiceCommittedText, voiceCurrentText]
        .map(part => String(part || "").trim())
        .filter(Boolean)
        .join(" ");
}

function addMessage(text, type) {
    const p = document.createElement("p");
    p.className = type;
    p.textContent = text;
    messages.appendChild(p);
    messages.scrollTop = messages.scrollHeight;
    return p;
}

function setLoading(isLoading) {
    input.disabled = isLoading;
    sendButton.disabled = isLoading;
    if (!isLoading) input.focus();
}

function setMicState(active, label) {
    recording = active;
    micButton.classList.toggle("recording", active);
    micButton.setAttribute("aria-pressed", String(active));
    micButton.title = label;
    micButton.setAttribute("aria-label", label);
    micButton.textContent = active ? "■" : "🎙";
}

function floatTo16BitPCM(samples) {
    const pcm = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
        const sample = Math.max(-1, Math.min(1, samples[i]));
        pcm[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
    }
    return pcm.buffer;
}

function resampleTo16k(inputSamples, inputRate) {
    if (inputRate === ASR_RATE) return inputSamples;
    const ratio = inputRate / ASR_RATE;
    const outputLength = Math.floor(inputSamples.length / ratio);
    const output = new Float32Array(outputLength);
    for (let i = 0; i < outputLength; i++) {
        const position = i * ratio;
        const left = Math.floor(position);
        const right = Math.min(left + 1, inputSamples.length - 1);
        const fraction = position - left;
        output[i] = inputSamples[left] * (1 - fraction) + inputSamples[right] * fraction;
    }
    return output;
}

function sendAudio(samples) {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    for (const sample of samples) pcmBuffer.push(sample);
    while (pcmBuffer.length >= CHUNK_SAMPLES) {
        const chunk = pcmBuffer.splice(0, CHUNK_SAMPLES);
        socket.send(floatTo16BitPCM(chunk));
    }
}

function handleASRMessage(event) {
    let data;
    try {
        data = JSON.parse(event.data);
    } catch {
        return;
    }

    if (data.type === "error") {
        addMessage("Ошибка распознавания: " + (data.message || "неизвестная ошибка"), "chat");
        stopRecording(false);
        return;
    }

    if (data.type === "partial" || data.type === "final" || data.end_of_utt) {
        const text = String(data.text || data.e2e || "").trim();

        if (data.type === "final" || data.end_of_utt) {
            const finalUtterance = getCurrentUtterance(text) || voiceCurrentText;
            if (finalUtterance) {
                voiceCommittedText = appendSpeech(voiceCommittedText, finalUtterance);
            }
            voiceCurrentText = "";
            recognizedText = voiceCommittedText;
            renderVoiceText();
            input.focus();
        } else if (text) {
            voiceCurrentText = getCurrentUtterance(text);
            renderVoiceText();
        }
    }
}

async function startRecording() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error("Браузер не поддерживает доступ к микрофону. Открой сайт через localhost.");
    }

    setMicState(false, "Подключение к GigaAM...");
    socket = new WebSocket(ASR_URL);
    socket.binaryType = "arraybuffer";

    await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("GigaAM не ответил. Проверь, запущен ли сервер на 127.0.0.1:8013.")), 7000);
        socket.addEventListener("open", () => { clearTimeout(timeout); resolve(); }, { once: true });
        socket.addEventListener("error", () => { clearTimeout(timeout); reject(new Error("Не удалось подключиться к GigaAM. Проверь адрес и порт 8013.")); }, { once: true });
    });

    socket.addEventListener("message", handleASRMessage);
    socket.addEventListener("close", () => {
        if (recording) stopRecording(false);
    });

    const ready = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("GigaAM не прислал сообщение ready.")), 7000);
        const listener = (event) => {
            try {
                const data = JSON.parse(event.data);
                if (data.type === "ready") {
                    clearTimeout(timeout);
                    socket.removeEventListener("message", listener);
                    resolve(data);
                } else if (data.type === "error") {
                    clearTimeout(timeout);
                    socket.removeEventListener("message", listener);
                    reject(new Error(data.message || "Ошибка GigaAM"));
                }
            } catch {}
        };
        socket.addEventListener("message", listener);
    });

    if (ready.model_revision && ready.model_revision !== "ctc") {
        throw new Error("Подключена не CTC-модель GigaAM.");
    }

    mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    });

    audioContext = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: ASR_RATE });
    await audioContext.resume();
    sourceNode = audioContext.createMediaStreamSource(mediaStream);
    processorNode = audioContext.createScriptProcessor(4096, 1, 1);
    processorNode.onaudioprocess = (event) => {
        if (!recording) return;
        const samples = event.inputBuffer.getChannelData(0);
        sendAudio(resampleTo16k(samples, audioContext.sampleRate));
    };
    sourceNode.connect(processorNode);
    processorNode.connect(audioContext.destination);

    pcmBuffer = [];
    if (!voiceSessionStarted) {
        voiceBaseText = input.value.trim();
        voiceSessionStarted = true;
    }
    setMicState(true, "Остановить запись");
}

async function stopRecording(sendFlush = true) {
    if (!recording && !socket && !mediaStream) return;
    const activeSocket = socket;
    setMicState(false, "Начать голосовой ввод");

    if (processorNode) {
        processorNode.disconnect();
        processorNode.onaudioprocess = null;
        processorNode = null;
    }
    if (sourceNode) {
        sourceNode.disconnect();
        sourceNode = null;
    }
    if (mediaStream) {
        mediaStream.getTracks().forEach(track => track.stop());
        mediaStream = null;
    }
    if (audioContext) {
        await audioContext.close().catch(() => {});
        audioContext = null;
    }

    if (activeSocket && activeSocket.readyState === WebSocket.OPEN) {
        if (sendFlush) {
            if (pcmBuffer.length) activeSocket.send(floatTo16BitPCM(pcmBuffer));
            pcmBuffer = [];
            activeSocket.send("flush");
            // Даём серверу время отправить финальный текст после flush.
            await new Promise(resolve => setTimeout(resolve, 900));
        }
        activeSocket.close();
    }
    if (socket === activeSocket) socket = null;
    input.focus();
}

micButton.addEventListener("click", async () => {
    if (recording) {
        await stopRecording(true);
        return;
    }
    try {
        await startRecording();
    } catch (error) {
        await stopRecording(false);
        addMessage(error.message, "chat");
        setMicState(false, "Начать голосовой ввод");
    }
});

form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (recording) await stopRecording(true);

    const text = input.value.trim();
    if (!text) return;

    addMessage(text, "user");
    input.value = "";
    voiceBaseText = "";
    voiceCommittedText = "";
    voiceCurrentText = "";
    recognizedText = "";
    voiceSessionStarted = false;
    setLoading(true);

    const pending = addMessage("Печатает...", "chat");

    try {
        const res = await fetch("/chat", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Ошибка сервера");
        pending.textContent = data.response;
    } catch (err) {
        pending.textContent = "Ошибка: " + err.message;
    } finally {
        setLoading(false);
        messages.scrollTop = messages.scrollHeight;
    }
});
