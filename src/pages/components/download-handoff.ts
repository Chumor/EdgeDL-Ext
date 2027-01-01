/**
 * @module components/download-handoff
 * @description 轻量级非阻塞下载交接条：与 EdgeDL 原生极简视觉保持一致，仅在始终提示或直接唤起被拦截时展示。
 */
import { sendRuntimeMessage } from '@/pkg/browser/api';
import { applyLocaleDirection, getMessage } from '@/pkg/browser/i18n';
import {
    EDGEDL_MESSAGE_SOURCE,
    type CancelNativeDownloadResponse,
    type DownloadHandoffPayload,
    type ResumeNativeDownloadResponse,
} from '@/pkg/browser/messages';
import { ARIA2_DOWNLOADER_VALUE } from '@/pkg/core/aria2';
import { openDownload } from '@/pkg/core/download';
import { createSingleSettlement, formatFileSize, getHostnameFromUrl } from '@/pkg/core/smart-intercept';
import { DOWNLOADERS } from '@/pkg/services/config';
import {
    type CopyButtonState,
    DOWNLOADER_OPTIONS,
    copyText,
    createCopyIcon,
    showDownloadPicker,
} from './download-picker';
import { showToast } from './toast';

type DownloadHandoffAction = 'cancel' | 'choose-other' | 'edge' | 'open-default';

const HANDOFF_ELEMENT_ID = 'edgedl-handoff';
const HANDOFF_PACKAGES = new Set<string>([...Object.values(DOWNLOADERS), ARIA2_DOWNLOADER_VALUE]);

const HANDOFF_STYLES = `
:host { all: initial; position: fixed; left: 12px; right: 12px; bottom: calc(14px + env(safe-area-inset-bottom, 0px)); display: flex; justify-content: center; z-index: 2147483647; pointer-events: none; contain: layout style paint; isolation: isolate; --bg: rgba(245,245,245,.96); --surface: #fff; --text: #242424; --muted: #6f6f6f; --blue: #2169eb; --border: rgba(0,0,0,.08); }
*, *::before, *::after { box-sizing: border-box; }
.bar { width: 100%; max-width: 360px; padding: 12px 13px; border-radius: 18px; border: 1px solid var(--border); background: var(--bg); color: var(--text); box-shadow: 0 8px 26px rgba(0,0,0,.2); backdrop-filter: blur(18px) saturate(140%); -webkit-backdrop-filter: blur(18px) saturate(140%); display: flex; flex-direction: column; gap: 10px; pointer-events: auto; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; line-height: 1.35; -webkit-font-smoothing: antialiased; animation: bar-in 200ms cubic-bezier(0,0,.2,1) both; }
.top, .actions { display: flex; align-items: center; gap: 7px; }
.top { justify-content: space-between; gap: 8px; }
.file { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 1px; }
.name, .meta { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.name { font-size: 13px; font-weight: 600; color: var(--text); }
.meta { font-size: 11px; color: var(--muted); }
.icons { display: flex; align-items: center; gap: 2px; flex: 0 0 auto; }
.icon-btn { display: grid; place-items: center; width: 30px; height: 30px; padding: 0; border: 0; border-radius: 8px; background: transparent; color: var(--muted); cursor: pointer; }
.icon-btn:hover { background: var(--surface); color: var(--text); }
.icon-btn.copied { color: #247a32; }
.icon-btn.copy-failed { color: #b42318; }
.icon-btn svg { width: 16px; height: 16px; }
.btn { display: inline-flex; align-items: center; justify-content: center; min-height: 38px; border-radius: 12px; cursor: pointer; white-space: nowrap; transition: transform 120ms ease; }
.btn:active { transform: scale(.97); }
.btn-primary { gap: 7px; flex: 1 1 auto; min-width: 0; padding: 7px 12px; border: 0; background: var(--blue); color: #fff; font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; }
.btn-primary img { width: 18px; height: 18px; flex: 0 0 auto; border-radius: 4px; background: rgba(255,255,255,.92); padding: 1.5px; }
.btn-secondary { flex: 0 0 auto; padding: 7px 10px; border: 1px solid var(--border); background: var(--surface); color: var(--text); font-size: 12px; font-weight: 550; }
@media (prefers-color-scheme: dark) { :host { --bg: rgba(41,41,41,.96); --surface: #3a3a3a; --text: #fff; --muted: #c8c8c8; --blue: #4d8dfa; --border: rgba(255,255,255,.1); } .bar { box-shadow: 0 8px 24px rgba(0,0,0,.55); } }
@keyframes bar-in { from { opacity: 0; transform: translateY(16px) scale(.98); } to { opacity: 1; transform: translateY(0) scale(1); } }
`;

