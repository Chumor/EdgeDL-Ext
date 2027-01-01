import { storage } from '@/pkg/browser/api';
import { getMessage } from '@/pkg/browser/i18n';
import * as msg from '@/pkg/browser/messages';
import {
    ARIA2_CONFIG_KEY,
    ARIA2_DOWNLOADER_VALUE,
    DEFAULT_ARIA2_CONFIG,
    type Aria2Config,
    addAria2Uri,
    getAria2Version,
    normalizeAria2Config,
} from '@/pkg/core/aria2';
import { buildIntentUrl } from '@/pkg/core/intent';
import { getInterceptSitesKey } from '@/pkg/core/intercept';
import * as si from '@/pkg/core/smart-intercept';
import * as cfg from '@/pkg/services/config';
import { getErrorMessage } from '@/pkg/utils/error';

type StoredPendingHandoff = msg.DownloadHandoffPayload & { autoPresented?: boolean; tabId?: number };

const PENDING_HANDOFF_TTL_MS = 10 * 60 * 1000;
const SUPPORTED_PACKAGES = new Set<string>(Object.values(cfg.DOWNLOADERS));

const configCache = {
    blockedHosts: [] as string[],
    defaultDownloader: null as string | null,
    handoffMode: cfg.DEFAULT_HANDOFF_MODE as cfg.HandoffMode,
    loaded: false,
    smartInterceptionEnabled: cfg.DEFAULT_SMART_INTERCEPTION,
};

const requestTracker = new si.RequestMetadataTracker();
const bypassRegistry = new si.DownloadBypassRegistry();
const pausedDownloads = new si.PausedDownloadTracker();
const storageChangedKeys = new Set<string>();
let configLoadGeneration = 0;
let activeConfigLoad: Promise<typeof configCache> | null = null;
let pendingHandoffQueue: Promise<unknown> = Promise.resolve();
let aria2BadgeTimer: ReturnType<typeof setTimeout> | undefined;

const hasDownloadsApi = () =>
    typeof chrome.downloads?.onCreated?.addListener === 'function' && typeof chrome.downloads?.cancel === 'function';
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const configKeys = () => [
    cfg.DEFAULT_DOWNLOADER_KEY,
    getInterceptSitesKey(),
    cfg.SMART_INTERCEPTION_KEY,
    cfg.HANDOFF_MODE_KEY,
];
const readPendingHandoffs = () => storage.get<Record<string, StoredPendingHandoff>>(cfg.PENDING_HANDOFFS_KEY, {});
const runHandoffMutation = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = pendingHandoffQueue.then(fn, fn);
    pendingHandoffQueue = next.catch(() => {});
    return next;
};

async function loadInterceptionConfig(force = false): Promise<typeof configCache> {
    if (configCache.loaded && !force) return configCache;
    const generation = ++configLoadGeneration;
    const run = chrome.storage.local.get(configKeys()).then((items) => {
        if (generation !== configLoadGeneration) return activeConfigLoad ?? configCache;
        const sites = items[getInterceptSitesKey()];
        const raw = items[cfg.DEFAULT_DOWNLOADER_KEY];
        const smart = items[cfg.SMART_INTERCEPTION_KEY];
        Object.assign(configCache, {
            blockedHosts: Array.isArray(sites) ? sites.filter((s): s is string => typeof s === 'string') : [],
            defaultDownloader: typeof raw === 'string' && raw ? raw : null,
            handoffMode: si.normalizeHandoffMode(items[cfg.HANDOFF_MODE_KEY]),
            loaded: true,
            smartInterceptionEnabled: typeof smart === 'boolean' ? smart : cfg.DEFAULT_SMART_INTERCEPTION,
        });
        return configCache;
    });
    activeConfigLoad = run;
    return run;
}

