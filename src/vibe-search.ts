const WIDGET_ID = 'tovibe-widget'
const LOG = (...args: unknown[]) => console.log('[ToVibe]', ...args)

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const api = () => (window as any).pulsesyncApi

function encodeQ2VSeed(value: string): string {
    const valueBytes = new TextEncoder().encode(value)
    if (valueBytes.length > 127) throw new Error('Query too long (max 127 bytes)')
    const bytes = new Uint8Array(2 + valueBytes.length)
    bytes[0] = 0x0a
    bytes[1] = valueBytes.length
    bytes.set(valueBytes, 2)
    let binary = ''
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
    return 'q2v:' + btoa(binary)
}

function decodeQ2VSeed(seed: string): string | null {
    if (!seed.startsWith('q2v:')) return null
    try {
        const bytesBinary = atob(seed.slice(4))
        const bytes = Uint8Array.from(bytesBinary, (char) => char.charCodeAt(0))
        if (bytes.length < 2 || bytes[0] !== 0x0a) return null
        const length = bytes[1]
        if (length <= 0 || 2 + length > bytes.length) return null
        return new TextDecoder().decode(bytes.slice(2, 2 + length))
    } catch {
        return null
    }
}

function isMyWaveLabel(value: string): boolean {
    return value.trim().toLowerCase() === 'моя волна'
}

function getCurrentWaveQuery(): string {
    try {
        const state = api()?.getState?.()
        const currentContextState = state?.currentContext?.value
        const currentWaveName =
            currentContextState?.data?.meta?.session?.wave?.name ??
            currentContextState?.contextData?.meta?.session?.wave?.name
        if (typeof currentWaveName === 'string' && currentWaveName.trim()) return currentWaveName.trim()

        const currentContextId =
            currentContextState?.data?.meta?.id ??
            currentContextState?.contextData?.meta?.id
        if (typeof currentContextId === 'string') {
            const decodedCurrent = decodeQ2VSeed(currentContextId)
            if (decodedCurrent?.trim()) return decodedCurrent.trim()
        }

        const queue = api()?.getQueue?.()
        const firstItem = Array.isArray(queue) ? queue[0] : null
        const contextData = firstItem?.context?.contextData
        const waveName = contextData?.meta?.session?.wave?.name
        if (typeof waveName === 'string' && waveName.trim()) return waveName.trim()

        const contextId = contextData?.meta?.id
        if (typeof contextId === 'string') {
            const decoded = decodeQ2VSeed(contextId)
            if (decoded?.trim()) return decoded.trim()
        }
    } catch (error) {
        LOG('getCurrentWaveQuery failed:', error)
    }
    return ''
}

function playVibeWithQuery(query: string): void {
    const seed = encodeQ2VSeed(query.trim())
    LOG('seed:', seed)

    api()?._waitForPlayer((player: any) => {
        try {
            const pb = player.playbackController.activePlayback.observableValue.value
            const ctx = player.factory.contextFactory.create({
                data: {
                    type: 'vibe',
                    meta: { id: seed },
                    seeds: [seed],
                    from: 'desktop-wave_landing_screen-radio-wheel-default',
                    includeTracksInResponse: true,
                    interactive: true,
                    parentContextId: undefined,
                    queue: undefined,
                    trackToStartFrom: undefined,
                },
            })

            LOG('context created:', ctx?.constructor?.name)
            void performContextSwitch(pb, ctx)
        } catch (e) {
            LOG('error:', e)
        }
    })
}

let switchInFlight = false
let playContextSupported = true
let runtimeGuardsInstalled = false
let q2vFeedbackSuppressedLogged = false

function shouldSuppressFeedbackError(value: unknown): boolean {
    const text = String(value ?? '')
    return text.includes('No session was created in map') || text.includes('Can not store history feedback') || text.includes('Can not store feedbacks for sending')
}

function shouldSuppressMstDetachedError(value: unknown): boolean {
    const text = String(value ?? '')
    return text.includes('[mobx-state-tree] You are trying to read or write to an object that is no longer part of a state tree')
}