const getDownloaderInfo = (pkg: string) =>
    HANDOFF_PACKAGES.has(pkg) ? (DOWNLOADER_OPTIONS.find((item) => item.packageName === pkg) ?? null) : null;

export const dismissDownloadHandoff = () => document.getElementById(HANDOFF_ELEMENT_ID)?.remove();

export async function cancelNativeDownload(downloadId?: number, handoffId?: string) {
    if (downloadId === undefined) return;
    await sendRuntimeMessage<CancelNativeDownloadResponse>({
        downloadId,
        handoffId,
        source: EDGEDL_MESSAGE_SOURCE,
        type: 'cancel-native-download',
    }).catch(() => null);
}

export async function resumeNativeDownload(
    url: string,
    filename?: string,
    options: { downloadId?: number; handoffId?: string; onFallback?: () => Promise<void> } = {},
) {
    const res = await sendRuntimeMessage<ResumeNativeDownloadResponse>({
        ...(options.downloadId !== undefined ? { downloadId: options.downloadId } : {}),
        filename,
        handoffId: options.handoffId,
        source: EDGEDL_MESSAGE_SOURCE,
        type: 'resume-native-download',
        url,
    }).catch(() => null);
    if (res?.ok) return showToast(getMessage('downloadingInEdge'), { duration: 1800, type: 'info' });
    if (options.onFallback) return options.onFallback();
    showToast(getMessage('resumeEdgeDownloadFailed'), { duration: 3000, type: 'error' });
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, ...children: Array<Node | string>) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (tag === 'button') (node as HTMLButtonElement).type = 'button';
    if (children.length > 0) node.append(...children);
    return node;
}

export function showDownloadHandoff(
    options: { downloadUrl: string; filename?: string; fileSize?: number; packageName: string },
    onAction: (action: DownloadHandoffAction) => void,
) {
    dismissDownloadHandoff();
    const info = getDownloaderInfo(options.packageName);
    if (!info) return onAction('choose-other');

    const hostElement = Object.assign(el('div'), { id: HANDOFF_ELEMENT_ID });
    const shadow = hostElement.attachShadow({ mode: 'open' });

    const host = getHostnameFromUrl(options.downloadUrl);
    const nameText = options.filename?.trim() || host || options.downloadUrl;
    const meta = [host, formatFileSize(options.fileSize)].filter(Boolean).join(' · ');
    const nameEl = Object.assign(el('div', 'name', nameText), { title: nameText });
    const fileWrap = el('div', 'file', nameEl, ...(meta ? [el('div', 'meta', meta)] : []));

    let settled = false;
    let copyTimer = 0;
    const finish = (action: DownloadHandoffAction) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(copyTimer);
        hostElement.remove();
        onAction(action);
    };

    const iconBtn = (label: string, icon: SVGSVGElement, onClick: () => void) => {
        const btn = Object.assign(el('button', 'icon-btn', icon), { title: label });
        btn.setAttribute('aria-label', label);
        btn.addEventListener('click', onClick);
        return btn;
    };

    const setCopyState = (s: CopyButtonState) => {
        copyBtn.classList.toggle('copied', s === 'copied');
        copyBtn.classList.toggle('copy-failed', s === 'failed');
        copyBtn.replaceChildren(createCopyIcon(s));
    };
    const copyBtn = iconBtn(getMessage('copyDownloadLink'), createCopyIcon('copy'), () => {
        if (copyBtn.disabled) return;
        copyBtn.disabled = true;
        void copyText(options.downloadUrl)
            .then(
                () => setCopyState('copied'),
                () => setCopyState('failed'),
            )
            .finally(() => {
                window.clearTimeout(copyTimer);
                copyTimer = window.setTimeout(() => {
                    setCopyState('copy');
                    copyBtn.disabled = false;
                }, 1500);
            });
    });

    const primaryBtn = el(
        'button',
        'btn btn-primary',
        Object.assign(el('img'), { alt: '', src: info.icon }),
        getMessage('openInDownloader', info.label),
    );
    primaryBtn.addEventListener('click', () => finish('open-default'));

    const actionBtn = (key: string, action: DownloadHandoffAction) => {
        const btn = el('button', 'btn btn-secondary', getMessage(key));
        btn.addEventListener('click', () => finish(action));
        return btn;
    };

    const closeBtn = iconBtn(getMessage('dismissDownloadCard'), createCopyIcon('failed'), () => finish('cancel'));
    const top = el('div', 'top', fileWrap, el('div', 'icons', copyBtn, closeBtn));
    const actions = el(
        'div',
        'actions',
        primaryBtn,
        actionBtn('chooseAnotherDownloader', 'choose-other'),
        actionBtn('useEdgeDownloader', 'edge'),
    );
    const bar = el('div', 'bar', top, actions);
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', getMessage('downloadReady'));
    applyLocaleDirection(bar);

    shadow.append(el('style', undefined, HANDOFF_STYLES), bar);
    document.documentElement.appendChild(hostElement);
}

