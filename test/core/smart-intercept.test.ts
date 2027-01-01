import assert from 'node:assert/strict';
import test from 'node:test';

import * as si from '../../src/pkg/core/smart-intercept/index.ts';
import * as cfg from '../../src/pkg/services/config/index.ts';

const MIME_APK = 'application/vnd.android.package-archive';
const MIME_OCTET = 'application/octet-stream';
const APK_PAGE = 'https://www.apkmirror.com/apk/example/download/?key=xyz';
const MF_PAGE = 'https://www.mediafire.com/file/abc/app.apk/file';
const MF_CDN = 'https://download2341.mediafire.com/xyz/app.apk';
const { DEFAULT_HANDOFF_MODE, DOWNLOADERS, EDGE_DOWNLOADER_VALUE } = cfg;
type HandoffMode = cfg.HandoffMode;

type EvalInput = Parameters<typeof si.evaluateBrowserDownload>[0];
type EvalOpts = Partial<Omit<EvalInput, 'item'>>;
type ItemInput = Partial<EvalInput['item']> & { url: string };
type Intercepted = Extract<ReturnType<typeof si.evaluateBrowserDownload>, { action: 'intercept' }>['download'];
type ReqOpts = Partial<Parameters<si.RequestMetadataTracker['recordRedirect']>[0]> & {
    cd?: string;
    ct?: string;
    len?: string;
};

const evalDownload = (item: ItemInput, opts: EvalOpts = {}, tracker?: si.RequestMetadataTracker) => {
    const now = opts.now ?? 1_010;
    const requestMeta = opts.requestMeta ?? tracker?.lookup([item.finalUrl, item.url], now);
    const base = {
        blockedHosts: [],
        defaultDownloader: DOWNLOADERS.IDM,
        now,
        requestMeta,
        smartInterceptionEnabled: true,
    };
    return si.evaluateBrowserDownload({ ...base, ...opts, item: { id: 1, state: 'in_progress', ...item } });
};

const expectIgnore = (item: ItemInput, reason: string, opts: EvalOpts = {}, tracker?: si.RequestMetadataTracker) =>
    assert.deepEqual(evalDownload(item, opts, tracker), { action: 'ignore', reason });

const expectIntercept = (
    item: ItemInput,
    exp: Partial<Intercepted>,
    opts: EvalOpts = {},
    tracker?: si.RequestMetadataTracker,
) => {
    const res = evalDownload(item, opts, tracker);
    assert.equal(res.action, 'intercept');
    for (const [k, v] of Object.entries(exp)) assert.equal(res.download[k as keyof Intercepted], v, k);
};

const fileExp = (
    url: string,
    filename: string,
    fileSize: number,
    mime: string,
    referer: string,
    tabId: number,
    initialUrl = url,
): Intercepted => ({
    filename,
    fileSize,
    initialUrl,
    mime,
    referer,
    tabId,
    url,
});

const att = (name: string) => `attachment; filename="${name}"`;
const reqBase = (url: string, o: ReqOpts) => ({
    documentUrl: o.documentUrl,
    method: o.method ?? 'GET',
    now: o.now ?? 1_000,
    requestId: o.requestId ?? url,
    tabId: o.tabId ?? 1,
    url,
});

const addHeaders = (tracker: si.RequestMetadataTracker, url: string, o: ReqOpts = {}) => {
    const responseHeaders = [
        ...(o.ct ? [{ name: 'Content-Type', value: o.ct }] : []),
        ...(o.cd ? [{ name: 'Content-Disposition', value: o.cd }] : []),
        ...(o.len ? [{ name: 'Content-Length', value: o.len }] : []),
    ];
    tracker.recordHeaders({ ...reqBase(url, o), responseHeaders, statusCode: 200 });
};

const addRedirect = (tracker: si.RequestMetadataTracker, url: string, redirectUrl: string, o: ReqOpts = {}) =>
    tracker.recordRedirect({ ...reqBase(url, o), redirectUrl, statusCode: o.statusCode ?? 302 });

test('parses Content-Disposition filenames (RFC 5987 UTF-8, Arabic, Chinese, attachment/inline, traversal)', () => {
    const ar =
        'attachment; filename="f.apk"; filename*=UTF-8\'\'%D8%AA%D8%B7%D8%A8%D9%8A%D9%82%20%D8%AC%D8%AF%D9%8A%D8%AF%20v1.apk';
    const zh = 'attachment; filename="f.apk"; filename*=UTF-8\'\'%E6%B5%8B%E8%AF%95%20App%20v2.apk';
    const cases: Array<[string, string, boolean]> = [
        [att('app-release.apk'), 'app-release.apk', true],
        ['attachment; filename=archive.zip', 'archive.zip', true],
        [zh, '测试 App v2.apk', true],
        [ar, 'تطبيق جديد v1.apk', true],
        ['inline; filename="preview.pdf"', 'preview.pdf', false],
        [att('../../etc/evil.apk'), 'evil.apk', true],
        ['', '', false],
    ];
    for (const [h, filename, isAttachment] of cases)
        assert.deepEqual(si.parseContentDisposition(h), { filename, isAttachment }, h);
});

