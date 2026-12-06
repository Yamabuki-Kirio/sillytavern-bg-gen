(() => {
    const STORAGE_KEY = 'st_bg_gen_enabled';
    const RENDER_ACCEL_KEY = 'st_bg_gen_render_accel';
    const DISPATCH_URL = '/api/plugins/bg-gen/dispatch';
    const SUBMIT_URL = '/api/plugins/bg-gen/submit';
    const STATUS_URL = '/api/plugins/bg-gen/status';
    const SAVE_IMAGE_URL = '/api/plugins/bg-gen/save-image';
    const GENERATE_PATH = '/api/backends/chat-completions/generate';

    if (window.__stBgGenInstalled) return;
    window.__stBgGenInstalled = true;

    let lastGenType = 'normal';
    let genStarted = false;
    let awaitingSubmit = false;
    let bypassOnce = false;
    let dispatching = false;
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

    function isRenderAccelEnabled() {
        try {
            return localStorage.getItem(RENDER_ACCEL_KEY) !== 'false';
        } catch {
            return true;
        }
    }

    function setRenderAccelEnabled(val) {
        try {
            localStorage.setItem(RENDER_ACCEL_KEY, val ? 'true' : 'false');
        } catch {
            // ignore
        }
    }

    function applyRenderAccelStyle() {
        const styleId = 'bg_gen_render_accel_style';
        const existing = document.getElementById(styleId);
        if (!isRenderAccelEnabled()) {
            if (existing) existing.remove();
            return;
        }
        if (existing) return;
        const style = document.createElement('style');
        style.id = styleId;
        style.textContent = [
            '#chat .mes:not(:nth-last-child(-n+3)) {',
            '    content-visibility: auto;',
            '    contain-intrinsic-size: auto 260px;',
            '}',
            '#chat .mes, #chat .mes_text {',
            '    will-change: auto !important;',
            '    transform: none !important;',
            '    -webkit-backdrop-filter: none !important;',
            '    backdrop-filter: none !important;',
            '}',
        ].join('\n');
        (document.head || document.documentElement).appendChild(style);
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
            qrContainer.style.setProperty('display', 'flex', 'important');
            qrContainer.style.setProperty('flex', '1 1 auto', 'important');
            qrContainer.style.setProperty('width', 'auto', 'important');
            qrContainer.style.setProperty('max-width', 'none', 'important');
            qrContainer.style.setProperty('justify-content', 'center', 'important');
            qrContainer.style.setProperty('align-items', 'center', 'important');
            qrContainer.style.setProperty('min-width', '0', 'important');
            qrContainer.style.setProperty('margin-left', '4px', 'important');
            qrContainer.style.setProperty('margin-right', '4px', 'important');
            qrContainer.style.setProperty('overflow', 'visible', 'important');
            if (pill.parentElement !== qrContainer) {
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
                'padding:2px 8px',
                'width:auto',
                'max-width:100%',
                'border-radius:999px',
                'font-size:11px',
                'line-height:1.35',
                'font-weight:600',
                'white-space:nowrap',
                'overflow:hidden',
                'text-overflow:ellipsis',
                'cursor:pointer',
                'user-select:none',
                'box-sizing:border-box',
                'flex:0 0 auto',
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

    function startRunningTimer(createdAt, label = '✅ 托管') {
        stopElapsedTimer();
        const render = () => {
            const secs = Math.max(0, Math.floor((Date.now() - createdAt) / 1000));
            setPillState('submitted', `${label} ${secs}s`, {
                title: '已交由服务器后台全流程托管，现在可以切走或关闭网页（点击隐藏提示）',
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
        setPillState('preparing', '⏳ 准备', {
            title: '已收到发送，正在准备上下文与检索记忆',
        });

        if (prepSafetyTimer) clearTimeout(prepSafetyTimer);
        prepSafetyTimer = setTimeout(() => {
            if (!genStarted) {
                awaitingSubmit = false;
                const pill = document.getElementById('bg_gen_status_pill');
                if (pill && pill.textContent === '⏳ 准备') {
                    pill.style.display = 'none';
                }
            }
        }, 2500);
    }

    function pollJob(jobId, expectedChatId, createdAt = Date.now(), label = '✅ 托管') {
        if (activePolls.has(jobId)) return;
        startRunningTimer(createdAt, label);
        const startedAt = Date.now();
        const timer = setInterval(async () => {
            if (Date.now() - startedAt > 620_000) {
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
                if (!job || job.status === 'running' || job.status === 'queued') return;

                clearInterval(timer);
                activePolls.delete(jobId);
                stopElapsedTimer();

                const ctx = getCtx();
                if (job.status === 'done') {
                    setPillState('done', `🎉 已存`, {
                        autoHideMs: 4000,
                        title: `服务器托管回复已生成并保存（${job.length} 字）`,
                    });
                    if (ctx && (!expectedChatId || ctx.getCurrentChatId?.() === expectedChatId)) {
                        const canAppendIncremental = Boolean(
                            job.assistantMessage &&
                            Array.isArray(ctx.chat) &&
                            typeof ctx.addOneMessage === 'function' &&
                            (!job.chatLen || ctx.chat.length === job.chatLen - 1)
                        );
                        if (canAppendIncremental) {
                            ctx.chat.push(job.assistantMessage);
                            ctx.addOneMessage(job.assistantMessage);
                            try {
                                await ctx.eventSource?.emit?.(ctx.event_types?.CHARACTER_MESSAGE_RENDERED, ctx.chat.length - 1);
                            } catch {
                                // non-fatal
                            }
                            if (typeof ctx.scrollChatToBottom === 'function') {
                                ctx.scrollChatToBottom();
                            }
                        } else if (typeof ctx.reloadCurrentChat === 'function') {
                            await ctx.reloadCurrentChat();
                            if (typeof ctx.scrollChatToBottom === 'function') {
                                ctx.scrollChatToBottom();
                            }
                        }
                    }
                    if (typeof toastr !== 'undefined') {
                        toastr.success(`服务器已生成并保存回复（${job.length} 字）`, '托管完成', { timeOut: 4000 });
                    }
                } else if (job.status === 'error') {
                    const errText = job.error || '后台生成失败';
                    setPillState('error', '❌ 失败', {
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
            const running = Array.isArray(data?.jobs)
                ? data.jobs.find(j => j && (j.status === 'running' || j.status === 'queued'))
                : null;
            if (running && running.jobId) {
                const label = running.hosted ? '🔄 托管' : '🔄 后台';
                pollJob(running.jobId, running.chatId, running.createdAt || Date.now(), label);
            }
        } catch {
            // ignore
        }
    }

    function hasPendingAttachment() {
        const f1 = document.getElementById('file_form_input');
        const f2 = document.getElementById('embed_file_input');
        const fileForm = document.getElementById('file_form');
        return Boolean(
            f1?.files?.length ||
            f2?.files?.length ||
            (fileForm && !fileForm.classList.contains('displayNone'))
        );
    }

    async function handleHostedSendClick(e, sendBut) {
        if (bypassOnce) {
            bypassOnce = false;
            return;
        }
        if (!isEnabled() || dispatching) return;

        const ctx = getCtx();
        if (!ctx || ctx.characterId === undefined || ctx.selectedGroup) return;

        const textarea = document.getElementById('send_textarea');
        if (!textarea) return;
        const text = String(textarea.value || '');
        if (!text.trim() || hasPendingAttachment()) return;
        if (text.trimStart().startsWith('/')) return;

        const ch = ctx.characters?.[ctx.characterId];
        const chatId = ctx.getCurrentChatId?.();
        const avatarDir = ch?.avatar ? String(ch.avatar).replace(/\.png$/i, '') : '';
        if (!avatarDir || !chatId) return;

        // Intercept immediately (<1ms) before SillyTavern starts client-side vectorize/prompting
        e.preventDefault();
        e.stopImmediatePropagation();

        dispatching = true;
        setPillState('preparing', '⏳ 提交', {
            title: '正在将消息交给服务器托管',
        });

        try {
            const headers = typeof ctx.getRequestHeaders === 'function'
                ? ctx.getRequestHeaders()
                : { 'Content-Type': 'application/json' };

            const res = await origFetch(DISPATCH_URL, {
                method: 'POST',
                headers,
                credentials: 'same-origin',
                body: JSON.stringify({
                    avatarDir,
                    chatId,
                    characterName: ctx.name2 || ch?.name || 'Assistant',
                    text,
                    mode: 'send',
                }),
            });

            const payload = await res.json().catch(() => ({}));
            if (res.ok && payload?.ok && payload?.jobId) {
                textarea.value = '';
                textarea.dispatchEvent(new Event('input', { bubbles: true }));

                // Optimistically show user message in current UI without saving over disk
                try {
                    if (Array.isArray(ctx.chat) && typeof ctx.addOneMessage === 'function') {
                        const userMsg = {
                            name: ctx.name1 || 'You',
                            is_user: true,
                            is_system: false,
                            send_date: new Date().toISOString(),
                            mes: text,
                            extra: {},
                        };
                        ctx.chat.push(userMsg);
                        ctx.addOneMessage(userMsg);
                        ctx.scrollChatToBottom?.();
                    }
                } catch {
                    // non-fatal; reloadCurrentChat will sync when finished
                }

                if (typeof toastr !== 'undefined') {
                    toastr.info('已交给服务器全流程托管，现在即可关闭或切走网页。', '服务器托管', { timeOut: 4000 });
                }

                pollJob(payload.jobId, chatId, Date.now(), '✅ 托管');
                return;
            }

            console.warn('[bg-gen] /dispatch unavailable, falling back to v1.3 flow:', payload);
        } catch (err) {
            console.warn('[bg-gen] /dispatch failed, falling back to v1.3 flow:', err);
        } finally {
            dispatching = false;
        }

        // Seamless fallback to v1.3 client-side pipeline
        bypassOnce = true;
        sendBut.click();
    }

    // Fallback interception (v1.3) for Regenerate or when hosted worker is unavailable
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

        if (method === 'POST' && awaitingSubmit && pathname.startsWith('/api/vectors/')) {
            setPillState('vector', '🔍 记忆', {
                title: '正在进行向量检索与记忆整理',
            });
            return origFetch(input, init);
        }

        if (method !== 'POST' || pathname !== GENERATE_PATH || !isEnabled() || !awaitingSubmit) {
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

        pollJob(payload.jobId, chatId, Date.now(), '✅ 后台');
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
            const sendBut = target instanceof Element ? target.closest('#send_but') : null;
            if (sendBut) {
                handleHostedSendClick(e, sendBut);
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
                        showPreparingFeedback();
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
                if (pill && (pill.textContent === '⏳ 准备' || pill.textContent === '🔍 记忆')) {
                    pill.style.display = 'none';
                }
            });
            ctx.eventSource.on(ctx.event_types.CHAT_CHANGED, () => {
                ensurePill();
                checkActiveJobsOnLoad();
                setTimeout(() => installRbqImageAutoSaver(), 800);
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
                        <b>后台生成 (v2.3 服务器托管)</b>
                        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                    </div>
                    <div class="inline-drawer-content">
                        <label class="checkbox_label" for="bg_gen_enabled_toggle">
                            <input id="bg_gen_enabled_toggle" type="checkbox" ${isEnabled() ? 'checked' : ''} />
                            <span>启用服务器全流程托管（发送 0.1 秒后即可关闭网页，本机无头浏览器自动跑向量/表格/生成/保存）</span>
                        </label>
                        <label class="checkbox_label" for="bg_gen_render_accel_toggle">
                            <input id="bg_gen_render_accel_toggle" type="checkbox" ${isRenderAccelEnabled() ? 'checked' : ''} />
                            <span>启用聊天区渲染加速（屏幕外历史楼层跳过重绘，不改主题外观）</span>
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

            const accelToggle = document.getElementById('bg_gen_render_accel_toggle');
            if (accelToggle) {
                accelToggle.addEventListener('change', (e) => {
                    setRenderAccelEnabled(Boolean(e.target.checked));
                    applyRenderAccelStyle();
                });
            }
        }

        applyRenderAccelStyle();
        installRbqImageAutoSaver();
        setTimeout(() => {
            ensurePill();
            checkActiveJobsOnLoad();
        }, 1200);
    }

    const savedImgKeys = new Set();
    const inFlightImgKeys = new Set();

    function readBlobAsDataUrl(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(reader.error || new Error('FileReader failed'));
            reader.readAsDataURL(blob);
        });
    }

    async function saveImgElement(img) {
        if (!(img instanceof HTMLImageElement)) return;
        const wrap = img.closest('.st-scene-trigger-inline-wrap, .st-scene-trigger-inline-image-link');
        if (!wrap) return;

        const src = String(img.currentSrc || img.getAttribute('src') || img.src || '');
        if (!src || (!src.startsWith('blob:') && !src.startsWith('data:image/'))) return;
        if (img.dataset.bgImgSaved === '1' || savedImgKeys.has(src) || inFlightImgKeys.has(src)) return;

        inFlightImgKeys.add(src);
        try {
            const dataUrl = src.startsWith('data:image/')
                ? src
                : await origFetch(src).then(r => r.blob()).then(readBlobAsDataUrl);
            if (!dataUrl.startsWith('data:image/')) return;

            const promptWrap = img.closest('.st-scene-trigger-inline-wrap') || wrap;
            const prompt = String(promptWrap?.dataset?.prompt || img.alt || '');
            const ctx = getCtx();
            const ch = ctx?.characters?.[ctx.characterId];
            const characterName = String(ctx?.name2 || ch?.name || '');
            const chatId = String(ctx?.getCurrentChatId?.() || '');
            const headers = typeof ctx?.getRequestHeaders === 'function'
                ? ctx.getRequestHeaders()
                : { 'Content-Type': 'application/json' };

            const res = await origFetch(SAVE_IMAGE_URL, {
                method: 'POST',
                headers,
                credentials: 'same-origin',
                body: JSON.stringify({ dataUrl, prompt, characterName, chatId }),
            });
            if (!res.ok) return;
            const payload = await res.json().catch(() => null);
            if (payload?.ok) {
                img.dataset.bgImgSaved = '1';
                savedImgKeys.add(src);
            }
        } catch (err) {
            console.warn('[bg-gen] auto-save RBQ image skipped:', err);
        } finally {
            inFlightImgKeys.delete(src);
        }
    }

    function scanRbqImages(root) {
        if (!root || typeof root.querySelectorAll !== 'function') return;
        root.querySelectorAll('.st-scene-trigger-inline-wrap img, .st-scene-trigger-inline-image-link img').forEach(img => {
            saveImgElement(img);
        });
    }

    function installRbqImageAutoSaver() {
        const chatEl = document.getElementById('chat');
        if (!chatEl) return;
        scanRbqImages(chatEl);
        if (chatEl.dataset.bgImgObserver === '1') return;
        chatEl.dataset.bgImgObserver = '1';

        const observer = new MutationObserver((mutations) => {
            for (const m of mutations) {
                if (m.type === 'attributes' && m.target instanceof HTMLImageElement) {
                    saveImgElement(m.target);
                } else if (m.type === 'childList') {
                    for (const node of m.addedNodes) {
                        if (node instanceof HTMLImageElement) {
                            saveImgElement(node);
                        } else if (node instanceof Element) {
                            node.querySelectorAll?.('img').forEach(img => saveImgElement(img));
                        }
                    }
                }
            }
        });
        observer.observe(chatEl, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['src'],
        });
    }

    applyRenderAccelStyle();
    installClickListener();
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => setTimeout(mountSettingsToggle, 400));
    } else {
        setTimeout(mountSettingsToggle, 400);
    }
})();