export function presentDownloadHandoff(
    payload: DownloadHandoffPayload,
    options: { forcePicker?: boolean; onComplete?: () => void; onFallbackEdge?: () => Promise<void> } = {},
) {
    const referer = payload.referer || undefined;
    let completed = false;
    const finishItem = () => {
        if (completed) return;
        completed = true;
        options.onComplete?.();
    };
    const takeDownloadId = () => {
        const id = payload.downloadId;
        payload.downloadId = undefined;
        return id;
    };
    const cancelPaused = () => void cancelNativeDownload(takeDownloadId(), payload.id);
    const useEdge = () =>
        void resumeNativeDownload(payload.url, payload.filename, {
            downloadId: takeDownloadId(),
            handoffId: payload.id,
            onFallback: options.onFallbackEdge,
        });
    const launch = async (target: string) => {
        const res = await openDownload(payload.url, target, referer);
        if (res === 'failed') return false;
        cancelPaused();
        return true;
    };
    const meta = { downloadUrl: payload.url, filename: payload.filename, fileSize: payload.fileSize };
    const openPicker = () => {
        dismissDownloadHandoff();
        let resolveClosed: (() => void) | undefined;
        const closed = new Promise<void>((resolve) => {
            resolveClosed = resolve;
        });
        let action: Promise<boolean> = Promise.resolve(true);
        const settlement = createSingleSettlement(
            (selected: Parameters<Parameters<typeof showDownloadPicker>[0]>[0]) => {
                if (selected.type === 'edge') useEdge();
                else if (selected.type === 'external') action = launch(selected.packageName);
                else if (selected.reason === 'error') useEdge();
                else cancelPaused();
            },
        );
        void Promise.resolve()
            .then(() =>
                showDownloadPicker((selected) => settlement.settle(selected), {
                    ...meta,
                    onClosed: () => resolveClosed?.(),
                }),
            )
            .then(async () => {
                await closed;
                if (await action) finishItem();
                else presentDownloadHandoff(payload, { ...options, forcePicker: false });
            })
            .catch((error: unknown) => {
                console.error('[EdgeDL] Failed to present download picker', error);
                document.getElementById('edgedl-picker')?.remove();
                resolveClosed?.();
                settlement.settle({ reason: 'error', type: 'cancel' });
                finishItem();
            });
    };

    const pkg = payload.defaultDownloader;
    if (options.forcePicker || !pkg || !getDownloaderInfo(pkg)) return openPicker();
    showDownloadHandoff({ ...meta, packageName: pkg }, (action) => {
        if (action === 'open-default') {
            void launch(pkg).then((ok) => {
                if (ok) finishItem();
                else presentDownloadHandoff(payload, { ...options, forcePicker: false });
            });
        } else if (action === 'choose-other') {
            openPicker();
        } else if (action === 'edge') {
            useEdge();
            finishItem();
        } else if (action === 'cancel') {
            cancelPaused();
            showToast(getMessage('dismissDownloadCard'), { duration: 1500, type: 'info' });
            finishItem();
        }
    });
}
