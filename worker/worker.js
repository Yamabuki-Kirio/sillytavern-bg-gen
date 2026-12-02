import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import YAML from 'yaml';
import { chromium } from 'playwright-core';

const PORT = Number(process.env.BG_WORKER_PORT || 8124);
const BIND_HOST = process.env.BG_WORKER_HOST || '0.0.0.0';
const ST_URL = (process.env.ST_URL || 'http://127.0.0.1:8123').replace(/\/+$/, '');
const ST_CONFIG_PATH = process.env.ST_CONFIG_PATH || '/opt/sillytavern/config/config.yaml';
const ST_DATA_DIR = process.env.ST_DATA_DIR || '/opt/sillytavern/data/default-user';
const CHROME_PATH = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const IDLE_TIMEOUT_MS = Number(process.env.BG_IDLE_TIMEOUT_MS || 5 * 60 * 1000);

const jobs = new Map();
const jobQueue = [];
let processingQueue = false;

let browser = null;
let context = null;
let page = null;
let browserReady = false;
let initPromise = null;
let lastPageLoadedAt = 0;
let idleTimer = null;

function cancelIdleShutdown() {
    if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
    }
}

function scheduleIdleShutdown() {
    cancelIdleShutdown();
    if (!browser && !page) return;
    if (IDLE_TIMEOUT_MS <= 0) return;
    idleTimer = setTimeout(async () => {
        idleTimer = null;
        if (processingQueue || jobQueue.length > 0 || initPromise) {
            scheduleIdleShutdown();
            return;
        }
        console.info('[bg-worker] Idle timeout reached; closing headless Chrome to save CPU/RAM');
        await closeBrowserQuietly();
    }, IDLE_TIMEOUT_MS);
    idleTimer.unref?.();
}

function getLatestConfigMtime() {
    let maxMtime = 0;
    const checkFile = (p) => {
        try {
            const st = fs.statSync(p);
            if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
        } catch {
            // ignore missing
        }
    };
    const checkDir = (dir) => {
        try {
            const st = fs.statSync(dir);
            if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
            for (const name of fs.readdirSync(dir)) {
                checkFile(path.join(dir, name));
            }
        } catch {
            // ignore missing
        }
    };

    checkFile(path.join(ST_DATA_DIR, 'settings.json'));
    checkFile(path.join(ST_DATA_DIR, 'secrets.json'));
    checkDir(path.join(ST_DATA_DIR, 'OpenAI Settings'));
    checkDir(path.join(ST_DATA_DIR, 'worlds'));
    checkDir(path.join(ST_DATA_DIR, 'characters'));
    return maxMtime;
}

function isAllowedClient(remoteAddress = '') {
    const addr = String(remoteAddress).replace(/^::ffff:/, '');
    return (
        addr === '127.0.0.1' ||
        addr === '::1' ||
        addr.startsWith('172.') ||
        addr.startsWith('10.') ||
        addr.startsWith('192.168.')
    );
}

function readStCredentials() {
    if (process.env.ST_USER && process.env.ST_PASS) {
        return { username: process.env.ST_USER, password: process.env.ST_PASS };
    }
    try {
        const raw = fs.readFileSync(ST_CONFIG_PATH, 'utf8');
        const cfg = YAML.parse(raw) || {};
        if (cfg.basicAuthMode && cfg.basicAuthUser?.username) {
            return {
                username: String(cfg.basicAuthUser.username),
                password: String(cfg.basicAuthUser.password || ''),
            };
        }
    } catch (err) {
        console.warn('[bg-worker] Could not read ST config.yaml credentials:', err?.message || err);
    }
    return null;
}

function trimJobHistory() {
    if (jobs.size <= 30) return;
    const finished = [...jobs.values()]
        .filter(j => j.status !== 'running' && j.status !== 'queued')
        .sort((a, b) => a.createdAt - b.createdAt);
    while (jobs.size > 30 && finished.length > 0) {
        const oldest = finished.shift();
        jobs.delete(oldest.jobId);
    }
}

async function closeBrowserQuietly() {
    browserReady = false;
    try {
        if (browser) await browser.close();
    } catch {
        // ignore
    }
    browser = null;
    context = null;
    page = null;
}

