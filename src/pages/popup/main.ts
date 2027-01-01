import { downloaderIcons } from '@/pages/components/assets/icons';
import { presentDownloadHandoff } from '@/pages/components/download-handoff';
import { queryActiveTab, sendMessageToTab, sendRuntimeMessage, storage } from '@/pkg/browser/api';
import { getMessage, localizeDocument } from '@/pkg/browser/i18n';
import {
    EDGEDL_MESSAGE_SOURCE,
    type Aria2RuntimeResponse,
    type GetPendingHandoffResponse,
    type InterceptionCapabilitiesResponse,
} from '@/pkg/browser/messages';
import {
    ARIA2_CONFIG_KEY,
    ARIA2_DOWNLOADER_VALUE,
    ARIA2_SETTINGS_EXPANDED_KEY,
    DEFAULT_ARIA2_CONFIG,
    type Aria2Config,
    normalizeAria2Config,
    normalizeAria2Endpoint,
} from '@/pkg/core/aria2';
import { getInterceptSitesKey } from '@/pkg/core/intercept';
import { formatFileSize, normalizeHandoffMode } from '@/pkg/core/smart-intercept';
import {
    DEFAULT_DOWNLOADER_KEY,
    DEFAULT_HANDOFF_MODE,
    DEFAULT_SMART_INTERCEPTION,
    DOWNLOADERS,
    EDGE_DOWNLOADER_VALUE,
    HANDOFF_MODE_KEY,
    type HandoffMode,
    SMART_INTERCEPTION_KEY,
    getEdgeDLVersion,
} from '@/pkg/services/config';
import { getErrorMessage } from '@/pkg/utils/error';

const POPUP_COMMAND_SOURCE = 'edgedl-popup-command';

const HANDOFF_MODE_KEYS: Record<HandoffMode, { desc: string; label: string }> = {
    always: { desc: 'handoffModeAlwaysDesc', label: 'handoffModeAlways' },
    auto: { desc: 'handoffModeAutoDesc', label: 'handoffModeAuto' },
    never: { desc: 'handoffModeNeverDesc', label: 'handoffModeNever' },
};

const downloaderOptions = [
    {
        label: '1DM',
        value: DOWNLOADERS.IDM,
        icon: downloaderIcons.IDM,
        description: '1DM Download Manager',
    },
    {
        label: '1DM+',
        value: DOWNLOADERS.IDM_PLUS,
        icon: downloaderIcons.IDM_PLUS,
        description: '1DM Plus',
    },
    {
        label: 'ADM',
        value: DOWNLOADERS.ADM,
        icon: downloaderIcons.ADM,
        description: 'Advanced Download Manager',
    },
    {
        label: 'ABDM',
        value: DOWNLOADERS.ABDM,
        icon: downloaderIcons.ABDM,
        description: 'AB Download Manager',
    },
    {
        label: 'FDM',
        value: DOWNLOADERS.FDM,
        icon: downloaderIcons.FDM,
        description: 'Free Download Manager',
    },
    {
        label: 'MDM',
        value: DOWNLOADERS.MDM,
        icon: downloaderIcons.MDM,
        description: 'Mister Download Manager',
    },
    {
        label: 'Aria2 RPC',
        value: ARIA2_DOWNLOADER_VALUE,
        icon: downloaderIcons.ARIA2,
        description: getMessage('aria2DownloaderDescription'),
    },
    {
        label: 'Edge',
        value: EDGE_DOWNLOADER_VALUE,
        icon: downloaderIcons.EDGE,
        description: getMessage('edgeDownloaderDescription'),
    },
] as const;

type DownloaderValue = (typeof downloaderOptions)[number]['value'];

interface SiteStateResponse {
    blocked?: boolean;
    host?: string;
    ok: boolean;
}

interface PopupState {
    activeTab: chrome.tabs.Tab | null;
    aria2Config: Aria2Config;
    aria2SettingsExpanded: boolean;
    defaultDownloader: string | null;
    downloadsApiAvailable: boolean;
    handoffMode: HandoffMode;
    siteState: SiteStateResponse | null;
    smartInterceptionEnabled: boolean;
}

const state: PopupState = {
    activeTab: null,
    aria2Config: { ...DEFAULT_ARIA2_CONFIG },
    aria2SettingsExpanded: false,
    defaultDownloader: null,
    downloadsApiAvailable: true,
    handoffMode: DEFAULT_HANDOFF_MODE,
    siteState: null,
    smartInterceptionEnabled: DEFAULT_SMART_INTERCEPTION,
};

