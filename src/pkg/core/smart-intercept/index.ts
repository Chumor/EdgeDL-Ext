/**
 * @module core/smart-intercept
 * @description Browser-layer download interception decision engine, response-header parser,
 * redirect metadata tracker, and native-download bypass registry.
 */
import { DEFAULT_HANDOFF_MODE, EDGE_DOWNLOADER_VALUE, type HandoffMode } from '../../services/config/index.ts';
import { getErrorMessage } from '../../utils/error.ts';

export type BrowserDownloadItemLike = {
    byExtensionId?: string;
    canResume?: boolean;
    fileSize?: number;
    filename?: string;
    finalUrl?: string;
    id: number;
    mime?: string;
    paused?: boolean;
    referrer?: string;
    startTime?: string;
    state?: string;
    totalBytes?: number;
    url: string;
};

export type TrackedRequestMetadata = {
    contentLength: number;
    filename: string;
    finalUrl: string;
    initialUrl: string;
    isAttachment: boolean;
    method: string;
    mimeType: string;
    recordedAt: number;
    referer: string;
    requestId: string;
    tabId: number;
};

type RequestEventBase = {
    documentUrl?: string;
    initiator?: string;
    method?: string;
    now?: number;
    requestId: string;
    tabId: number;
    url: string;
};

export type InterceptedBrowserDownload = {
    filename: string;
    fileSize: number;
    initialUrl: string;
    mime: string;
    referer: string;
    tabId: number;
    url: string;
};

export type BrowserDownloadDecision =
    { action: 'ignore'; reason: string } | { action: 'intercept'; download: InterceptedBrowserDownload };

function parseHttpUrl(url: string | undefined | null): URL | null {
    if (!url || typeof url !== 'string') return null;
    try {
        const parsed = new URL(url.trim());
        return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname ? parsed : null;
    } catch {
        return null;
    }
}

export const isHttpDownloadUrl = (url: string | undefined | null): url is string => parseHttpUrl(url) !== null;
export const isScriptableWebUrl = isHttpDownloadUrl;
export const getHostnameFromUrl = (url: string | undefined | null): string =>
    parseHttpUrl(url)?.hostname.toLowerCase() ?? '';

export function normalizeHttpUrl(url: string | undefined | null): string {
    const parsed = parseHttpUrl(url);
    if (!parsed) return '';
    parsed.hash = '';
    return parsed.href;
}

const isPrivateIpv4Octets = (a: number, b: number) =>
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127);

export function isPrivateOrLocalHost(hostname: string | undefined | null): boolean {
    const trimmed = (hostname || '')
        .trim()
        .toLowerCase()
        .replace(/^\[|\]$/g, '');
    const host = trimmed.endsWith('.') ? trimmed.slice(0, -1) : trimmed;
    if (!host) return false;
    if (/^(?:localhost|.*\.(?:localhost|local|internal))$/.test(host)) return true;

    const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4) {
        const [a, b, c, d] = ipv4.slice(1).map(Number);
        return Math.max(a, b, c, d) <= 255 && isPrivateIpv4Octets(a, b);
    }
    if (!host.includes(':')) return !host.includes('.');
    if (/^(?:[:0]+1?|f[cd][0-9a-f]{0,2}:|fe[89ab][0-9a-f]?:)/.test(host)) return true;
    const mapped = host.match(/^::ffff:([0-9a-f.:]+)$/)?.[1];
    if (!mapped) return false;
    if (mapped.includes('.')) return isPrivateOrLocalHost(mapped);
    const parts = mapped.split(':').map((p) => Number.parseInt(p, 16));
    return parts.length === 2 && parts.every(Number.isFinite) && isPrivateIpv4Octets(parts[0] >> 8, parts[0] & 255);
}