async function ensureDefaultStorage() {
    const items = await chrome.storage.local.get([cfg.SMART_INTERCEPTION_KEY, cfg.HANDOFF_MODE_KEY]);
    const updates: Record<string, unknown> = {};
    if (typeof items[cfg.SMART_INTERCEPTION_KEY] !== 'boolean' && !storageChangedKeys.has(cfg.SMART_INTERCEPTION_KEY))
        updates[cfg.SMART_INTERCEPTION_KEY] = cfg.DEFAULT_SMART_INTERCEPTION;
    if (!msg.isHandoffMode(items[cfg.HANDOFF_MODE_KEY]) && !storageChangedKeys.has(cfg.HANDOFF_MODE_KEY))
        updates[cfg.HANDOFF_MODE_KEY] = cfg.DEFAULT_HANDOFF_MODE;
    if (Object.keys(updates).length > 0) await chrome.storage.local.set(updates);
    await loadInterceptionConfig(true);
}

async function getAria2Config() {
    const value = await storage.get<Aria2Config>(ARIA2_CONFIG_KEY, DEFAULT_ARIA2_CONFIG);
    return normalizeAria2Config(value);
}

async function handleAria2Message(message: msg.Aria2RuntimeMessage): Promise<msg.Aria2RuntimeResponse> {
    try {
        const config = await getAria2Config();

        if (message.type === 'aria2-test-connection') {
            const result = await getAria2Version(config);
            return { ok: true, version: result.version };
        }

        const gid = await addAria2Uri(config, message.url, { referer: message.referer });
        return { gid, ok: true };
    } catch (error: unknown) {
        console.error('[EdgeDL] aria2 RPC request failed', error);
        return { error: getErrorMessage(error), ok: false };
    }
}

async function getInterceptionCapabilities() {
    const downloadsApiAvailable = hasDownloadsApi();
    const { handoffMode, smartInterceptionEnabled } = await loadInterceptionConfig().catch(() => ({
        handoffMode: cfg.DEFAULT_HANDOFF_MODE,
        smartInterceptionEnabled: cfg.DEFAULT_SMART_INTERCEPTION,
    }));
    const smartInterceptionActive = downloadsApiAvailable && smartInterceptionEnabled;
    return { downloadsApiAvailable, handoffMode, ok: true as const, smartInterceptionActive, smartInterceptionEnabled };
}

const queryActiveTabSafe = async (): Promise<chrome.tabs.Tab | null> =>
    ((await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => null)) ??
        (await chrome.tabs.query({ active: true }).catch(() => [])))[0] ?? null;
const getTabSafe = (tabId?: number): Promise<chrome.tabs.Tab | null> =>
    typeof tabId === 'number' && tabId >= 0 ? chrome.tabs.get(tabId).catch(() => null) : Promise.resolve(null);
const sendTabAck = (tabId: number, message: unknown) =>
    chrome.tabs.sendMessage(tabId, message).then(
        (res) => (res as { ok?: boolean } | undefined)?.ok === true,
        () => false,
    );
const tryUpdateTab = (tabId: number, props: chrome.tabs.TabProperties) =>
    chrome.tabs.update(tabId, props).then(
        () => true,
        () => false,
    );
const cancelNativeDownload = (id: number) =>
    hasDownloadsApi() ? si.cancelNativeDownloadWithApi(chrome.downloads, id) : Promise.resolve(false);

const clearPendingDownloadId = (handoffId?: string) =>
    handoffId
        ? runHandoffMutation(async () => {
              const existing = await readPendingHandoffs();
              const record = existing[handoffId];
              if (!record || record.downloadId === undefined) return;
              const updated = { ...record };
              delete updated.downloadId;
              await storage.set(cfg.PENDING_HANDOFFS_KEY, { ...existing, [handoffId]: updated });
          }).catch(() => {})
        : Promise.resolve();

async function cancelPausedDownload(downloadId: number, handoffId?: string) {
    pausedDownloads.release(downloadId);
    await clearPendingDownloadId(handoffId);
    return cancelNativeDownload(downloadId);
}

const bindPendingHandoffTab = (handoffId: string, tabId: number) =>
    runHandoffMutation(async () => {
        const existing = await readPendingHandoffs();
        const record = existing[handoffId];
        if (!record) return;
        await storage.set(cfg.PENDING_HANDOFFS_KEY, { ...existing, [handoffId]: { ...record, tabId } });
    }).catch(() => {});

