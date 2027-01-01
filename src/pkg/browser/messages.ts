import type { HandoffMode } from '../services/config/index.ts';

export const EDGEDL_MESSAGE_SOURCE = 'edgedl-ext' as const;

export interface DownloadRequestMessage {
    source: typeof EDGEDL_MESSAGE_SOURCE;
    type: 'download-request';
    url: string;
    explicitControl?: boolean;
}

export interface Aria2AddUriMessage {
    source: typeof EDGEDL_MESSAGE_SOURCE;
    type: 'aria2-add-uri';
    url: string;
    referer?: string;
}

export interface Aria2TestConnectionMessage {
    source: typeof EDGEDL_MESSAGE_SOURCE;
    type: 'aria2-test-connection';
}

export type Aria2RuntimeMessage = Aria2AddUriMessage | Aria2TestConnectionMessage;

export type Aria2RuntimeResponse =
    | { gid: string; ok: true; version?: never }
    | { gid?: never; ok: true; version: string }
    | { error: string; ok: false };

export function isDownloadRequestMessage(value: unknown): value is DownloadRequestMessage {
    if (!value || typeof value !== 'object') return false;

    const message = value as Record<PropertyKey, unknown>;
    return (
        message.source === EDGEDL_MESSAGE_SOURCE &&
        message.type === 'download-request' &&
        typeof message.url === 'string' &&
        (message.explicitControl === undefined || typeof message.explicitControl === 'boolean')
    );
}

export function isAria2RuntimeMessage(value: unknown): value is Aria2RuntimeMessage {
    if (!value || typeof value !== 'object') return false;

    const message = value as Record<PropertyKey, unknown>;
    if (message.source !== EDGEDL_MESSAGE_SOURCE) return false;
    if (message.type === 'aria2-test-connection') return true;

    return (
        message.type === 'aria2-add-uri' &&
        typeof message.url === 'string' &&
        (message.referer === undefined || typeof message.referer === 'string')
    );
}

type EdgeDlMessage<T extends string, P extends object = object> = {
    source: typeof EDGEDL_MESSAGE_SOURCE;
    type: T;
} & P;

export interface DownloadHandoffPayload {
    createdAt: number;
    defaultDownloader: string | null;
    downloadId?: number;
    filename: string;
    fileSize: number;
    handoffMode: HandoffMode;
    id: string;
    mime: string;
    referer: string;
    url: string;
}

export interface InterceptionCapabilitiesResponse {
    downloadsApiAvailable: boolean;
    handoffMode: HandoffMode;
    ok: true;
    smartInterceptionActive: boolean;
    smartInterceptionEnabled: boolean;
}

export type InterceptionCapabilitiesMessage = EdgeDlMessage<'get-interception-capabilities'>;
export type DownloadHandoffMessage = EdgeDlMessage<'download-handoff', { payload: DownloadHandoffPayload }>;
export type LaunchIntentDirectMessage = EdgeDlMessage<'launch-intent-direct', { packageName: string; url: string }>;
export type LaunchIntentDirectResponse = { ok: true } | { error: string; ok: false };
export type ResumeNativeDownloadMessage = EdgeDlMessage<
    'resume-native-download',
    { downloadId?: number; filename?: string; handoffId?: string; url: string }
>;
export type ResumeNativeDownloadResponse = { ok: true } | { error: string; ok: false };
export type CancelNativeDownloadMessage = EdgeDlMessage<
    'cancel-native-download',
    { downloadId: number; handoffId?: string }
>;
export type CancelNativeDownloadResponse = { ok: boolean };
export type GetPendingHandoffMessage = EdgeDlMessage<'get-pending-handoff', { id: string }>;
export type GetPendingHandoffResponse =
    { alreadyPresented?: boolean; ok: true; payload: DownloadHandoffPayload } | { error?: string; ok: false };
export type CloseHandoffTabMessage = EdgeDlMessage<'close-handoff-tab', { downloadId?: number; handoffId?: string }>;

const isRecord = (v: unknown): v is Record<PropertyKey, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isNonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isDownloadId = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isOptionalDownloadId = (v: unknown): v is number | undefined => v === undefined || isDownloadId(v);
const isOptionalString = (v: unknown): v is string | undefined => v === undefined || typeof v === 'string';
const hasHeader = (v: unknown, type: string): v is Record<PropertyKey, unknown> =>
    isRecord(v) && v.source === EDGEDL_MESSAGE_SOURCE && v.type === type;

export const isHandoffMode = (v: unknown): v is HandoffMode => v === 'auto' || v === 'always' || v === 'never';

export const isDownloadHandoffPayload = (v: unknown): v is DownloadHandoffPayload =>
    isRecord(v) &&
    isNonEmpty(v.id) &&
    isNonEmpty(v.url) &&
    isOptionalDownloadId(v.downloadId) &&
    typeof v.filename === 'string' &&
    typeof v.fileSize === 'number' &&
    Number.isFinite(v.fileSize) &&
    typeof v.mime === 'string' &&
    typeof v.referer === 'string' &&
    (v.defaultDownloader === null || typeof v.defaultDownloader === 'string') &&
    isHandoffMode(v.handoffMode) &&
    typeof v.createdAt === 'number' &&
    Number.isFinite(v.createdAt);

export const isInterceptionCapabilitiesMessage = (v: unknown): v is InterceptionCapabilitiesMessage =>
    hasHeader(v, 'get-interception-capabilities');
export const isDownloadHandoffMessage = (v: unknown): v is DownloadHandoffMessage =>
    hasHeader(v, 'download-handoff') && isDownloadHandoffPayload(v.payload);
export const isLaunchIntentDirectMessage = (v: unknown): v is LaunchIntentDirectMessage =>
    hasHeader(v, 'launch-intent-direct') && isNonEmpty(v.url) && isNonEmpty(v.packageName);
export const isResumeNativeDownloadMessage = (v: unknown): v is ResumeNativeDownloadMessage =>
    hasHeader(v, 'resume-native-download') &&
    isNonEmpty(v.url) &&
    isOptionalDownloadId(v.downloadId) &&
    isOptionalString(v.filename) &&
    isOptionalString(v.handoffId);
export const isCancelNativeDownloadMessage = (v: unknown): v is CancelNativeDownloadMessage =>
    hasHeader(v, 'cancel-native-download') && isDownloadId(v.downloadId) && isOptionalString(v.handoffId);
export const isGetPendingHandoffMessage = (v: unknown): v is GetPendingHandoffMessage =>
    hasHeader(v, 'get-pending-handoff') && isNonEmpty(v.id);
export const isCloseHandoffTabMessage = (v: unknown): v is CloseHandoffTabMessage =>
    hasHeader(v, 'close-handoff-tab') && isOptionalDownloadId(v.downloadId) && isOptionalString(v.handoffId);
