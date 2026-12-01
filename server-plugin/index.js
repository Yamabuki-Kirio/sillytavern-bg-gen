import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import sanitize from 'sanitize-filename';

export const info = {
    id: 'bg-gen',
    name: 'Background Generation',
    description: 'v2: 0.1s hosted browser dispatch + fallback server-side chat completion persistence',
};

const WORKER_URL = (process.env.BG_WORKER_URL || 'http://host.docker.internal:8124').replace(/\/+$/, '');
const jobs = new Map();
const MAX_HISTORY = 20;

function trimHistory() {
    if (jobs.size <= MAX_HISTORY) return;
    const finished = [...jobs.entries()]
        .filter(([, j]) => j.status !== 'running')
        .sort((a, b) => a[1].createdAt - b[1].createdAt);
    while (jobs.size > MAX_HISTORY && finished.length > 0) {
        const [id] = finished.shift();
        jobs.delete(id);
    }
}

function formatSendDate(date = new Date()) {
    const months = [
        'January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December',
    ];
    const month = months[date.getMonth()];
    const day = date.getDate();
    const year = date.getFullYear();
    let hours = date.getHours();
    const mins = String(date.getMinutes()).padStart(2, '0');
    const ampm = hours >= 12 ? 'pm' : 'am';
    hours = hours % 12 || 12;
    return `${month} ${day}, ${year} ${hours}:${mins}${ampm}`;
}

function extractReply(data) {
    if (!data || typeof data !== 'object') {
        return { text: '', reasoning: '' };
    }
    if (data.error) {
        const errMsg = typeof data.error === 'string'
            ? data.error
            : (data.error.message || JSON.stringify(data.error));
        throw new Error(errMsg);
    }

    let text = '';
    let reasoning = '';

    if (Array.isArray(data.choices) && data.choices.length > 0) {
        const choice = data.choices[0];
        const msg = choice.message || {};
        if (typeof msg.content === 'string') {
            text = msg.content;
        } else if (Array.isArray(msg.content)) {
            text = msg.content
                .filter(p => p && typeof p.text === 'string')
                .map(p => p.text)
                .join('');
        } else if (typeof choice.text === 'string') {
            text = choice.text;
        }
        if (typeof msg.reasoning_content === 'string') {
            reasoning = msg.reasoning_content;
        } else if (typeof msg.reasoning === 'string') {
            reasoning = msg.reasoning;
        }
        return { text, reasoning };
    }

    if (Array.isArray(data.content)) {
        const texts = [];
        const thoughts = [];
        for (const block of data.content) {
            if (!block || typeof block !== 'object') continue;
            if (block.type === 'thinking' && typeof block.thinking === 'string') {
                thoughts.push(block.thinking);
            } else if (typeof block.text === 'string') {
                texts.push(block.text);
            }
        }
        text = texts.join('');
        reasoning = thoughts.join('\n');
        return { text, reasoning };
    }

    if (Array.isArray(data.candidates) && data.candidates.length > 0) {
        const parts = data.candidates[0]?.content?.parts;
        if (Array.isArray(parts)) {
            const texts = [];
            const thoughts = [];
            for (const part of parts) {
                if (!part || typeof part.text !== 'string') continue;
                if (part.thought) thoughts.push(part.text);
                else texts.push(part.text);
            }
            text = texts.join('');
            reasoning = thoughts.join('\n');
            return { text, reasoning };
        }
    }

    if (typeof data.output_text === 'string') text = data.output_text;
    else if (typeof data.reply === 'string') text = data.reply;
    else if (typeof data.text === 'string') text = data.text;

    return { text, reasoning };
}

function resolveSafeChatPath(chatsRoot, avatarDir, chatId) {
    if (!chatsRoot || !avatarDir || !chatId) {
        throw new Error('Missing chats directory, avatarDir, or chatId');
    }
    const cleanAvatar = String(avatarDir).replace(/\.png$/i, '');
    const safeAvatar = sanitize(cleanAvatar);
    if (!safeAvatar || safeAvatar !== cleanAvatar || cleanAvatar.includes('..')) {
        throw new Error('Invalid avatarDir');
    }

    const rawChat = String(chatId).replace(/\.jsonl$/i, '');
    const safeChatBase = sanitize(rawChat);
    if (!safeChatBase || rawChat.includes('/') || rawChat.includes('\\') || rawChat.includes('..')) {
        throw new Error('Invalid chatId');
    }

    const rootResolved = path.resolve(chatsRoot);
    const targetPath = path.resolve(path.join(rootResolved, safeAvatar, `${safeChatBase}.jsonl`));
    if (!targetPath.startsWith(rootResolved + path.sep)) {
        throw new Error('Path escapes chats root');
    }
    if (!fs.existsSync(targetPath)) {
        throw new Error('Target chat file does not exist yet');
    }
    return targetPath;
}

