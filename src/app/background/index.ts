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

type StoredPendingHandoff = msg.DownloadHandoffPayload & { autoPresented?: boolean };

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

async function handleLaunchIntentDirect(url: string, packageName: string, senderTabId?: number) {
    if (!si.isHttpDownloadUrl(url) || !SUPPORTED_PACKAGES.has(packageName))
        return { error: 'Unsupported target', ok: false };
    const tabId = senderTabId ?? (await queryActiveTabSafe())?.id;
    if (tabId === undefined) return { error: 'No active tab available', ok: false };
    const ok = await tryUpdateTab(tabId, { url: buildIntentUrl(url, packageName) });
    return ok ? { ok: true } : { error: 'Direct intent launch failed', ok: false };
}

// Chromium forbids custom Referer headers in downloads.download(); single-use tokens already
// consumed by the initial browser request cannot be re-fetched via a second request.
async function handleResumeNativeDownload(url: string, filename?: string) {
    if (!si.isHttpDownloadUrl(url)) return { error: 'Invalid download URL', ok: false };
    if (!hasDownloadsApi() || typeof chrome.downloads.download !== 'function') {
        return { error: 'Downloads API is unavailable', ok: false };
    }
    const safeName = si.sanitizeDownloadFilename(filename);
    let lastError: unknown;
    for (const opts of safeName ? [{ filename: safeName, url }, { url }] : [{ url }]) {
        bypassRegistry.allowNativeDownload(url);
        try {
            await chrome.downloads.download(opts);
            return { ok: true };
        } catch (error: unknown) {
            lastError = error;
        }
    }
    console.error('[EdgeDL] Failed to resume native Edge download', lastError);
    return { error: getErrorMessage(lastError), ok: false };
}

const savePendingHandoff = (payload: msg.DownloadHandoffPayload) =>
    runHandoffMutation(async () => {
        const now = Date.now();
        const pruned = Object.entries({ ...(await readPendingHandoffs()), [payload.id]: payload })
            .filter(([, item]) => item && now - item.createdAt <= PENDING_HANDOFF_TTL_MS)
            .sort((a, b) => b[1].createdAt - a[1].createdAt)
            .slice(0, 10);
        await storage.set(cfg.PENDING_HANDOFFS_KEY, Object.fromEntries(pruned));
    });

const getPendingHandoff = (id: string) =>
    runHandoffMutation(async () => {
        try {
            const existing = await readPendingHandoffs();
            const record = existing[id];
            if (!record || Date.now() - record.createdAt > PENDING_HANDOFF_TTL_MS) {
                return { error: 'Download handoff expired or not found', ok: false };
            }
            const alreadyPresented = Boolean(record.autoPresented);
            if (!alreadyPresented) {
                await storage.set(cfg.PENDING_HANDOFFS_KEY, { ...existing, [id]: { ...record, autoPresented: true } });
            }
            const payload: StoredPendingHandoff = { ...record };
            delete payload.autoPresented;
            return { alreadyPresented, ok: true, payload };
        } catch (error: unknown) {
            console.error('[EdgeDL] Failed to read pending handoff', error);
            return { error: getErrorMessage(error), ok: false };
        }
    });

async function deliverToWebTab(message: unknown, preferredTabId: number, referer: string, openerTabId?: number) {
    const [preferredTab, activeTab] = await Promise.all([getTabSafe(preferredTabId), queryActiveTabSafe()]);
    const openerTab = await getTabSafe(openerTabId ?? preferredTab?.openerTabId ?? activeTab?.openerTabId);
    const tried = new Set<number>();
    const tryTabs = async (tabs: Array<chrome.tabs.Tab | null>) => {
        for (const id of si.collectHandoffTabCandidateIds(tabs)) {
            if (!tried.has(id) && (tried.add(id), await sendTabAck(id, message))) return true;
        }
        return false;
    };

    if (await tryTabs([preferredTab, openerTab, activeTab])) return true;
    // Handle target="_blank" / window.open downloads where a transient tab closes shortly after download starts.
    if (si.shouldRetrySettledActiveTab(activeTab, preferredTabId)) {
        await delay(80);
        const settled = await queryActiveTabSafe();
        if (await tryTabs([settled, await getTabSafe(settled?.openerTabId)])) return true;
    }

    const refererHost = si.getHostnameFromUrl(referer);
    if (!refererHost) return false;
    const allTabs = await chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[]);
    const tabs = allTabs.filter((t) => t.id !== undefined && !tried.has(t.id));
    const match =
        tabs.find((t) => t.url === referer) ??
        tabs.find((t) => si.isHttpDownloadUrl(t.url) && si.getHostnameFromUrl(t.url) === refererHost);
    return match?.id !== undefined && sendTabAck(match.id, message);
}

