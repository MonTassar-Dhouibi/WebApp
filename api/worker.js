/* global BTC */
importScripts('mobile_bundle.js');

const MASK_256 = (1n << 256n) - 1n;
const SECP_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;

let running = false;
let timerId = null;

let config = {
    puzzle: 140,
    batchSize: 500,
    jumpType: 'fraction',
    jumpFraction: 100,
    jumpManual: '',
    targetAddress: '',
    targetPubHex: '',
    offsetK: 0n,
    currentKey: 0n,
    currentDeltaX: 1n,
    currentMSB: 0
};

// Map<compressedHex, { label, x, offset }>
let targetMap = new Map();
let targetEntries = [];
let topDeltas = [];
let evaluatedCount = 0;
let lastReportTime = 0;

function enforcePuzzleBounds(val, puzzle) {
    const p = Math.max(1, Math.min(256, puzzle | 0));
    const clamped = val & MASK_256;
    const minBit = 1n << BigInt(p - 1);
    const maxMask = (1n << BigInt(p)) - 1n;
    return (clamped & maxMask) | minBit;
}

function fastLeadingZeros256(delta) {
    if (delta === 0n) return 256;
    const hex = delta.toString(16);
    const missingNibbles = 64 - hex.length;
    const topNibble = parseInt(hex[0], 16);
    return missingNibbles * 4 + Math.clz32(topNibble) - 28;
}

function computeJumpSize() {
    const p = config.puzzle;
    if (config.jumpType === 'fraction') {
        const denom = BigInt(Math.max(1, Number(config.jumpFraction) || 1));
        const jumpVal = (1n << BigInt(p - 1)) / denom;
        return jumpVal > 0n ? jumpVal : 1n;
    }
    if (config.jumpType === 'manual') {
        let s = (config.jumpManual || '').trim();
        if (!s) return 1n;
        if (/^[0-9a-fA-F]+$/.test(s) && !s.startsWith('0x') && /[a-fA-F]/.test(s)) s = '0x' + s;
        try {
            const v = BigInt(s);
            return v > 0n ? v : 1n;
        } catch {
            return 1n;
        }
    }
    // Dance mode
    const limit = BigInt(p);
    const base = config.currentDeltaX === 0n ? 1048573n : config.currentDeltaX;
    const crawlBits = limit / 4n < 4n ? 4n : limit / 4n;
    const mask = (1n << crawlBits) - 1n;
    const folded = ((base ^ (base >> crawlBits) ^ (base >> (crawlBits * 2n))) & mask) || 3n;
    const shift = Math.min(config.currentMSB, Number(limit - 2n));
    return (folded << BigInt(Math.max(0, shift))) | 1n;
}

function recordDelta(delta, msb, label, privHex) {
    const deltaStr = delta.toString();
    if (topDeltas.some(d => d.delta === deltaStr)) return;
    if (topDeltas.length < 10 || delta < BigInt(topDeltas[topDeltas.length - 1].delta)) {
        topDeltas.push({
            delta: deltaStr,
            hex: delta.toString(16).padStart(64, '0'),
            zeroes: msb,
            label,
            priv: privHex.replace(/^0+/, '') || '0'
        });
        topDeltas.sort((a, b) => (BigInt(a.delta) < BigInt(b.delta) ? -1 : 1));
        if (topDeltas.length > 10) topDeltas.length = 10;
    }
}

