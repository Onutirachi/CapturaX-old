// Lado de quem transmite no P2P: fica conectado à sinalização e, para cada pessoa que abre o link,
// cria uma conexão WebRTC e manda o vídeo e o áudio direto para ela (o seu upload é dividido entre
// os espectadores; nada passa pela VPS).
import { ICE_SERVERS, signalUrl, type SignalData } from "./common";
import { watchQuality } from "./recovery";

export type P2PQuality = {
    /** Tamanho que sai (a fonte é reduzida se for maior). */
    height: number;
    sourceHeight: number;
    fps: number;
    /** bits/s */
    bitrate: number;
};

export type P2PState = "connecting" | "online" | "offline" | "unauthorized" | "name_taken";

type HostMessage =
    | { type: "ready"; room: string; role: string }
    | { type: "unauthorized" | "name_taken" | "name_invalid" }
    | { type: "join" | "leave"; peer: number }
    | { type: "signal"; peer: number; data: SignalData };

const MAX_RETRY_MS = 30_000;

/**
 * O WebRTC começa em ~300 kbps e sobe aos poucos: os primeiros segundos (e cada queda) saem
 * borrados. `x-google-start-bitrate` faz começar perto do alvo; o mínimo evita desmanchar em
 * blocos por uma oscilação curta da rede (se a rede não aguenta, a resolução cai antes).
 */
function withBitrateHints(sdp: string, bitrate: number) {
    const kbps = Math.round(bitrate / 1000);
    const start = Math.min(kbps, 8000);
    const min = Math.min(Math.round(kbps / 4), 1500);
    const hints = `x-google-start-bitrate=${start};x-google-min-bitrate=${min};x-google-max-bitrate=${kbps}`;
    const payloads = new Set<string>();
    for (const match of sdp.matchAll(/^a=rtpmap:(\d+) (H264|VP8|VP9|AV1)\/90000/gim)) payloads.add(match[1]);
    return sdp.replace(/^a=fmtp:(\d+) (.*)$/gm, (line, payload: string, params: string) =>
        payloads.has(payload) && !params.includes("x-google-start-bitrate") ? `a=fmtp:${payload} ${params};${hints}` : line
    );
}

/**
 * Nunca reduzir a resolução: o WebRTC a baixava sozinho com a rede boa (medido numa live: 1080p →
 * 540p sem perda nenhuma), não voltava, e o texto da tela ficava ilegível. Se faltar rede ou
 * processador, ele descarta quadros. Navegador sem o modo novo: mantém a resolução e baixa o FPS.
 */
async function keepResolution(sender: RTCRtpSender) {
    for (const degradationPreference of ["maintain-framerate-and-resolution", "maintain-resolution"]) {
        try {
            await sender.setParameters({ ...sender.getParameters(), degradationPreference } as RTCRtpSendParameters);
            return;
        } catch (error) {
            console.warn("degradationPreference not accepted", degradationPreference, error);
        }
    }
}

export class P2PHost {
    private ws: WebSocket | null = null;
    private peers = new Map<number, RTCPeerConnection>();
    private watchers = new Map<number, () => void>();
    private closed = false;
    private retry = 0;

    constructor(
        private server: string,
        private key: string,
        private password: string,
        private nickname: string,
        private video: MediaStreamTrack,
        private audio: MediaStreamTrack | null,
        private quality: P2PQuality,
        private maxViewers: number,
        private events: { onViewers: (count: number) => void; onState: (state: P2PState) => void }
    ) {
        this.connect();
    }

    private connect() {
        if (this.closed) return;
        this.events.onState("connecting");
        const ws = new WebSocket(`${signalUrl(this.server)}?role=host&key=${encodeURIComponent(this.key)}&pass=${encodeURIComponent(this.password)}&nick=${encodeURIComponent(this.nickname)}`);
        this.ws = ws;
        ws.onmessage = (event) => {
            try {
                this.handle(JSON.parse(event.data as string) as HostMessage);
            } catch (error) {
                console.error("P2P signal error", error);
            }
        };
        ws.onclose = () => {
            if (this.ws !== ws || this.closed) return;
            this.events.onState("offline");
            // Quem já está assistindo continua (o vídeo é direto); só novas entradas esperam.
            const delay = Math.min(MAX_RETRY_MS, 1000 * 2 ** this.retry++);
            window.setTimeout(() => this.connect(), delay);
        };
    }

    private send(message: object) {
        if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
    }

