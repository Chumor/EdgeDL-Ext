/**
 * @module core/config
 * @description 全局配置中心：管理下载器包名映射及持久化键值对。
 */

/**
 * 受支持的下载器包名 (Package Name) 映射表
 * 用于 Android Intent 唤起特定的下载客户端
 */
export const DOWNLOADERS = {
    IDM: 'idm.internet.download.manager',
    IDM_PLUS: 'idm.internet.download.manager.plus',
    ADM: 'com.dv.adm',
    ABDM: 'com.abdownloadmanager',
    FDM: 'org.freedownloadmanager.fdm',
    MDM: 'com.misterdownloadmanager.android',
};

export const EDGE_DOWNLOADER_VALUE = 'edge';

// 默认下载器
export const DEFAULT_DOWNLOADER_KEY = 'edgedl-default-downloader';

// 智能下载拦截开关（浏览器层真实下载拦截）
export const SMART_INTERCEPTION_KEY = 'edgedl-smart-interception';
export const DEFAULT_SMART_INTERCEPTION = true;

// 唤起前确认模式：auto（默认自动回退）/ always（始终确认）/ never（始终直接唤起）
export type HandoffMode = 'always' | 'auto' | 'never';
export const HANDOFF_MODE_KEY = 'edgedl-handoff-mode';
export const DEFAULT_HANDOFF_MODE: HandoffMode = 'auto';

// 跨页交接的待处理下载任务缓存键
export const PENDING_HANDOFFS_KEY = 'edgedl-pending-handoffs';

// 版本信息
export function getEdgeDLVersion() {
    return '1.2.0';
}