function evaluateKey(keyBig, isForward) {
    const privHex = keyBig.toString(16).padStart(64, '0');
    evaluatedCount++;

    if (typeof BTC === 'undefined' || typeof BTC.deriveKeyData !== 'function') {
        return { hit: false, error: 'BTC.deriveKeyData unavailable' };
    }

    const data = BTC.deriveKeyData(privHex);
    const livePub = (data.pubKeyHex || '').toLowerCase();

    if (config.targetAddress && data.address === config.targetAddress) {
        return { hit: true, recoveredKey: keyBig, reason: 'Address Match', data };
    }

    const hitEntry = targetMap.get(livePub);
    if (hitEntry) {
        const recovered = ((keyBig + BigInt(hitEntry.offset)) % SECP_N + SECP_N) % SECP_N;
        return { hit: true, recoveredKey: recovered, reason: `Matched ${hitEntry.label}`, data };
    }

    if (livePub.length === 66 && targetEntries.length > 0) {
        const liveX = BigInt('0x' + livePub.slice(2));
        let bestDelta = null;
        let bestLabel = 'T';

        for (let i = 0; i < targetEntries.length; i++) {
            const tp = targetEntries[i];
            const delta = tp.x > liveX ? tp.x - liveX : liveX - tp.x;
            if (bestDelta === null || delta < bestDelta) {
                bestDelta = delta;
                bestLabel = tp.label;
            }
        }

        const msb = fastLeadingZeros256(bestDelta);
        config.currentDeltaX = bestDelta;
        config.currentMSB = msb;
        recordDelta(bestDelta, msb, bestLabel, privHex);
        return { hit: false, data, bestLabel, bestDelta, msb };
    }

    return { hit: false, data };
}

function runBatch(isForward, steps, isSingleStep) {
    const jumpSize = isSingleStep ? 1n : computeJumpSize();
    let lastData = null;
    let lastLabel = 'T';

    for (let i = 0; i < steps; i++) {
        config.currentKey = enforcePuzzleBounds(
            isForward ? config.currentKey + jumpSize : config.currentKey - jumpSize,
            config.puzzle
        );
        const res = evaluateKey(config.currentKey, isForward);
        if (res.error) {
            running = false;
            postMessage({ type: 'error', error: res.error });
            return;
        }
        if (res.data) lastData = res.data;
        if (res.bestLabel) lastLabel = res.bestLabel;

        if (res.hit) {
            running = false;
            postMessage({
                type: 'hit',
                recoveredKey: res.recoveredKey.toString(),
                reason: res.reason,
                data: res.data,
                evaluatedCount,
                topDeltas
            });
            return;
        }
    }

    const now = performance.now();
    if (isSingleStep || !running || now - lastReportTime >= 250) {
        lastReportTime = now;
        postMessage({
            type: 'progress',
            currentKey: config.currentKey.toString(),
            evaluatedCount,
            currentDeltaX: config.currentDeltaX.toString(),
            currentMSB: config.currentMSB,
            currentLabel: lastLabel,
            data: lastData,
            topDeltas
        });
    }
}

function walkLoop() {
    if (!running) return;
    runBatch(true, Math.max(1, Math.min(5000, config.batchSize | 0)), false);
    if (running) timerId = setTimeout(walkLoop, 0);
}

onmessage = (e) => {
    const msg = e.data;
    if (msg.type === 'config') {
        config = {
            ...config,
            ...msg.config,
            currentKey: BigInt(msg.config.currentKey ?? config.currentKey),
            offsetK: BigInt(msg.config.offsetK ?? config.offsetK)
        };
    } else if (msg.type === 'targets') {
        targetMap = new Map();
        targetEntries = (msg.entries || []).map(item => ({
            label: item.label,
            hex: item.hex.toLowerCase(),
            x: BigInt(item.x),
            offset: BigInt(item.offset)
        }));
        for (const entry of targetEntries) {
            targetMap.set(entry.hex, entry);
        }
        if (Array.isArray(msg.seedDeltas)) {
            topDeltas = msg.seedDeltas.slice(0, 10);
        }
    } else if (msg.type === 'step') {
        runBatch(Boolean(msg.isForward), 1, true);
    } else if (msg.type === 'jump') {
        runBatch(Boolean(msg.isForward), Math.max(1, Math.min(5000, config.batchSize | 0)), true);
    } else if (msg.type === 'start') {
        running = true;
        clearTimeout(timerId);
        walkLoop();
    } else if (msg.type === 'stop') {
        running = false;
        clearTimeout(timerId);
        postMessage({
            type: 'stopped',
            currentKey: config.currentKey.toString(),
            evaluatedCount,
            topDeltas
        });
    }
};