test('parses MIME types, sanitizes filenames, classifies hosts/tabs, and checks cancellation states', () => {
    assert.deepEqual(['Text/HTML; charset=UTF-8', MIME_APK].map(si.parseMimeType), ['text/html', MIME_APK]);
    const paths = ['/storage/emulated/0/Download/game_v1.apk', 'C:\\Users\\user\\Downloads\\file.zip'];
    assert.deepEqual(paths.map(si.extractFilenameFromPath), ['game_v1.apk', 'file.zip']);
    const dirty = ['../../a:b*?.apk', '  .hidden.zip ', '测试 App\x00v2.apk', '..'];
    assert.deepEqual(dirty.map(si.sanitizeDownloadFilename), ['a_b__.apk', 'hidden.zip', '测试 App_v2.apk', '']);
    const urls = [
        'https://cdn.example.com/dl/My%20File.apk?token=123',
        'https://cdn.example.com/s/%E4%B8%AD%E6%96%87%20file+v2.zip?sig=a%2Fb#frag',
        'https://cdn.example.com/',
    ];
    assert.deepEqual(urls.map(si.extractFilenameFromUrl), ['My File.apk', '中文 file+v2.zip', '']);
    const sizes = [-1, 0, 512, 1536, 44_564_480, 2_147_483_648];
    assert.deepEqual(sizes.map(si.formatFileSize), ['', '', '512 B', '1.5 KB', '42.5 MB', '2 GB']);
    const blanks = ['', 'about:blank', 'edge://newtab/', 'chrome://newtab', 'chrome-native://newtab/', MF_PAGE];
    assert.deepEqual(blanks.map(si.isBlankOrNewTabUrl), [true, true, true, true, true, false]);
    const tabs = ['https://www.apkmirror.com/apk/test/', 'http://example.com/file', 'edge://newtab/', 'about:blank'];
    assert.deepEqual(tabs.map(si.isScriptableWebUrl), [true, true, false, false]);

    const priv =
        'localhost,app.localhost,nas.local,svc.internal,router,127.0.0.1,10.0.0.5,172.16.1.1,192.168.1.1,169.254.169.254,100.64.0.1,[::1],[fc00::1],[fe80::1],[::ffff:7f00:1]';
    assert.equal(priv.split(',').every(si.isPrivateOrLocalHost), true);
    const pub = ['www.apkmirror.com', 'download2341.mediafire.com', '8.8.8.8', '172.32.0.1', '1.1.1.1'];
    assert.equal(pub.some(si.isPrivateOrLocalHost), false);
    const states = ['interrupted', 'complete', 'in_progress', undefined];
    const okStates = states.map((s) => si.isNativeDownloadCanceled(true, s));
    assert.deepEqual(okStates, [true, false, false, true]);
    const failStates = [si.isNativeDownloadCanceled(false, 'interrupted'), si.isNativeDownloadCanceled(false)];
    assert.deepEqual(failStates, [true, false]);
});

test('ignores HTML landing pages, inline XHTML, and MHTML while intercepting HTML attachments and inline PDFs', () => {
    const tracker = new si.RequestMetadataTracker();
    const apkLanding = 'https://www.apkmirror.com/apk/example/app/download/?key=abc';
    const xhtmlUrl = 'https://docs.example.com/viewer/page';
    const htmlExport = 'https://example.com/export?report=42';
    const pdfUrl = 'https://docs.example.com/render?id=77';

    addHeaders(tracker, apkLanding, { ct: 'text/html; charset=utf-8', tabId: 12 });
    addHeaders(tracker, xhtmlUrl, { cd: 'inline; filename="page.xhtml"', ct: 'application/xhtml+xml; charset=utf-8' });
    addHeaders(tracker, htmlExport, { cd: att('report.html'), ct: 'text/html; charset=utf-8' });
    addHeaders(tracker, pdfUrl, { cd: 'inline; filename="manual.pdf"', ct: 'application/pdf' });

    expectIgnore({ mime: 'text/html', url: apkLanding }, 'html-document', { now: 1_050 }, tracker);
    expectIgnore({ mime: 'text/html', url: MF_PAGE }, 'html-document');
    expectIgnore({ mime: 'multipart/related', url: 'https://example.com/article' }, 'offline-page');
    expectIgnore({ mime: 'application/xhtml+xml', url: xhtmlUrl }, 'html-document', {}, tracker);
    expectIntercept(
        { mime: 'text/html', url: htmlExport },
        { filename: 'report.html' },
        { defaultDownloader: DOWNLOADERS.ADM },
        tracker,
    );
    expectIntercept({ mime: 'application/pdf', url: pdfUrl }, { filename: 'manual.pdf' }, {}, tracker);
});

test('intercepts multi-hop redirects, recovers empty finalUrl, and handles JS extensionless downloads', () => {
    const tracker = new si.RequestMetadataTracker();
    const trigger = 'https://www.apkmirror.com/download.php?id=999&key=xyz';
    const hop = 'https://download.apkmirror.com/redirect/999';
    const cdn = 'https://cdn-east.apkmirror.com/files/opaque-token-778899';
    const apkReq = { requestId: 'apk', tabId: 7 };

    addRedirect(tracker, trigger, hop, { ...apkReq, documentUrl: APK_PAGE, now: 2_000 });
    addRedirect(tracker, hop, cdn, { ...apkReq, now: 2_050 });
    addHeaders(tracker, cdn, {
        ...apkReq,
        cd: att('com.example.app_2.5.apk'),
        ct: MIME_APK,
        len: '52428800',
        now: 2_100,
    });
    const apkItem = { filename: '', finalUrl: cdn, mime: MIME_APK, referrer: APK_PAGE, totalBytes: -1, url: trigger };
    const apkExp = fileExp(cdn, 'com.example.app_2.5.apk', 52_428_800, MIME_APK, APK_PAGE, 7, trigger);
    expectIntercept(apkItem, apkExp, { now: 2_120, sourceTabUrl: APK_PAGE }, tracker);

    const mfStart = 'https://www.mediafire.com/dynamic/get?id=abc';
    const mfFinal = 'https://download2341.mediafire.com/token123/abc/Release_v1.zip';
    const mfReq = { requestId: 'mf', tabId: 4 };
    addRedirect(tracker, mfStart, mfFinal, { ...mfReq, documentUrl: MF_PAGE, now: 3_000 });
    addHeaders(tracker, mfFinal, { ...mfReq, cd: att('Release_v1.zip'), ct: 'application/zip', now: 3_050 });
    const mfOpts = { defaultDownloader: null, now: 3_060 };
    expectIntercept(
        { finalUrl: '', mime: 'application/zip', url: mfStart },
        { filename: 'Release_v1.zip', url: mfFinal },
        mfOpts,
        tracker,
    );

    const jsUrl = 'https://cdn.mediafire.com/stream?sig=opaque98765';
    const jsReq = {
        cd: att('game-patch.7z'),
        ct: MIME_OCTET,
        documentUrl: MF_PAGE,
        len: '104857600',
        now: 9_000,
        requestId: 'js',
        tabId: 15,
    };
    addHeaders(tracker, jsUrl, jsReq);
    const jsItem = { filename: '', finalUrl: jsUrl, mime: MIME_OCTET, referrer: '', url: jsUrl };
    const jsExp = fileExp(jsUrl, 'game-patch.7z', 104_857_600, MIME_OCTET, MF_PAGE, 15);
    const jsOpts = { defaultDownloader: DOWNLOADERS.IDM_PLUS, now: 9_020, sourceTabUrl: MF_PAGE };
    expectIntercept(jsItem, jsExp, jsOpts, tracker);
});

