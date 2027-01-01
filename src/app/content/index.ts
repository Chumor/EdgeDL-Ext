import { showDownloadPicker } from '@/pages/components/download-picker';
import { showToast } from '@/pages/components/toast';
import {
    cancelNativeDownload,
    presentDownloadHandoff,
    resumeNativeDownload,
} from '@/pages/components/download-handoff';
import {
    DOWNLOAD_CLICK_TARGET_SELECTOR,
    DOWNLOAD_CONTROL_SELECTOR,
    DOWNLOAD_TRIGGER_SELECTOR,
    getDownloadUrlFromElement,
    isDownloadCandidate,
    isDownloadControl,
    isDownloadLink,
} from '@/pkg/core/detector';
import { openDownload, requestDownload } from '@/pkg/core/download';
import {
    getControlledHostname,
    getInterceptSites,
    getInterceptSitesKey,
    initializeInterceptState,
    isClassicInterceptEnabled,
    isInterceptEnabled,
    isSmartInterceptionActive,
    normalizeUrl,
    setInterceptSites,
} from '@/pkg/core/intercept';
import { extractUrlFromOnclick } from '@/pkg/utils/url';
import { sendRuntimeMessage } from '@/pkg/browser/api';
import { getMessage } from '@/pkg/browser/i18n';
import * as msg from '@/pkg/browser/messages';
import { EDGEDL_MESSAGE_SOURCE, isDownloadRequestMessage } from '@/pkg/browser/messages';
import { ARIA2_DOWNLOADER_VALUE } from '@/pkg/core/aria2';
import { findLauncherKey, openDownloader } from '@/pkg/core/launcher';
import {
    HandoffPromptQueue,
    getHostnameFromUrl,
    isPrivateOrLocalHost,
    planContentHandoffExecution,
    runDirectIntentLaunch,
} from '@/pkg/core/smart-intercept';
import { DEFAULT_DOWNLOADER_KEY, HANDOFF_MODE_KEY, SMART_INTERCEPTION_KEY } from '@/pkg/services/config';

const POPUP_COMMAND_SOURCE = 'edgedl-popup-command';
const TRUSTED_GESTURE_WINDOW_MS = 1500;
const ARIA2_GESTURE_WINDOW_MS = 15_000;
const DIRECT_LAUNCH_FALLBACK_DELAY_MS = 450;

let lastTrustedGestureAt = 0;

function isInvalidNavigationUrl(url: string) {
    const value = url.trim().toLowerCase();
    return !value || value === '#' || value === '##' || value.startsWith('javascript:');
}

interface DownloadClickCandidate {
    url: string;
    explicit: boolean;
}

function getDownloadUrlFromClick(target: HTMLElement): DownloadClickCandidate {
    const control = target.closest(DOWNLOAD_CONTROL_SELECTOR);
    const downloadTrigger = target.closest(DOWNLOAD_TRIGGER_SELECTOR);
    const link = target.closest(DOWNLOAD_CLICK_TARGET_SELECTOR) as HTMLElement | null;
    const explicit = isDownloadControl(control);

    let url = getDownloadUrlFromElement(link);

    if (isInvalidNavigationUrl(url)) {
        const onclick = link
            ? (link as HTMLElement).getAttribute('onclick') || link.closest('[onclick]')?.getAttribute('onclick')
            : target.closest('[onclick]')?.getAttribute('onclick');

        if (onclick) url = extractUrlFromOnclick(onclick) || '';
    }

    if (isInvalidNavigationUrl(url) && downloadTrigger && isDownloadLink(location.href)) {
        url = location.href;
    }

    return { url: normalizeUrl(url), explicit };
}