export function isBlankOrNewTabUrl(url: string | undefined | null): boolean {
    const v = (url || '').trim().toLowerCase();
    return (
        !v ||
        v === 'about:blank' ||
        v === 'about:newtab' ||
        /^(?:edge|chrome|chrome-native):\/\/newtab(?:\/|[?#].*)?$/.test(v)
    );
}

export const isErrorPageUrl = (url: string | undefined | null): boolean =>
    /^(?:chrome|edge)-error:\/\//i.test((url || '').trim());

export const normalizeHandoffMode = (v: unknown): HandoffMode =>
    v === 'auto' || v === 'always' || v === 'never' ? v : DEFAULT_HANDOFF_MODE;

const safeDecode = (v: string) => {
    try {
        return decodeURIComponent(v);
    } catch {
        return v;
    }
};

export function extractFilenameFromPath(filePath: string | undefined | null): string {
    if (typeof filePath !== 'string') return '';
    const base =
        filePath
            .trim()
            .split(/[/\\]+/)
            .filter(Boolean)
            .pop()
            ?.trim() || '';
    return base === '.' || base === '..' ? '' : base;
}

export function sanitizeDownloadFilename(filename: string | undefined | null): string {
    const base = extractFilenameFromPath(filename);
    if (!base) return '';
    const isBad = (ch: string) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 || '<>:"|?*'.includes(ch);
    const cleaned = Array.from(base, (ch) => (isBad(ch) ? '_' : ch))
        .join('')
        .replace(/^[.\s]+|[.\s]+$/g, '')
        .slice(0, 200);
    return cleaned === '.' || cleaned === '..' ? '' : cleaned;
}

export function extractFilenameFromUrl(url: string | undefined | null): string {
    const last = parseHttpUrl(url)?.pathname.split('/').filter(Boolean).pop();
    return last ? extractFilenameFromPath(safeDecode(last)) : '';
}

export const parseMimeType = (header: string | undefined | null): string =>
    typeof header === 'string' ? header.split(';', 1)[0].trim().toLowerCase() : '';

export function parseContentDisposition(headerValue: string | undefined | null) {
    const trimmed = typeof headerValue === 'string' ? headerValue.trim() : '';
    if (!trimmed) return { filename: '', isAttachment: false };

    const isAttachment = trimmed.split(';', 1)[0].trim().toLowerCase() === 'attachment';
    // RFC 5987 / RFC 6266 extended filename* takes precedence over filename.
    const ext = trimmed.match(/;\s*filename\*\s*=\s*(?:"([^"]*)"|([^;\r\n]+))/i);
    const rawExt = (ext?.[1] ?? ext?.[2] ?? '').trim();
    const encoded = rawExt.match(/^[^']*'[^']*'(.*)$/);
    let candidate = rawExt ? safeDecode(encoded ? encoded[1] : rawExt) : '';

    if (!extractFilenameFromPath(candidate)) {
        const quoted = trimmed.match(/;\s*filename\s*=\s*"((?:\\.|[^"\\])*)"/i);
        const bare = !quoted ? trimmed.match(/;\s*filename\s*=\s*([^;\r\n]+)/i) : null;
        const raw = quoted ? quoted[1].replace(/\\(.)/g, '$1') : bare ? bare[1].trim().replace(/^['"]|['"]$/g, '') : '';
        candidate = raw ? safeDecode(raw) : '';
    }
    return { filename: extractFilenameFromPath(candidate), isAttachment };
}

export function formatFileSize(bytes: number | undefined | null): string {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'] as const;
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
    }
    const text =
        unit === 0 ? `${Math.round(value)}` : value >= 100 ? value.toFixed(0) : value.toFixed(1).replace(/\.0$/, '');
    return `${text} ${units[unit]}`;
}

export const isNativeDownloadCanceled = (cancelSucceeded: boolean, postCancelState?: string): boolean =>
    postCancelState === 'interrupted' ? true : postCancelState ? false : cancelSucceeded;

export function isNativeDownloadPaused(
    pauseSucceeded: boolean,
    item?: Pick<BrowserDownloadItemLike, 'canResume' | 'paused' | 'state'>,
): boolean {
    if (!pauseSucceeded) return false;
    if (!item) return true;
    return (!item.state || item.state === 'in_progress') && item.paused === true && item.canResume !== false;
}

export type RequestLookupResult = { ambiguous: boolean; metadata: TrackedRequestMetadata | null };

export class RequestMetadataTracker {
    private readonly maxEntries: number;
    private readonly ttlMs: number;
    private readonly byRequest = new Map<string, TrackedRequestMetadata>();

    constructor(options: { maxEntries?: number; ttlMs?: number } = {}) {
        this.ttlMs = options.ttlMs ?? 30_000;
        this.maxEntries = options.maxEntries ?? 100;
    }

    recordRedirect(input: RequestEventBase & { redirectUrl: string; statusCode?: number }) {
        const now = input.now ?? Date.now();
        this.prune(now);

        const prev = this.byRequest.get(input.requestId);
        const initialUrl = prev?.initialUrl || normalizeHttpUrl(input.url);
        const finalUrl = normalizeHttpUrl(input.redirectUrl);
        if (!initialUrl || !finalUrl) return;

        const raw = (input.method || 'GET').toUpperCase();
        const method = input.statusCode === 307 || input.statusCode === 308 ? raw : raw === 'HEAD' ? 'HEAD' : 'GET';
        this.saveEntry(prev, input, {
            finalUrl,
            initialUrl,
            method,
            recordedAt: now,
            tabId: prev && prev.tabId >= 0 ? prev.tabId : input.tabId,
        });
    }

    recordHeaders(
        input: RequestEventBase & { responseHeaders?: Array<{ name: string; value?: string }>; statusCode: number },
    ) {
        const now = input.now ?? Date.now();
        this.prune(now);
        const finalUrl = input.statusCode >= 200 && input.statusCode < 300 ? normalizeHttpUrl(input.url) : '';
        if (!finalUrl) return;

        const hdr = (name: string) =>
            input.responseHeaders?.find((h) => h.name.toLowerCase() === name && typeof h.value === 'string')?.value ??
            '';
        const prev = this.byRequest.get(input.requestId);
        const { filename, isAttachment } = parseContentDisposition(hdr('content-disposition'));
        const len = Number.parseInt(hdr('content-length'), 10);

        this.saveEntry(prev, input, {
            contentLength: Number.isFinite(len) && len > 0 ? len : -1,
            filename,
            finalUrl,
            initialUrl: prev?.initialUrl || finalUrl,
            isAttachment,
            method: (input.method || 'GET').toUpperCase(),
            mimeType: parseMimeType(hdr('content-type')),
            recordedAt: now,
            tabId: input.tabId >= 0 ? input.tabId : (prev?.tabId ?? -1),
        });
    }

    lookupMatch(
        urls: Array<string | undefined | null>,
        options: number | { consume?: boolean; now?: number; requestId?: string } = Date.now(),
    ): RequestLookupResult {
        const opts = typeof options === 'number' ? { now: options } : options;
        this.prune(opts.now ?? Date.now());

        if (opts.requestId) {
            const exact = this.byRequest.get(opts.requestId) ?? null;
            if (exact && opts.consume) this.byRequest.delete(exact.requestId);
            return { ambiguous: false, metadata: exact };
        }

        const targets = new Set(urls.map(normalizeHttpUrl).filter(Boolean));
        if (targets.size === 0) return { ambiguous: false, metadata: null };

        let matches: TrackedRequestMetadata[] = [];
        for (const entry of this.byRequest.values()) {
            if (targets.has(entry.finalUrl) || targets.has(entry.initialUrl)) matches.push(entry);
        }
        if (matches.length === 0) return { ambiguous: false, metadata: null };

        const normFinal = normalizeHttpUrl(urls[0]);
        if (matches.length > 1 && normFinal) {
            const exactFinal = matches.filter((entry) => entry.finalUrl === normFinal);
            if (exactFinal.length > 0) matches = exactFinal;
        }

        if (matches.length > 1) {
            const tabIds = new Set(matches.map((entry) => entry.tabId));
            const methods = new Set(matches.map((entry) => entry.method.toUpperCase()));
            const finalUrls = new Set(matches.map((entry) => entry.finalUrl));
            if (tabIds.size > 1 || methods.size > 1 || finalUrls.size > 1 || tabIds.has(-1)) {
                return { ambiguous: true, metadata: null };
            }
        }

        const best = matches[matches.length - 1];
        if (opts.consume) this.byRequest.delete(best.requestId);
        return { ambiguous: false, metadata: best };
    }

    lookup(
        urls: Array<string | undefined | null>,
        options: number | { consume?: boolean; now?: number; requestId?: string } = Date.now(),
    ): TrackedRequestMetadata | null {
        return this.lookupMatch(urls, options).metadata;
    }

    private saveEntry(
        prev: TrackedRequestMetadata | undefined,
        input: RequestEventBase,
        fields: Partial<TrackedRequestMetadata> &
            Pick<TrackedRequestMetadata, 'finalUrl' | 'initialUrl' | 'method' | 'recordedAt' | 'tabId'>,
    ) {
        const referer = prev?.referer || normalizeHttpUrl(input.documentUrl || input.initiator);
        const entry: TrackedRequestMetadata = {
            contentLength: -1,
            filename: '',
            isAttachment: false,
            mimeType: '',
            referer,
            requestId: input.requestId,
            ...fields,
        };
        this.byRequest.delete(entry.requestId);
        this.byRequest.set(entry.requestId, entry);
        while (this.byRequest.size > this.maxEntries) {
            const oldest = this.byRequest.keys().next().value;
            if (oldest === undefined) break;
            this.byRequest.delete(oldest);
        }
    }

    private prune(now: number) {
        for (const [k, entry] of this.byRequest) if (now - entry.recordedAt > this.ttlMs) this.byRequest.delete(k);
    }
}

export class DownloadBypassRegistry {
    private readonly bypassTtlMs: number;
    private readonly dedupTtlMs: number;
    private readonly allowedNative = new Map<string, number>();
    private readonly handledIds = new Map<number, number>();

    constructor(options: { bypassTtlMs?: number; dedupTtlMs?: number } = {}) {
        this.bypassTtlMs = options.bypassTtlMs ?? 30_000;
        this.dedupTtlMs = options.dedupTtlMs ?? 10_000;
    }

    allowNativeDownload(url: string, now = Date.now()) {
        this.prune(this.allowedNative, now);
        const norm = normalizeHttpUrl(url);
        if (norm) this.allowedNative.set(norm, now + this.bypassTtlMs);
    }

    consumeAllowedNativeDownload(urls: Array<string | undefined | null>, now = Date.now()): boolean {
        this.prune(this.allowedNative, now);
        for (const candidate of urls) {
            const norm = normalizeHttpUrl(candidate);
            const exp = norm ? this.allowedNative.get(norm) : undefined;
            if (exp !== undefined && exp >= now) return this.allowedNative.delete(norm);
        }
        return false;
    }

    markIntercepted(id: number, now = Date.now()) {
        this.prune(this.handledIds, now);
        this.handledIds.set(id, now + this.dedupTtlMs);
    }

    isRecentlyIntercepted(id: number, now = Date.now()) {
        this.prune(this.handledIds, now);
        return (this.handledIds.get(id) ?? -1) >= now;
    }

    private prune<K>(map: Map<K, number>, now: number) {
        for (const [k, exp] of map) if (exp < now) map.delete(k);
    }
}

export function evaluateBrowserDownload(input: {
    ambiguousRequest?: boolean;
    blockedHosts: string[];
    bypassAllowed?: boolean;
    defaultDownloader: string | null;
    item: BrowserDownloadItemLike;
    now?: number;
    openerTabUrl?: string;
    ownExtensionId?: string;
    recentlyIntercepted?: boolean;
    requestMeta?: TrackedRequestMetadata | null;
    smartInterceptionEnabled: boolean;
    sourceTabUrl?: string;
}): BrowserDownloadDecision {
    const ignore = (reason: string): BrowserDownloadDecision => ({ action: 'ignore', reason });
    const now = input.now ?? Date.now();
    const { item, requestMeta: meta } = input;
    const startedAt = item.startTime ? Date.parse(item.startTime) : Number.NaN;

    if (!input.smartInterceptionEnabled) return ignore('smart-disabled');
    if (input.defaultDownloader === EDGE_DOWNLOADER_VALUE) return ignore('edge-default');
    if (item.state && item.state !== 'in_progress') return ignore('not-in-progress');
    if (Number.isFinite(startedAt) && now - startedAt > 60_000) return ignore('stale');
    if (input.ownExtensionId && item.byExtensionId === input.ownExtensionId) return ignore('own-extension');
    if (input.bypassAllowed) return ignore('bypassed');
    if (input.recentlyIntercepted) return ignore('duplicate');
    if (input.ambiguousRequest) return ignore('ambiguous-request');

    const url = [item.finalUrl, meta?.finalUrl, item.url].find(isHttpDownloadUrl)?.trim() ?? '';
    if (!url) return ignore('non-http');

    const method = meta?.method?.toUpperCase() || '';
    if (method && method !== 'GET' && method !== 'HEAD') return ignore('non-get-method');

    const mime = parseMimeType(item.mime) || meta?.mimeType || '';
    if (mime === 'multipart/related' || mime === 'application/x-mimearchive') return ignore('offline-page');
    if ((mime === 'text/html' || mime === 'application/xhtml+xml') && !meta?.isAttachment)
        return ignore('html-document');

    const initialUrl = isHttpDownloadUrl(item.url) ? item.url.trim() : url;
    const referers = [item.referrer, meta?.referer, input.sourceTabUrl, input.openerTabUrl];
    const referer = referers.find(isHttpDownloadUrl)?.trim() ?? '';
    const blocked = new Set(input.blockedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean));
    const pageCtx = [input.sourceTabUrl, input.openerTabUrl, referer].filter(isHttpDownloadUrl);
    if (
        blocked.size > 0 &&
        (pageCtx.length ? pageCtx : [initialUrl, url]).some((u) => blocked.has(getHostnameFromUrl(u)))
    )
        return ignore('site-paused');

    const sizes = [item.fileSize, item.totalBytes, meta?.contentLength];
    const fileSize = sizes.find((n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0) ?? -1;
    const filename =
        extractFilenameFromPath(item.filename) ||
        extractFilenameFromPath(meta?.filename) ||
        extractFilenameFromUrl(url) ||
        extractFilenameFromUrl(item.url);
    return {
        action: 'intercept',
        download: {
            filename,
            fileSize,
            initialUrl,
            mime,
            referer,
            tabId: meta && meta.tabId >= 0 ? meta.tabId : -1,
            url,
        },
    };
}

export function collectHandoffTabCandidateIds(tabs: Array<{ id?: number; url?: string } | null | undefined>): number[] {
    const valid = tabs.filter(
        (t): t is { id: number; url: string } => typeof t?.id === 'number' && t.id >= 0 && isHttpDownloadUrl(t.url),
    );
    return [...new Set(valid.map((t) => t.id))];
}

export const shouldRetrySettledActiveTab = (
    activeTab: { id?: number; url?: string } | null | undefined,
    preferredTabId: number,
) => !activeTab || isBlankOrNewTabUrl(activeTab.url) || (preferredTabId >= 0 && activeTab.id === preferredTabId);

export function shouldPauseBeforeHandoff(input: {
    defaultDownloader: string | null;
    handoffMode: HandoffMode;
    isAria2: boolean;
    isIntentDownloader: boolean;
    isPrivateHost?: boolean;
}): boolean {
    if (!input.isAria2 && (!input.defaultDownloader || !input.isIntentDownloader)) return true;
    return input.handoffMode !== 'never' || Boolean(input.isAria2 && input.isPrivateHost);
}

export function planInterceptedDownloadHandoff(input: {
    defaultDownloader: string | null;
    handoffMode: HandoffMode;
    hasWebTab: boolean;
    isAria2: boolean;
    isIntentDownloader: boolean;
    isPrivateHost?: boolean;
}) {
    if (!input.isAria2 && (!input.defaultDownloader || !input.isIntentDownloader)) {
        return {
            strategy: (input.hasWebTab ? 'web-tab-picker' : 'standalone-picker') as
                'standalone-picker' | 'web-tab-picker',
        };
    }
    if (input.hasWebTab) return { handoffMode: input.handoffMode, strategy: 'web-tab-handoff' as const };
    if (input.handoffMode !== 'never' || (input.isAria2 && input.isPrivateHost)) {
        return { strategy: 'standalone-handoff' as const };
    }
    return {
        strategy: (input.isAria2 ? 'aria2-background' : 'direct-tab-intent') as
            'aria2-background' | 'direct-tab-intent',
    };
}

export function planContentHandoffExecution(input: {
    defaultDownloader: string | null;
    handoffMode: HandoffMode;
    hasActiveUserActivation: boolean;
    hasRecentTrustedGesture?: boolean;
    isAria2?: boolean;
    isIntentDownloader: boolean;
    isPrivateHost?: boolean;
}) {
    if (!input.isAria2 && (!input.defaultDownloader || !input.isIntentDownloader))
        return { action: 'show-picker' as const };
    if (input.handoffMode === 'always') return { action: 'show-handoff-card' as const };
    if (input.isAria2) {
        const confirm = input.isPrivateHost || (input.handoffMode === 'auto' && !input.hasRecentTrustedGesture);
        return { action: (confirm ? 'show-handoff-card' : 'submit-aria2') as 'show-handoff-card' | 'submit-aria2' };
    }
    const method = (input.hasActiveUserActivation ? 'location' : 'tabs-update') as 'location' | 'tabs-update';
    return { action: 'launch-direct' as const, fallbackToCard: input.handoffMode === 'auto', method };
}

export type NativeDownloadsApi = {
    cancel: (id: number) => Promise<void>;
    download?: (options: { filename?: string; url: string }) => Promise<number>;
    erase?: (query: { id?: number }) => Promise<number[]>;
    pause?: (id: number) => Promise<void>;
    resume?: (id: number) => Promise<void>;
    search?: (query: { id?: number }) => Promise<BrowserDownloadItemLike[]>;
};

export async function cancelNativeDownloadWithApi(api: NativeDownloadsApi, id: number): Promise<boolean> {
    const cancelOk = await api.cancel(id).then(
        () => true,
        () => false,
    );
    const items = typeof api.search === 'function' ? await api.search({ id }).catch(() => []) : [];
    if (!isNativeDownloadCanceled(cancelOk, items[0]?.state)) return false;
    await api.erase?.({ id }).catch(() => {});
    return true;
}

const isDownloadRunningOrComplete = (item?: Pick<BrowserDownloadItemLike, 'paused' | 'state'>) =>
    Boolean(item && (item.state === 'complete' || (item.state === 'in_progress' && item.paused === false)));

export async function cancelPausedDownloadWithApi(api: NativeDownloadsApi, id: number): Promise<boolean> {
    const item = typeof api.search === 'function' ? (await api.search({ id }).catch(() => []))[0] : undefined;
    if (isDownloadRunningOrComplete(item)) return false;
    return cancelNativeDownloadWithApi(api, id);
}

export async function holdNativeDownload(
    api: NativeDownloadsApi,
    id: number,
    preferPause: boolean,
): Promise<'canceled' | 'failed' | 'paused'> {
    if (preferPause && typeof api.pause === 'function' && typeof api.resume === 'function') {
        const pauseOk = await api.pause(id).then(
            () => true,
            () => false,
        );
        const item = typeof api.search === 'function' ? (await api.search({ id }).catch(() => []))[0] : undefined;
        if (item?.state === 'complete') return 'failed';
        if (isNativeDownloadPaused(pauseOk, item)) return 'paused';
    }
    return (await cancelNativeDownloadWithApi(api, id)) ? 'canceled' : 'failed';
}

// Chromium forbids custom Referer headers in downloads.download(); resuming a paused download
// preserves the original request (and single-use tokens) when supported.
export async function resumeOrRestartNativeDownload(
    api: NativeDownloadsApi,
    bypass: DownloadBypassRegistry,
    input: { downloadId?: number; filename?: string; url: string },
): Promise<{ ok: true; resumed: boolean } | { error: string; ok: false }> {
    if (!isHttpDownloadUrl(input.url)) return { error: 'Invalid download URL', ok: false };
    if (typeof input.downloadId === 'number') {
        const pre =
            typeof api.search === 'function'
                ? (await api.search({ id: input.downloadId }).catch(() => []))[0]
                : undefined;
        if (isDownloadRunningOrComplete(pre)) return { ok: true, resumed: true };
        if (typeof api.resume === 'function' && (!pre || isNativeDownloadPaused(true, pre))) {
            const resumed = await api.resume(input.downloadId).then(
                () => true,
                () => false,
            );
            if (resumed) {
                const post =
                    typeof api.search === 'function'
                        ? (await api.search({ id: input.downloadId }).catch(() => []))[0]
                        : undefined;
                if (!post || post.state === 'complete' || (post.state === 'in_progress' && post.paused !== true)) {
                    return { ok: true, resumed: true };
                }
            }
        }
        if (pre?.state === 'interrupted') await api.erase?.({ id: input.downloadId }).catch(() => {});
        else await cancelNativeDownloadWithApi(api, input.downloadId);
    }
    if (typeof api.download !== 'function') return { error: 'Downloads API is unavailable', ok: false };
    const safeName = sanitizeDownloadFilename(input.filename);
    let lastError: unknown;
    for (const opts of safeName ? [{ filename: safeName, url: input.url }, { url: input.url }] : [{ url: input.url }]) {
        bypass.allowNativeDownload(input.url);
        try {
            await api.download(opts);
            return { ok: true, resumed: false };
        } catch (error: unknown) {
            lastError = error;
        }
    }
    return { error: getErrorMessage(lastError), ok: false };
}

export class PausedDownloadTracker {
    private readonly entries = new Map<number, { createdAt: number; handoffId: string; tabId?: number }>();

    track(downloadId: number, handoffId: string, tabId?: number, now = Date.now()) {
        this.entries.set(downloadId, { createdAt: now, handoffId, tabId });
    }

    bindTab(downloadId: number, tabId: number) {
        const entry = this.entries.get(downloadId);
        if (entry) entry.tabId = tabId;
    }

    release(downloadId: number) {
        return this.entries.delete(downloadId);
    }

    releaseByTab(tabId: number) {
        const ids: number[] = [];
        for (const [id, entry] of this.entries) {
            if (entry.tabId === tabId) {
                ids.push(id);
                this.entries.delete(id);
            }
        }
        return ids;
    }

    releaseExpired(ttlMs: number, now = Date.now()) {
        const ids: number[] = [];
        for (const [id, entry] of this.entries) {
            if (now - entry.createdAt > ttlMs) {
                ids.push(id);
                this.entries.delete(id);
            }
        }
        return ids;
    }
}

export function createSingleSettlement<T>(onSettle: (value: T) => void) {
    let settled = false;
    return {
        isSettled: () => settled,
        settle: (value: T) => {
            if (settled) return false;
            settled = true;
            onSettle(value);
            return true;
        },
    };
}

export function runDirectIntentLaunch(options: {
    clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
    delayMs: number;
    fallbackToCard: boolean;
    isVisible: () => boolean;
    launchLocation: () => void;
    launchViaTabsUpdate?: () => Promise<boolean>;
    method: 'location' | 'tabs-update';
    onFallback: () => void;
    onLaunchErrorWithoutFallback?: () => void;
    setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
}) {
    const schedule = options.setTimer ?? setTimeout;
    const cancel = options.clearTimer ?? clearTimeout;
    let settled = false;
    let timerId: ReturnType<typeof setTimeout> | undefined;

    const triggerFallback = () => {
        if (timerId !== undefined) {
            cancel(timerId);
            timerId = undefined;
        }
        if (settled) return;
        settled = true;
        if (options.fallbackToCard) options.onFallback();
        else options.onLaunchErrorWithoutFallback?.();
    };

    // If the originating tab is already hidden in Auto mode (e.g. countdown finished after tab switch),
    // enqueue the fallback card immediately without canceling the paused download.
    if (options.fallbackToCard && !options.isVisible()) {
        triggerFallback();
        return { cancel: () => {} };
    }

    if (options.fallbackToCard) {
        timerId = schedule(triggerFallback, options.delayMs);
    }

    const tryLocationLaunch = () => {
        try {
            options.launchLocation();
        } catch {
            triggerFallback();
        }
    };

    if (options.method === 'location' || !options.launchViaTabsUpdate) {
        tryLocationLaunch();
    } else {
        void options
            .launchViaTabsUpdate()
            .catch(() => false)
            .then((ok) => {
                if (!ok && !settled) tryLocationLaunch();
            });
    }

    return {
        cancel: () => {
            if (timerId !== undefined) {
                cancel(timerId);
                timerId = undefined;
            }
            settled = true;
        },
    };
}

export class HandoffPromptQueue<T extends { downloadId?: number; id: string }> {
    private active: T | null = null;
    private readonly pending: T[] = [];
    private readonly maxPending: number;
    private readonly onError?: (item: T, error: unknown) => void;
    private readonly onEvict?: (item: T) => void;
    private readonly onPresent: (item: T, done: () => void) => Promise<void> | void;

    constructor(options: {
        maxPending?: number;
        onError?: (item: T, error: unknown) => void;
        onEvict?: (item: T) => void;
        onPresent: (item: T, done: () => void) => Promise<void> | void;
    }) {
        this.maxPending = options.maxPending ?? 10;
        this.onError = options.onError;
        this.onEvict = options.onEvict;
        this.onPresent = options.onPresent;
    }

    isBusy() {
        return this.active !== null;
    }

    size() {
        return (this.active ? 1 : 0) + this.pending.length;
    }

    enqueue(item: T): boolean {
        const same = (other: T) =>
            other.id === item.id || (item.downloadId !== undefined && other.downloadId === item.downloadId);
        if ((this.active && same(this.active)) || this.pending.some(same)) return false;
        if (!this.active) {
            this.presentNext(item);
            return true;
        }
        if (this.pending.length >= this.maxPending) {
            const evicted = this.pending.shift();
            if (evicted) this.onEvict?.(evicted);
        }
        this.pending.push(item);
        return true;
    }

    drain(): T[] {
        const items = [...(this.active ? [this.active] : []), ...this.pending];
        this.active = null;
        this.pending.length = 0;
        return items;
    }

    private presentNext(item: T) {
        this.active = item;
        let finished = false;
        const done = () => {
            if (finished || this.active !== item) return;
            finished = true;
            this.active = null;
            const next = this.pending.shift();
            if (next) this.presentNext(next);
        };
        const fail = (error: unknown) => {
            this.onError?.(item, error);
            done();
        };
        try {
            const result = this.onPresent(item, done);
            if (result && typeof (result as PromiseLike<void>).then === 'function') {
                void Promise.resolve(result).catch(fail);
            }
        } catch (error: unknown) {
            fail(error);
        }
    }
}