test('scopes paused sites to originating page, handles address-bar URLs, Smart OFF, Edge default, non-HTTP, stale', () => {
    const directUrl = 'https://releases.example.org/builds/installer-v3.2.apk';
    const dItem = { fileSize: 18_874_368, finalUrl: directUrl, mime: MIME_APK, referrer: '', url: directUrl };
    const dExp = fileExp(directUrl, 'installer-v3.2.apk', 18_874_368, MIME_APK, '', -1);
    expectIntercept(dItem, dExp, { defaultDownloader: null, now: 5_000 });

    const cdn = { finalUrl: MF_CDN, mime: MIME_APK, referrer: MF_PAGE, url: MF_CDN };
    // Paused CDN host must NOT suppress a download originating from a non-paused page.
    expectIntercept(cdn, { url: MF_CDN }, { blockedHosts: ['download2341.mediafire.com'], sourceTabUrl: MF_PAGE });

    const now = Date.parse('2026-12-30T12:00:00Z');
    const ignoreCases: Array<[ItemInput, EvalOpts, string]> = [
        [cdn, { smartInterceptionEnabled: false }, 'smart-disabled'],
        [cdn, { defaultDownloader: EDGE_DOWNLOADER_VALUE }, 'edge-default'],
        [cdn, { blockedHosts: ['www.mediafire.com'] }, 'site-paused'],
        [{ ...cdn, referrer: '' }, { blockedHosts: ['download2341.mediafire.com'] }, 'site-paused'],
        [{ ...cdn, byExtensionId: 'edgedl-id' }, { ownExtensionId: 'edgedl-id' }, 'own-extension'],
        [cdn, { bypassAllowed: true }, 'bypassed'],
        [cdn, { recentlyIntercepted: true }, 'duplicate'],
        [{ startTime: '2026-12-30T11:55:00Z', url: 'https://example.com/old.zip' }, { now }, 'stale'],
        [{ state: 'complete', url: 'https://example.com/done.zip' }, { now }, 'not-in-progress'],
        [{ url: 'blob:https://example.com/uuid-1' }, {}, 'non-http'],
        [{ url: 'data:text/plain;base64,SGVsbG8=' }, {}, 'non-http'],
        [{ url: 'file:///tmp/a.zip' }, {}, 'non-http'],
    ];
    for (const [item, opts, reason] of ignoreCases) expectIgnore(item, reason, opts);
});

test('skips direct POST and POST -> 307 while intercepting POST -> 302/303 -> GET and hidden iframe downloads', () => {
    const tracker = new si.RequestMetadataTracker();
    const directPost = 'https://bank.example.com/statements/export';
    addHeaders(tracker, directPost, { cd: att('statement.pdf'), method: 'POST', now: 7_000, tabId: 9 });
    expectIgnore({ mime: 'application/pdf', url: directPost }, 'non-get-method', { now: 7_010 }, tracker);

    const p302Start = 'https://files.example.com/request-download';
    const p302Final = 'https://cdn.example.com/downloads/bundle.zip';
    addRedirect(tracker, p302Start, p302Final, { method: 'POST', now: 7_100, requestId: 'p302', tabId: 9 });
    expectIntercept(
        { finalUrl: p302Final, mime: 'application/zip', url: p302Start },
        { url: p302Final },
        { now: 7_120 },
        tracker,
    );

    const ifPost = 'https://portal.example.com/api/export';
    const ifFinal = 'https://storage.example.com/blob-get?sig=123&exp=999';
    const portal = 'https://portal.example.com/files';
    const ifReq = { documentUrl: portal, requestId: 'if303', tabId: 21 };
    addRedirect(tracker, ifPost, ifFinal, { ...ifReq, method: 'POST', now: 11_000, statusCode: 303 });
    addHeaders(tracker, ifFinal, {
        ...ifReq,
        cd: att('archive-2026.tar.gz'),
        ct: MIME_OCTET,
        len: '2097152',
        now: 11_020,
    });
    const ifItem = { filename: '', finalUrl: ifFinal, mime: MIME_OCTET, referrer: '', url: ifPost };
    const ifExp = fileExp(ifFinal, 'archive-2026.tar.gz', 2_097_152, MIME_OCTET, portal, 21, ifPost);
    expectIntercept(ifItem, ifExp, { defaultDownloader: DOWNLOADERS.ADM, now: 11_030, sourceTabUrl: portal }, tracker);

    const p307Start = 'https://bank.example.com/export';
    const p307Final = 'https://bank.example.com/export/v2';
    addRedirect(tracker, p307Start, p307Final, {
        method: 'POST',
        now: 11_200,
        requestId: 'p307',
        statusCode: 307,
        tabId: 21,
    });
    const p307Item = { finalUrl: p307Final, mime: 'application/pdf', url: p307Start };
    expectIgnore(p307Item, 'non-get-method', { now: 11_210 }, tracker);
});