function qs<T extends Element>(selector: string) {
    const element = document.querySelector<T>(selector);
    if (!element) throw new Error(`Missing popup element: ${selector}`);
    return element;
}

function getHostname(url: string) {
    try {
        const parsed = new URL(url);
        if (!['http:', 'https:'].includes(parsed.protocol)) return '';
        return parsed.hostname.toLowerCase();
    } catch {
        return '';
    }
}

function getDownloaderLabel(value: string | null) {
    if (!value) return getMessage('ask');
    return downloaderOptions.find((item) => item.value === value)?.label || getMessage('customDownloader');
}

function getSelectedDownloaderValue() {
    return state.defaultDownloader;
}

function isEdgeDefaultDownloader() {
    return state.defaultDownloader === EDGE_DOWNLOADER_VALUE;
}

function setElementBusy(element: HTMLButtonElement, busy: boolean) {
    element.disabled = busy;
    element.style.cursor = busy ? 'wait' : '';
}

interface PopupActionOptions {
    busyElement?: HTMLButtonElement;
    failureMessage: string;
    logMessage: string;
}

async function runPopupAction(action: () => Promise<void>, options: PopupActionOptions) {
    const { busyElement, failureMessage, logMessage } = options;
    if (busyElement) setElementBusy(busyElement, true);

    try {
        await action();
    } catch (error: unknown) {
        console.error(logMessage, error);
        showToast(failureMessage);
    } finally {
        if (busyElement) setElementBusy(busyElement, false);
    }
}

let toastTimer: number | undefined;
function showToast(message: string) {
    const toast = qs<HTMLElement>('#toast');
    toast.textContent = message;
    toast.classList.add('show');

    if (toastTimer) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
        toast.classList.remove('show');
    }, 1600);
}

function getDefaultDownloaderToast(value: string | null) {
    return getMessage('defaultDownloaderSet', getDownloaderLabel(value));
}

async function setDefaultDownloader(pkg: DownloaderValue | string) {
    await storage.set(DEFAULT_DOWNLOADER_KEY, pkg);
    state.defaultDownloader = pkg;
}

async function getCurrentSiteState(tab: chrome.tabs.Tab) {
    if (!tab.id) return null;

    try {
        const response = await sendMessageToTab<SiteStateResponse>(tab.id, {
            source: POPUP_COMMAND_SOURCE,
            type: 'get-current-site-state',
        });

        if (response.ok && response.host) return response;
    } catch (error) {
        console.info('[EdgeDL] Content script site state is unavailable, falling back to tab URL', error);
    }

    const host = getHostname(tab.url || '');
    if (!host) return null;

    const sites = await storage.get<string[]>(getInterceptSitesKey(), []);
    return {
        blocked: sites.some((item) => item.toLowerCase() === host),
        host,
        ok: true,
    } satisfies SiteStateResponse;
}

async function loadInterceptionCapabilities() {
    const res = await sendRuntimeMessage<InterceptionCapabilitiesResponse>({
        source: EDGEDL_MESSAGE_SOURCE,
        type: 'get-interception-capabilities',
    }).catch(() => null);
    if (res?.ok) {
        return {
            downloadsApiAvailable: res.downloadsApiAvailable,
            handoffMode: normalizeHandoffMode(res.handoffMode),
            smartInterceptionEnabled: res.smartInterceptionEnabled,
        };
    }
    const [storedSmart, storedMode] = await Promise.all([
        storage.get<boolean>(SMART_INTERCEPTION_KEY, DEFAULT_SMART_INTERCEPTION),
        storage.get<HandoffMode>(HANDOFF_MODE_KEY, DEFAULT_HANDOFF_MODE),
    ]);
    return {
        downloadsApiAvailable: true,
        handoffMode: normalizeHandoffMode(storedMode),
        smartInterceptionEnabled: typeof storedSmart === 'boolean' ? storedSmart : DEFAULT_SMART_INTERCEPTION,
    };
}

async function loadState() {
    const [tab, defaultDownloader, aria2Config, aria2SettingsExpanded, capabilities] = await Promise.all([
        queryActiveTab(),
        storage.get<string | null>(DEFAULT_DOWNLOADER_KEY, null),
        storage.get<Aria2Config>(ARIA2_CONFIG_KEY, DEFAULT_ARIA2_CONFIG),
        storage.get(ARIA2_SETTINGS_EXPANDED_KEY, false),
        loadInterceptionCapabilities(),
    ]);

    Object.assign(state, capabilities);
    state.activeTab = tab;
    state.aria2Config = normalizeAria2Config(aria2Config);
    state.aria2SettingsExpanded = aria2SettingsExpanded;
    state.defaultDownloader = defaultDownloader;
    state.siteState = tab ? await getCurrentSiteState(tab) : null;
}