function extractErrorMessage(value: unknown): string {
    if (typeof value === 'string') return value
    if (value && typeof value === 'object') {
        const objectValue = value as { message?: unknown; reason?: unknown; cause?: unknown }
        if (typeof objectValue.message === 'string') return objectValue.message
        if (typeof objectValue.reason === 'string') return objectValue.reason
        if (objectValue.reason && typeof objectValue.reason === 'object') {
            const reason = objectValue.reason as { message?: unknown }
            if (typeof reason.message === 'string') return reason.message
        }
        if (objectValue.cause && typeof objectValue.cause === 'object') {
            const cause = objectValue.cause as { message?: unknown }
            if (typeof cause.message === 'string') return cause.message
        }
    }
    return String(value ?? '')
}

function isQ2VContextInstance(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false
    const instance = value as {
        data?: { meta?: { id?: unknown } }
        contextData?: { meta?: { id?: unknown } }
        meta?: { id?: unknown }
    }
    const id =
        instance.data?.meta?.id ??
        instance.contextData?.meta?.id ??
        instance.meta?.id
    return typeof id === 'string' && id.startsWith('q2v:')
}

function installRuntimeErrorGuards(): void {
    if (runtimeGuardsInstalled) return
    runtimeGuardsInstalled = true

    window.addEventListener('unhandledrejection', (event) => {
        const message = extractErrorMessage(event.reason)
        if (shouldSuppressFeedbackError(message) || shouldSuppressMstDetachedError(message)) {
            LOG('unhandledrejection suppressed:', message)
            event.preventDefault()
        }
    })

    window.addEventListener('error', (event) => {
        const message = extractErrorMessage(event.error ?? event.message)
        if (shouldSuppressFeedbackError(message) || shouldSuppressMstDetachedError(message)) {
            LOG('window.error suppressed:', message)
            event.preventDefault()
        }
    }, true)
}

function installPlaybackMethodGuards(pb: any): void {
    if (!pb || typeof pb !== 'object') return
    if ((pb as { __tovibePlaybackGuards?: boolean }).__tovibePlaybackGuards) return
    ;(pb as { __tovibePlaybackGuards?: boolean }).__tovibePlaybackGuards = true

    const guardMethod = (methodName: 'moveForward' | 'moveBackward') => {
        if (typeof pb[methodName] !== 'function') return
        const originalMethod = pb[methodName].bind(pb)
        pb[methodName] = (...args: unknown[]) => {
            try {
                return Promise.resolve(originalMethod(...args)).catch((error: unknown) => {
                    const message = extractErrorMessage(error)
                    if (shouldSuppressFeedbackError(message) || shouldSuppressMstDetachedError(message)) {
                        LOG(`${methodName} suppressed known context/session error`)
                        return Promise.resolve(undefined)
                    }
                    throw error
                })
            } catch (error) {
                const message = extractErrorMessage(error)
                if (shouldSuppressFeedbackError(message) || shouldSuppressMstDetachedError(message)) {
                    LOG(`${methodName} suppressed known context/session error`)
                    return Promise.resolve(undefined)
                }
                throw error
            }
        }
    }

    guardMethod('moveForward')
    guardMethod('moveBackward')
}