test('deduplicates by download ID, isolates concurrent same-URL metadata, prevents Use Edge loops, and bounds cache', () => {
    const reg = new si.DownloadBypassRegistry({ bypassTtlMs: 1_000, dedupTtlMs: 500 });
    const url = 'https://example.com/file.apk?token=1#frag';
    const norm = 'https://example.com/file.apk?token=1';

    reg.allowNativeDownload(url, 1_000);
    assert.equal(reg.consumeAllowedNativeDownload([norm], 1_500), true);
    assert.equal(reg.consumeAllowedNativeDownload([norm], 1_501), false);
    reg.allowNativeDownload(url, 2_000);
    assert.equal(reg.consumeAllowedNativeDownload([url], 3_500), false);
    reg.markIntercepted(42, 4_000);
    const dedup = [
        reg.isRecentlyIntercepted(42, 4_200),
        reg.isRecentlyIntercepted(43, 4_200),
        reg.isRecentlyIntercepted(42, 4_600),
    ];
    assert.deepEqual(dedup, [true, false, false]);

    const live = new si.DownloadBypassRegistry({ bypassTtlMs: 30_000, dedupTtlMs: 2_000 });
    const cdn = 'https://cdn.example.com/file.zip?sig=abc';
    const run = (id: number, now: number) => {
        const opts = {
            bypassAllowed: live.consumeAllowedNativeDownload([cdn], now),
            now,
            recentlyIntercepted: live.isRecentlyIntercepted(id, now),
        };
        return evalDownload({ finalUrl: cdn, id, mime: 'application/zip', url: cdn }, opts);
    };
    assert.equal(run(10, 1_000).action, 'intercept');
    live.markIntercepted(10, 1_000);
    assert.equal(run(11, 1_100).action, 'intercept');
    live.allowNativeDownload(cdn, 1_500);
    assert.deepEqual(run(12, 1_600), { action: 'ignore', reason: 'bypassed' });
    assert.equal(run(13, 5_000).action, 'intercept');

    // Cross-tab GET/POST requests to the same URL are treated as ambiguous and left to Edge.
    const concurrent = new si.RequestMetadataTracker();
    const shared = 'https://cdn.example.com/export';
    addHeaders(concurrent, shared, { cd: att('tab1.zip'), now: 1_000, requestId: 'r1', tabId: 1 });
    addHeaders(concurrent, shared, { cd: att('tab2.zip'), method: 'POST', now: 1_010, requestId: 'r2', tabId: 2 });
    assert.equal(concurrent.lookupMatch([shared], { now: 1_020, requestId: 'r1' }).metadata?.filename, 'tab1.zip');
    assert.deepEqual(concurrent.lookupMatch([shared, shared], { consume: true, now: 1_020 }), {
        ambiguous: true,
        metadata: null,
    });
    // Ambiguity does not depend on which tab is active and leaves neither entry consumed.
    const amb = concurrent.lookupMatch([shared, shared], { consume: true, now: 1_025 });
    assert.equal(amb.ambiguous, true);
    expectIgnore({ finalUrl: shared, mime: 'application/zip', url: shared }, 'ambiguous-request', {
        ambiguousRequest: amb.ambiguous,
        requestMeta: amb.metadata,
    });

    // Cross-tab GET+GET and same-tab GET+POST conflicts are also ambiguous; same-tab GET+GET picks latest.
    const crossGet = new si.RequestMetadataTracker();
    addHeaders(crossGet, shared, { cd: att('a.zip'), now: 1_000, requestId: 'g1', tabId: 1 });
    addHeaders(crossGet, shared, { cd: att('b.zip'), now: 1_010, requestId: 'g2', tabId: 2 });
    assert.equal(crossGet.lookupMatch([shared], { consume: true, now: 1_020 }).ambiguous, true);

    const sameTabConflict = new si.RequestMetadataTracker();
    addHeaders(sameTabConflict, shared, { ct: 'text/html', now: 1_000, requestId: 's1', tabId: 3 });
    addHeaders(sameTabConflict, shared, { cd: att('stmt.pdf'), method: 'POST', now: 1_010, requestId: 's2', tabId: 3 });
    assert.equal(sameTabConflict.lookupMatch([shared], { consume: true, now: 1_020 }).ambiguous, true);

    const sameTabGet = new si.RequestMetadataTracker();
    addHeaders(sameTabGet, shared, { cd: att('first.zip'), now: 1_000, requestId: 'sg1', tabId: 4 });
    addHeaders(sameTabGet, shared, { cd: att('second.zip'), now: 1_010, requestId: 'sg2', tabId: 4 });
    assert.equal(sameTabGet.lookupMatch([shared], { consume: true, now: 1_020 }).metadata?.filename, 'second.zip');

    // Same-tab GET redirects to different finalUrls are ambiguous when item.finalUrl is empty,
    // but resolve cleanly when item.finalUrl uniquely identifies one target.
    const sameTabSplit = new si.RequestMetadataTracker();
    const dlEntry = 'https://site.example.com/dl';
    const fileA = 'https://cdn.example.com/files/file-a.apk';
    const fileB = 'https://cdn.example.com/files/file-b.apk';
    addRedirect(sameTabSplit, dlEntry, fileA, { now: 1_000, requestId: 'st1', tabId: 8 });
    addHeaders(sameTabSplit, fileA, { cd: att('file-a.apk'), now: 1_005, requestId: 'st1', tabId: 8 });
    addRedirect(sameTabSplit, dlEntry, fileB, { now: 1_010, requestId: 'st2', tabId: 8 });
    addHeaders(sameTabSplit, fileB, { cd: att('file-b.apk'), now: 1_015, requestId: 'st2', tabId: 8 });
    assert.deepEqual(sameTabSplit.lookupMatch(['', dlEntry], { consume: true, now: 1_020 }), {
        ambiguous: true,
        metadata: null,
    });
    assert.equal(
        sameTabSplit.lookupMatch([fileA, dlEntry], { consume: true, now: 1_020 }).metadata?.filename,
        'file-a.apk',
    );

    // Distinct finalUrl still disambiguates a redirected download from an unredirected landing hit.
    const splitFinal = new si.RequestMetadataTracker();
    const go = 'https://site.example.com/go';
    addHeaders(splitFinal, go, { ct: 'text/html', now: 1_000, requestId: 'l1', tabId: 1 });
    addRedirect(splitFinal, go, MF_CDN, { now: 1_005, requestId: 'l2', tabId: 2 });
    addHeaders(splitFinal, MF_CDN, { cd: att('app.apk'), now: 1_010, requestId: 'l2', tabId: 2 });
    assert.equal(splitFinal.lookupMatch([MF_CDN, go], { consume: true, now: 1_020 }).metadata?.tabId, 2);

    const tracker = new si.RequestMetadataTracker({ maxEntries: 2, ttlMs: 1_000 });
    for (const i of [1, 2, 3])
        addHeaders(tracker, `https://cdn.example.com/${i}`, {
            cd: att(`${i}.apk`),
            now: 900 + i * 100,
            requestId: `k${i}`,
        });
    assert.equal(tracker.lookup(['https://cdn.example.com/1'], 1_300), null);
    assert.equal(tracker.lookup(['https://cdn.example.com/2'], 1_300)?.filename, '2.apk');
    assert.equal(tracker.lookup(['https://cdn.example.com/3'], 1_300)?.filename, '3.apk');
    assert.equal(tracker.lookup(['https://cdn.example.com/3'], 2_500), null);
});