function renderHeader() {
    const icon = qs<HTMLImageElement>('#brand-icon');
    const version = qs<HTMLElement>('#version');
    const host = qs<HTMLElement>('#current-host');
    const pill = qs<HTMLElement>('#site-pill');
    const site = state.siteState;

    icon.src = downloaderIcons.EDGE;
    version.textContent = `v${getEdgeDLVersion()}`;
    host.textContent = site?.host || getMessage('currentPageUnavailable');
    host.title = site?.host || '';

    const enabled = !!site?.host && !site.blocked && !isEdgeDefaultDownloader();
    pill.classList.toggle('off', !enabled);
    pill.replaceChildren();

    const dot = document.createElement('span');
    dot.className = 'dot';

    const label = document.createElement('span');
    label.textContent = !site?.host
        ? getMessage('unavailable')
        : enabled
          ? getMessage('takeoverActive')
          : getMessage('takeoverPaused');

    pill.append(dot, label);
}

function renderSiteControls() {
    const switchButton = qs<HTMLButtonElement>('#site-switch');
    const siteDesc = qs<HTMLElement>('#site-desc');
    const site = state.siteState;
    const enabled = !!site?.host && !site.blocked && !isEdgeDefaultDownloader();

    switchButton.disabled = !site?.host || isEdgeDefaultDownloader();
    switchButton.classList.toggle('on', enabled);
    switchButton.setAttribute('aria-pressed', String(enabled));

    if (!site?.host) {
        siteDesc.textContent = getMessage('currentPageUnavailable');
        return;
    }

    if (isEdgeDefaultDownloader()) {
        siteDesc.textContent = getMessage('edgeDefaultDisablesTakeover');
        return;
    }

    siteDesc.textContent = enabled ? getMessage('siteTakeoverDescription') : getMessage('sitePausedToast');
}

function renderSmartInterceptionControls() {
    const switchButton = qs<HTMLButtonElement>('#smart-intercept-switch');
    const available = state.downloadsApiAvailable;
    const active = available && state.smartInterceptionEnabled;
    const descKey = !available
        ? 'smartInterceptionUnavailableDesc'
        : active
          ? 'smartInterceptionEnabledDesc'
          : 'smartInterceptionDisabledDesc';

    switchButton.disabled = !available;
    switchButton.classList.toggle('on', active);
    switchButton.setAttribute('aria-pressed', String(active));
    qs<HTMLElement>('#smart-intercept-desc').textContent = getMessage(descKey);
    qs<HTMLElement>('#handoff-mode-card').classList.toggle('disabled', !active);
    qs<HTMLElement>('#handoff-mode-desc').textContent = getMessage(HANDOFF_MODE_KEYS[state.handoffMode].desc);

    const modes = (['auto', 'always', 'never'] as const).map((mode) => {
        const selected = mode === state.handoffMode;
        const btn = Object.assign(document.createElement('button'), {
            className: `segment truncate${selected ? ' selected' : ''}`,
            disabled: !active,
            textContent: getMessage(HANDOFF_MODE_KEYS[mode].label),
            type: 'button',
        });
        btn.dataset.handoffMode = mode;
        btn.setAttribute('role', 'radio');
        btn.setAttribute('aria-checked', String(selected));
        return btn;
    });
    qs<HTMLElement>('#handoff-mode-group').replaceChildren(...modes);
}

function setAria2Status(message: string, type: 'error' | 'idle' | 'success' = 'idle') {
    const status = qs<HTMLElement>('#aria2-status');
    status.textContent = message;
    status.classList.toggle('error', type === 'error');
    status.classList.toggle('success', type === 'success');
}

