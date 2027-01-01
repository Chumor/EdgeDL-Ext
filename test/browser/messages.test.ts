import assert from 'node:assert/strict';
import test from 'node:test';

import {
    EDGEDL_MESSAGE_SOURCE,
    isAria2RuntimeMessage,
    isCancelNativeDownloadMessage,
    isCloseHandoffTabMessage,
    isDownloadHandoffMessage,
    isDownloadRequestMessage,
    isGetPendingHandoffMessage,
    isHandoffMode,
    isInterceptionCapabilitiesMessage,
    isLaunchIntentDirectMessage,
    isResumeNativeDownloadMessage,
} from '../../src/pkg/browser/messages.ts';

test('validates download request messages with an optional explicit control flag', () => {
    const message = {
        source: EDGEDL_MESSAGE_SOURCE,
        type: 'download-request',
        url: 'https://example.com/download',
    };

    assert.equal(isDownloadRequestMessage(message), true);
    assert.equal(isDownloadRequestMessage({ ...message, explicitControl: true }), true);
    assert.equal(isDownloadRequestMessage({ ...message, explicitControl: false }), true);
});

test('validates aria2 runtime messages', () => {
    assert.equal(
        isAria2RuntimeMessage({
            referer: 'https://example.com/page',
            source: EDGEDL_MESSAGE_SOURCE,
            type: 'aria2-add-uri',
            url: 'https://example.com/file.zip',
        }),
        true,
    );
    assert.equal(isAria2RuntimeMessage({ source: EDGEDL_MESSAGE_SOURCE, type: 'aria2-test-connection' }), true);
    assert.equal(isAria2RuntimeMessage({ source: EDGEDL_MESSAGE_SOURCE, type: 'aria2-add-uri', url: null }), false);
    assert.equal(isAria2RuntimeMessage({ source: 'page', type: 'aria2-test-connection' }), false);
    assert.equal(
        isAria2RuntimeMessage({
            referer: 123,
            source: EDGEDL_MESSAGE_SOURCE,
            type: 'aria2-add-uri',
            url: 'https://example.com/file.zip',
        }),
        false,
    );
    assert.equal(
        isAria2RuntimeMessage({
            referer: { href: 'https://example.com/page' },
            source: EDGEDL_MESSAGE_SOURCE,
            type: 'aria2-add-uri',
            url: 'https://example.com/file.zip',
        }),
        false,
    );
    assert.equal(isAria2RuntimeMessage({ source: EDGEDL_MESSAGE_SOURCE, type: 'aria2-add-uri' }), false);
});

test('validates smart interception and handoff runtime messages', () => {
    for (const mode of ['auto', 'always', 'never']) assert.equal(isHandoffMode(mode), true);
    for (const bad of ['smart', 'manual', null]) assert.equal(isHandoffMode(bad), false);

    const msg = (type: string, extra: Record<string, unknown> = {}) => ({
        source: EDGEDL_MESSAGE_SOURCE,
        type,
        ...extra,
    });
    const url = 'https://download123.mediafire.com/xyz/app.apk';
    const payload = {
        createdAt: 1700000000000,
        defaultDownloader: 'idm.internet.download.manager',
        downloadId: 7,
        filename: 'app.apk',
        fileSize: 1024,
        handoffMode: 'auto',
        id: 'handoff-1',
        mime: 'application/vnd.android.package-archive',
        referer: 'https://www.mediafire.com/file/abc/app.apk/file',
        url,
    };

    const cases: Array<[(v: unknown) => boolean, unknown, boolean]> = [
        [isInterceptionCapabilitiesMessage, msg('get-interception-capabilities'), true],
        [isInterceptionCapabilitiesMessage, { source: 'other', type: 'get-interception-capabilities' }, false],
        [isDownloadHandoffMessage, msg('download-handoff', { payload }), true],
        [
            isDownloadHandoffMessage,
            msg('download-handoff', {
                payload: { ...payload, defaultDownloader: null, downloadId: undefined, handoffMode: 'always' },
            }),
            true,
        ],
        [isDownloadHandoffMessage, msg('download-handoff', { payload: { ...payload, downloadId: -1 } }), false],
        [isDownloadHandoffMessage, msg('download-handoff', { payload: { ...payload, handoffMode: 'invalid' } }), false],
        [isDownloadHandoffMessage, msg('download-handoff', { payload: { ...payload, url: '' } }), false],
        [
            isLaunchIntentDirectMessage,
            msg('launch-intent-direct', { packageName: 'idm.internet.download.manager', url }),
            true,
        ],
        [isLaunchIntentDirectMessage, msg('launch-intent-direct', { packageName: '', url }), false],
        [
            isResumeNativeDownloadMessage,
            msg('resume-native-download', { downloadId: 7, filename: 'file.zip', handoffId: 'h1', url }),
            true,
        ],
        [isResumeNativeDownloadMessage, msg('resume-native-download', { downloadId: '7', url }), false],
        [isResumeNativeDownloadMessage, msg('resume-native-download', { url: '' }), false],
        [isCancelNativeDownloadMessage, msg('cancel-native-download', { downloadId: 7, handoffId: 'h1' }), true],
        [isCancelNativeDownloadMessage, msg('cancel-native-download', { downloadId: -2 }), false],
        [isGetPendingHandoffMessage, msg('get-pending-handoff', { id: 'handoff-1' }), true],
        [isGetPendingHandoffMessage, msg('get-pending-handoff', { id: '' }), false],
        [isCloseHandoffTabMessage, msg('close-handoff-tab', { downloadId: 7, handoffId: 'h1' }), true],
        [isCloseHandoffTabMessage, msg('close-handoff-tab', { downloadId: 1.5 }), false],
    ];
    for (const [guard, input, expected] of cases) assert.equal(guard(input), expected);
});

test('rejects malformed download request messages', () => {
    const message = {
        source: EDGEDL_MESSAGE_SOURCE,
        type: 'download-request',
        url: 'https://example.com/download',
    };

    assert.equal(isDownloadRequestMessage(null), false);
    assert.equal(isDownloadRequestMessage({ ...message, source: 'page' }), false);
    assert.equal(isDownloadRequestMessage({ ...message, type: 'navigation-allowed' }), false);
    assert.equal(isDownloadRequestMessage({ ...message, url: null }), false);
    assert.equal(isDownloadRequestMessage({ ...message, explicitControl: 'true' }), false);
});