function installGlobalVibeGuard(ctx: any): void {
    const proto = ctx?.constructor?.prototype
    if (!proto || typeof proto !== 'object') return

    if (!proto.__tovibeSendFeedbackGuard && typeof proto.sendFeedback === 'function') {
        const originalSendFeedback = proto.sendFeedback
        proto.sendFeedback = function (...args: unknown[]) {
            if (isQ2VContextInstance(this)) {
                if (!q2vFeedbackSuppressedLogged) {
                    q2vFeedbackSuppressedLogged = true
                    LOG('q2v context: sendFeedback disabled to keep next/prev stable')
                }
                return Promise.resolve(undefined)
            }
            try {
                return Promise.resolve(originalSendFeedback.apply(this, args)).catch((error: unknown) => {
                    if (shouldSuppressFeedbackError((error as { message?: unknown })?.message ?? error)) {
                        LOG('VibeContext.sendFeedback suppressed missing-session error')
                        return Promise.resolve(undefined)
                    }
                    throw error
                })
            } catch (error) {
                if (shouldSuppressFeedbackError((error as { message?: unknown })?.message ?? error)) {
                    LOG('VibeContext.sendFeedback suppressed missing-session error')
                    return Promise.resolve(undefined)
                }
                throw error
            }
        }
        proto.__tovibeSendFeedbackGuard = true
    }

    if (!proto.__tovibeLogVibeErrorGuard && typeof proto.logVibeError === 'function') {
        const originalLogVibeError = proto.logVibeError
        proto.logVibeError = function (...args: unknown[]) {
            if (isQ2VContextInstance(this)) return Promise.resolve(undefined)
            const firstArg = args[0] as { message?: unknown; cause?: { message?: unknown } } | undefined
            const message = firstArg?.message
            const causeMessage = firstArg?.cause?.message
            if (shouldSuppressFeedbackError(message) || shouldSuppressFeedbackError(causeMessage)) {
                LOG('VibeContext.logVibeError suppressed missing-session error')
                return Promise.resolve(undefined)
            }
            return originalLogVibeError.apply(this, args)
        }
        proto.__tovibeLogVibeErrorGuard = true
    }
}