function allowPageNavigation(url: string) {
    const requestId =
        typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

    return new Promise<void>((resolve) => {
        let timeoutId = 0;

        const finish = () => {
            window.clearTimeout(timeoutId);
            window.removeEventListener('message', handleAcknowledgement);
            resolve();
        };
        const handleAcknowledgement = (event: MessageEvent) => {
            if (event.source !== window) return;

            const data = event.data as Record<PropertyKey, unknown> | undefined;
            if (
                data?.source === EDGEDL_MESSAGE_SOURCE &&
                data.type === 'navigation-allowed' &&
                data.requestId === requestId
            ) {
                finish();
            }
        };

        window.addEventListener('message', handleAcknowledgement);
        window.postMessage(
            {
                source: EDGEDL_MESSAGE_SOURCE,
                type: 'allow-navigation',
                requestId,
                url,
            },
            '*',
        );
        timeoutId = window.setTimeout(finish, 250);
    });
}

function resumePayloadInEdge(payload: msg.DownloadHandoffPayload) {
    const downloadId = payload.downloadId;
    payload.downloadId = undefined;
    void resumeNativeDownload(payload.url, payload.filename, {
        downloadId,
        handoffId: payload.id,
        onFallback: async () => {
            await allowPageNavigation(payload.url);
            location.href = payload.url;
        },
    });
}

function presentPageHandoff(payload: msg.DownloadHandoffPayload, forcePicker = false, onComplete?: () => void) {
    if (!payload.referer) payload.referer = location.href;
    presentDownloadHandoff(payload, {
        forcePicker,
        onComplete,
        onFallbackEdge: async () => {
            await allowPageNavigation(payload.url);
            location.href = payload.url;
        },
    });
}

type QueuedHandoff = {
    downloadId?: number;
    forcePicker: boolean;
    id: string;
    payload: msg.DownloadHandoffPayload;
};

function releasePayloadDownload(payload: msg.DownloadHandoffPayload) {
    const id = payload.downloadId;
    payload.downloadId = undefined;
    if (id !== undefined) void cancelNativeDownload(id, payload.id);
}

const pendingDirectLaunches = new Map<string, { cancel: () => void; payload: msg.DownloadHandoffPayload }>();

const promptQueue = new HandoffPromptQueue<QueuedHandoff>({
    maxPending: 10,
    onError: (item, error) => {
        console.error('[EdgeDL] Failed to present queued download handoff', error);
        resumePayloadInEdge(item.payload);
    },
    onEvict: (item) => releasePayloadDownload(item.payload),
    onPresent: (item, done) => {
        const show = () => {
            try {
                presentPageHandoff(item.payload, item.forcePicker, done);
            } catch (error: unknown) {
                console.error('[EdgeDL] Failed to show download handoff', error);
                resumePayloadInEdge(item.payload);
                done();
            }
        };
        if (!document.getElementById('edgedl-picker')) return show();
        window.addEventListener('edgedl:picker-closed', show, { once: true });
    },
});

function enqueuePageHandoff(payload: msg.DownloadHandoffPayload, forcePicker = false) {
    promptQueue.enqueue({ downloadId: payload.downloadId, forcePicker, id: payload.id, payload });
}

function attemptDirectIntentLaunch(
    payload: msg.DownloadHandoffPayload,
    packageName: string,
    launcherKey: string,
    method: 'location' | 'tabs-update',
    fallbackToCard: boolean,
) {
    const directMsg = { packageName, source: EDGEDL_MESSAGE_SOURCE, type: 'launch-intent-direct', url: payload.url };
    if (!fallbackToCard || document.visibilityState === 'visible') {
        showToast(getMessage('launchingDownloader', launcherKey));
    }

    let settled = false;
    const handle = runDirectIntentLaunch({
        delayMs: DIRECT_LAUNCH_FALLBACK_DELAY_MS,
        fallbackToCard,
        isVisible: () => document.visibilityState === 'visible',
        launchLocation: () => {
            openDownloader(payload.url, launcherKey);
            if (!fallbackToCard) releasePayloadDownload(payload);
        },
        launchViaTabsUpdate: async () => {
            const res = await sendRuntimeMessage<msg.LaunchIntentDirectResponse>(directMsg).catch(() => null);
            const ok = res?.ok === true;
            if (ok && !fallbackToCard) releasePayloadDownload(payload);
            return ok;
        },
        method,
        onFallback: () => {
            settled = true;
            pendingDirectLaunches.delete(payload.id);
            enqueuePageHandoff(payload);
        },
        onLaunchErrorWithoutFallback: () => {
            settled = true;
            pendingDirectLaunches.delete(payload.id);
            resumePayloadInEdge(payload);
        },
    });
    if (!settled && fallbackToCard) {
        pendingDirectLaunches.set(payload.id, { cancel: handle.cancel, payload });
    }
}

