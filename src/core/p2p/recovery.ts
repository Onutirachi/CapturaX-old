// Recuperação da qualidade no P2P. Depois de um engasgo da rede o WebRTC derruba o bitrate e a
// resolução na hora, mas sobe de volta devagar (~8% por segundo, e menos ainda com a tela parada).
// Com engasgos curtos de vez em quando ele nunca chega ao topo: a imagem fica ruim para sempre.
// Aqui cada conexão é vigiada: com a rede limpa e a estimativa baixa, pede para recomeçar de um
// valor maior, em degraus. Se a rede não aguentar, espera cada vez mais antes de tentar de novo.

const CHECK_MS = 1000;
/** Checagens limpas seguidas antes de subir um degrau. */
const CLEAN_CHECKS = 3;
/** Abaixo desta parte do alvo, a qualidade está presa. */
const LOW = 0.85;
const STEP = 2;
const MAX_LOSS = 0.02;
/** Atraso acima do normal da conexão que indica fila (rede cheia). */
const MAX_EXTRA_RTT_S = 0.06;
/** Uma subida que enche a rede, ou que não se sustenta, dentro deste tempo conta como falha. */
const TRIAL_MS = 8000;
/** A estimativa caiu para menos que esta parte do valor tentado: a rede não aguenta. */
const HELD = 0.7;
const MIN_WAIT_MS = 3000;
const MAX_WAIT_MS = 60_000;

type Sample = { estimate: number; loss: number; rtt: number };

async function sample(pc: RTCPeerConnection): Promise<Sample | null> {
    let estimate = 0;
    let loss = 0;
    let rtt = 0;
    (await pc.getStats()).forEach((report) => {
        if (report.type === "candidate-pair" && report.nominated && report.availableOutgoingBitrate) {
            estimate = report.availableOutgoingBitrate;
            rtt = report.currentRoundTripTime ?? 0;
        }
        if (report.type === "remote-inbound-rtp" && report.kind === "video") loss = report.fractionLost ?? 0;
    });
    return estimate ? { estimate, loss, rtt } : null;
}

/** Vigia `pc` até a função devolvida ser chamada. `boost` recomeça a estimativa em `bps`. */
export function watchQuality(pc: RTCPeerConnection, target: number, boost: (bps: number) => Promise<void>) {
    let clean = 0;
    let baseRtt = Infinity;
    let wait = MIN_WAIT_MS;
    let triedAt = -Infinity;
    /** Valor da subida em teste (0 = nenhuma). */
    let trial = 0;
    let running = false;

    const check = async () => {
        if (pc.connectionState !== "connected" || pc.signalingState !== "stable") return;
        const now = performance.now();
        const stats = await sample(pc);
        if (!stats) return;
        // O normal da conexão pode mudar (troca de rota): o mínimo sobe devagar.
        baseRtt = Math.min(baseRtt * 1.01, stats.rtt || baseRtt);
        const congested = stats.loss > MAX_LOSS || stats.rtt > baseRtt + MAX_EXTRA_RTT_S;
        clean = congested ? 0 : clean + 1;
        if (trial && (congested || stats.estimate < trial * HELD)) {
            trial = 0;
            wait = Math.min(MAX_WAIT_MS, wait * 2);
        } else if (trial && now - triedAt > TRIAL_MS) {
            trial = 0;
            wait = MIN_WAIT_MS;
        }
        if (clean < CLEAN_CHECKS || stats.estimate >= target * LOW || now - triedAt < wait) return;
        triedAt = now;
        trial = Math.min(target, stats.estimate * STEP);
        clean = 0;
        await boost(trial);
    };

    const timer = window.setInterval(() => {
        if (running) return;
        running = true;
        check()
            .catch((error) => console.error("P2P quality check failed", error))
            .finally(() => (running = false));
    }, CHECK_MS);
    return () => window.clearInterval(timer);
}