function installFeedbackGuard(ctx: any): void {
    if (!ctx || typeof ctx !== 'object') return
    if ((ctx as { __tovibeFeedbackGuard?: boolean }).__tovibeFeedbackGuard) return

    installGlobalVibeGuard(ctx)

    const originalSendFeedback = typeof ctx.sendFeedback === 'function' ? ctx.sendFeedback.bind(ctx) : null
    if (!originalSendFeedback) return

    ;(ctx as { __tovibeFeedbackGuard?: boolean }).__tovibeFeedbackGuard = true
    ctx.sendFeedback = (...args: unknown[]) =>
        Promise.resolve(originalSendFeedback(...args)).catch((error: unknown) => {
            const message = String((error as { message?: unknown })?.message ?? error ?? '')
            if (message.includes('No session was created in map')) {
                LOG('feedback session missing: suppressed')
                return undefined
            }
            throw error
        })
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

function isBrokenPlayContextError(error: unknown): boolean {
    const message = String((error as { message?: unknown })?.message ?? error ?? '')
    return message.includes("Cannot read properties of undefined (reading 'data')")
}

async function performContextSwitch(pb: any, ctx: any): Promise<void> {
    if (switchInFlight) {
        LOG('switch skipped: previous switch is still in progress')
        return
    }
    switchInFlight = true

    const currentCtxId = pb?.contextController?.observableContext?.value?.data?.meta?.id
    LOG('before switch context id:', currentCtxId)

    try {
        installRuntimeErrorGuards()
        installPlaybackMethodGuards(pb)
        installGlobalVibeGuard(pb?.contextController?.observableContext?.value)
        installGlobalVibeGuard(ctx)

        // Use only one lifecycle path per switch to avoid internal races.
        if (playContextSupported && typeof pb?.playContext === 'function') {
            try {
                await Promise.resolve(pb.playContext(ctx))
                LOG('playContext ✓')
                return
            } catch (error) {
                if (isBrokenPlayContextError(error)) {
                    playContextSupported = false
                    LOG('playContext disabled for this session: known client bug')
                } else {
                    LOG('playContext failed:', error)
                }
            }
        }

        // Give internal queues a moment before trying fallback path.
        await sleep(120)

        // Fallback when lifecycle methods are unstable in current client build:
        // stop old playback, bind new context, and setup queue manually.
        if (typeof pb?.stop === 'function') {
            try {
                await Promise.resolve(pb.stop())
                await sleep(120)
            } catch (error) {
                LOG('stop failed:', error)
            }
        }
        pb.contextController.observableContext.value = ctx
        installFeedbackGuard(ctx)
        await Promise.resolve(pb.queueController.setupQueue({}))
        if (typeof pb?.play === 'function') {
            try {
                await Promise.resolve(pb.play())
            } catch (error) {
                LOG('play after setupQueue failed:', error)
            }
        }
        LOG('setupQueue fallback ✓')
    } finally {
        switchInFlight = false
    }
}

function createWidget(initialQuery = ''): HTMLElement {
    const root = document.createElement('div')
    root.id = WIDGET_ID
    root.className = 'tovibe-root'

    const form = document.createElement('form')
    form.className = 'tovibe-form'

    const input = document.createElement('input')
    input.type = 'text'
    input.className = 'tovibe-input'
    const normalizedInitialQuery = initialQuery.trim()
    const shouldUseMyWavePlaceholder = !normalizedInitialQuery || isMyWaveLabel(normalizedInitialQuery)
    input.placeholder = shouldUseMyWavePlaceholder ? 'Моя волна' : 'Новый вайб'
    input.value = shouldUseMyWavePlaceholder ? '' : normalizedInitialQuery
    input.autocomplete = 'off'
    input.spellcheck = false

    const clear = document.createElement('button')
    clear.type = 'button'
    clear.className = 'tovibe-clear'
    clear.setAttribute('aria-label', 'Сбросить волну')
    clear.innerHTML =
        '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg>'

    form.appendChild(input)
    form.appendChild(clear)
    root.appendChild(form)

    const resetWave = () => {
        const vibeRoot = root.closest('[class*="VibeResetButton_root"]')
        const resetButton = vibeRoot?.querySelector('[class*="VibeResetButton_button"]') as HTMLButtonElement | null
        if (resetButton) {
            resetButton.click()
            LOG('wave reset triggered')
        }
    }

    const updateClearState = () => {
        form.dataset.hasText = input.value.trim() ? 'true' : 'false'
    }
    updateClearState()

    const refreshFromPlayer = () => {
        const wave = getCurrentWaveQuery()
        if (!wave) return false
        if (document.activeElement === input) return true
        if (isMyWaveLabel(wave)) {
            input.value = ''
            input.placeholder = 'Моя волна'
            updateClearState()
            return true
        }
        input.value = wave
        input.placeholder = 'Новый вайб'
        updateClearState()
        return true
    }

    // Queue/state can be empty during first render; retry shortly.
    if (!initialQuery.trim()) {
        const retryScheduleMs = [120, 300, 700, 1200, 2000]
        for (const delay of retryScheduleMs) {
            window.setTimeout(() => {
                refreshFromPlayer()
            }, delay)
        }
    }
    window.setInterval(refreshFromPlayer, 800)

    form.addEventListener('submit', (e) => {
        e.preventDefault()
        e.stopPropagation()
        const query = input.value.trim()
        LOG('submit, query:', query)
        if (!query) {
            resetWave()
            updateClearState()
            input.blur()
            return
        }
        playVibeWithQuery(query)
        input.blur()
        updateClearState()
    })

    clear.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        input.value = ''
        input.blur()
        clear.blur()
        updateClearState()
        resetWave()
    })

    input.addEventListener('input', () => {
        if (!input.value.trim()) resetWave()
        updateClearState()
    })

    return root
}

function tryInject(): void {
    if (document.getElementById(WIDGET_ID)) return
    const vibeRoot =
        document.querySelector('[class*="VibeResetButton_root"]') ??
        document.querySelector('[class*="VibePage_context"]')
    if (!vibeRoot) return

    const host = vibeRoot as HTMLElement
    const contextTextElement = host.querySelector('[class*="VibeResetButton_context"]') as HTMLElement | null
    const initialQuery = getCurrentWaveQuery() || contextTextElement?.textContent?.trim() || ''
    const widget = createWidget(initialQuery)
    widget.classList.add('tovibe-root-inline')
    host.appendChild(widget)

    const nativeContainer = host.querySelector('[class*="VibeResetButton_container"]') as HTMLElement | null
    if (nativeContainer) {
        nativeContainer.classList.add('tovibe-hidden-native')
        nativeContainer.setAttribute('aria-hidden', 'true')
    }

    LOG('injecting into:', (host as HTMLElement).className)
    LOG('widget injected ✓')
}

LOG('script loaded')
const observer = new MutationObserver(tryInject)
observer.observe(document.body, { childList: true, subtree: true })
tryInject()