async function cleanupTabPausedDownloads(tabId: number) {
    const ids = new Set(pausedDownloads.releaseByTab(tabId));
    await runHandoffMutation(async () => {
        const existing = await readPendingHandoffs();
        let changed = false;
        const next: Record<string, StoredPendingHandoff> = {};
        for (const [id, record] of Object.entries(existing)) {
            if (record?.tabId === tabId) {
                changed = true;
                if (typeof record.downloadId === 'number') ids.add(record.downloadId);
            } else {
                next[id] = record;
            }
        }
        if (changed) await storage.set(cfg.PENDING_HANDOFFS_KEY, next);
    }).catch(() => {});
    if (ids.size === 0) return;
    await Promise.all([...ids].map((id) => cancelNativeDownload(id)));
}

async function cleanupExpiredPausedDownloads() {
    const ids = pausedDownloads.releaseExpired(PENDING_HANDOFF_TTL_MS);
    if (ids.length === 0) return;
    await Promise.all(ids.map((id) => cancelNativeDownload(id)));
}

async function handleLaunchIntentDirect(url: string, packageName: string, senderTabId?: number) {
    if (!si.isHttpDownloadUrl(url) || !SUPPORTED_PACKAGES.has(packageName))
        return { error: 'Unsupported target', ok: false };
    const tabId = senderTabId ?? (await queryActiveTabSafe())?.id;
    if (tabId === undefined) return { error: 'No active tab available', ok: false };
    const ok = await tryUpdateTab(tabId, { url: buildIntentUrl(url, packageName) });
    return ok ? { ok: true } : { error: 'Direct intent launch failed', ok: false };
}

async function handleResumeNativeDownload(url: string, filename?: string, downloadId?: number, handoffId?: string) {
    if (!hasDownloadsApi()) return { error: 'Downloads API is unavailable', ok: false };
    if (downloadId !== undefined) pausedDownloads.release(downloadId);
    await clearPendingDownloadId(handoffId);
    const res = await si.resumeOrRestartNativeDownload(chrome.downloads, bypassRegistry, { downloadId, filename, url });
    if (!res.ok) console.error('[EdgeDL] Failed to resume native Edge download', res.error);
    return res.ok ? { ok: true } : res;
}

const savePendingHandoff = (payload: msg.DownloadHandoffPayload) =>
    runHandoffMutation(async () => {
        const now = Date.now();
        const combined = { ...(await readPendingHandoffs()), [payload.id]: payload };
        const kept = Object.entries(combined)
            .filter(([, item]) => item && now - item.createdAt <= PENDING_HANDOFF_TTL_MS)
            .sort((a, b) => b[1].createdAt - a[1].createdAt)
            .slice(0, 10);
        const keptIds = new Set(kept.map(([id]) => id));
        const evictedDownloadIds = Object.entries(combined)
            .filter(([id, item]) => !keptIds.has(id) && typeof item?.downloadId === 'number')
            .map(([, item]) => item.downloadId as number);
        await storage.set(cfg.PENDING_HANDOFFS_KEY, Object.fromEntries(kept));
        await Promise.all(evictedDownloadIds.map((id) => cancelPausedDownload(id)));
    });

const getPendingHandoff = (id: string) =>
    runHandoffMutation(async () => {
        try {
            const existing = await readPendingHandoffs();
            const record = existing[id];
            if (!record || Date.now() - record.createdAt > PENDING_HANDOFF_TTL_MS) {
                if (typeof record?.downloadId === 'number') void cancelPausedDownload(record.downloadId);
                return { error: 'Download handoff expired or not found', ok: false };
            }
            const alreadyPresented = Boolean(record.autoPresented);
            if (!alreadyPresented) {
                await storage.set(cfg.PENDING_HANDOFFS_KEY, { ...existing, [id]: { ...record, autoPresented: true } });
            }
            const payload: StoredPendingHandoff = { ...record };
            delete payload.autoPresented;
            delete payload.tabId;
            return { alreadyPresented, ok: true, payload };
        } catch (error: unknown) {
            console.error('[EdgeDL] Failed to read pending handoff', error);
            return { error: getErrorMessage(error), ok: false };
        }
    });