function handleDownloadHandoff(payload: msg.DownloadHandoffPayload) {
    const defaultDownloader = payload.defaultDownloader;
    const launcherKey = defaultDownloader ? findLauncherKey(defaultDownloader) : undefined;
    const activation = (navigator as Navigator & { userActivation?: { isActive?: boolean } }).userActivation;
    const plan = planContentHandoffExecution({
        defaultDownloader,
        handoffMode: payload.handoffMode,
        hasActiveUserActivation: activation?.isActive === true,
        hasRecentTrustedGesture: Date.now() - lastTrustedGestureAt <= ARIA2_GESTURE_WINDOW_MS,
        isAria2: defaultDownloader === ARIA2_DOWNLOADER_VALUE,
        isIntentDownloader: Boolean(launcherKey),
        isPrivateHost: isPrivateOrLocalHost(getHostnameFromUrl(payload.url)),
    });

    if (plan.action === 'submit-aria2') {
        void openDownload(payload.url, ARIA2_DOWNLOADER_VALUE, payload.referer || location.href).then((res) => {
            if (res === 'failed') enqueuePageHandoff(payload);
            else releasePayloadDownload(payload);
        });
        return;
    }
    if (plan.action !== 'launch-direct') return enqueuePageHandoff(payload, plan.action === 'show-picker');
    if (plan.fallbackToCard && promptQueue.isBusy()) return enqueuePageHandoff(payload);
    if (defaultDownloader && launcherKey) {
        attemptDirectIntentLaunch(payload, defaultDownloader, launcherKey, plan.method, plan.fallbackToCard);
    }
}

async function handleDownloadCandidate(candidate: DownloadClickCandidate, options: { showSkippedToast: boolean }) {
    if (isSmartInterceptionActive()) return false;
    if (!isDownloadCandidate(candidate.url, candidate.explicit)) return false;

    if (!isInterceptEnabled()) {
        if (options.showSkippedToast) {
            showToast(getMessage('takeoverSkipped'), { duration: 1500, type: 'info' });
        }
        return false;
    }

    const result = await requestDownload(candidate.url, { referer: location.href });
    if (result.type === 'edge') {
        await allowPageNavigation(candidate.url);
        location.href = candidate.url;
    }

    return true;
}

async function dispatchDownload(candidate: DownloadClickCandidate) {
    await handleDownloadCandidate(candidate, { showSkippedToast: true });
}

function handleClick(event: MouseEvent) {
    if (isSmartInterceptionActive()) return;

    const target = event.target as HTMLElement | null;
    if (!target?.closest) return;
    if (target.closest('label.hope-checkbox, .hope-checkbox, .hope-checkbox__control, input[type="checkbox"]')) return;

    const candidate = getDownloadUrlFromClick(target);
    if (!isDownloadCandidate(candidate.url, candidate.explicit)) return;

    if (!isInterceptEnabled()) {
        showToast(getMessage('takeoverSkipped'), { duration: 1500, type: 'info' });
        return;
    }

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    void dispatchDownload(candidate).catch((error: unknown) => {
        console.error('[EdgeDL] Failed to handle download click', error);
    });
}

function markTrustedGesture(event: PointerEvent | TouchEvent | MouseEvent | KeyboardEvent) {
    if (!event.isTrusted) return;
    lastTrustedGestureAt = Date.now();
}

function hasRecentTrustedGesture() {
    return Date.now() - lastTrustedGestureAt <= TRUSTED_GESTURE_WINDOW_MS;
}