test('plans background and content handoff across auto, always, never, Ask every time, and Aria2 safety modes', () => {
    assert.equal(DEFAULT_HANDOFF_MODE, 'auto');
    const modeInputs = ['auto', 'always', 'never', 'smart', 'unknown', undefined, null];
    assert.deepEqual(modeInputs.map(si.normalizeHandoffMode), [
        'auto',
        'always',
        'never',
        'auto',
        'auto',
        'auto',
        'auto',
    ]);
    const errUrls = ['chrome-error://chromewebdata/', 'edge-error://chromewebdata/', 'edge://newtab/', MF_CDN];
    assert.deepEqual(errUrls.map(si.isErrorPageUrl), [true, true, false, false]);

    type BgIn = Partial<Parameters<typeof si.planInterceptedDownloadHandoff>[0]>;
    type CtIn = Partial<Parameters<typeof si.planContentHandoffExecution>[0]>;
    const bgBase = {
        defaultDownloader: DOWNLOADERS.IDM,
        handoffMode: 'auto' as HandoffMode,
        hasWebTab: false,
        isAria2: false,
        isIntentDownloader: true,
    };
    const ctBase = {
        defaultDownloader: DOWNLOADERS.IDM,
        handoffMode: 'auto' as HandoffMode,
        hasActiveUserActivation: false,
        isIntentDownloader: true,
    };
    const planBg = (o: BgIn) => si.planInterceptedDownloadHandoff({ ...bgBase, ...o });
    const planCt = (o: CtIn) => si.planContentHandoffExecution({ ...ctBase, ...o });
    const ariaBg: BgIn = { defaultDownloader: 'aria2-rpc', hasWebTab: false, isAria2: true, isIntentDownloader: false };
    const ariaCt: CtIn = { defaultDownloader: 'aria2-rpc', isAria2: true, isIntentDownloader: false };

    for (const handoffMode of ['auto', 'always', 'never'] as const) {
        for (const hasWebTab of [true, false]) {
            const ask = { defaultDownloader: null, handoffMode, hasWebTab, isIntentDownloader: false };
            assert.deepEqual(planBg(ask), { strategy: hasWebTab ? 'web-tab-picker' : 'standalone-picker' });
        }
        const webExp = { handoffMode, strategy: 'web-tab-handoff' };
        assert.deepEqual(planBg({ defaultDownloader: DOWNLOADERS.ADM, handoffMode, hasWebTab: true }), webExp);
        assert.deepEqual(planBg({ ...ariaBg, handoffMode, hasWebTab: true }), webExp);
        assert.deepEqual(planCt({ defaultDownloader: null, handoffMode, isIntentDownloader: false }), {
            action: 'show-picker',
        });
    }

    // Without a web tab, Auto also requires confirmation via standalone-handoff for Aria2; only Never submits directly.
    const bgAriaCases: Array<[HandoffMode, boolean, string]> = [
        ['auto', false, 'standalone-handoff'],
        ['auto', true, 'standalone-handoff'],
        ['always', false, 'standalone-handoff'],
        ['never', false, 'aria2-background'],
        ['never', true, 'standalone-handoff'],
    ];
    for (const [handoffMode, isPrivateHost, strategy] of bgAriaCases) {
        assert.equal(planBg({ ...ariaBg, handoffMode, isPrivateHost }).strategy, strategy);
    }

    const ctAriaCases: Array<[HandoffMode, boolean, boolean, string]> = [
        ['auto', true, false, 'submit-aria2'],
        ['auto', false, false, 'show-handoff-card'],
        ['auto', true, true, 'show-handoff-card'],
        ['always', true, false, 'show-handoff-card'],
        ['never', false, false, 'submit-aria2'],
        ['never', false, true, 'show-handoff-card'],
    ];
    for (const [handoffMode, hasRecentTrustedGesture, isPrivateHost, action] of ctAriaCases) {
        assert.equal(planCt({ ...ariaCt, handoffMode, hasRecentTrustedGesture, isPrivateHost }).action, action);
    }

    // Without a web tab, Auto requires confirmation via standalone-handoff; only Never launches directly.
    assert.deepEqual(planBg({ handoffMode: 'auto' }), { strategy: 'standalone-handoff' });
    assert.deepEqual(planBg({ handoffMode: 'always' }), { strategy: 'standalone-handoff' });
    assert.deepEqual(planBg({ handoffMode: 'never' }), { strategy: 'direct-tab-intent' });

    const direct = (fallbackToCard: boolean, method: 'location' | 'tabs-update') => ({
        action: 'launch-direct',
        fallbackToCard,
        method,
    });
    const card = { action: 'show-handoff-card' };
    const contentCases: Array<[HandoffMode, boolean, object]> = [
        ['auto', false, direct(true, 'tabs-update')],
        ['auto', true, direct(true, 'location')],
        ['never', false, direct(false, 'tabs-update')],
        ['never', true, direct(false, 'location')],
        ['always', false, card],
        ['always', true, card],
    ];
    for (const [handoffMode, hasActiveUserActivation, exp] of contentCases) {
        assert.deepEqual(planCt({ handoffMode, hasActiveUserActivation }), exp);
    }

    const seq: HandoffMode[] = ['auto', 'always', 'never', 'auto'];
    const seqRes = seq.map((handoffMode) => planCt({ defaultDownloader: DOWNLOADERS.FDM, handoffMode }));
    assert.deepEqual(seqRes, [
        direct(true, 'tabs-update'),
        card,
        direct(false, 'tabs-update'),
        direct(true, 'tabs-update'),
    ]);
});