async function deliverToWebTab(
    message: unknown,
    preferredTabId: number,
    referer: string,
    openerTabId?: number,
): Promise<number | null> {
    const [preferredTab, activeTab] = await Promise.all([getTabSafe(preferredTabId), queryActiveTabSafe()]);
    const openerTab = await getTabSafe(openerTabId ?? preferredTab?.openerTabId ?? activeTab?.openerTabId);
    const tried = new Set<number>();
    const tryTabs = async (tabs: Array<chrome.tabs.Tab | null>): Promise<number | null> => {
        for (const id of si.collectHandoffTabCandidateIds(tabs)) {
            if (!tried.has(id) && (tried.add(id), await sendTabAck(id, message))) return id;
        }
        return null;
    };

    const initial = await tryTabs([preferredTab, openerTab, activeTab]);
    if (initial !== null) return initial;
    // Handle target="_blank" / window.open downloads where a transient tab closes shortly after download starts.
    if (si.shouldRetrySettledActiveTab(activeTab, preferredTabId)) {
        await delay(80);
        const settled = await queryActiveTabSafe();
        const retried = await tryTabs([settled, await getTabSafe(settled?.openerTabId)]);
        if (retried !== null) return retried;
    }

    const refererHost = si.getHostnameFromUrl(referer);
    if (!refererHost) return null;
    const allTabs = await chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[]);
    const tabs = allTabs.filter((t) => t.id !== undefined && !tried.has(t.id));
    const match =
        tabs.find((t) => t.url === referer) ??
        tabs.find((t) => si.isHttpDownloadUrl(t.url) && si.getHostnameFromUrl(t.url) === refererHost);
    return match?.id !== undefined && (await sendTabAck(match.id, message)) ? match.id : null;
}

async function openStandaloneOrResume(payload: msg.DownloadHandoffPayload) {
    try {
        await savePendingHandoff(payload);
        const url = chrome.runtime.getURL(`src/popup.html?handoff=${encodeURIComponent(payload.id)}`);
        const active = await queryActiveTabSafe();
        const reuse = active?.id !== undefined && (si.isBlankOrNewTabUrl(active.url) || si.isErrorPageUrl(active.url));
        let tabId: number | undefined;
        if (reuse && active.id !== undefined && (await tryUpdateTab(active.id, { active: true, url }))) {
            tabId = active.id;
        } else {
            tabId = (await chrome.tabs.create({ active: true, url }))?.id;
        }
        if (tabId !== undefined) {
            if (payload.downloadId !== undefined) pausedDownloads.bindTab(payload.downloadId, tabId);
            await bindPendingHandoffTab(payload.id, tabId);
        }
    } catch (error: unknown) {
        console.error('[EdgeDL] Standalone handoff failed, resuming native download', error);
        await handleResumeNativeDownload(payload.url, payload.filename, payload.downloadId, payload.id);
    }
}

async function flashAria2Badge(label: string) {
    const active = await queryActiveTabSafe();
    await chrome.action?.setBadgeBackgroundColor?.({ color: '#188038' }).catch(() => {});
    await chrome.action?.setBadgeText?.({ text: '✓' }).catch(() => {});
    if (active?.id !== undefined)
        await chrome.action?.setTitle?.({ tabId: active.id, title: `EdgeDL: ${label}` }).catch(() => {});
    clearTimeout(aria2BadgeTimer);
    aria2BadgeTimer = setTimeout(() => {
        void chrome.action?.setBadgeText?.({ text: '' }).catch(() => {});
        if (active?.id !== undefined) void updateActionState(active.id, active.url).catch(() => {});
    }, 4000);
}

async function launchIntentOnUnscriptableTab(payload: msg.DownloadHandoffPayload, pkg: string) {
    const tabId = (await queryActiveTabSafe())?.id;
    const launched = tabId !== undefined && (await tryUpdateTab(tabId, { url: buildIntentUrl(payload.url, pkg) }));
    if (!launched) await handleResumeNativeDownload(payload.url, payload.filename, payload.downloadId, payload.id);
}