function renderAria2Settings() {
    const switchButton = qs<HTMLButtonElement>('#aria2-settings-switch');
    const form = qs<HTMLFormElement>('#aria2-form');
    const expanded = state.aria2SettingsExpanded;

    switchButton.classList.toggle('on', expanded);
    switchButton.setAttribute('aria-pressed', String(expanded));
    switchButton.setAttribute('aria-expanded', String(expanded));
    const toggleLabel = getMessage(expanded ? 'collapseAria2Settings' : 'expandAria2Settings');
    switchButton.setAttribute('aria-label', toggleLabel);
    switchButton.title = toggleLabel;
    form.hidden = !expanded;

    qs<HTMLInputElement>('#aria2-endpoint').value = state.aria2Config.endpoint;
    qs<HTMLInputElement>('#aria2-secret').value = state.aria2Config.secret;
    qs<HTMLInputElement>('#aria2-directory').value = state.aria2Config.directory;
}

function readAria2ConfigForm(): Aria2Config {
    return {
        directory: qs<HTMLInputElement>('#aria2-directory').value.trim(),
        endpoint: normalizeAria2Endpoint(qs<HTMLInputElement>('#aria2-endpoint').value),
        secret: qs<HTMLInputElement>('#aria2-secret').value,
    };
}

async function saveAria2Config() {
    const config = readAria2ConfigForm();
    await storage.set(ARIA2_CONFIG_KEY, config);
    state.aria2Config = config;
    qs<HTMLInputElement>('#aria2-endpoint').value = config.endpoint;
    setAria2Status(getMessage('configurationSaved'), 'success');
    return config;
}

async function testAria2Connection() {
    try {
        await saveAria2Config();
    } catch (error: unknown) {
        const message = getErrorMessage(error);
        setAria2Status(message, 'error');
        showToast(message);
        return;
    }

    setAria2Status(getMessage('connecting'));

    try {
        const response = await sendRuntimeMessage<Aria2RuntimeResponse>({
            source: EDGEDL_MESSAGE_SOURCE,
            type: 'aria2-test-connection',
        });

        if (!response.ok) throw new Error(response.error);
        if (!response.version) throw new Error(getMessage('aria2NoVersion'));

        setAria2Status(getMessage('aria2ConnectedStatus', response.version), 'success');
        showToast(getMessage('aria2ConnectedToast'));
    } catch (error: unknown) {
        setAria2Status(getErrorMessage(error), 'error');
        throw error;
    }
}

function renderDownloaderGrid() {
    const grid = qs<HTMLElement>('#downloader-grid');
    const selected = getSelectedDownloaderValue();

    grid.replaceChildren(
        ...downloaderOptions.map((item) => {
            const button = document.createElement('button');
            button.className = 'downloader';
            button.type = 'button';
            button.dataset.pkg = item.value;
            button.title = item.description;
            button.classList.toggle('selected', selected === item.value);
            button.setAttribute('aria-pressed', String(selected === item.value));

            const iconBox = document.createElement('span');
            iconBox.className = 'icon-box';

            const icon = document.createElement('img');
            icon.src = item.icon;
            icon.alt = '';
            iconBox.append(icon);

            const label = document.createElement('span');
            label.className = 'label';
            label.textContent = item.label;

            button.append(iconBox, label);
            return button;
        }),
    );
}

function renderDefaultDesc() {
    const desc = qs<HTMLElement>('#default-desc');
    const clearButton = qs<HTMLButtonElement>('#clear-default');
    const label = getDownloaderLabel(state.defaultDownloader);

    desc.textContent = state.defaultDownloader
        ? getMessage('defaultDownloaderSummary', label)
        : getMessage('askEveryTime');

    clearButton.disabled = !state.defaultDownloader;
    clearButton.title = state.defaultDownloader
        ? getMessage('clearDefaultDownloader')
        : getMessage('noDefaultDownloader');
    clearButton.setAttribute('aria-label', clearButton.title);
}

function render() {
    renderHeader();
    renderSiteControls();
    renderSmartInterceptionControls();
    renderAria2Settings();
    renderDownloaderGrid();
    renderDefaultDesc();
}

async function toggleCurrentSite() {
    const site = state.siteState;
    const tabId = state.activeTab?.id;

    if (!site?.host) return;

    if (tabId) {
        try {
            const response = await sendMessageToTab<SiteStateResponse>(tabId, {
                source: POPUP_COMMAND_SOURCE,
                type: 'toggle-current-site',
            });

            if (response.ok) {
                state.siteState = response;
                return;
            }
        } catch (error) {
            console.info('[EdgeDL] Failed to toggle site through content script, falling back to storage', error);
        }
    }

    const host = site.host;
    const sites = await storage.get<string[]>(getInterceptSitesKey(), []);
    const index = sites.findIndex((item) => item.toLowerCase() === host);
    const nextSites = [...sites];

    if (index >= 0) nextSites.splice(index, 1);
    else nextSites.push(host);

    await storage.set(getInterceptSitesKey(), nextSites);
    state.siteState = {
        ok: true,
        host,
        blocked: index < 0,
    };
}