async function openStandaloneOrResume(payload: msg.DownloadHandoffPayload) {
    try {
        await savePendingHandoff(payload);
        const url = chrome.runtime.getURL(`src/popup.html?handoff=${encodeURIComponent(payload.id)}`);
        const active = await queryActiveTabSafe();
        const reuse = active?.id !== undefined && (si.isBlankOrNewTabUrl(active.url) || si.isErrorPageUrl(active.url));
        if (reuse && active.id !== undefined && (await tryUpdateTab(active.id, { active: true, url }))) return;
        await chrome.tabs.create({ active: true, url });
    } catch (error: unknown) {
        console.error('[EdgeDL] Standalone handoff failed, resuming native download', error);
        await handleResumeNativeDownload(payload.url, payload.filename);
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

async function launchIntentOnUnscriptableTab(payload: msg.DownloadHandoffPayload, pkg: string, fallback: boolean) {
    const tabId = (await queryActiveTabSafe())?.id;
    const launched = tabId !== undefined && (await tryUpdateTab(tabId, { url: buildIntentUrl(payload.url, pkg) }));
    if (!launched) {
        await (fallback ? openStandaloneOrResume(payload) : handleResumeNativeDownload(payload.url, payload.filename));
        return;
    }
    if (!fallback) return;
    await delay(450);
    const current = await getTabSafe(tabId);
    if (!current || si.isErrorPageUrl(current.url)) await openStandaloneOrResume(payload);
}

async function cancelNativeDownload(id: number): Promise<boolean> {
    const cancelOk = await chrome.downloads.cancel(id).then(
        () => true,
        () => false,
    );
    const items =
        typeof chrome.downloads.search === 'function' ? await chrome.downloads.search({ id }).catch(() => []) : [];
    if (!si.isNativeDownloadCanceled(cancelOk, items[0]?.state)) return false;
    await chrome.downloads.erase({ id }).catch(() => {});
    return true;
}

async function handleBrowserDownloadCreated(item: chrome.downloads.DownloadItem) {
    const config = await loadInterceptionConfig();
    if (!config.smartInterceptionEnabled) return;

    const activeTab = await queryActiveTabSafe();
    const requestMeta = requestTracker.lookup([item.finalUrl, item.url], { consume: true, tabId: activeTab?.id });
    const urls = [item.finalUrl, requestMeta?.finalUrl, item.url];
    const sourceTab = await getTabSafe(requestMeta?.tabId);
    const openerTabId = sourceTab?.openerTabId ?? activeTab?.openerTabId;
    const openerTab = await getTabSafe(openerTabId);

    const decision = si.evaluateBrowserDownload({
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
    if (!(await cancelNativeDownload(item.id))) return;

    const { filename, fileSize, mime, referer, tabId, url } = decision.download;
    const target = config.defaultDownloader;
    const payload: msg.DownloadHandoffPayload = {
        createdAt: Date.now(),
        defaultDownloader: target,
        filename,
        fileSize,
        handoffMode: config.handoffMode,
        id: crypto.randomUUID(),
        mime,
        referer,
        url,
    };

    const handoffMsg = { payload, source: msg.EDGEDL_MESSAGE_SOURCE, type: 'download-handoff' };
    if (await deliverToWebTab(handoffMsg, tabId, referer, openerTabId)) return;

    const plan = si.planInterceptedDownloadHandoff({
        defaultDownloader: target,
        handoffMode: config.handoffMode,
        hasWebTab: false,
        isAria2: target === ARIA2_DOWNLOADER_VALUE,
        isIntentDownloader: Boolean(target && SUPPORTED_PACKAGES.has(target)),
        isPrivateHost: si.isPrivateOrLocalHost(si.getHostnameFromUrl(url)),
    });
    if (plan.strategy === 'aria2-background') {
        try {
            await addAria2Uri(await getAria2Config(), url, { referer: referer || undefined });
            await flashAria2Badge(getMessage('addedToAria2'));
        } catch (error: unknown) {
            console.error('[EdgeDL] Background aria2 handoff failed', error);
            await openStandaloneOrResume(payload);
        }
    } else if (plan.strategy === 'direct-tab-intent' && target) {
        await launchIntentOnUnscriptableTab(payload, target, plan.fallbackToStandalone);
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
              ? handleResumeNativeDownload(message.url, message.filename)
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

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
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