function attachClickInterceptor() {
    document.addEventListener('pointerdown', markTrustedGesture, true);
    document.addEventListener('touchstart', markTrustedGesture, true);
    document.addEventListener('keydown', markTrustedGesture, true);
    document.addEventListener('click', handleClick, true);
}

function postPageBridgeState() {
    window.postMessage(
        {
            enabled: isClassicInterceptEnabled(),
            source: EDGEDL_MESSAGE_SOURCE,
            type: 'intercept-state',
        },
        '*',
    );
}
function attachPageBridgeMessageListener() {
    window.addEventListener('message', (event) => {
        if (!isClassicInterceptEnabled()) return;
        if (event.source !== window || !isDownloadRequestMessage(event.data)) return;
        if (!hasRecentTrustedGesture()) return;

        void handleDownloadCandidate(
            { url: event.data.url, explicit: event.data.explicitControl === true },
            { showSkippedToast: false },
        );
    });
}

async function toggleCurrentSite() {
    const host = getControlledHostname();
    const sites = await getInterceptSites();
    const index = sites.findIndex((item) => item.toLowerCase() === host);
    const nextSites = [...sites];
    const blocked = index < 0;

    if (index >= 0) nextSites.splice(index, 1);
    else nextSites.push(host);

    await setInterceptSites(nextSites);
    postPageBridgeState();
    showToast(getMessage(blocked ? 'siteTakeoverDisabled' : 'siteTakeoverEnabled'), {
        duration: 1500,
        type: 'info',
    });

    return { blocked, host };
}

function attachRuntimeMessageListener() {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
        if (msg.isDownloadHandoffMessage(message)) {
            handleDownloadHandoff(message.payload);
            sendResponse({ ok: true });
            return false;
        }

        const data = message as Record<PropertyKey, unknown> | undefined;
        if (!data || data.source !== POPUP_COMMAND_SOURCE) return false;

        if (data.type === 'toggle-current-site') {
            void (async () => {
                try {
                    const result = await toggleCurrentSite();
                    sendResponse({ ok: true, ...result });
                } catch (error: unknown) {
                    console.error('[EdgeDL] Failed to toggle current site from runtime message', error);
                    sendResponse({ ok: false });
                }
            })();
            return true;
        }

        if (data.type === 'get-current-site-state') {
            void (async () => {
                const host = getControlledHostname();
                const sites = await getInterceptSites();
                const blocked = sites.some((item) => item.toLowerCase() === host);
                sendResponse({ blocked, enabled: isInterceptEnabled(), host, ok: true });
            })().catch((error: unknown) => {
                console.error('[EdgeDL] Failed to read current site state', error);
                sendResponse({ ok: false });
            });
            return true;
        }

        if (data.type === 'show-download-picker') {
            void showDownloadPicker(() => {});
            sendResponse({ ok: true });
            return false;
        }

        return false;
    });
}

function attachStorageChangeListener() {
    const watched = [getInterceptSitesKey(), DEFAULT_DOWNLOADER_KEY, SMART_INTERCEPTION_KEY, HANDOFF_MODE_KEY];
    chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== 'local' || !watched.some((key) => key in changes)) return;

        void (async () => {
            try {
                await initializeInterceptState();
                postPageBridgeState();
            } catch (error: unknown) {
                console.error('[EdgeDL] Failed to refresh intercept state', error);
            }
        })();
    });
}

function attachPageUnloadCleanup() {
    window.addEventListener('pagehide', () => {
        for (const pending of pendingDirectLaunches.values()) {
            pending.cancel();
            releasePayloadDownload(pending.payload);
        }
        pendingDirectLaunches.clear();
        for (const item of promptQueue.drain()) releasePayloadDownload(item.payload);
    });
}

async function init() {
    await initializeInterceptState();
    postPageBridgeState();
    attachClickInterceptor();
    attachPageBridgeMessageListener();
    attachRuntimeMessageListener();
    attachStorageChangeListener();
    attachPageUnloadCleanup();
}

void init().catch((error: unknown) => {
    console.error('[EdgeDL] Failed to initialize content script', error);
});