async function openPagePicker() {
    const tabId = state.activeTab?.id;
    if (!tabId) {
        showToast(getMessage('currentPageUnavailable'));
        return;
    }

    await sendMessageToTab(tabId, {
        source: POPUP_COMMAND_SOURCE,
        type: 'show-download-picker',
    });

    window.close();
}

async function refreshState() {
    await loadState();
    render();
}

function bindEvents() {
    const grid = qs<HTMLElement>('#downloader-grid');
    const switchButton = qs<HTMLButtonElement>('#site-switch');
    const smartSwitchButton = qs<HTMLButtonElement>('#smart-intercept-switch');
    const handoffModeGroup = qs<HTMLElement>('#handoff-mode-group');
    const openPickerButton = qs<HTMLButtonElement>('#open-picker');
    const refreshButton = qs<HTMLButtonElement>('#reload-state');
    const clearButton = qs<HTMLButtonElement>('#clear-default');
    const aria2Form = qs<HTMLFormElement>('#aria2-form');
    const aria2SettingsSwitch = qs<HTMLButtonElement>('#aria2-settings-switch');
    const aria2SaveButton = qs<HTMLButtonElement>('#aria2-save');
    const aria2TestButton = qs<HTMLButtonElement>('#aria2-test');

    grid.addEventListener('click', (event) => {
        const button = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('button[data-pkg]');
        if (!button) return;

        void runPopupAction(
            async () => {
                await setDefaultDownloader(button.dataset.pkg || EDGE_DOWNLOADER_VALUE);
                render();
                showToast(getDefaultDownloaderToast(state.defaultDownloader));
            },
            {
                busyElement: button,
                failureMessage: getMessage('saveDefaultDownloaderFailed'),
                logMessage: '[EdgeDL] Failed to update default downloader',
            },
        );
    });

    smartSwitchButton.addEventListener('click', () => {
        if (!state.downloadsApiAvailable) return;
        void runPopupAction(
            async () => {
                const next = !state.smartInterceptionEnabled;
                await storage.set(SMART_INTERCEPTION_KEY, next);
                state.smartInterceptionEnabled = next;
                renderSmartInterceptionControls();
                showToast(getMessage(next ? 'smartInterceptionEnabledToast' : 'smartInterceptionDisabledToast'));
            },
            {
                busyElement: smartSwitchButton,
                failureMessage: getMessage('toggleSmartInterceptionFailed'),
                logMessage: '[EdgeDL] Failed to toggle smart interception',
            },
        );
    });

    handoffModeGroup.addEventListener('click', (event) => {
        const btn = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('button[data-handoff-mode]');
        if (!btn || btn.disabled || !state.downloadsApiAvailable || !state.smartInterceptionEnabled) return;
        const nextMode = normalizeHandoffMode(btn.dataset.handoffMode);
        if (nextMode === state.handoffMode) return;
        void runPopupAction(
            async () => {
                await storage.set(HANDOFF_MODE_KEY, nextMode);
                state.handoffMode = nextMode;
                renderSmartInterceptionControls();
                showToast(getMessage('handoffModeUpdatedToast', getMessage(HANDOFF_MODE_KEYS[nextMode].label)));
            },
            {
                busyElement: btn,
                failureMessage: getMessage('saveHandoffModeFailed'),
                logMessage: '[EdgeDL] Failed to save handoff prompt mode',
            },
        );
    });

    aria2SettingsSwitch.addEventListener('click', () => {
        void runPopupAction(
            async () => {
                const expanded = !state.aria2SettingsExpanded;
                await storage.set(ARIA2_SETTINGS_EXPANDED_KEY, expanded);
                state.aria2SettingsExpanded = expanded;
                renderAria2Settings();
            },
            {
                busyElement: aria2SettingsSwitch,
                failureMessage: getMessage('toggleAria2SettingsFailed'),
                logMessage: '[EdgeDL] Failed to toggle aria2 RPC settings',
            },
        );
    });

    aria2Form.addEventListener('submit', (event) => {
        event.preventDefault();
        void runPopupAction(
            async () => {
                try {
                    await saveAria2Config();
                    showToast(getMessage('aria2ConfigurationSaved'));
                } catch (error: unknown) {
                    setAria2Status(getErrorMessage(error), 'error');
                    throw error;
                }
            },
            {
                busyElement: aria2SaveButton,
                failureMessage: getMessage('saveAria2ConfigurationFailed'),
                logMessage: '[EdgeDL] Failed to save aria2 RPC configuration',
            },
        );
    });

    aria2TestButton.addEventListener('click', () => {
        void runPopupAction(testAria2Connection, {
            busyElement: aria2TestButton,
            failureMessage: getMessage('aria2ConnectionFailed'),
            logMessage: '[EdgeDL] Failed to test aria2 RPC connection',
        });
    });

    switchButton.addEventListener('click', () => {
        void runPopupAction(
            async () => {
                await toggleCurrentSite();
                render();
                showToast(getMessage(state.siteState?.blocked ? 'sitePausedToast' : 'siteTakeoverToast'));
            },
            {
                busyElement: switchButton,
                failureMessage: getMessage('toggleSiteFailed'),
                logMessage: '[EdgeDL] Failed to toggle site state',
            },
        );
    });

    openPickerButton.addEventListener('click', () => {
        void runPopupAction(openPagePicker, {
            failureMessage: getMessage('openPickerFailed'),
            logMessage: '[EdgeDL] Failed to open page picker',
        });
    });

    refreshButton.addEventListener('click', () => {
        void runPopupAction(
            async () => {
                await refreshState();
                showToast(getMessage('statusRefreshed'));
            },
            {
                busyElement: refreshButton,
                failureMessage: getMessage('refreshFailed'),
                logMessage: '[EdgeDL] Failed to refresh state',
            },
        );
    });

    clearButton.addEventListener('click', () => {
        void runPopupAction(
            async () => {
                await storage.remove(DEFAULT_DOWNLOADER_KEY);
                state.defaultDownloader = null;
                render();
                showToast(getMessage('defaultCleared'));
            },
            {
                busyElement: clearButton,
                failureMessage: getMessage('clearDefaultFailed'),
                logMessage: '[EdgeDL] Failed to clear default downloader',
            },
        ).finally(renderDefaultDesc);
    });
}