    private handle(message: HostMessage) {
        switch (message.type) {
            case "ready":
                this.retry = 0;
                this.events.onState("online");
                break;
            case "unauthorized":
            case "name_taken":
            case "name_invalid":
                // Senha errada/trocada, ou apelido de outra pessoa: não adianta tentar de novo.
                this.closed = true;
                this.ws?.close();
                this.events.onState(message.type === "unauthorized" ? "unauthorized" : "name_taken");
                break;
            case "join":
                this.addPeer(message.peer).catch((error) => console.error("P2P peer failed", error));
                break;
            case "leave":
                this.removePeer(message.peer);
                break;
            case "signal":
                this.signal(message.peer, message.data).catch((error) => console.error("P2P signal failed", error));
                break;
        }
    }

    private encoding(): RTCRtpEncodingParameters {
        const { height, sourceHeight, fps, bitrate } = this.quality;
        return { maxBitrate: bitrate, maxFramerate: fps, scaleResolutionDownBy: Math.max(1, sourceHeight / Math.max(1, height)) };
    }

    private async addPeer(peer: number) {
        if (this.maxViewers > 0 && this.peers.size >= this.maxViewers) {
            this.send({ type: "kick", peer });
            return;
        }
        const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
        this.peers.set(peer, pc);
        this.events.onViewers(this.peers.size);
        // Vídeo e áudio em streams separados: no mesmo stream o navegador de quem assiste sincroniza
        // um com o outro e, quando o buffer do áudio cresce, segura o vídeo (fica em câmera lenta).
        // Os dois já saem quase sem atraso daqui, então sem sincronizar fica melhor.
        const video = pc.addTransceiver(this.video, { direction: "sendonly", streams: [new MediaStream([this.video])], sendEncodings: [this.encoding()] });
        // H.264 primeiro: o encoder da GPU e qualquer navegador tocam.
        const codecs = RTCRtpSender.getCapabilities("video")?.codecs ?? [];
        const h264 = codecs.filter((c) => c.mimeType.toLowerCase() === "video/h264");
        if (h264.length) video.setCodecPreferences([...h264, ...codecs.filter((c) => c.mimeType.toLowerCase() !== "video/h264")]);
        await keepResolution(video.sender);
        if (this.audio) pc.addTransceiver(this.audio, { direction: "sendonly", streams: [new MediaStream([this.audio])] });

        pc.onicecandidate = (event) => {
            if (event.candidate) this.send({ type: "signal", peer, data: { candidate: event.candidate.toJSON() } });
        };
        pc.onconnectionstatechange = () => {
            if (pc.connectionState === "failed" || pc.connectionState === "closed") this.removePeer(peer);
        };
        this.watchers.set(peer, watchQuality(pc, this.quality.bitrate, (bps) => this.restartEstimate(pc, bps)));
        const offer = await pc.createOffer();
        await pc.setLocalDescription({ type: "offer", sdp: withBitrateHints(offer.sdp ?? "", this.quality.bitrate) });
        this.send({ type: "signal", peer, data: { sdp: pc.localDescription!.toJSON() } });
    }

    /**
     * Faz o WebRTC recomeçar a estimativa da rede em `bps`: reaplica só deste lado a mesma oferta e
     * a mesma resposta, com outro `x-google-start-bitrate`. Quem assiste não participa.
     */
    private async restartEstimate(pc: RTCPeerConnection, bps: number) {
        const answer = pc.remoteDescription;
        if (!answer || pc.signalingState !== "stable") return;
        const sdp = answer.sdp.replace(/x-google-start-bitrate=\d+/g, `x-google-start-bitrate=${Math.round(bps / 1000)}`);
        await pc.setLocalDescription(await pc.createOffer());
        await pc.setRemoteDescription({ type: "answer", sdp });
    }

    private async signal(peer: number, data: SignalData) {
        const pc = this.peers.get(peer);
        if (!pc) return;
        if (data.sdp) await pc.setRemoteDescription(data.sdp.type === "answer" ? { type: "answer", sdp: withBitrateHints(data.sdp.sdp ?? "", this.quality.bitrate) } : data.sdp);
        if (data.candidate) await pc.addIceCandidate(data.candidate).catch(() => {});
    }

    private removePeer(peer: number) {
        const pc = this.peers.get(peer);
        if (!pc) return;
        this.peers.delete(peer);
        this.unwatch(peer);
        pc.close();
        this.events.onViewers(this.peers.size);
    }

    private unwatch(peer: number) {
        this.watchers.get(peer)?.();
        this.watchers.delete(peer);
    }

    stop() {
        this.closed = true;
        for (const peer of [...this.watchers.keys()]) this.unwatch(peer);
        this.ws?.close();
        this.ws = null;
        for (const pc of this.peers.values()) pc.close();
        this.peers.clear();
        this.events.onViewers(0);
        this.events.onState("offline");
    }
}