async function handleBrowserDownloadCreated(item: chrome.downloads.DownloadItem) {
    void cleanupExpiredPausedDownloads();
    const config = await loadInterceptionConfig();
    if (!config.smartInterceptionEnabled) return;

    const { ambiguous: ambiguousRequest, metadata: requestMeta } = requestTracker.lookupMatch(
        [item.finalUrl, item.url],
        { consume: true },
    );
    const urls = [item.finalUrl, requestMeta?.finalUrl, item.url];
    const sourceTab = await getTabSafe(requestMeta?.tabId);
    const openerTabId = sourceTab ? sourceTab.openerTabId : (await queryActiveTabSafe())?.openerTabId;
    const openerTab = await getTabSafe(openerTabId);

    const decision = si.evaluateBrowserDownload({
        ambiguousRequest,
        blockedHosts: config.blockedHosts,
        bypassAllowed: bypassRegistry.consumeAllowedNativeDownload(urls),
        defaultDownloader: config.defaultDownloader,
        item,
        openerTabUrl: openerTab?.url,
        ownExtensionId: chrome.runtime.id,
        recentlyIntercepted: bypassRegistry.isRecentlyIntercepted(item.id),
        requestMeta,
        smartInterceptionEnabled: true,
        sourceTabUrl: sourceTab?.url,
    });
    if (decision.action !== 'intercept') return;

    bypassRegistry.markIntercepted(item.id);
    const { filename, fileSize, mime, referer, tabId, url } = decision.download;
    const target = config.defaultDownloader;
    const targetFlags = {
        defaultDownloader: target,
        handoffMode: config.handoffMode,
        isAria2: target === ARIA2_DOWNLOADER_VALUE,
        isIntentDownloader: Boolean(target && SUPPORTED_PACKAGES.has(target)),
        isPrivateHost: si.isPrivateOrLocalHost(si.getHostnameFromUrl(url)),
    };
    const hold = await si.holdNativeDownload(chrome.downloads, item.id, si.shouldPauseBeforeHandoff(targetFlags));
    if (hold === 'failed') return;

    const downloadId = hold === 'paused' ? item.id : undefined;
    const payload: msg.DownloadHandoffPayload = {
        createdAt: Date.now(),
        defaultDownloader: target,
        ...(downloadId !== undefined ? { downloadId } : {}),
        filename,
        fileSize,
        handoffMode: config.handoffMode,
        id: crypto.randomUUID(),
        mime,
        referer,
        url,
    };
    if (downloadId !== undefined) pausedDownloads.track(downloadId, payload.id);

    const handoffMsg = { payload, source: msg.EDGEDL_MESSAGE_SOURCE, type: 'download-handoff' };
    const deliveredTabId = await deliverToWebTab(handoffMsg, tabId, referer, openerTabId);
    if (deliveredTabId !== null) {
        if (downloadId !== undefined) pausedDownloads.bindTab(downloadId, deliveredTabId);
        return;
    }

    const plan = si.planInterceptedDownloadHandoff({ ...targetFlags, hasWebTab: false });
    if (plan.strategy === 'aria2-background') {
        try {
            await addAria2Uri(await getAria2Config(), url, { referer: referer || undefined });
            if (downloadId !== undefined) await cancelPausedDownload(downloadId, payload.id);
            await flashAria2Badge(getMessage('addedToAria2'));
        } catch (error: unknown) {
            console.error('[EdgeDL] Background aria2 handoff failed', error);
            await openStandaloneOrResume(payload);
        }
    } else if (plan.strategy === 'direct-tab-intent' && target) {
        await launchIntentOnUnscriptableTab(payload, target);
    } else if (plan.strategy === 'standalone-handoff' || plan.strategy === 'standalone-picker') {
        await openStandaloneOrResume(payload);
    }
}

function getHostname(url?: string) {
    if (!url) return '';

    try {
        return new URL(url).hostname.toLowerCase();
    } catch {
        return '';
    }
}

async function updateActionState(tabId: number, url?: string) {
    const host = getHostname(url);
    if (!host) {
        await chrome.action.setTitle({ tabId, title: 'EdgeDL' });
        return;
    }

    const config = await loadInterceptionConfig();

    if (config.defaultDownloader === cfg.EDGE_DOWNLOADER_VALUE) {
        await chrome.action.setTitle({ tabId, title: getMessage('actionEdgeDefault') });
        return;
    }

    const siteBlocked = config.blockedHosts.some((item) => item.toLowerCase() === host);
    await chrome.action.setTitle({
        tabId,
        title: getMessage(siteBlocked ? 'actionSitePaused' : 'actionSiteActive'),
    });
}