test('resolves short-lived target=_blank tabs cleanly via opener tab, settled retry, and absent sourceTab isolation', () => {
    const blank = { id: 30, url: 'about:blank' };
    const candidates = [blank, { id: 12, url: MF_PAGE }, blank, { id: 99, url: 'edge://newtab/' }];
    assert.deepEqual(si.collectHandoffTabCandidateIds(candidates), [12]);
    const activeCases = [null, blank, { id: 30, url: 'https://cdn.example.com/file.apk' }, { id: 12, url: MF_PAGE }];
    const retryRes = activeCases.map((t) => si.shouldRetrySettledActiveTab(t, 30));
    assert.deepEqual(retryRes, [true, true, true, false]);
    const pauseOpts = { blockedHosts: ['www.mediafire.com'], openerTabUrl: MF_PAGE, sourceTabUrl: 'about:blank' };
    expectIgnore({ finalUrl: MF_CDN, mime: MIME_APK, referrer: '', url: MF_CDN }, 'site-paused', pauseOpts);

    // When sourceTab is gone, no unrelated active tab opener is supplied for site rules or referrer.
    const goneSourceOpts = { blockedHosts: ['www.mediafire.com'], openerTabUrl: undefined, sourceTabUrl: undefined };
    expectIntercept({ finalUrl: MF_CDN, mime: MIME_APK, referrer: '', url: MF_CDN }, { referer: '' }, goneSourceOpts);
});

