import assert from 'node:assert/strict';
import test from 'node:test';

import { buildIntentUrl } from '../../src/pkg/core/intent/index.ts';
import { DOWNLOADERS } from '../../src/pkg/services/config/index.ts';

test('builds https Android intent URLs for a target downloader package', () => {
    assert.equal(
        buildIntentUrl('https://example.com/app.apk?token=abc#section', 'idm.internet.download.manager'),
        'intent://example.com/app.apk?token=abc#Intent;scheme=https;package=idm.internet.download.manager;type=*/*;action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;end',
    );
});

test('builds http Android intent URLs for non-https downloads', () => {
    assert.equal(
        buildIntentUrl('http://example.com/file.zip', 'com.dv.adm'),
        'intent://example.com/file.zip#Intent;scheme=http;package=com.dv.adm;type=*/*;action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;end',
    );
});

test('builds https Android intent URLs for Mister Download Manager', () => {
    assert.equal(
        buildIntentUrl('https://example.com/archive.zip', DOWNLOADERS.MDM),
        'intent://example.com/archive.zip#Intent;scheme=https;package=com.misterdownloadmanager.android;type=*/*;action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;end',
    );
});

test('preserves signed CDN query parameters without truncation or double-encoding for every supported downloader', () => {
    const signedCdnUrl =
        'https://objects.cdn.example.com/releases/dir%2Fapp+v2.apk?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIA%2F20261230%2Fus-east-1&X-Amz-Signature=a+b%3Dc%2Fd#ignored-hash';
    const expectedPath =
        'objects.cdn.example.com/releases/dir%2Fapp+v2.apk?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIA%2F20261230%2Fus-east-1&X-Amz-Signature=a+b%3Dc%2Fd';

    for (const [name, packageName] of Object.entries(DOWNLOADERS)) {
        const intentUrl = buildIntentUrl(signedCdnUrl, packageName);
        assert.equal(
            intentUrl,
            `intent://${expectedPath}#Intent;scheme=https;package=${packageName};type=*/*;action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;end`,
            `downloader ${name}`,
        );
        assert.equal(intentUrl.includes('#ignored-hash'), false, `fragment stripped for ${name}`);
        assert.equal(intentUrl.includes('%252F'), false, `no double-encoding for ${name}`);
    }
});