if (
    typeof chrome.webRequest?.onHeadersReceived?.addListener === 'function' &&
    typeof chrome.webRequest?.onBeforeRedirect?.addListener === 'function'
) {
    const filter: chrome.webRequest.RequestFilter = {
        types: ['main_frame', 'sub_frame', 'other'],
        urls: ['http://*/*', 'https://*/*'],
    };
    const trackIfActive = () => !configCache.loaded || configCache.smartInterceptionEnabled;
    chrome.webRequest.onBeforeRedirect.addListener((d) => trackIfActive() && requestTracker.recordRedirect(d), filter);
    chrome.webRequest.onHeadersReceived.addListener((d) => trackIfActive() && requestTracker.recordHeaders(d), filter, [
        'responseHeaders',
    ]);
}

if (hasDownloadsApi()) {
    chrome.downloads.onCreated.addListener((item) => {
        void handleBrowserDownloadCreated(item).catch((error: unknown) => {
            console.error('[EdgeDL] Failed to handle browser download event', error);
        });
    });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (msg.isCloseHandoffTabMessage(message)) {
        if (message.downloadId !== undefined) void cancelPausedDownload(message.downloadId, message.handoffId);
        if (sender.tab?.id !== undefined) void chrome.tabs.remove(sender.tab.id).catch(() => {});
        sendResponse({ ok: true });
        return false;
    }
    const task = msg.isAria2RuntimeMessage(message)
        ? handleAria2Message(message)
        : msg.isInterceptionCapabilitiesMessage(message)
          ? getInterceptionCapabilities()
          : msg.isLaunchIntentDirectMessage(message)
            ? handleLaunchIntentDirect(message.url, message.packageName, sender.tab?.id)
            : msg.isResumeNativeDownloadMessage(message)
              ? handleResumeNativeDownload(message.url, message.filename, message.downloadId, message.handoffId)
              : msg.isCancelNativeDownloadMessage(message)
                ? cancelPausedDownload(message.downloadId, message.handoffId).then((ok) => ({ ok }))
                : msg.isGetPendingHandoffMessage(message)
                  ? getPendingHandoff(message.id)
                  : null;
    if (!task) return false;
    void task.then(sendResponse);
    return true;
});

chrome.runtime.onInstalled.addListener(() => {
    void ensureDefaultStorage().catch((error: unknown) => {
        console.error('[EdgeDL] Failed to initialize extension storage', error);
    });
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
    void (async () => {
        const tab = await chrome.tabs.get(tabId);
        await updateActionState(tabId, tab.url);
    })().catch((error: unknown) => {
        console.error('[EdgeDL] Failed to update action state on tab activation', error);
    });
});

chrome.tabs.onRemoved?.addListener((tabId) => {
    void cleanupTabPausedDownloads(tabId).catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    const standalonePrefix = chrome.runtime.getURL('src/popup.html?handoff=');
    if (
        changeInfo.url &&
        (changeInfo.status === 'loading' || tab.status === 'loading') &&
        !changeInfo.url.startsWith(standalonePrefix)
    ) {
        void cleanupTabPausedDownloads(tabId).catch(() => {});
    }
    if (!changeInfo.url && changeInfo.status !== 'complete') return;

    void updateActionState(tabId, tab.url).catch((error: unknown) => {
        console.error('[EdgeDL] Failed to update action state on tab update', error);
    });
});

chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    for (const key of Object.keys(changes)) storageChangedKeys.add(key);
    if (!configKeys().some((key) => key in changes)) return;

    void (async () => {
        await loadInterceptionConfig(true);
        const tabs = await chrome.tabs.query({});
        await Promise.all(tabs.map((tab) => (tab.id ? updateActionState(tab.id, tab.url) : Promise.resolve())));
    })().catch((error: unknown) => {
        console.error('[EdgeDL] Failed to refresh action state after storage change', error);
    });
});

void loadInterceptionConfig().catch((error: unknown) => {
    console.error('[EdgeDL] Failed to warm interception config cache', error);
});
