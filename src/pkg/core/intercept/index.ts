/**
 * @module core/intercept
 * @description 接管控制模块：管理站点是否允许 EdgeDL 接管下载行为及智能拦截状态。
 */
import { sendRuntimeMessage, storage } from '@/pkg/browser/api';
import { EDGEDL_MESSAGE_SOURCE, type InterceptionCapabilitiesResponse } from '@/pkg/browser/messages';
import {
    DEFAULT_DOWNLOADER_KEY,
    DEFAULT_SMART_INTERCEPTION,
    EDGE_DOWNLOADER_VALUE,
    SMART_INTERCEPTION_KEY,
} from '@/pkg/services/config';

const KEY = 'edgedl-site-intercept';

let interceptEnabled = true;
let edgeDefaultDownloader = false;
let smartInterceptionEnabled = DEFAULT_SMART_INTERCEPTION;
let downloadsApiAvailable = true;
let interceptStateReady = false;
let initGeneration = 0;

export function getInterceptSitesKey() {
    return KEY;
}

export function getControlledHostname() {
    try {
        return window.top?.location.hostname.toLowerCase() || location.hostname.toLowerCase();
    } catch {
        try {
            return new URL(document.referrer).hostname.toLowerCase() || location.hostname.toLowerCase();
        } catch {
            return location.hostname.toLowerCase();
        }
    }
}

export function normalizeUrl(input: unknown) {
    if (!input) return '';

    try {
        const url = new URL(String(input), location.href).href;
        return url.startsWith('http') ? url : '';
    } catch {
        return '';
    }
}

export function isInterceptEnabled() {
    return interceptStateReady && interceptEnabled && !edgeDefaultDownloader;
}

export function isSmartInterceptionActive() {
    return interceptStateReady && smartInterceptionEnabled && downloadsApiAvailable;
}

/**
 * Classic pre-navigation heuristic interception only runs when smart browser-layer
 * interception is turned off (or unavailable on the current browser build).
 */
export function isClassicInterceptEnabled() {
    return isInterceptEnabled() && !isSmartInterceptionActive();
}

export async function getInterceptSites() {
    const list = await storage.get<string[]>(KEY, []);
    return Array.isArray(list) ? list : [];
}

export async function setInterceptSites(list: string[]) {
    const generation = ++initGeneration;
    const normalized = list.map((item) => item.toLowerCase());
    await storage.set(KEY, normalized);
    const usesEdgeDefault = await isEdgeDefaultDownloader();
    if (generation !== initGeneration) return normalized;
    interceptEnabled = !normalized.includes(getControlledHostname());
    edgeDefaultDownloader = usesEdgeDefault;
    interceptStateReady = true;
    return normalized;
}

export async function isSiteIntercepted() {
    const host = getControlledHostname();
    const list = await getInterceptSites();
    return list.some((item) => item.toLowerCase() === host);
}

export async function toggleSiteIntercept() {
    const host = getControlledHostname();
    const list = await getInterceptSites();
    const index = list.findIndex((item) => item.toLowerCase() === host);
    const added = index < 0;

    if (index >= 0) list.splice(index, 1);
    else list.push(host);

    await setInterceptSites(list);
    return added;
}

async function isEdgeDefaultDownloader() {
    return (await storage.get<string | null>(DEFAULT_DOWNLOADER_KEY, null)) === EDGE_DOWNLOADER_VALUE;
}

export async function initializeInterceptState() {
    const generation = ++initGeneration;
    try {
        const [siteIntercepted, usesEdgeDefault, storedSmart] = await Promise.all([
            isSiteIntercepted(),
            isEdgeDefaultDownloader(),
            storage.get<boolean | undefined>(SMART_INTERCEPTION_KEY, DEFAULT_SMART_INTERCEPTION),
        ]);
        if (generation !== initGeneration) return;
        interceptEnabled = !siteIntercepted;
        edgeDefaultDownloader = usesEdgeDefault;
        smartInterceptionEnabled = typeof storedSmart === 'boolean' ? storedSmart : DEFAULT_SMART_INTERCEPTION;

        const caps = await sendRuntimeMessage<InterceptionCapabilitiesResponse>({
            source: EDGEDL_MESSAGE_SOURCE,
            type: 'get-interception-capabilities',
        }).catch(() => null);
        if (generation !== initGeneration) return;
        if (caps?.ok) {
            downloadsApiAvailable = caps.downloadsApiAvailable;
            smartInterceptionEnabled = caps.smartInterceptionEnabled;
        }
    } catch (error) {
        if (generation !== initGeneration) return;
        console.error('[EdgeDL] Failed to load site intercept state', error);
        interceptEnabled = true;
        edgeDefaultDownloader = false;
        smartInterceptionEnabled = DEFAULT_SMART_INTERCEPTION;
        downloadsApiAvailable = true;
    } finally {
        if (generation === initGeneration) interceptStateReady = true;
    }
}
