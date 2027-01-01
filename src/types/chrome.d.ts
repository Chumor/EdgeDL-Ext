declare namespace chrome {
    namespace i18n {
        function getMessage(messageName: string, substitutions?: string | string[]): string;
        function getUILanguage(): string;
    }

    namespace runtime {
        interface MessageSender {
            frameId?: number;
            id?: string;
            tab?: tabs.Tab;
            url?: string;
        }

        const id: string;
        const lastError: { message?: string } | undefined;
        function getURL(path: string): string;
        function sendMessage(message: unknown): Promise<unknown>;

        const onInstalled: {
            addListener(callback: () => void): void;
        };

        const onMessage: {
            addListener(
                callback: (
                    message: unknown,
                    sender: MessageSender,
                    sendResponse: (response?: unknown) => void,
                ) => boolean | void,
            ): void;
        };
    }

    namespace action {
        function setBadgeBackgroundColor(details: { color: string; tabId?: number }): Promise<void>;
        function setBadgeText(details: { tabId?: number; text: string }): Promise<void>;
        function setTitle(details: { tabId?: number; title: string }): Promise<void>;
    }

    namespace storage {
        interface StorageArea {
            get(keys: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>>;
            remove(keys: string | string[]): Promise<void>;
            set(items: Record<string, unknown>): Promise<void>;
        }

        interface StorageChange {
            newValue?: unknown;
            oldValue?: unknown;
        }

        const local: StorageArea;
        const onChanged: {
            addListener(callback: (changes: Record<string, StorageChange>, areaName: string) => void): void;
        };
    }

    namespace tabs {
        interface Tab {
            active?: boolean;
            id?: number;
            openerTabId?: number;
            status?: string;
            title?: string;
            url?: string;
        }

        interface TabActiveInfo {
            tabId: number;
            windowId: number;
        }

        interface TabChangeInfo {
            status?: string;
            url?: string;
        }

        type TabProperties = { active?: boolean; url?: string };

        function create(createProperties: TabProperties): Promise<Tab>;
        function get(tabId: number): Promise<Tab>;
        function query(queryInfo: Record<string, unknown>): Promise<Tab[]>;
        function remove(tabIds: number | number[]): Promise<void>;
        function sendMessage(tabId: number, message: unknown): Promise<unknown>;
        function update(tabId: number, updateProperties: TabProperties): Promise<Tab>;

        const onActivated: {
            addListener(callback: (activeInfo: TabActiveInfo) => void): void;
        };

        const onRemoved: {
            addListener(callback: (tabId: number) => void): void;
        };

        const onUpdated: {
            addListener(callback: (tabId: number, changeInfo: TabChangeInfo, tab: Tab) => void): void;
        };
    }

    namespace downloads {
        interface DownloadItem {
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
            state?: 'complete' | 'in_progress' | 'interrupted';
            totalBytes?: number;
            url: string;
        }

        function cancel(downloadId: number): Promise<void>;
        function download(options: { filename?: string; url: string }): Promise<number>;
        function erase(query: { id?: number }): Promise<number[]>;
        function pause(downloadId: number): Promise<void>;
        function resume(downloadId: number): Promise<void>;
        function search(query: { id?: number }): Promise<DownloadItem[]>;
        const onCreated: { addListener(callback: (downloadItem: DownloadItem) => void): void };
    }

    namespace webRequest {
        type RequestFilter = { types?: string[]; urls: string[] };

        interface WebResponseHeadersDetails {
            documentUrl?: string;
            initiator?: string;
            method: string;
            requestId: string;
            responseHeaders?: Array<{ name: string; value?: string }>;
            statusCode: number;
            tabId: number;
            url: string;
        }

        type WebRedirectionResponseDetails = WebResponseHeadersDetails & { redirectUrl: string };

        const onBeforeRedirect: {
            addListener(callback: (details: WebRedirectionResponseDetails) => void, filter: RequestFilter): void;
        };
        const onHeadersReceived: {
            addListener(
                callback: (details: WebResponseHeadersDetails) => void,
                filter: RequestFilter,
                extraInfoSpec?: string[],
            ): void;
        };
    }

    namespace scripting {
        type ExecutionWorld = 'ISOLATED' | 'MAIN';
    }
}