test('pauses and resumes native downloads for Use Edge, preserves manually resumed/completed items, and falls back safely', async () => {
    assert.equal(
        si.shouldPauseBeforeHandoff({
            defaultDownloader: null,
            handoffMode: 'never',
            isAria2: false,
            isIntentDownloader: false,
        }),
        true,
    );
    assert.equal(
        si.shouldPauseBeforeHandoff({
            defaultDownloader: DOWNLOADERS.IDM,
            handoffMode: 'auto',
            isAria2: false,
            isIntentDownloader: true,
        }),
        true,
    );
    assert.equal(
        si.shouldPauseBeforeHandoff({
            defaultDownloader: 'aria2-rpc',
            handoffMode: 'auto',
            isAria2: true,
            isIntentDownloader: false,
            isPrivateHost: false,
        }),
        true,
    );
    assert.equal(
        si.shouldPauseBeforeHandoff({
            defaultDownloader: DOWNLOADERS.IDM,
            handoffMode: 'never',
            isAria2: false,
            isIntentDownloader: true,
        }),
        false,
    );
    assert.equal(
        si.shouldPauseBeforeHandoff({
            defaultDownloader: 'aria2-rpc',
            handoffMode: 'never',
            isAria2: true,
            isIntentDownloader: false,
            isPrivateHost: false,
        }),
        false,
    );
    assert.equal(
        si.shouldPauseBeforeHandoff({
            defaultDownloader: 'aria2-rpc',
            handoffMode: 'never',
            isAria2: true,
            isIntentDownloader: false,
            isPrivateHost: true,
        }),
        true,
    );

    const makeMockApi = (
        opts: {
            canResume?: boolean;
            downloadRejectFilename?: boolean;
            failPause?: boolean;
            failResume?: boolean;
            initialPaused?: boolean;
            initialState?: 'complete' | 'in_progress' | 'interrupted';
            noPause?: boolean;
            postPauseState?: 'complete' | 'in_progress' | 'interrupted';
            postResumePaused?: boolean;
            stayUnpaused?: boolean;
        } = {},
    ) => {
        const calls: string[] = [];
        let state: 'complete' | 'in_progress' | 'interrupted' = opts.initialState ?? 'in_progress';
        let paused = opts.initialPaused ?? false;
        const api: si.NativeDownloadsApi = {
            cancel: async (id) => {
                calls.push(`cancel:${id}`);
                if (state !== 'complete') state = 'interrupted';
            },
            download: async (d) => {
                calls.push(`download:${d.filename ?? ''}`);
                if (opts.downloadRejectFilename && d.filename) throw new Error('bad filename');
                return 99;
            },
            erase: async ({ id }) => {
                calls.push(`erase:${id}`);
                return id ? [id] : [];
            },
            ...(opts.noPause
                ? {}
                : {
                      pause: async (id) => {
                          calls.push(`pause:${id}`);
                          if (opts.failPause) throw new Error('pause unsupported');
                          if (opts.postPauseState) state = opts.postPauseState;
                          if (!opts.stayUnpaused && state === 'in_progress') paused = true;
                      },
                      resume: async (id) => {
                          calls.push(`resume:${id}`);
                          if (opts.failResume) throw new Error('resume failed');
                          paused = Boolean(opts.postResumePaused);
                      },
                  }),
            search: async ({ id }) => [{ canResume: opts.canResume ?? true, id: id ?? 1, paused, state, url: MF_CDN }],
        };
        return { api, calls };
    };

    // 1. Pause -> Resume ("Use Edge") preserves original request without starting a new download.
    const m1 = makeMockApi();
    assert.equal(await si.holdNativeDownload(m1.api, 10, true), 'paused');
    const r1 = await si.resumeOrRestartNativeDownload(m1.api, new si.DownloadBypassRegistry(), {
        downloadId: 10,
        filename: 'app.apk',
        url: MF_CDN,
    });
    assert.deepEqual(r1, { ok: true, resumed: true });
    assert.deepEqual(m1.calls, ['pause:10', 'resume:10']);

    // 2. Manually resumed (in_progress + paused: false) or already completed download is kept untouched.
    const mRunning = makeMockApi({ initialPaused: false, initialState: 'in_progress' });
    const rRunning = await si.resumeOrRestartNativeDownload(mRunning.api, new si.DownloadBypassRegistry(), {
        downloadId: 16,
        filename: 'app.apk',
        url: MF_CDN,
    });
    assert.deepEqual(rRunning, { ok: true, resumed: true });
    assert.deepEqual(mRunning.calls, []);
    assert.equal(await si.cancelPausedDownloadWithApi(mRunning.api, 16), false);
    assert.deepEqual(mRunning.calls, []);

    const mComplete = makeMockApi({ initialPaused: false, initialState: 'complete' });
    const rComplete = await si.resumeOrRestartNativeDownload(mComplete.api, new si.DownloadBypassRegistry(), {
        downloadId: 17,
        filename: 'app.apk',
        url: MF_CDN,
    });
    assert.deepEqual(rComplete, { ok: true, resumed: true });
    assert.deepEqual(mComplete.calls, []);
    assert.equal(await si.cancelPausedDownloadWithApi(mComplete.api, 17), false);

    // 3. Pause -> Cancel (external downloader / dismiss / tab close) cancels and erases cleanly.
    const m2 = makeMockApi();
    assert.equal(await si.holdNativeDownload(m2.api, 11, true), 'paused');
    assert.equal(await si.cancelPausedDownloadWithApi(m2.api, 11), true);
    assert.deepEqual(m2.calls, ['pause:11', 'cancel:11', 'erase:11']);

    // 4. Pause -> Resume fails -> cancels stuck item and falls back to bypass + downloads.download (with filename retry).
    const m3 = makeMockApi({ downloadRejectFilename: true, failResume: true });
    const reg3 = new si.DownloadBypassRegistry();
    assert.equal(await si.holdNativeDownload(m3.api, 12, true), 'paused');
    const r3 = await si.resumeOrRestartNativeDownload(m3.api, reg3, {
        downloadId: 12,
        filename: 'app.apk',
        url: MF_CDN,
    });
    assert.deepEqual(r3, { ok: true, resumed: false });
    assert.deepEqual(m3.calls, ['pause:12', 'resume:12', 'cancel:12', 'erase:12', 'download:app.apk', 'download:']);
    assert.equal(reg3.consumeAllowedNativeDownload([MF_CDN]), true);

    // 5. Fallback when pause is unavailable, throws, doesn't pause, isn't resumable, or preferPause is false.
    for (const cfgOpt of [{ noPause: true }, { failPause: true }, { stayUnpaused: true }, { canResume: false }]) {
        const m = makeMockApi(cfgOpt);
        assert.equal(await si.holdNativeDownload(m.api, 13, true), 'canceled');
        assert.ok(m.calls.includes('cancel:13') && m.calls.includes('erase:13'));
    }
    const mNever = makeMockApi();
    assert.equal(await si.holdNativeDownload(mNever.api, 14, false), 'canceled');
    assert.deepEqual(mNever.calls, ['cancel:14', 'erase:14']);

    // 6. Already-completed download before pause returns 'failed' without erasing.
    const mDone = makeMockApi({ postPauseState: 'complete' });
    assert.equal(await si.holdNativeDownload(mDone.api, 15, true), 'failed');
    assert.deepEqual(mDone.calls, ['pause:15']);

    // 7. PausedDownloadTracker tracks per-tab ownership, release on resume, and TTL expiry.
    const pt = new si.PausedDownloadTracker();
    pt.track(21, 'h1', 5, 1_000);
    pt.track(22, 'h2', undefined, 1_100);
    pt.bindTab(22, 5);
    pt.track(23, 'h3', 6, 1_200);
    assert.equal(pt.release(21), true);
    assert.deepEqual(pt.releaseByTab(5), [22]);
    assert.deepEqual(pt.releaseExpired(500, 2_000), [23]);
});