async function ensureReadyPage(forceReload = false) {
    cancelIdleShutdown();
    if (browserReady && page && !page.isClosed() && !forceReload) {
        try {
            const ok = await page.evaluate(() => (
                typeof SillyTavern !== 'undefined' &&
                typeof SillyTavern.getContext === 'function' &&
                Boolean(document.getElementById('send_textarea'))
            ));
            if (ok) return page;
        } catch {
            // recover below
        }
    }

    if (initPromise) return initPromise;

    initPromise = (async () => {
        try {
            if (!browser || !browser.isConnected() || !page || page.isClosed()) {
                await closeBrowserQuietly();
                const creds = readStCredentials();
                browser = await chromium.launch({
                    executablePath: CHROME_PATH,
                    headless: true,
                    args: [
                        '--headless=new',
                        '--no-sandbox',
                        '--disable-setuid-sandbox',
                        '--disable-dev-shm-usage',
                        '--disable-gpu',
                        '--disable-software-rasterizer',
                        '--disable-gpu-compositing',
                        '--disable-webgl',
                        '--disable-webgl2',
                        '--disable-accelerated-2d-canvas',
                        '--disable-extensions',
                        '--renderer-process-limit=2',
                        '--no-first-run',
                        '--no-default-browser-check',
                        '--mute-audio',
                    ],
                });

                context = await browser.newContext({
                    ...(creds ? { httpCredentials: creds } : {}),
                    viewport: { width: 1280, height: 800 },
                });

                await context.addInitScript(() => {
                    try {
                        localStorage.setItem('st_bg_gen_enabled', 'false');
                    } catch {
                        // ignore
                    }
                });

                page = await context.newPage();

                await page.route('**/*', route => {
                    const req = route.request();
                    if (req.url().includes('/ai/generate-image')) {
                        return route.abort();
                    }
                    const rType = req.resourceType();
                    if (rType === 'image' || rType === 'media' || rType === 'font') {
                        return route.abort();
                    }
                    return route.continue();
                });

                page.on('dialog', async dialog => {
                    try {
                        await dialog.accept();
                    } catch {
                        // ignore
                    }
                });

                page.on('pageerror', err => {
                    console.warn('[bg-worker] pageerror:', err?.message || err);
                });

                await page.goto(ST_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
            } else if (forceReload) {
                await page.goto(ST_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
            }

            await page.waitForFunction(() => {
                if (typeof SillyTavern === 'undefined' || typeof SillyTavern.getContext !== 'function') return false;
                const ctx = SillyTavern.getContext();
                if (!Array.isArray(ctx.characters) || ctx.characters.length === 0) return false;
                if (!document.getElementById('send_textarea') || !document.getElementById('send_but')) return false;
                const preloader = document.getElementById('preloader');
                if (preloader && getComputedStyle(preloader).display !== 'none') return false;
                return true;
            }, null, { timeout: 90_000 });

            await page.waitForTimeout(1500);
            browserReady = true;
            lastPageLoadedAt = Date.now();
            console.info('[bg-worker] Headless SillyTavern tab ready');
            return page;
        } finally {
            initPromise = null;
        }
    })();

    return initPromise;
}

async function runHostedJob(job) {
    job.status = 'running';
    job.startedAt = Date.now();
    console.info(`[bg-worker] Running job ${job.jobId} -> avatarDir=${job.avatarDir}, chatId=${job.chatId}, mode=${job.mode}`);

    try {
        const latestMtime = getLatestConfigMtime();
        const needReload = lastPageLoadedAt > 0 && latestMtime > lastPageLoadedAt;
        if (needReload) {
            console.info('[bg-worker] Detected config/preset/worldbook update on disk, reloading headless tab...');
        }
        let p = await ensureReadyPage(needReload);

        const switchRes = await p.evaluate(async ({ avatarDir, chatId }) => {
            const ctx = SillyTavern.getContext();
            const normTarget = String(avatarDir || '').replace(/\.png$/i, '');

            let chid = ctx.characters.findIndex(c => c && String(c.avatar || '').replace(/\.png$/i, '') === normTarget);
            if (chid === -1 && typeof ctx.getCharacters === 'function') {
                await ctx.getCharacters();
                chid = ctx.characters.findIndex(c => c && String(c.avatar || '').replace(/\.png$/i, '') === normTarget);
            }
            if (chid === -1) {
                return { ok: false, error: `Character not found: ${avatarDir}` };
            }

            if (Number(ctx.characterId) !== chid) {
                await ctx.selectCharacterById(chid, { switchMenu: false });
            }

            if (ctx.getCurrentChatId?.() !== chatId) {
                await ctx.openCharacterChat(chatId);
            } else {
                await ctx.reloadCurrentChat();
            }

            await new Promise(r => setTimeout(r, 400));

            return {
                ok: true,
                currentChatId: ctx.getCurrentChatId?.(),
                chatLen: Array.isArray(ctx.chat) ? ctx.chat.length : 0,
            };
        }, { avatarDir: job.avatarDir, chatId: job.chatId });

        if (!switchRes?.ok) {
            throw new Error(switchRes?.error || 'Failed to select character/chat');
        }

        const prevLen = switchRes.chatLen || 0;

        const genOutcome = await p.evaluate(async ({ mode, text, prevLen }) => {
            const ctx = SillyTavern.getContext();
            const sendBut = document.getElementById('send_but');
            const textarea = document.getElementById('send_textarea');
            if (!sendBut || !textarea) {
                throw new Error('Send button or textarea missing');
            }

            return await new Promise((resolve) => {
                let done = false;
                let endedSaw = false;
                let lastErrorToast = '';

                const origToastrError = typeof toastr !== 'undefined' && typeof toastr.error === 'function'
                    ? toastr.error.bind(toastr)
                    : null;

                if (origToastrError) {
                    toastr.error = function (msg, title, opts) {
                        lastErrorToast = [title, msg].filter(Boolean).map(String).join(': ');
                        return origToastrError(msg, title, opts);
                    };
                }

                const cleanup = () => {
                    if (origToastrError) {
                        toastr.error = origToastrError;
                    }
                    ctx.eventSource.removeListener?.(ctx.event_types.GENERATION_ENDED, onEnded);
                    ctx.eventSource.removeListener?.(ctx.event_types.GENERATION_STOPPED, onStopped);
                    clearTimeout(timer);
                };

                const finish = async (okStatus, extraErr = '') => {
                    if (done) return;
                    done = true;
                    await new Promise(r => setTimeout(r, 700));
                    cleanup();

                    const chatArr = Array.isArray(ctx.chat) ? ctx.chat : [];
                    const lastMsg = chatArr.length > 0 ? chatArr[chatArr.length - 1] : null;
                    const assistantAdded = chatArr.length > prevLen && lastMsg && !lastMsg.is_user;
                    const replyLen = assistantAdded ? String(lastMsg.mes || '').length : 0;
                    const assistantMessage = lastMsg ? JSON.parse(JSON.stringify(lastMsg)) : null;

                    if (okStatus && assistantAdded && replyLen > 0) {
                        resolve({ ok: true, length: replyLen, chatLen: chatArr.length, assistantMessage });
                    } else if (okStatus && !lastErrorToast && lastMsg && !lastMsg.is_user && String(lastMsg.mes || '').length > 0) {
                        resolve({ ok: true, length: String(lastMsg.mes).length, chatLen: chatArr.length, assistantMessage });
                    } else {
                        resolve({
                            ok: false,
                            error: extraErr || lastErrorToast || 'Generation completed without an assistant reply',
                        });
                    }
                };

                const onEnded = () => {
                    endedSaw = true;
                    finish(true);
                };
                const onStopped = () => {
                    if (!endedSaw) finish(false, lastErrorToast || 'Generation stopped');
                };

                ctx.eventSource.on(ctx.event_types.GENERATION_ENDED, onEnded);
                ctx.eventSource.on(ctx.event_types.GENERATION_STOPPED, onStopped);

                const timer = setTimeout(() => {
                    finish(false, 'Hosted generation timed out after 600s');
                }, 600_000);

                try {
                    if (mode === 'regenerate') {
                        ctx.Generate('regenerate');
                    } else {
                        textarea.value = String(text || '');
                        textarea.dispatchEvent(new Event('input', { bubbles: true }));
                        sendBut.click();
                    }
                } catch (err) {
                    finish(false, err?.message || String(err));
                }
            });
        }, { mode: job.mode, text: job.text, prevLen });

        if (!genOutcome?.ok) {
            throw new Error(genOutcome?.error || 'Hosted generation failed');
        }

        job.status = 'done';
        job.finishedAt = Date.now();
        job.length = genOutcome.length || 0;
        job.chatLen = genOutcome.chatLen || 0;
        job.assistantMessage = genOutcome.assistantMessage || null;
        console.info(`[bg-worker] Job ${job.jobId} DONE (${job.length} chars) in ${Math.round((job.finishedAt - job.createdAt) / 1000)}s`);
    } catch (err) {
        job.status = 'error';
        job.finishedAt = Date.now();
        job.error = err?.message || String(err);
        console.error(`[bg-worker] Job ${job.jobId} ERROR:`, job.error);

        if (/closed|crash|crashed|target|context/i.test(job.error)) {
            await closeBrowserQuietly();
        }
    }
}

async function processQueue() {
    if (processingQueue) return;
    processingQueue = true;
    cancelIdleShutdown();
    try {
        while (jobQueue.length > 0) {
            cancelIdleShutdown();
            const job = jobQueue.shift();
            if (job) await runHostedJob(job);
        }
    } finally {
        processingQueue = false;
        scheduleIdleShutdown();
    }
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        req.on('data', chunk => {
            total += chunk.length;
            if (total > 10 * 1024 * 1024) {
                reject(new Error('Body too large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            try {
                const text = Buffer.concat(chunks).toString('utf8');
                resolve(text ? JSON.parse(text) : {});
            } catch (err) {
                reject(err);
            }
        });
        req.on('error', reject);
    });
}

const server = http.createServer(async (req, res) => {
    if (!isAllowedClient(req.socket?.remoteAddress)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden' }));
        return;
    }

    const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');

    if (req.method === 'GET' && url.pathname === '/health') {
        res.end(JSON.stringify({
            ok: true,
            browserReady,
            queueLength: jobQueue.length,
            processing: processingQueue,
        }));
        return;
    }

    if (req.method === 'GET' && url.pathname === '/status') {
        const jobId = url.searchParams.get('jobId');
        if (jobId) {
            res.end(JSON.stringify({ ok: true, workerReady: browserReady, job: jobs.get(jobId) || null }));
            return;
        }
        const list = [...jobs.values()]
            .sort((a, b) => b.createdAt - a.createdAt)
            .slice(0, 15)
            .map(({ assistantMessage: _omitted, ...rest }) => rest);
        res.end(JSON.stringify({ ok: true, workerReady: browserReady, jobs: list }));
        return;
    }

    if (req.method === 'POST' && url.pathname === '/dispatch') {
        try {
            const body = await readJsonBody(req);
            const { avatarDir, chatId, characterName, text, mode } = body || {};
            const jobMode = mode === 'regenerate' ? 'regenerate' : 'send';
            if (!avatarDir || !chatId || (jobMode === 'send' && typeof text !== 'string')) {
                res.writeHead(400);
                res.end(JSON.stringify({ ok: false, error: 'Missing avatarDir, chatId, or text' }));
                return;
            }

            const jobId = body.jobId || crypto.randomUUID();
            const job = {
                jobId,
                status: 'queued',
                mode: jobMode,
                text: jobMode === 'send' ? text : '',
                avatarDir: String(avatarDir),
                chatId: String(chatId),
                characterName: String(characterName || 'Assistant'),
                hosted: true,
                createdAt: Date.now(),
                startedAt: null,
                finishedAt: null,
                error: null,
                length: 0,
                chatLen: 0,
                assistantMessage: null,
            };
            jobs.set(jobId, job);
            trimJobHistory();
            jobQueue.push(job);
            processQueue();

            res.end(JSON.stringify({ ok: true, jobId, status: job.status, hosted: true }));
            return;
        } catch (err) {
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
            return;
        }
    }

    res.writeHead(404);
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
});

server.listen(PORT, BIND_HOST, () => {
    console.info(`[bg-worker] Listening on ${BIND_HOST}:${PORT} (on-demand headless mode, idle sleep=${Math.round(IDLE_TIMEOUT_MS / 1000)}s)`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => {
        console.info(`[bg-worker] Received ${sig}, shutting down...`);
        cancelIdleShutdown();
        await closeBrowserQuietly();
        server.close(() => process.exit(0));
    });
}
