(() => {
    const STORAGE_KEY = 'st_bg_gen_enabled';
    const SUBMIT_URL = '/api/plugins/bg-gen/submit';
    const STATUS_URL = '/api/plugins/bg-gen/status';
    const GENERATE_PATH = '/api/backends/chat-completions/generate';

    if (window.__stBgGenInstalled) return;
    window.__stBgGenInstalled = true;

    let lastGenType = 'normal';
    let genStarted = false;
    let awaitingSubmit = false;
    let prepSafetyTimer = null;
    let hidePillTimer = null;
    let elapsedTimer = null;
    const activePolls = new Map();

    function isEnabled() {
        try {
            return localStorage.getItem(STORAGE_KEY) !== 'false';
        } catch {
            return true;
        }
    }

    function setEnabled(val) {
        try {
            localStorage.setItem(STORAGE_KEY, val ? 'true' : 'false');
        } catch {
            // ignore
        }
    }

    function getCtx() {
        return typeof SillyTavern !== 'undefined' && typeof SillyTavern.getContext === 'function'
            ? SillyTavern.getContext()
            : null;
    }

    function stopElapsedTimer() {
        if (elapsedTimer) {
            clearInterval(elapsedTimer);
            elapsedTimer = null;
        }
    }

    function mountPillIntoSlot(pill) {
        const qrContainer = document.getElementById('gg-qr-container');
        if (qrContainer) {
            if (pill.parentElement !== qrContainer) {
                qrContainer.style.justifyContent = 'center';
                qrContainer.style.minWidth = '0';
                qrContainer.appendChild(pill);
            }
            return true;
        }

        const sendForm = document.getElementById('send_form');
        if (sendForm) {
            if (pill.parentElement !== sendForm) {
                sendForm.prepend(pill);
            }
            return true;
        }
        return false;
    }

    function ensurePill() {
        let pill = document.getElementById('bg_gen_status_pill');
        if (!pill) {
            pill = document.createElement('div');
            pill.id = 'bg_gen_status_pill';
            pill.style.cssText = [
                'display:none',
                'margin:0 auto',
                'padding:3px 10px',
                'max-width:100%',
                'border-radius:999px',
                'font-size:12px',
                'line-height:1.35',
                'font-weight:600',
                'white-space:nowrap',
                'overflow:hidden',
                'text-overflow:ellipsis',
                'cursor:pointer',
                'user-select:none',
                'box-sizing:border-box',
                'flex-shrink:1',
                'min-width:0',
            ].join(';');
            pill.addEventListener('click', () => {
                stopElapsedTimer();
                pill.style.display = 'none';
            });
        }
        mountPillIntoSlot(pill);
        return pill;
    }

    const STATE_STYLES = {
        preparing: {
            bg: 'rgba(59, 130, 246, 0.14)',
            border: '1px solid rgba(59, 130, 246, 0.42)',
            color: '#2563eb',
        },
        vector: {
            bg: 'rgba(99, 102, 241, 0.14)',
            border: '1px solid rgba(99, 102, 241, 0.42)',
            color: '#4f46e5',
        },
        submitted: {
            bg: 'rgba(16, 185, 129, 0.15)',
            border: '1px solid rgba(16, 185, 129, 0.45)',
            color: '#059669',
        },
        done: {
            bg: 'rgba(34, 197, 94, 0.18)',
            border: '1px solid rgba(34, 197, 94, 0.5)',
            color: '#15803d',
        },
        error: {
            bg: 'rgba(239, 68, 68, 0.16)',
            border: '1px solid rgba(239, 68, 68, 0.5)',
            color: '#dc2626',
        },
    };

    function setPillState(state, text, { autoHideMs = 0, title = '' } = {}) {
        if (hidePillTimer) {
            clearTimeout(hidePillTimer);
            hidePillTimer = null;
        }
        const pill = ensurePill();
        if (!pill) return;

        if (!state || !text) {
            stopElapsedTimer();
            pill.style.display = 'none';
            return;
        }

        const st = STATE_STYLES[state] || STATE_STYLES.preparing;
        pill.style.background = st.bg;
        pill.style.border = st.border;
        pill.style.color = st.color;
        pill.textContent = text;
        pill.title = title || text;
        pill.style.display = 'inline-block';

        if (autoHideMs > 0) {
            hidePillTimer = setTimeout(() => {
                if (pill.textContent === text) {
                    pill.style.display = 'none';
                }
            }, autoHideMs);
        }
    }

    function startRunningTimer(createdAt, prefixEmoji = '✅') {
        stopElapsedTimer();
        const render = () => {
            const secs = Math.max(0, Math.floor((Date.now() - createdAt) / 1000));
            setPillState('submitted', `${prefixEmoji} 后台生成 ${secs}s`, {
                title: '已提交服务端后台生成，现在可以切走/关网页（点击隐藏提示）',
            });
        };
        render();
        elapsedTimer = setInterval(render, 1000);
    }

    function showPreparingFeedback() {
        if (!isEnabled()) return;
        const ctx = getCtx();
        if (!ctx || ctx.characterId === undefined || ctx.selectedGroup) return;

        stopElapsedTimer();
        genStarted = false;
        awaitingSubmit = true;
        setPillState('preparing', '⏳ 准备中...', {
            title: '已收到发送，正在准备上下文与检索记忆',
        });

        if (prepSafetyTimer) clearTimeout(prepSafetyTimer);
        prepSafetyTimer = setTimeout(() => {
            if (!genStarted) {
                awaitingSubmit = false;
                const pill = document.getElementById('bg_gen_status_pill');
                if (pill && pill.textContent === '⏳ 准备中...') {
                    pill.style.display = 'none';
                }
            }
        }, 2500);
    }

    function pollJob(jobId, expectedChatId, createdAt = Date.now(), resume = false) {
        if (activePolls.has(jobId)) return;
        startRunningTimer(createdAt, resume ? '🔄' : '✅');
        const startedAt = Date.now();
        const timer = setInterval(async () => {
            if (Date.now() - startedAt > 310_000) {
                clearInterval(timer);
                activePolls.delete(jobId);
                stopElapsedTimer();
                return;
            }
            try {
                const res = await origFetch(`${STATUS_URL}?jobId=${encodeURIComponent(jobId)}`, {
                    method: 'GET',
                    credentials: 'same-origin',
                    cache: 'no-store',
                });
                if (!res.ok) return;
                const data = await res.json();
                const job = data?.job;
                if (!job || job.status === 'running') return;

                clearInterval(timer);
                activePolls.delete(jobId);
                stopElapsedTimer();

                const ctx = getCtx();
                if (job.status === 'done') {
                    setPillState('done', `🎉 已保存 (${job.length}字)`, {
                        autoHideMs: 4000,
                        title: `后台回复已生成并保存（${job.length} 字）`,
                    });
                    if (ctx && (!expectedChatId || ctx.getCurrentChatId?.() === expectedChatId) && typeof ctx.reloadCurrentChat === 'function') {
                        await ctx.reloadCurrentChat();
                        if (typeof ctx.scrollChatToBottom === 'function') {
                            ctx.scrollChatToBottom();
                        }
                    }
                    if (typeof toastr !== 'undefined') {
                        toastr.success(`后台回复已生成并保存（${job.length} 字）`, '后台生成完成', { timeOut: 4000 });
                    }
                } else if (job.status === 'error') {
                    const errText = job.error || '后台生成失败';
                    setPillState('error', '❌ 生成失败', {
                        title: `后台生成失败：${errText}（点击关闭）`,
                    });
                    if (typeof toastr !== 'undefined') {
                        toastr.error(errText, '后台生成错误', { timeOut: 8000 });
                    }
                }
            } catch {
                // ignore transient polling errors
            }
        }, 2000);
        activePolls.set(jobId, timer);
    }

    async function checkActiveJobsOnLoad() {
        if (!isEnabled()) return;
        try {
            const res = await origFetch(STATUS_URL, {
                method: 'GET',
                credentials: 'same-origin',
                cache: 'no-store',
            });
            if (!res.ok) return;
            const data = await res.json();
            const running = Array.isArray(data?.jobs) ? data.jobs.find(j => j && j.status === 'running') : null;
            if (running && running.jobId) {
                pollJob(running.jobId, running.chatId, running.createdAt || Date.now(), true);
            }
        } catch {
            // ignore
        }
    }

    const origFetch = window.fetch.bind(window);
    window.fetch = async function wrappedFetch(input, init = {}) {
        const urlStr = typeof input === 'string' ? input : (input instanceof Request ? input.url : String(input || ''));
        let pathname = urlStr;
        try {
            pathname = new URL(urlStr, window.location.origin).pathname;
        } catch {
            // keep urlStr
        }

        const method = String(init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();

        // Passive stage indicator while preparing context before submit
        if (method === 'POST' && awaitingSubmit && pathname.startsWith('/api/vectors/')) {
            setPillState('vector', '🔍 检索记忆中...', {
                title: '正在进行向量检索与记忆整理',
            });
            return origFetch(input, init);
        }

        if (method !== 'POST' || pathname !== GENERATE_PATH || !isEnabled()) {
            return origFetch(input, init);
        }

        if (lastGenType === 'quiet' || lastGenType === 'impersonate' || lastGenType === 'swipe' || lastGenType === 'continue') {
            awaitingSubmit = false;
            return origFetch(input, init);
        }

        const ctx = getCtx();
        if (!ctx || ctx.characterId === undefined || ctx.selectedGroup) {
            awaitingSubmit = false;
            return origFetch(input, init);
        }

        const ch = ctx.characters?.[ctx.characterId];
        const chatId = ctx.getCurrentChatId?.();
        const avatarDir = ch?.avatar ? String(ch.avatar).replace(/\.png$/i, '') : '';
        if (!avatarDir || !chatId) {
            awaitingSubmit = false;
            return origFetch(input, init);
        }

        let generateBody;
        try {
            const rawBody = typeof init?.body === 'string' ? init.body : (input instanceof Request ? await input.clone().text() : '');
            generateBody = JSON.parse(rawBody);
        } catch {
            awaitingSubmit = false;
            return origFetch(input, init);
        }

        if (lastGenType === 'regenerate' && typeof ctx.saveChatConditional === 'function') {
            try {
                await ctx.saveChatConditional();
            } catch {
                // ignore
            }
        }

        const headers = typeof ctx.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : { 'Content-Type': 'application/json' };
        let submitRes;
        try {
            submitRes = await origFetch(SUBMIT_URL, {
                method: 'POST',
                headers,
                credentials: 'same-origin',
                body: JSON.stringify({
                    generateBody,
                    avatarDir,
                    chatId,
                    characterName: ctx.name2 || ch?.name || 'Assistant',
                }),
            });
        } catch (err) {
            console.warn('[bg-gen] submit request failed, falling back to normal fetch:', err);
            awaitingSubmit = false;
            setPillState(null, '');
            return origFetch(input, init);
        }

        if (!submitRes.ok) {
            const errJson = await submitRes.json().catch(() => ({}));
            console.warn('[bg-gen] submit rejected, falling back to normal fetch:', errJson);
            awaitingSubmit = false;
            setPillState(null, '');
            return origFetch(input, init);
        }

        const payload = await submitRes.json().catch(() => ({}));
        if (!payload?.ok || !payload?.jobId) {
            awaitingSubmit = false;
            setPillState(null, '');
            return origFetch(input, init);
        }

        awaitingSubmit = false;
        if (typeof toastr !== 'undefined') {
            toastr.info('已提交服务端后台生成，现在可以关闭网页；生成完成后会自动保存。', '后台生成', { timeOut: 4000 });
        }

        pollJob(payload.jobId, chatId, Date.now(), false);
        setTimeout(() => {
            try {
                ctx.showSwipeButtons?.();
            } catch {
                // ignore
            }
        }, 50);

        throw new DOMException('Submitted to server background generation', 'AbortError');
    };

    function installClickListener() {
        document.addEventListener('click', (e) => {
            const target = e.target;
            if (target instanceof Element && target.closest('#send_but')) {
                showPreparingFeedback();
            }
        }, true);
    }

    function mountSettingsToggle() {
        ensurePill();
        const ctx = getCtx();
        if (!ctx) return;

        if (ctx.eventSource && ctx.event_types) {
            ctx.eventSource.on(ctx.event_types.GENERATION_STARTED, (type) => {
                lastGenType = type || 'normal';
                genStarted = true;
                if (prepSafetyTimer) {
                    clearTimeout(prepSafetyTimer);
                    prepSafetyTimer = null;
                }
                if (isEnabled() && !['quiet', 'impersonate', 'swipe', 'continue'].includes(lastGenType)) {
                    if (ctx.characterId !== undefined && !ctx.selectedGroup) {
                        awaitingSubmit = true;
                        setPillState('preparing', '⏳ 准备中...', {
                            title: '已收到发送，正在准备上下文与检索记忆',
                        });
                    }
                }
            });
            ctx.eventSource.on(ctx.event_types.GENERATION_ENDED, () => {
                lastGenType = 'normal';
                awaitingSubmit = false;
            });
            ctx.eventSource.on(ctx.event_types.GENERATION_STOPPED, () => {
                lastGenType = 'normal';
                awaitingSubmit = false;
                const pill = document.getElementById('bg_gen_status_pill');
                if (pill && (pill.textContent === '⏳ 准备中...' || pill.textContent === '🔍 检索记忆中...')) {
                    pill.style.display = 'none';
                }
            });
            ctx.eventSource.on(ctx.event_types.CHAT_CHANGED, () => {
                ensurePill();
                checkActiveJobsOnLoad();
            });
        }

        const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
        if (container && !document.getElementById('bg_gen_container')) {
            const block = document.createElement('div');
            block.id = 'bg_gen_container';
            block.className = 'extension_container';
            block.innerHTML = `
                <div class="inline-drawer">
                    <div class="inline-drawer-toggle inline-drawer-header">
                        <b>后台生成 (发完可关网页)</b>
                        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                    </div>
                    <div class="inline-drawer-content">
                        <label class="checkbox_label" for="bg_gen_enabled_toggle">
                            <input id="bg_gen_enabled_toggle" type="checkbox" ${isEnabled() ? 'checked' : ''} />
                            <span>启用服务端后台生成（发送后可直接关闭网页，自动保存到聊天记录）</span>
                        </label>
                    </div>
                </div>
            `;
            container.appendChild(block);

            const toggle = document.getElementById('bg_gen_enabled_toggle');
            if (toggle) {
                toggle.addEventListener('change', (e) => {
                    setEnabled(Boolean(e.target.checked));
                    if (!e.target.checked) setPillState(null, '');
                });
            }
        }

        // Re-anchor once GuidedGenerations finishes building #gg-qr-container, and check running jobs
        setTimeout(() => {
            ensurePill();
            checkActiveJobsOnLoad();
        }, 1200);
    }

    installClickListener();
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => setTimeout(mountSettingsToggle, 400));
    } else {
        setTimeout(mountSettingsToggle, 400);
    }
})();