async function fetchWorkerJson(pathname, init = {}) {
    const res = await fetch(`${WORKER_URL}${pathname}`, {
        ...init,
        signal: AbortSignal.timeout(4000),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
}

/**
 * Initialize plugin routes under /api/plugins/bg-gen
 * @param {import('express').Router} router
 */
export async function init(router) {
    // v2: 0.1s hosted browser dispatch (raw text + character + chatId)
    router.post('/dispatch', async (req, res) => {
        try {
            const { avatarDir, chatId, characterName, text, mode } = req.body || {};
            const jobMode = mode === 'regenerate' ? 'regenerate' : 'send';
            if (jobMode === 'send' && (typeof text !== 'string' || !text.trim())) {
                return res.status(400).json({ ok: false, error: 'Missing text' });
            }

            const chatsRoot = req.user?.directories?.chats;
            resolveSafeChatPath(chatsRoot, avatarDir, chatId);

            const jobId = crypto.randomUUID();
            const workerRes = await fetchWorkerJson('/dispatch', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    jobId,
                    avatarDir: String(avatarDir).replace(/\.png$/i, ''),
                    chatId: String(chatId).replace(/\.jsonl$/i, ''),
                    characterName: String(characterName || 'Assistant'),
                    text: jobMode === 'send' ? text : '',
                    mode: jobMode,
                }),
            });

            if (!workerRes.ok || !workerRes.data?.ok) {
                return res.status(502).json({
                    ok: false,
                    error: workerRes.data?.error || `Worker rejected dispatch (HTTP ${workerRes.status})`,
                });
            }

            return res.json(workerRes.data);
        } catch (err) {
            return res.status(400).json({ ok: false, error: err?.message || String(err) });
        }
    });

    // v1.3 fallback: already-assembled prompt submission
    router.post('/submit', async (req, res) => {
        try {
            const { generateBody, avatarDir, chatId, characterName } = req.body || {};
            if (!generateBody || typeof generateBody !== 'object') {
                return res.status(400).json({ ok: false, error: 'Missing generateBody' });
            }

            const chatsRoot = req.user?.directories?.chats;
            const chatFilePath = resolveSafeChatPath(chatsRoot, avatarDir, chatId);

            const jobId = crypto.randomUUID();
            const job = {
                jobId,
                status: 'running',
                characterName: String(characterName || 'Assistant'),
                avatarDir: String(avatarDir),
                chatId: String(chatId),
                hosted: false,
                createdAt: Date.now(),
                finishedAt: null,
                error: null,
                length: 0,
            };
            jobs.set(jobId, job);
            trimHistory();

            const upstreamBody = { ...generateBody, stream: false };
            const forwardHeaders = {
                'Content-Type': 'application/json',
            };
            for (const h of ['authorization', 'cookie', 'x-csrf-token', 'host']) {
                if (req.headers[h]) forwardHeaders[h] = req.headers[h];
            }

            const port = req.socket?.localPort || 8000;
            const upstreamUrl = `http://127.0.0.1:${port}/api/backends/chat-completions/generate`;

            const generationPromise = fetch(upstreamUrl, {
                method: 'POST',
                headers: forwardHeaders,
                body: JSON.stringify(upstreamBody),
                signal: AbortSignal.timeout(600_000),
            });

            res.json({ ok: true, jobId, status: 'running', hosted: false });

            (async () => {
                try {
                    const upstreamRes = await generationPromise;
                    const rawText = await upstreamRes.text();
                    let data;
                    try {
                        data = JSON.parse(rawText);
                    } catch {
                        throw new Error(`HTTP ${upstreamRes.status}: ${rawText.slice(0, 300)}`);
                    }
                    if (!upstreamRes.ok) {
                        throw new Error(data?.error?.message || `HTTP ${upstreamRes.status}`);
                    }

                    const { text, reasoning } = extractReply(data);
                    if (!text || !text.trim()) {
                        throw new Error('Model returned an empty reply');
                    }

                    const entry = {
                        name: job.characterName,
                        is_user: false,
                        is_system: false,
                        send_date: formatSendDate(new Date()),
                        mes: text,
                        extra: {
                            bg_gen: true,
                            model: upstreamBody.model || '',
                            ...(reasoning ? { reasoning } : {}),
                        },
                    };

                    const buf = fs.readFileSync(chatFilePath);
                    const prefix = buf.length > 0 && buf[buf.length - 1] !== 0x0a ? '\n' : '';
                    fs.appendFileSync(chatFilePath, `${prefix}${JSON.stringify(entry)}\n`, 'utf8');

                    job.status = 'done';
                    job.finishedAt = Date.now();
                    job.length = text.length;
                    job.assistantMessage = entry;
                    console.info(`[bg-gen] Job ${jobId} saved (${text.length} chars) -> ${path.basename(chatFilePath)}`);
                } catch (err) {
                    job.status = 'error';
                    job.finishedAt = Date.now();
                    job.error = err?.message || String(err);
                    console.error(`[bg-gen] Job ${jobId} failed:`, job.error);
                }
            })();
        } catch (err) {
            return res.status(400).json({ ok: false, error: err?.message || String(err) });
        }
    });

    router.get('/status', async (req, res) => {
        const jobId = req.query?.jobId ? String(req.query.jobId) : null;
        let workerReady = false;
        let workerJobs = [];
        let workerJob = null;

        try {
            const q = jobId ? `?jobId=${encodeURIComponent(jobId)}` : '';
            const wr = await fetchWorkerJson(`/status${q}`, { method: 'GET' });
            if (wr.ok && wr.data?.ok) {
                workerReady = Boolean(wr.data.workerReady);
                if (jobId) {
                    workerJob = wr.data.job || null;
                } else if (Array.isArray(wr.data.jobs)) {
                    workerJobs = wr.data.jobs;
                }
            }
        } catch {
            workerReady = false;
        }

        if (jobId) {
            const job = workerJob || jobs.get(jobId) || null;
            return res.json({ ok: true, workerReady, job });
        }

        const merged = [...workerJobs, ...jobs.values()]
            .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
            .slice(0, 15)
            .map(({ assistantMessage: _omitted, ...rest }) => rest);
        return res.json({ ok: true, workerReady, jobs: merged });
    });

    router.post('/save-image', (req, res) => {
        try {
            const { dataUrl, prompt, characterName, chatId } = req.body || {};
            const match = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(dataUrl || ''));
            if (!match) {
                return res.status(400).json({ ok: false, error: 'Invalid image dataUrl' });
            }

            const rawExt = match[1].toLowerCase();
            const ext = rawExt === 'jpeg' ? 'jpg' : rawExt;
            const buf = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
            if (!buf.length || buf.length > 25 * 1024 * 1024) {
                return res.status(400).json({ ok: false, error: 'Image size out of range' });
            }

            const hash12 = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);
            const imagesBase = req.user?.directories?.userImages || '/home/node/app/data/default-user/user/images';
            const targetDir = path.join(path.resolve(imagesBase), 'rbq-draw');
            fs.mkdirSync(targetDir, { recursive: true });

            const suffix = `_${hash12}.${ext}`;
            const existing = fs.readdirSync(targetDir).find(name => name.endsWith(suffix));
            if (existing) {
                return res.json({ ok: true, deduplicated: true, file: existing });
            }

            const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15);
            const file = `${stamp}${suffix}`;
            fs.writeFileSync(path.join(targetDir, file), buf);

            const meta = {
                file,
                savedAt: new Date().toISOString(),
                characterName: String(characterName || ''),
                chatId: String(chatId || ''),
                prompt: String(prompt || ''),
                bytes: buf.length,
            };
            fs.appendFileSync(path.join(targetDir, 'index.jsonl'), `${JSON.stringify(meta)}\n`, 'utf8');

            return res.json({ ok: true, deduplicated: false, file, bytes: buf.length });
        } catch (err) {
            return res.status(500).json({ ok: false, error: err?.message || String(err) });
        }
    });

    console.info('[bg-gen] Background Generation plugin v2.3.0 initialized');
}