async function initHandoffMode(handoffId: string) {
    document.body.classList.add('handoff-mode');
    for (const id of ['#status-row', '#popup-content']) qs<HTMLElement>(id).hidden = true;
    qs<HTMLElement>('#handoff-view').hidden = false;
    qs<HTMLImageElement>('#brand-icon').src = downloaderIcons.EDGE;
    qs<HTMLElement>('#version').textContent = `v${getEdgeDLVersion()}`;
    let activePayload: { downloadId?: number } | null = null;
    qs<HTMLButtonElement>('#handoff-close').addEventListener('click', () => {
        const downloadId = activePayload?.downloadId;
        if (activePayload) activePayload.downloadId = undefined;
        const closeMsg = {
            ...(downloadId !== undefined ? { downloadId } : {}),
            handoffId,
            source: EDGEDL_MESSAGE_SOURCE,
            type: 'close-handoff-tab',
        };
        void sendRuntimeMessage(closeMsg).finally(() => window.close());
    });

    const res = await sendRuntimeMessage<GetPendingHandoffResponse>({
        id: handoffId,
        source: EDGEDL_MESSAGE_SOURCE,
        type: 'get-pending-handoff',
    });
    const reopenBtn = qs<HTMLButtonElement>('#handoff-reopen');
    if (!res?.ok) {
        qs<HTMLElement>('#handoff-filename').textContent = getMessage('handoffExpired');
        reopenBtn.hidden = true;
        return;
    }

    const { payload } = res;
    activePayload = payload;
    const host = getHostname(payload.url);
    const name = payload.filename || host || payload.url;
    Object.assign(qs<HTMLElement>('#handoff-filename'), { textContent: name, title: name });
    const submeta = [host, formatFileSize(payload.fileSize)].filter(Boolean).join(' · ');
    qs<HTMLElement>('#handoff-submeta').textContent = submeta;
    reopenBtn.addEventListener('click', () => presentDownloadHandoff(payload));
    if (!res.alreadyPresented) presentDownloadHandoff(payload);
}

async function init() {
    localizeDocument();
    const handoffId = new URLSearchParams(window.location.search).get('handoff');
    if (handoffId) return initHandoffMode(handoffId);

    bindEvents();
    await loadState();
    render();
}

void init().catch((error: unknown) => {
    console.error('[EdgeDL] Failed to initialize popup', error);
    showToast(getMessage('popupInitializationFailed'));
});
