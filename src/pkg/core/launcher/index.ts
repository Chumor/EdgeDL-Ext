/**
 * @module adapter/launcher
 * @description 协议分发器：实现 Web URL 向 Android Intent 的转换与唤起。
 */
import { DOWNLOADERS } from '@/pkg/services/config';
import { buildIntentUrl } from '@/pkg/core/intent';

export function findLauncherKey(packageName: string): keyof typeof DOWNLOADERS | undefined {
    return (Object.keys(DOWNLOADERS) as Array<keyof typeof DOWNLOADERS>).find(
        (key) => DOWNLOADERS[key] === packageName,
    );
}

export function openDownloader(url: string, type: string) {
    if (!url || typeof url !== 'string') {
        throw new Error('Invalid URL');
    }
    const packageName = DOWNLOADERS[type as keyof typeof DOWNLOADERS];
    if (!packageName) {
        throw new Error(`Unknown downloader type: ${type}`);
    }
    const intentUrl = buildIntentUrl(url, packageName);
    window.location.href = intentUrl;
}