test('preserves paused download and fallback card across tab switch/blur, guards double-tap, and recovers queue on picker failure', async () => {
    // 1. Direct intent launch in Auto mode keeps paused download and enqueues fallback even if tab switches hidden or blurs.
    let visible = true;
    let scheduledFn: (() => void) | undefined;
    let fallbacks = 0;
    let canceled = 0;
    let launches = 0;
    const payload = { downloadId: 44 };
    si.runDirectIntentLaunch({
        clearTimer: () => {
            scheduledFn = undefined;
        },
        delayMs: 450,
        fallbackToCard: true,
        isVisible: () => visible,
        launchLocation: () => {
            launches += 1;
        },
        method: 'location',
        onFallback: () => {
            fallbacks += 1;
        },
        setTimer: (fn) => {
            scheduledFn = fn;
            return 1 as unknown as ReturnType<typeof setTimeout>;
        },
    });
    assert.equal(launches, 1);
    // Simulate user switching tabs (visibilityState === 'hidden') / window blur before timer fires.
    visible = false;
    scheduledFn?.();
    assert.equal(fallbacks, 1);
    assert.equal(canceled, 0);
    assert.equal(payload.downloadId, 44);

    // Tab already hidden when countdown triggers -> immediate fallback without dropping download.
    let hiddenFallbacks = 0;
    let hiddenLaunches = 0;
    si.runDirectIntentLaunch({
        delayMs: 450,
        fallbackToCard: true,
        isVisible: () => false,
        launchLocation: () => {
            hiddenLaunches += 1;
        },
        method: 'location',
        onFallback: () => {
            hiddenFallbacks += 1;
        },
    });
    assert.equal(hiddenFallbacks, 1);
    assert.equal(hiddenLaunches, 0);

    // Never mode launch error calls onLaunchErrorWithoutFallback instead of losing the download.
    let neverRecovered = 0;
    si.runDirectIntentLaunch({
        delayMs: 450,
        fallbackToCard: false,
        isVisible: () => true,
        launchLocation: () => {
            throw new Error('blocked');
        },
        method: 'location',
        onFallback: () => {
            canceled += 1;
        },
        onLaunchErrorWithoutFallback: () => {
            neverRecovered += 1;
        },
    });
    assert.equal(neverRecovered, 1);
    assert.equal(canceled, 0);

    // 2. Single-settlement guard blocks rapid double-tap on Edge and option+backdrop clicks during closing animation.
    const selections: string[] = [];
    const s1 = si.createSingleSettlement<string>((v) => selections.push(v));
    assert.equal(s1.settle('edge'), true);
    assert.equal(s1.settle('edge'), false);
    assert.equal(s1.settle('cancel'), false);
    assert.deepEqual(selections, ['edge']);

    // 3. FIFO queueing for Always (handoff bar) and Ask every time (picker), with deduplication and cap eviction.
    for (const forcePicker of [false, true]) {
        const shown: string[] = [];
        const evicted: number[] = [];
        const doneFns: Array<() => void> = [];
        const q = new si.HandoffPromptQueue<{ downloadId?: number; forcePicker: boolean; id: string }>({
            maxPending: 2,
            onEvict: (item) => {
                if (item.downloadId !== undefined) evicted.push(item.downloadId);
            },
            onPresent: (item, done) => {
                shown.push(`${item.id}:${item.forcePicker}`);
                doneFns.push(done);
            },
        });

        assert.equal(q.enqueue({ downloadId: 1, forcePicker, id: 'a' }), true);
        assert.equal(q.enqueue({ downloadId: 2, forcePicker, id: 'b' }), true);
        assert.equal(q.enqueue({ downloadId: 2, forcePicker, id: 'b-dup' }), false); // dedup by downloadId
        assert.equal(q.enqueue({ downloadId: 3, forcePicker, id: 'c' }), true);
        assert.equal(q.enqueue({ downloadId: 4, forcePicker, id: 'd' }), true); // cap=2 evicts 'b' (id 2)
        assert.deepEqual(evicted, [2]);
        assert.deepEqual(shown, [`a:${forcePicker}`]);

        doneFns[0]();
        doneFns[0](); // idempotent
        assert.deepEqual(shown, [`a:${forcePicker}`, `c:${forcePicker}`]);
        doneFns[1]();
        assert.deepEqual(shown, [`a:${forcePicker}`, `c:${forcePicker}`, `d:${forcePicker}`]);
        assert.deepEqual(
            q.drain().map((i) => i.downloadId),
            [4],
        );
        assert.equal(q.isBusy(), false);
        doneFns[2](); // stale done after drain is ignored
        assert.equal(q.size(), 0);
    }

    // 4. Queue recovers cleanly and presents the next download if picker initialization throws or rejects.
    const failedIds: string[] = [];
    const presented: string[] = [];
    let nextDone: (() => void) | undefined;
    const rq = new si.HandoffPromptQueue<{ downloadId?: number; id: string }>({
        onError: (item) => failedIds.push(item.id),
        onPresent: (item, done) => {
            presented.push(item.id);
            if (item.id === 'sync-fail') throw new Error('picker init failed');
            if (item.id === 'async-fail') return Promise.reject(new Error('picker async failed'));
            nextDone = done;
        },
    });
    rq.enqueue({ downloadId: 101, id: 'sync-fail' });
    rq.enqueue({ downloadId: 102, id: 'async-fail' });
    rq.enqueue({ downloadId: 103, id: 'ok-item' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(failedIds, ['sync-fail', 'async-fail']);
    assert.deepEqual(presented, ['sync-fail', 'async-fail', 'ok-item']);
    assert.equal(rq.isBusy(), true);
    nextDone?.();
    assert.equal(rq.isBusy(), false);
});
