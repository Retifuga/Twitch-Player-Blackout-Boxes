// ==UserScript==
// @name         Twitch Player Blackout Boxes
// @namespace    https://github.com/Retifuga
// @version      7.0
// @description  Hide parts of the Twitch video feed with draggable, resizable blackout boxes, per-streamer presets, and JSON backup.
// @author       Retifuga / Gemini
// @match        https://www.twitch.tv/*
// @exclude      https://www.twitch.tv/*/clip/*
// @exclude      https://clips.twitch.tv/*
// @grant        GM_registerMenuCommand
// ==/UserScript==

(function() {
    'use strict';

    const STORAGE_PREFIX = 'twitch_blocker_boxes_';
    const PRESETS_STORAGE_PREFIX = 'twitch_blocker_channel_presets_';
    const LOCK_STORAGE_KEY = 'twitch_blocker_windows_locked';
    const COVER_OVERLAYS_STORAGE_KEY = 'twitch_blocker_cover_overlays';
    const CYCLE_KEY = '\\'; // Backslash key to cycle through saved presets for the current streamer
    const CURSOR_HIDE_DELAY_MS = 3000; // 3-second idle timeout to hide cursor in fullscreen
    const BOX_FILL_COLOR = '#000000'; // Pure black fill
    const SNAP_THRESHOLD_PX = 10;     // Distance in pixels to trigger magnetic edge snap
    const EDGE_GRAB_PX = 8;           // Border thickness in pixels for 8-way edge/corner resizing
    const MIN_BOX_SIZE_PX = 10;       // Minimum width/height in pixels
    const EDGE_BLEED_TOLERANCE_PCT = 0.4; // If within 0.4% of video border (0% or 100%), extend by 1px to prevent sub-pixel slivers

    let currentChannel = null;
    let lastPathname = window.location.pathname;
    let staleVodChannel = null;
    let staleVodClearTimer = null;
    let isUserInteracting = false;
    let activeInteraction = null;
    let selectedBox = null;
    let syncScheduled = false;
    let activeModalClose = null;
    let cursorHideTimer = null;
    let isWindowsLocked = localStorage.getItem(LOCK_STORAGE_KEY) === 'true';
    let isCoverOverlaysEnabled = localStorage.getItem(COVER_OVERLAYS_STORAGE_KEY) === 'true';

    const IGNORED_ROUTES = new Set([
        'directory', 'settings', 'subscriptions', 'inventory',
        'wallet', 'drops', 'search', 'videos', 'downloads',
        'jobs', 'turbo', 'p', 'moderator', 'popout', 'embed'
    ]);

    // Always mount modals, toasts, and menus inside the active fullscreen element if in fullscreen
    function getOverlayRoot() {
        return document.fullscreenElement || document.mozFullScreenElement || document.webkitFullscreenElement || document.body;
    }

    // Detect clip URLs (both direct loads and SPA navigation)
    function isClipPage() {
        if (window.location.hostname === 'clips.twitch.tv') return true;
        const pathParts = window.location.pathname.split('/').filter(Boolean);
        return pathParts.length >= 2 && pathParts[1].toLowerCase() === 'clip';
    }

    // Resolve the streamer's channel name reliably across Live and VOD (videos/123) URLs
    function getChannelName() {
        if (isClipPage()) return null;

        const pathParts = window.location.pathname.split('/').filter(Boolean);
        if (pathParts.length === 0) return null;

        const firstSegment = pathParts[0].toLowerCase();

        // 1. Standard live channel URL twitch.tv/channel
        if (!IGNORED_ROUTES.has(firstSegment)) {
            return firstSegment;
        }

        // 2. VOD URL (e.g., twitch.tv/videos/123456)
        if (firstSegment === 'videos') {
            let resolved = null;

            // Priority A: Player overlay title link text on VODs
            const titleLink = document.querySelector('[data-test-selector="stream-info-card-component__title-link"]');
            if (titleLink) {
                const rawName = (titleLink.textContent || '').trim().toLowerCase();
                if (/^[a-z0-9_]{2,25}$/.test(rawName) && !IGNORED_ROUTES.has(rawName)) {
                    resolved = rawName;
                }
            }

            // Priority B: Explicit streamer header selectors
            if (!resolved) {
                const headerSelectors = [
                    '[data-a-target="stream-info-card-component"] a[href^="/"]',
                    '#live-channel-stream-information a[href^="/"]',
                    '.channel-info-content a[href^="/"]',
                    'a[data-a-target="user-channel-header-item"]',
                    'h1.tw-title a[href^="/"]'
                ];
                for (const sel of headerSelectors) {
                    const links = document.querySelectorAll(sel);
                    for (const link of links) {
                        const href = (link.getAttribute('href') || '').split('?')[0].split('#')[0];
                        const parts = href.split('/').filter(Boolean);
                        if (parts.length === 1 && !IGNORED_ROUTES.has(parts[0].toLowerCase())) {
                            resolved = parts[0].toLowerCase();
                            break;
                        }
                    }
                    if (resolved) break;
                }
            }

            // Priority C: Scoped scan strictly inside VOD info/metadata containers
            if (!resolved) {
                const metadataContainers = document.querySelectorAll(
                    '[data-a-target="stream-info-card-component"], #live-channel-stream-information, [data-target="channel-header-right"]'
                );
                for (const container of metadataContainers) {
                    const links = container.querySelectorAll('a[href^="/"]');
                    for (const link of links) {
                        const href = (link.getAttribute('href') || '').split('?')[0].split('#')[0];
                        const parts = href.split('/').filter(Boolean);
                        if (parts.length === 1 && !IGNORED_ROUTES.has(parts[0].toLowerCase())) {
                            resolved = parts[0].toLowerCase();
                            break;
                        }
                    }
                    if (resolved) break;
                }
            }

            // Priority D: Parse JSON-LD structured data if present on the VOD page
            if (!resolved) {
                const ldScripts = document.querySelectorAll('script[type="application/ld+json"]');
                for (const s of ldScripts) {
                    try {
                        const data = JSON.parse(s.textContent);
                        const items = Array.isArray(data) ? data : [data];
                        for (const item of items) {
                            const authorUrl = (item.author && item.author.url) || (item.creator && item.creator.url) || '';
                            const m = authorUrl.match(/twitch\.tv\/([a-zA-Z0-9_]+)/i);
                            if (m && !IGNORED_ROUTES.has(m[1].toLowerCase())) {
                                resolved = m[1].toLowerCase();
                                break;
                            }
                        }
                    } catch (_) {}
                    if (resolved) break;
                }
            }

            // Reject stale DOM metadata from the previous VOD until the grace window clears
            if (resolved && staleVodChannel && resolved === staleVodChannel) {
                return null;
            }

            return resolved;
        }

        return null;
    }

    // Find the active video element and its outer player wrapper
    function getActivePlayerAndVideo() {
        const videos = Array.from(document.querySelectorAll('video'));
        const video = videos.find(v => v.offsetWidth > 0 && v.offsetHeight > 0) || videos[0] || null;
        if (!video) return { playerContainer: null, video: null };

        const playerContainer = video.closest('[data-a-target="video-player"]') || video.parentElement;
        return { playerContainer, video };
    }

    // Calculate the exact rendered video rectangle inside the stage using the <video> element's true rect
    function getVideoBoxInStage(stage, video) {
        const stageRect = stage.getBoundingClientRect();
        const stageW = stageRect.width || stage.clientWidth;
        const stageH = stageRect.height || stage.clientHeight;

        if (!video) {
            return { x: 0, y: 0, width: stageW, height: stageH };
        }

        const vidRect = video.getBoundingClientRect();
        const vidW = vidRect.width;
        const vidH = vidRect.height;

        if (vidW === 0 || vidH === 0) {
            return { x: 0, y: 0, width: stageW, height: stageH };
        }

        // Offset of the <video> element itself inside the stage container
        const baseOffsetX = vidRect.left - stageRect.left;
        const baseOffsetY = vidRect.top - stageRect.top;

        if (!video.videoWidth || !video.videoHeight) {
            return { x: baseOffsetX, y: baseOffsetY, width: vidW, height: vidH };
        }

        const videoRatio = video.videoWidth / video.videoHeight;
        const boxRatio = vidW / vidH;

        let activeWidth, activeHeight, letterboxX, letterboxY;

        if (boxRatio > videoRatio) {
            activeHeight = vidH;
            activeWidth = activeHeight * videoRatio;
            letterboxX = (vidW - activeWidth) / 2;
            letterboxY = 0;
        } else {
            activeWidth = vidW;
            activeHeight = activeWidth / videoRatio;
            letterboxX = 0;
            letterboxY = (vidH - activeHeight) / 2;
        }

        return {
            x: baseOffsetX + letterboxX,
            y: baseOffsetY + letterboxY,
            width: activeWidth,
            height: activeHeight
        };
    }

    // Select or deselect a blocker window for arrow-key nudging
    function selectBlockerBox(box) {
        if (selectedBox && selectedBox !== box && selectedBox.isConnected) {
            selectedBox.classList.remove('is-selected');
            selectedBox.style.borderColor = 'transparent';
        }
        if (box && box.isConnected && !isWindowsLocked) {
            selectedBox = box;
            box.classList.add('is-selected');
            box.style.borderColor = '#9147ff';
        } else {
            selectedBox = null;
        }
    }

    // Apply locked/unlocked interaction state to all active boxes and body class
    function applyWindowsLockState(announce = false) {
        if (document.body) {
            document.body.classList.toggle('twitch-blocker-locked', isWindowsLocked);
        }
        if (isWindowsLocked) {
            activeInteraction = null;
            isUserInteracting = false;
            selectBlockerBox(null);
            closeBoxContextMenu();
        }
        document.querySelectorAll('.custom-twitch-blocker').forEach(box => {
            box.style.pointerEvents = isWindowsLocked ? 'none' : 'auto';
            box.style.cursor = isWindowsLocked ? 'default' : 'move';
            if (isWindowsLocked) {
                box.classList.remove('is-selected');
                box.style.borderColor = 'transparent';
                if (box.title) {
                    box.dataset.savedTitle = box.title;
                    box.removeAttribute('title');
                }
            } else if (box.dataset.savedTitle && !box.title) {
                box.title = box.dataset.savedTitle;
            }
        });
        updatePlayerButtonIndicator();
        if (announce) {
            showToast(isWindowsLocked ? 'Windows locked (click-through enabled)' : 'Windows unlocked');
        }
    }

    function toggleWindowsLock() {
        isWindowsLocked = !isWindowsLocked;
        localStorage.setItem(LOCK_STORAGE_KEY, String(isWindowsLocked));
        applyWindowsLockState(true);
    }

    // Apply or remove Cover Twitch Overlays mode (raises boxes above Twitch player overlays/extensions)
    function applyCoverOverlaysState(announce = false) {
        if (document.body) {
            document.body.classList.toggle('twitch-blocker-cover-overlays', isCoverOverlaysEnabled);
        }
        if (announce) {
            showToast(isCoverOverlaysEnabled ? 'Cover Twitch Overlays ON' : 'Cover Twitch Overlays OFF');
        }
    }

    function toggleCoverOverlays() {
        isCoverOverlaysEnabled = !isCoverOverlaysEnabled;
        localStorage.setItem(COVER_OVERLAYS_STORAGE_KEY, String(isCoverOverlaysEnabled));
        applyCoverOverlaysState(true);
    }

    // Inject global CSS so boxes stay underneath top/bottom player UI while remaining interactive (disabled on clips)
    function injectLayeringStyles() {
        const existing = document.getElementById('twitch-blocker-layer-styles');
        if (isClipPage()) {
            if (existing) existing.remove();
            return;
        }
        if (existing) return;

        const style = document.createElement('style');
        style.id = 'twitch-blocker-layer-styles';
        style.textContent = `
            .custom-twitch-blocker {
                z-index: 4 !important;
            }
            body.twitch-blocker-cover-overlays .custom-twitch-blocker {
                z-index: 25 !important;
            }
            .custom-twitch-blocker.is-selected {
                border-color: #9147ff !important;
                box-shadow: 0 0 0 1px rgba(145, 71, 255, 0.55);
            }
            body.twitch-blocker-locked .custom-twitch-blocker {
                pointer-events: none !important;
                border-color: transparent !important;
                box-shadow: none !important;
                cursor: default !important;
            }
            .twitch-blocker-hide-cursor,
            .twitch-blocker-hide-cursor * {
                cursor: none !important;
            }
            .twitch-blocker-hide-cursor iframe[src*="ext-twitch.tv"] {
                pointer-events: none !important;
            }
            [data-a-target="player-overlay-click-handler"] {
                z-index: 1 !important;
            }
            /* Prevent clicking on video ads from opening new tabs/windows */
            [data-a-target="player-ad-overlay"],
            [data-test-selector="ad-banner-default-text"],
            .video-player__ad-overlay,
            [data-a-target="video-player"] a[href*="amazon-adsystem"],
            [data-a-target="video-player"] a[target="_blank"][rel*="noopener"] {
                pointer-events: none !important;
            }
            /* Lift Twitch's actual video extension overlay wrapper (2) above click-to-pause (1), below blocker boxes (4) */
            [class*="extensions-video-overlay"],
            [data-test-selector="extensions-video-overlay"],
            [data-a-target="extension"],
            .extension-container {
                z-index: 2 !important;
            }
            iframe[src*="ext-twitch.tv"] {
                pointer-events: auto !important;
            }
            [data-a-target="video-player"] .top-bar,
            .stream-info-card,
            [data-a-target="stream-info-card-component"],
            .disclosure-tool,
            [data-a-target="content-classification-warning-disclosure-overlay"],
            [aria-label="Chat Happening Now Overlay"],
            .happening-now-notification,
            .community-highlight__over-video-collapsed,
            .community-highlight__over-video-expanded,
            .muted-segments-alert__scroll-wrapper,
            [data-test-selector="muted-segments-alert-overlay-presentation__scroll-wrapper"],
            .player-captions-container,
            [data-a-target="player-captions-container"],
            [data-a-target="content-classification-gate-overlay"],
            [data-test-selector="content-classification-gate-overlay"],
            [data-a-target="player-overlay-content-gate"],
            [data-test-selector="player-error-overlay"],
            .content-overlay-gate,
            [data-a-target="video-ad-label"],
            [data-a-target="video-ad-countdown"],
            [data-a-target="player-clip-overlay"],
            [data-a-target="player-overlay-loading-spinner"] {
                z-index: 20 !important;
            }
            /* Always keep bottom player controls, seekbar, and settings menu on top of boxes */
            [data-a-target="player-overlay-background"],
            .player-overlay-background,
            [data-a-target="player-controls"],
            .player-controls,
            .player-controls__right-control-group,
            .player-controls__left-control-group,
            [data-a-target="player-settings-menu"],
            [data-a-target="player-seekbar"],
            [data-test-selector="seekbar-interaction-area"],
            [data-a-target="player-seekbar-preview"],
            .tw-player-controls-container {
                z-index: 30 !important;
            }
            /* Let clicks pass through empty gaps in the control bar/overlay to boxes underneath */
            [data-a-target="player-overlay-background"],
            .player-overlay-background,
            [data-a-target="player-controls"],
            .player-controls,
            .tw-player-controls-container {
                pointer-events: none !important;
            }
            /* Keep all actual control bar buttons, sliders, menus, and seekbar clickable */
            .player-controls button,
            .player-controls a,
            .player-controls input,
            .player-controls [role="button"],
            .player-controls [role="slider"],
            .player-controls__left-control-group,
            .player-controls__right-control-group,
            [data-a-target="player-settings-menu"],
            [data-a-target="player-seekbar"],
            [data-test-selector="seekbar-interaction-area"] {
                pointer-events: auto !important;
            }
            #twitch-blocker-player-btn {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                width: 30px;
                height: 30px;
                background: transparent;
                border: none;
                border-radius: 4px;
                color: var(--color-fill-button-icon, #efeff1);
                cursor: pointer;
                padding: 0;
                margin: 0 2px;
                transition: background-color 0.15s ease, color 0.15s ease;
            }
            #twitch-blocker-player-btn:hover {
                background-color: var(--color-background-button-text-hover, rgba(255, 255, 255, 0.13));
                color: #ffffff;
            }
            #twitch-blocker-player-btn.has-active-boxes {
                color: #a970ff;
            }
            #twitch-blocker-player-btn.has-active-boxes:hover {
                color: #bf94ff;
            }
        `;
        document.head.appendChild(style);
        applyWindowsLockState(false);
        applyCoverOverlaysState(false);
    }

    // Attach to the outer player container without mutating video.parentElement
    function getVideoStage(playerContainer, video) {
        const target = playerContainer || (video && video.parentElement);
        if (target && getComputedStyle(target).position === 'static') {
            target.style.position = 'relative';
        }
        return target;
    }

    // Update player button visual indicator when boxes exist on screen
    function updatePlayerButtonIndicator() {
        const btn = document.getElementById('twitch-blocker-player-btn');
        if (!btn) return;
        const count = document.querySelectorAll('.custom-twitch-blocker').length;
        btn.classList.toggle('has-active-boxes', count > 0);
        const lockSuffix = isWindowsLocked ? ' [Locked]' : '';
        btn.title = count > 0
            ? `Stream Blocker Overlays (${count} active)${lockSuffix}`
            : `Stream Blocker Overlays${lockSuffix}`;
    }

    // Subtle, non-intrusive toast notification rendered inside the active overlay root (works in fullscreen)
    function showToast(message) {
        const root = getOverlayRoot();
        if (!root) return;

        const existing = document.getElementById('twitch-blocker-toast');
        if (existing) existing.remove();

        const isBody = root === document.body;
        const toast = document.createElement('div');
        toast.id = 'twitch-blocker-toast';
        toast.textContent = message;
        Object.assign(toast.style, {
            position: isBody ? 'fixed' : 'absolute',
            bottom: '54px',
            left: '20px',
            backgroundColor: 'rgba(14, 14, 16, 0.94)',
            color: '#efeff1',
            border: '1px solid #9147ff',
            borderRadius: '4px',
            padding: '7px 13px',
            fontSize: '12px',
            fontFamily: 'Inter, Roobert, Helvetica Neue, Helvetica, Arial, sans-serif',
            fontWeight: '600',
            zIndex: '2147483647',
            pointerEvents: 'none',
            opacity: '1',
            boxShadow: '0 4px 12px rgba(0, 0, 0, 0.55)',
            transition: 'opacity 0.25s ease'
        });

        root.appendChild(toast);
        setTimeout(() => {
            toast.style.opacity = '0';
            setTimeout(() => toast.remove(), 260);
        }, 1800);
    }

    // --- FULLSCREEN-SAFE CONTEXT MENU FOR BLOCKER BOXES ---
    function closeBoxContextMenu() {
        const existing = document.getElementById('twitch-blocker-context-menu');
        if (existing) existing.remove();
    }

    function openBoxContextMenu(clientX, clientY, targetBox) {
        if (isWindowsLocked) return;
        closeBoxContextMenu();
        closePlayerQuickMenu();

        const root = getOverlayRoot();
        if (!root) return;

        const isBody = root === document.body;
        const menu = document.createElement('div');
        menu.id = 'twitch-blocker-context-menu';
        Object.assign(menu.style, {
            position: isBody ? 'fixed' : 'absolute',
            left: '0px',
            top: '0px',
            backgroundColor: '#18181b',
            color: '#efeff1',
            border: '1px solid #3a3a3d',
            borderRadius: '6px',
            padding: '4px',
            minWidth: '150px',
            zIndex: '2147483647',
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.75)',
            fontFamily: 'Inter, Roobert, Helvetica Neue, Helvetica, Arial, sans-serif',
            fontSize: '13px',
            userSelect: 'none'
        });

        const deleteBtn = document.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.textContent = 'Delete Window';
        Object.assign(deleteBtn.style, {
            display: 'flex',
            alignItems: 'center',
            width: '100%',
            padding: '7px 12px',
            border: 'none',
            borderRadius: '4px',
            backgroundColor: 'transparent',
            color: '#ff6b6b',
            fontWeight: '600',
            fontSize: '13px',
            textAlign: 'left',
            cursor: 'pointer'
        });

        deleteBtn.addEventListener('mouseenter', () => {
            deleteBtn.style.backgroundColor = 'rgba(255, 107, 107, 0.14)';
        });
        deleteBtn.addEventListener('mouseleave', () => {
            deleteBtn.style.backgroundColor = 'transparent';
        });

        deleteBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            closeBoxContextMenu();
            if (activeInteraction && activeInteraction.box === targetBox) {
                activeInteraction = null;
            }
            if (selectedBox === targetBox) {
                selectedBox = null;
            }
            isUserInteracting = false;
            if (targetBox && targetBox.isConnected) {
                targetBox.remove();
                saveBoxes();
                updatePlayerButtonIndicator();
            }
        });

        menu.appendChild(deleteBtn);
        root.appendChild(menu);

        // Position menu at cursor while clamping inside the active viewport/fullscreen bounds
        const rootRect = isBody
            ? { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }
            : root.getBoundingClientRect();
        const menuRect = menu.getBoundingClientRect();

        let posX = clientX - rootRect.left;
        let posY = clientY - rootRect.top;

        if (posX + menuRect.width > rootRect.width - 8) {
            posX = Math.max(8, rootRect.width - menuRect.width - 8);
        }
        if (posY + menuRect.height > rootRect.height - 8) {
            posY = Math.max(8, rootRect.height - menuRect.height - 8);
        }

        menu.style.left = `${posX}px`;
        menu.style.top = `${posY}px`;
    }

    // --- FULLSCREEN-SAFE PLAYER CONTROL BAR QUICK MENU ---
    function closePlayerQuickMenu() {
        const existing = document.getElementById('twitch-blocker-player-menu');
        if (existing) existing.remove();
    }

    function openPlayerQuickMenu(anchorBtn) {
        const existing = document.getElementById('twitch-blocker-player-menu');
        if (existing) {
            closePlayerQuickMenu();
            return;
        }
        closeBoxContextMenu();

        const root = getOverlayRoot();
        if (!root) return;

        const isBody = root === document.body;
        const menu = document.createElement('div');
        menu.id = 'twitch-blocker-player-menu';
        Object.assign(menu.style, {
            position: isBody ? 'fixed' : 'absolute',
            left: '0px',
            top: '0px',
            backgroundColor: '#18181b',
            color: '#efeff1',
            border: '1px solid #3a3a3d',
            borderRadius: '6px',
            padding: '5px',
            minWidth: '225px',
            zIndex: '2147483647',
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.8)',
            fontFamily: 'Inter, Roobert, Helvetica Neue, Helvetica, Arial, sans-serif',
            fontSize: '13px',
            userSelect: 'none'
        });

        const channel = getChannelName();
        const header = document.createElement('div');
        header.textContent = channel ? `Blocker Overlays • ${channel}` : 'Blocker Overlays';
        Object.assign(header.style, {
            padding: '5px 10px 7px',
            fontSize: '11px',
            fontWeight: '700',
            textTransform: 'uppercase',
            letterSpacing: '0.04em',
            color: '#adadb8',
            borderBottom: '1px solid #2f2f35',
            marginBottom: '4px'
        });
        menu.appendChild(header);

        const actions = [
            { label: 'Create Blocking Window', shortcut: '', action: () => createBlockerBox() },
            { label: 'Lock Windows', getToggleState: () => isWindowsLocked, action: () => toggleWindowsLock() },
            { label: 'Cover Twitch Overlays', getToggleState: () => isCoverOverlaysEnabled, action: () => toggleCoverOverlays() },
            { divider: true },
            { label: 'Save Layout as Preset...', shortcut: '', action: () => saveCurrentAsChannelPreset() },
            { label: 'Load Preset...', shortcut: '', action: () => loadChannelPreset() },
            { label: 'Cycle Next Preset', shortcut: '\\', action: () => cycleChannelPreset() },
            { label: 'Delete Preset...', shortcut: '', action: () => deleteChannelPreset() },
            { divider: true },
            { label: 'Clear All Windows', shortcut: '', danger: true, action: () => clearCurrentChannelBoxes() }
        ];

        actions.forEach(item => {
            if (item.divider) {
                const sep = document.createElement('div');
                Object.assign(sep.style, {
                    height: '1px',
                    backgroundColor: '#2f2f35',
                    margin: '4px 0'
                });
                menu.appendChild(sep);
                return;
            }

            const btn = document.createElement('button');
            btn.type = 'button';
            Object.assign(btn.style, {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                width: '100%',
                padding: '7px 10px',
                border: 'none',
                borderRadius: '4px',
                backgroundColor: 'transparent',
                color: item.danger ? '#ff6b6b' : '#efeff1',
                fontWeight: '500',
                fontSize: '13px',
                textAlign: 'left',
                cursor: 'pointer'
            });

            const labelSpan = document.createElement('span');
            labelSpan.textContent = item.label;
            btn.appendChild(labelSpan);

            let pill = null;
            const updatePill = (state) => {
                if (!pill) return;
                pill.textContent = state ? 'ON' : 'OFF';
                Object.assign(pill.style, {
                    backgroundColor: state ? '#9147ff' : '#26262c',
                    color: state ? '#ffffff' : '#adadb8',
                    border: state ? '1px solid #a970ff' : '1px solid #3a3a3d'
                });
            };

            if (typeof item.getToggleState === 'function') {
                pill = document.createElement('span');
                Object.assign(pill.style, {
                    fontSize: '10.5px',
                    fontWeight: '700',
                    padding: '2px 6px',
                    borderRadius: '10px'
                });
                updatePill(item.getToggleState());
                btn.appendChild(pill);
            } else if (item.shortcut) {
                const kbd = document.createElement('kbd');
                kbd.textContent = item.shortcut;
                Object.assign(kbd.style, {
                    fontSize: '11px',
                    padding: '1px 5px',
                    borderRadius: '3px',
                    backgroundColor: '#26262c',
                    border: '1px solid #3a3a3d',
                    color: '#adadb8',
                    fontFamily: 'monospace'
                });
                btn.appendChild(kbd);
            }

            btn.addEventListener('mouseenter', () => {
                btn.style.backgroundColor = item.danger
                    ? 'rgba(255, 107, 107, 0.14)'
                    : 'rgba(145, 71, 255, 0.22)';
            });
            btn.addEventListener('mouseleave', () => {
                btn.style.backgroundColor = 'transparent';
            });

            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                if (typeof item.getToggleState === 'function') {
                    item.action();
                    updatePill(item.getToggleState());
                } else {
                    closePlayerQuickMenu();
                    item.action();
                }
            });

            menu.appendChild(btn);
        });

        root.appendChild(menu);

        // Anchor directly above the player control bar button, clamped to viewport
        const rootRect = isBody
            ? { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }
            : root.getBoundingClientRect();
        const btnRect = anchorBtn.getBoundingClientRect();
        const menuRect = menu.getBoundingClientRect();

        let posX = btnRect.right - rootRect.left - menuRect.width;
        let posY = btnRect.top - rootRect.top - menuRect.height - 8;

        if (posX < 8) posX = 8;
        if (posX + menuRect.width > rootRect.width - 8) {
            posX = Math.max(8, rootRect.width - menuRect.width - 8);
        }
        if (posY < 8) {
            posY = Math.min(rootRect.height - menuRect.height - 8, btnRect.bottom - rootRect.top + 8);
        }

        menu.style.left = `${posX}px`;
        menu.style.top = `${posY}px`;
    }

    // Find the top-level child wrapper inside rightControls that contains Twitch's Settings gear button
    function findSettingsControlWrapper(rightControls) {
        const settingsTrigger = rightControls.querySelector(
            '[data-a-target="player-settings-button"], [aria-label="Settings" i], [aria-label="settings" i]'
        );
        if (!settingsTrigger) return null;

        let node = settingsTrigger;
        while (node && node.parentElement !== rightControls) {
            node = node.parentElement;
        }
        return node;
    }

    // Inject native-styled button immediately to the right of Twitch's Settings gear icon (disabled on clips)
    function ensurePlayerControlButton() {
        if (isClipPage()) {
            const existingBtn = document.getElementById('twitch-blocker-player-btn');
            if (existingBtn) existingBtn.remove();
            return;
        }

        const { playerContainer } = getActivePlayerAndVideo();
        if (!playerContainer) return;

        const rightControls = playerContainer.querySelector('.player-controls__right-control-group')
            || document.querySelector('.player-controls__right-control-group');
        if (!rightControls) return;

        const settingsWrapper = findSettingsControlWrapper(rightControls);

        let btn = document.getElementById('twitch-blocker-player-btn');
        if (btn) {
            if (settingsWrapper) {
                if (settingsWrapper.nextElementSibling !== btn) {
                    rightControls.insertBefore(btn, settingsWrapper.nextElementSibling);
                }
            } else if (!rightControls.contains(btn)) {
                rightControls.appendChild(btn);
            }
            updatePlayerButtonIndicator();
            return;
        }

        injectLayeringStyles();

        btn = document.createElement('button');
        btn.id = 'twitch-blocker-player-btn';
        btn.type = 'button';
        btn.setAttribute('aria-label', 'Stream Blocker Overlays');
        btn.innerHTML = `
            <svg width="20" height="20" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                <path d="M3 4a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4zm2 1v10h10V5H5zm2 2h6v6H7V7z"/>
            </svg>
        `;

        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            openPlayerQuickMenu(btn);
        });

        if (settingsWrapper) {
            rightControls.insertBefore(btn, settingsWrapper.nextElementSibling);
        } else {
            rightControls.appendChild(btn);
        }
        updatePlayerButtonIndicator();
    }

    // Global dismissal for context menu, quick menu, and selected box highlight
    document.addEventListener('mousedown', (e) => {
        const ctxMenu = document.getElementById('twitch-blocker-context-menu');
        if (ctxMenu && !ctxMenu.contains(e.target)) {
            closeBoxContextMenu();
        }
        const playerMenu = document.getElementById('twitch-blocker-player-menu');
        const playerBtn = document.getElementById('twitch-blocker-player-btn');
        if (playerMenu && !playerMenu.contains(e.target) && (!playerBtn || !playerBtn.contains(e.target))) {
            closePlayerQuickMenu();
        }
        if (selectedBox && !e.target.closest?.('.custom-twitch-blocker') && (!ctxMenu || !ctxMenu.contains(e.target))) {
            selectBlockerBox(null);
        }
    });

    // --- FULLSCREEN-SAFE IN-DOM MODAL DIALOG SYSTEM ---
    function closeCustomModal() {
        if (typeof activeModalClose === 'function') {
            activeModalClose();
        }
    }

    function reorderChannelPresets(channel, fromIdx, toIdx) {
        if (fromIdx === toIdx) return;
        const store = getChannelPresetStore(channel);
        if (
            fromIdx < 0 || fromIdx >= store.presets.length ||
            toIdx < 0 || toIdx >= store.presets.length
        ) return;

        const activePresetObj = store.activeIndex >= 0 ? store.presets[store.activeIndex] : null;
        const [moved] = store.presets.splice(fromIdx, 1);
        store.presets.splice(toIdx, 0, moved);

        if (activePresetObj) {
            store.activeIndex = store.presets.indexOf(activePresetObj);
        }
        setChannelPresetStore(channel, store);
    }

    function openCustomModal({
        title,
        message = '',
        inputDefault = null,
        items = null,
        confirmText = 'Confirm',
        cancelText = 'Cancel',
        danger = false,
        onReorder = null
    }) {
        return new Promise((resolve) => {
            closeBoxContextMenu();
            closePlayerQuickMenu();
            closeCustomModal();

            const root = getOverlayRoot();
            if (!root) {
                resolve(null);
                return;
            }

            const existing = document.getElementById('twitch-blocker-modal-backdrop');
            if (existing) existing.remove();

            const isBody = root === document.body;
            const backdrop = document.createElement('div');
            backdrop.id = 'twitch-blocker-modal-backdrop';
            Object.assign(backdrop.style, {
                position: isBody ? 'fixed' : 'absolute',
                inset: '0',
                backgroundColor: 'rgba(0, 0, 0, 0.72)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                zIndex: '2147483647',
                fontFamily: 'Inter, Roobert, Helvetica Neue, Helvetica, Arial, sans-serif'
            });

            const dialog = document.createElement('div');
            Object.assign(dialog.style, {
                backgroundColor: '#18181b',
                color: '#efeff1',
                border: '1px solid #3a3a3d',
                borderRadius: '8px',
                padding: '18px 20px',
                width: '360px',
                maxWidth: '90vw',
                maxHeight: '85vh',
                display: 'flex',
                flexDirection: 'column',
                boxShadow: '0 12px 32px rgba(0, 0, 0, 0.75)',
                boxSizing: 'border-box'
            });

            const titleEl = document.createElement('div');
            titleEl.textContent = title;
            Object.assign(titleEl.style, {
                fontSize: '15px',
                fontWeight: '700',
                marginBottom: message ? '8px' : '12px',
                color: '#ffffff',
                flexShrink: '0'
            });
            dialog.appendChild(titleEl);

            if (message) {
                const msgEl = document.createElement('div');
                msgEl.textContent = message;
                Object.assign(msgEl.style, {
                    fontSize: '12.5px',
                    color: '#adadb8',
                    whiteSpace: 'pre-line',
                    lineHeight: '1.45',
                    marginBottom: '12px',
                    flexShrink: '0'
                });
                dialog.appendChild(msgEl);
            }

            let inputEl = null;
            if (inputDefault !== null) {
                inputEl = document.createElement('input');
                inputEl.type = 'text';
                inputEl.value = inputDefault;
                Object.assign(inputEl.style, {
                    width: '100%',
                    padding: '8px 10px',
                    fontSize: '13px',
                    backgroundColor: '#0e0e10',
                    color: '#efeff1',
                    border: '1px solid #9147ff',
                    borderRadius: '4px',
                    outline: 'none',
                    boxSizing: 'border-box',
                    marginBottom: '14px',
                    flexShrink: '0'
                });
                dialog.appendChild(inputEl);
            }

            const cleanupAndResolve = (val) => {
                if (activeModalClose === cancelModal) {
                    activeModalClose = null;
                }
                document.removeEventListener('keydown', onKeyDown, true);
                backdrop.remove();
                resolve(val);
            };
            const cancelModal = () => cleanupAndResolve(null);
            activeModalClose = cancelModal;

            if (Array.isArray(items) && items.length > 0) {
                const listEl = document.createElement('div');
                Object.assign(listEl.style, {
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px',
                    overflowY: 'auto',
                    marginBottom: '14px',
                    paddingRight: '2px'
                });

                const canReorder = typeof onReorder === 'function' && items.length > 1;
                const rowElements = [];

                const refreshRowNumbers = () => {
                    rowElements.forEach((row, idx) => {
                        const textEl = row.querySelector('.preset-row-label');
                        if (textEl) {
                            textEl.textContent = textEl.textContent.replace(/^\d+\.\s*/, `${idx + 1}. `);
                        }
                        if (typeof row.dataset.numericValue !== 'undefined') {
                            row.dataset.currentValue = String(idx);
                        }
                    });
                };

                items.forEach((item, initialIdx) => {
                    const itemBtn = document.createElement('div');
                    itemBtn.setAttribute('role', 'button');
                    itemBtn.tabIndex = 0;
                    if (typeof item.value === 'number') {
                        itemBtn.dataset.numericValue = '1';
                        itemBtn.dataset.currentValue = String(initialIdx);
                    } else {
                        itemBtn.dataset.currentValue = String(item.value);
                    }

                    Object.assign(itemBtn.style, {
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        textAlign: 'left',
                        padding: '8px 10px',
                        borderRadius: '4px',
                        border: item.active ? '1px solid #9147ff' : '1px solid #2f2f35',
                        backgroundColor: item.active ? 'rgba(145, 71, 255, 0.18)' : '#0e0e10',
                        color: '#efeff1',
                        fontSize: '13px',
                        cursor: 'pointer',
                        userSelect: 'none',
                        transition: 'background-color 0.12s ease, transform 0.1s ease'
                    });

                    if (canReorder) {
                        const grip = document.createElement('span');
                        grip.textContent = '⋮⋮';
                        grip.title = 'Drag to reorder';
                        Object.assign(grip.style, {
                            color: '#848494',
                            fontSize: '13px',
                            lineHeight: '1',
                            cursor: 'grab',
                            padding: '0 2px',
                            flexShrink: '0'
                        });
                        itemBtn.appendChild(grip);
                    }

                    const labelSpan = document.createElement('span');
                    labelSpan.className = 'preset-row-label';
                    labelSpan.textContent = item.label;
                    labelSpan.style.flex = '1';
                    itemBtn.appendChild(labelSpan);

                    let wasDragged = false;

                    itemBtn.addEventListener('mouseenter', () => {
                        itemBtn.style.backgroundColor = danger
                            ? 'rgba(235, 4, 0, 0.25)'
                            : 'rgba(145, 71, 255, 0.28)';
                    });
                    itemBtn.addEventListener('mouseleave', () => {
                        itemBtn.style.backgroundColor = item.active
                            ? 'rgba(145, 71, 255, 0.18)'
                            : '#0e0e10';
                    });

                    if (canReorder) {
                        itemBtn.addEventListener('mousedown', (e) => {
                            if (e.button !== 0) return;
                            const startY = e.clientY;
                            let dragging = false;
                            let startIdx = rowElements.indexOf(itemBtn);

                            const onMove = (moveEvt) => {
                                if (!dragging && Math.abs(moveEvt.clientY - startY) > 5) {
                                    dragging = true;
                                    wasDragged = true;
                                    itemBtn.style.opacity = '0.75';
                                    itemBtn.style.outline = '1px dashed #9147ff';
                                }
                                if (!dragging) return;

                                const currentIdx = rowElements.indexOf(itemBtn);
                                for (let i = 0; i < rowElements.length; i++) {
                                    if (i === currentIdx) continue;
                                    const rect = rowElements[i].getBoundingClientRect();
                                    const midY = rect.top + rect.height / 2;
                                    if (moveEvt.clientY < midY && i < currentIdx) {
                                        listEl.insertBefore(itemBtn, rowElements[i]);
                                        rowElements.splice(currentIdx, 1);
                                        rowElements.splice(i, 0, itemBtn);
                                        refreshRowNumbers();
                                        break;
                                    } else if (moveEvt.clientY > midY && i > currentIdx) {
                                        listEl.insertBefore(itemBtn, rowElements[i].nextSibling);
                                        rowElements.splice(currentIdx, 1);
                                        rowElements.splice(i, 0, itemBtn);
                                        refreshRowNumbers();
                                        break;
                                    }
                                }
                            };

                            const onUp = () => {
                                document.removeEventListener('mousemove', onMove, true);
                                document.removeEventListener('mouseup', onUp, true);
                                itemBtn.style.opacity = '1';
                                itemBtn.style.outline = 'none';

                                if (dragging) {
                                    const endIdx = rowElements.indexOf(itemBtn);
                                    if (startIdx !== -1 && endIdx !== -1 && startIdx !== endIdx) {
                                        onReorder(startIdx, endIdx);
                                    }
                                    setTimeout(() => { wasDragged = false; }, 0);
                                }
                            };

                            document.addEventListener('mousemove', onMove, true);
                            document.addEventListener('mouseup', onUp, true);
                        });
                    }

                    itemBtn.addEventListener('click', () => {
                        if (wasDragged) return;
                        const finalVal = typeof item.value === 'number'
                            ? Number(itemBtn.dataset.currentValue)
                            : item.value;
                        cleanupAndResolve(finalVal);
                    });

                    rowElements.push(itemBtn);
                    listEl.appendChild(itemBtn);
                });

                dialog.appendChild(listEl);
            }

            const btnRow = document.createElement('div');
            Object.assign(btnRow.style, {
                display: 'flex',
                justifyContent: 'flex-end',
                gap: '8px',
                flexShrink: '0'
            });

            if (cancelText) {
                const cancelBtn = document.createElement('button');
                cancelBtn.type = 'button';
                cancelBtn.textContent = cancelText;
                Object.assign(cancelBtn.style, {
                    padding: '6px 12px',
                    fontSize: '12.5px',
                    fontWeight: '600',
                    backgroundColor: '#2f2f35',
                    color: '#efeff1',
                    border: 'none',
                    borderRadius: '4px',
                    cursor: 'pointer'
                });
                cancelBtn.addEventListener('click', cancelModal);
                btnRow.appendChild(cancelBtn);
            }

            if (confirmText) {
                const confirmBtn = document.createElement('button');
                confirmBtn.type = 'button';
                confirmBtn.textContent = confirmText;
                Object.assign(confirmBtn.style, {
                    padding: '6px 14px',
                    fontSize: '12.5px',
                    fontWeight: '600',
                    backgroundColor: danger ? '#eb0400' : '#9147ff',
                    color: '#ffffff',
                    border: 'none',
                    borderRadius: '4px',
                    cursor: 'pointer'
                });
                confirmBtn.addEventListener('click', () => {
                    cleanupAndResolve(inputEl ? inputEl.value : true);
                });
                btnRow.appendChild(confirmBtn);
            }

            dialog.appendChild(btnRow);
            backdrop.appendChild(dialog);
            root.appendChild(backdrop);

            backdrop.addEventListener('mousedown', (e) => {
                if (e.target === backdrop) cancelModal();
            });

            const onKeyDown = (e) => {
                e.stopPropagation();
                if (e.key === 'Escape') {
                    e.preventDefault();
                    cancelModal();
                } else if (e.key === 'Enter' && inputEl) {
                    e.preventDefault();
                    cleanupAndResolve(inputEl.value);
                }
            };
            document.addEventListener('keydown', onKeyDown, true);

            if (inputEl) {
                setTimeout(() => {
                    inputEl.focus();
                    inputEl.select();
                }, 0);
            }
        });
    }

    // Render a single box's pixel coordinates from its stored video-relative percentages (0-100) with 1px edge-bleed clamping
    function renderBoxFromDataset(box, stage, video) {
        const vLeft = parseFloat(box.dataset.vLeft);
        const vTop = parseFloat(box.dataset.vTop);
        const vWidth = parseFloat(box.dataset.vWidth);
        const vHeight = parseFloat(box.dataset.vHeight);

        if ([vLeft, vTop, vWidth, vHeight].some(isNaN)) return;

        const vBox = getVideoBoxInStage(stage, video);
        if (vBox.width === 0 || vBox.height === 0) return;

        let pxLeft = vBox.x + (vLeft / 100) * vBox.width;
        let pxTop = vBox.y + (vTop / 100) * vBox.height;
        let pxRight = vBox.x + ((vLeft + vWidth) / 100) * vBox.width;
        let pxBottom = vBox.y + ((vTop + vHeight) / 100) * vBox.height;

        if (vLeft <= EDGE_BLEED_TOLERANCE_PCT) pxLeft -= 1;
        if (vTop <= EDGE_BLEED_TOLERANCE_PCT) pxTop -= 1;
        if ((vLeft + vWidth) >= (100 - EDGE_BLEED_TOLERANCE_PCT)) pxRight += 1;
        if ((vTop + vHeight) >= (100 - EDGE_BLEED_TOLERANCE_PCT)) pxBottom += 1;

        box.style.left = `${pxLeft}px`;
        box.style.top = `${pxTop}px`;
        box.style.width = `${Math.max(1, pxRight - pxLeft)}px`;
        box.style.height = `${Math.max(1, pxBottom - pxTop)}px`;
    }

    // Recalculate all active boxes when window/player resizes
    function repositionAllBoxes() {
        if (isUserInteracting) return;

        const { playerContainer, video } = getActivePlayerAndVideo();
        if (!playerContainer) return;

        const stage = getVideoStage(playerContainer, video);
        if (!stage) return;

        document.querySelectorAll('.custom-twitch-blocker').forEach(box => {
            if (box.parentElement !== stage) {
                stage.appendChild(box);
            }
            renderBoxFromDataset(box, stage, video);
        });
    }

    // Nudge the currently selected box by (dxPx, dyPx) screen pixels within the rendered video frame
    function nudgeSelectedBox(dxPx, dyPx) {
        if (isWindowsLocked || !selectedBox || !selectedBox.isConnected) return false;

        const { playerContainer, video } = getActivePlayerAndVideo();
        if (!playerContainer) return false;

        const stage = getVideoStage(playerContainer, video);
        if (!stage) return false;

        const vBox = getVideoBoxInStage(stage, video);
        if (vBox.width <= 0 || vBox.height <= 0) return false;

        const vLeft = parseFloat(selectedBox.dataset.vLeft) || 0;
        const vTop = parseFloat(selectedBox.dataset.vTop) || 0;
        const vWidth = parseFloat(selectedBox.dataset.vWidth) || 20;
        const vHeight = parseFloat(selectedBox.dataset.vHeight) || 15;

        const curLeft = vBox.x + (vLeft / 100) * vBox.width;
        const curTop = vBox.y + (vTop / 100) * vBox.height;
        const curWidth = (vWidth / 100) * vBox.width;
        const curHeight = (vHeight / 100) * vBox.height;

        const minX = vBox.x;
        const maxX = vBox.x + vBox.width;
        const minY = vBox.y;
        const maxY = vBox.y + vBox.height;

        const nextLeft = Math.max(minX, Math.min(maxX - curWidth, curLeft + dxPx));
        const nextTop = Math.max(minY, Math.min(maxY - curHeight, curTop + dyPx));

        selectedBox.dataset.vLeft = Math.max(0, Math.min(100, ((nextLeft - minX) / vBox.width) * 100));
        selectedBox.dataset.vTop = Math.max(0, Math.min(100, ((nextTop - minY) / vBox.height) * 100));

        renderBoxFromDataset(selectedBox, stage, video);
        saveBoxes();
        return true;
    }

    // Calculate magnetic snap targets in stage-local CSS pixels bounded to the rendered video frame
    function getSnapTargets(stage, video, excludeBox) {
        const vBox = getVideoBoxInStage(stage, video);
        const minX = vBox.x;
        const maxX = vBox.x + vBox.width;
        const minY = vBox.y;
        const maxY = vBox.y + vBox.height;

        const xTargets = [minX, maxX];
        const yTargets = [minY, maxY];

        const otherBoxes = Array.from(document.querySelectorAll('.custom-twitch-blocker'))
            .filter(b => b !== excludeBox);

        for (const other of otherBoxes) {
            const left = parseFloat(other.style.left) || 0;
            const top = parseFloat(other.style.top) || 0;
            const width = parseFloat(other.style.width) || 0;
            const height = parseFloat(other.style.height) || 0;

            xTargets.push(left, left + width);
            yTargets.push(top, top + height);
        }

        return { xTargets, yTargets, minX, maxX, minY, maxY };
    }

    // Get current box definitions from DOM
    function getCurrentBoxesData() {
        return Array.from(document.querySelectorAll('.custom-twitch-blocker')).map(box => ({
            left: parseFloat(box.dataset.vLeft) || 0,
            top: parseFloat(box.dataset.vTop) || 0,
            width: parseFloat(box.dataset.vWidth) || 20,
            height: parseFloat(box.dataset.vHeight) || 15
        }));
    }

    // Save all boxes directly from their dataset percentages to localStorage
    function saveBoxes() {
        const channel = getChannelName();
        if (!channel) return;

        const boxes = getCurrentBoxesData();
        if (boxes.length === 0) {
            localStorage.removeItem(STORAGE_PREFIX + channel);
            return;
        }
        localStorage.setItem(STORAGE_PREFIX + channel, JSON.stringify(boxes));
    }

    // --- PER-STREAMER PRESETS MANAGEMENT (Shared across Live + VODs) ---
    function getChannelPresetStore(channel) {
        if (!channel) return { activeIndex: -1, presets: [] };
        try {
            const raw = localStorage.getItem(PRESETS_STORAGE_PREFIX + channel);
            if (!raw) return { activeIndex: -1, presets: [] };
            const parsed = JSON.parse(raw);
            return {
                activeIndex: typeof parsed.activeIndex === 'number' ? parsed.activeIndex : -1,
                presets: Array.isArray(parsed.presets) ? parsed.presets : []
            };
        } catch (err) {
            console.error('Twitch Blocker: Failed to read channel presets', err);
            return { activeIndex: -1, presets: [] };
        }
    }

    function setChannelPresetStore(channel, store) {
        if (!channel) return;
        if (!store || !Array.isArray(store.presets) || store.presets.length === 0) {
            localStorage.removeItem(PRESETS_STORAGE_PREFIX + channel);
            return;
        }
        localStorage.setItem(PRESETS_STORAGE_PREFIX + channel, JSON.stringify(store));
    }

    // --- JSON FILE EXPORT & IMPORT (Option 1: Named Presets Only) ---
    function formatExportJson(payload) {
        return JSON.stringify(payload, (key, value) => {
            if (key === 'presets' && Array.isArray(value)) {
                return value.map(p => `__PRESET_LINE__${JSON.stringify(p)}__PRESET_LINE__`);
            }
            return value;
        }, 2).replace(/"__PRESET_LINE__(.*?)__PRESET_LINE__"/g, (_, inner) => JSON.parse(`"${inner}"`));
    }

    function exportPresetsToJsonFile() {
        const entries = {};
        let channelCount = 0;

        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (!key) continue;
            if (
                key.startsWith(PRESETS_STORAGE_PREFIX) ||
                key === LOCK_STORAGE_KEY ||
                key === COVER_OVERLAYS_STORAGE_KEY
            ) {
                let parsedVal = localStorage.getItem(key);
                while (typeof parsedVal === 'string') {
                    try {
                        const next = JSON.parse(parsedVal);
                        if (next === parsedVal) break;
                        parsedVal = next;
                    } catch (_) {
                        break;
                    }
                }

                if (key.startsWith(PRESETS_STORAGE_PREFIX)) {
                    if (!parsedVal || !Array.isArray(parsedVal.presets) || parsedVal.presets.length === 0) {
                        localStorage.removeItem(key);
                        continue;
                    }
                    channelCount += 1;
                }

                entries[key] = parsedVal;
            }
        }

        if (Object.keys(entries).length === 0) {
            showToast('No saved presets found to export');
            return;
        }

        const payload = {
            app: 'Twitch Player Blackout Boxes',
            version: '1.0',
            exportedAt: new Date().toISOString(),
            data: entries
        };

        const blob = new Blob([formatExportJson(payload)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const dateStamp = new Date().toISOString().slice(0, 10);

        const a = document.createElement('a');
        a.href = url;
        a.download = `twitch-blocker-presets-${dateStamp}.json`;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);

        showToast(`Exported presets for ${channelCount} channel${channelCount === 1 ? '' : 's'}`);
    }

    function processImportedJsonText(jsonText) {
        try {
            const parsed = JSON.parse(String(jsonText || ''));
            const rawMap = (parsed && typeof parsed.data === 'object' && parsed.data !== null)
                ? parsed.data
                : parsed;

            if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) {
                showToast('Invalid preset backup file');
                return;
            }

            let importedKeys = 0;
            let importedChannels = 0;

            for (const [rawKey, val] of Object.entries(rawMap)) {
                if (typeof rawKey !== 'string') continue;

                const key = rawKey.replace(/^(yt|youtube|kick)_blocker_/i, 'twitch_blocker_');

                if (
                    key.startsWith(PRESETS_STORAGE_PREFIX) ||
                    key.startsWith(STORAGE_PREFIX) ||
                    key === LOCK_STORAGE_KEY ||
                    key === COVER_OVERLAYS_STORAGE_KEY
                ) {
                    const serialized = typeof val === 'string' ? val : JSON.stringify(val);
                    localStorage.setItem(key, serialized);
                    importedKeys += 1;

                    if (key.startsWith(PRESETS_STORAGE_PREFIX)) {
                        importedChannels += 1;
                        const channelId = key.slice(PRESETS_STORAGE_PREFIX.length);
                        const storeObj = typeof val === 'string' ? JSON.parse(val) : val;
                        if (
                            storeObj &&
                            Array.isArray(storeObj.presets) &&
                            typeof storeObj.activeIndex === 'number' &&
                            storeObj.presets[storeObj.activeIndex] &&
                            Array.isArray(storeObj.presets[storeObj.activeIndex].boxes)
                        ) {
                            const activeBoxes = storeObj.presets[storeObj.activeIndex].boxes;
                            if (activeBoxes.length > 0) {
                                localStorage.setItem(STORAGE_PREFIX + channelId, JSON.stringify(activeBoxes));
                            } else {
                                localStorage.removeItem(STORAGE_PREFIX + channelId);
                            }
                        }
                    }
                }
            }

            if (importedKeys === 0) {
                showToast('No valid blocker presets found in file');
                return;
            }

            isWindowsLocked = localStorage.getItem(LOCK_STORAGE_KEY) === 'true';
            isCoverOverlaysEnabled = localStorage.getItem(COVER_OVERLAYS_STORAGE_KEY) === 'true';
            applyWindowsLockState(false);
            applyCoverOverlaysState(false);

            if (getChannelName() && getActivePlayerAndVideo().playerContainer) {
                loadBoxesForChannel();
            }

            showToast(`Imported presets for ${importedChannels} channel${importedChannels === 1 ? '' : 's'}`);
        } catch (err) {
            console.error('Twitch Blocker: Failed to import JSON backup', err);
            showToast('Failed to read JSON file');
        }
    }

    function importPresetsFromJsonFile() {
        closeBoxContextMenu();
        closePlayerQuickMenu();
        closeCustomModal();

        const root = getOverlayRoot();
        if (!root) return;

        const isBody = root === document.body;
        const backdrop = document.createElement('div');
        backdrop.id = 'twitch-blocker-modal-backdrop';
        Object.assign(backdrop.style, {
            position: isBody ? 'fixed' : 'absolute',
            inset: '0',
            backgroundColor: 'rgba(0, 0, 0, 0.72)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: '2147483647',
            fontFamily: 'Inter, Roobert, Helvetica Neue, Helvetica, Arial, sans-serif'
        });

        const dialog = document.createElement('div');
        Object.assign(dialog.style, {
            backgroundColor: '#18181b',
            color: '#efeff1',
            border: '1px solid #3a3a3d',
            borderRadius: '8px',
            padding: '18px 20px',
            width: '360px',
            maxWidth: '90vw',
            boxShadow: '0 12px 32px rgba(0, 0, 0, 0.75)',
            boxSizing: 'border-box'
        });

        const titleEl = document.createElement('div');
        titleEl.textContent = 'Import Presets (.json)';
        Object.assign(titleEl.style, {
            fontSize: '15px',
            fontWeight: '700',
            marginBottom: '8px',
            color: '#ffffff'
        });

        const msgEl = document.createElement('div');
        msgEl.textContent = 'Select a backup .json file or drag and drop it below:';
        Object.assign(msgEl.style, {
            fontSize: '12.5px',
            color: '#adadb8',
            marginBottom: '12px'
        });

        const fileInput = document.createElement('input');
        fileInput.type = 'file';
        fileInput.accept = '.json,application/json';
        Object.assign(fileInput.style, {
            width: '100%',
            padding: '10px',
            fontSize: '12.5px',
            backgroundColor: '#0e0e10',
            color: '#efeff1',
            border: '1px dashed #9147ff',
            borderRadius: '6px',
            boxSizing: 'border-box',
            marginBottom: '14px',
            cursor: 'pointer'
        });

        const cleanup = () => {
            if (activeModalClose === cleanup) activeModalClose = null;
            document.removeEventListener('keydown', onKeyDown, true);
            backdrop.remove();
        };
        activeModalClose = cleanup;

        const handleFile = (file) => {
            if (!file) return;
            const reader = new FileReader();
            reader.onload = () => {
                cleanup();
                processImportedJsonText(reader.result);
            };
            reader.onerror = () => {
                cleanup();
                showToast('Error reading selected file');
            };
            reader.readAsText(file);
        };

        fileInput.addEventListener('change', () => {
            handleFile(fileInput.files && fileInput.files[0]);
        });

        dialog.addEventListener('dragover', (e) => {
            e.preventDefault();
            fileInput.style.backgroundColor = 'rgba(145, 71, 255, 0.16)';
        });
        dialog.addEventListener('dragleave', () => {
            fileInput.style.backgroundColor = '#0e0e10';
        });
        dialog.addEventListener('drop', (e) => {
            e.preventDefault();
            const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
            handleFile(file);
        });

        const btnRow = document.createElement('div');
        Object.assign(btnRow.style, {
            display: 'flex',
            justifyContent: 'flex-end'
        });

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.textContent = 'Cancel';
        Object.assign(cancelBtn.style, {
            padding: '6px 12px',
            fontSize: '12.5px',
            fontWeight: '600',
            backgroundColor: '#2f2f35',
            color: '#efeff1',
            border: 'none',
            borderRadius: '4px',
            cursor: 'pointer'
        });
        cancelBtn.addEventListener('click', cleanup);

        const onKeyDown = (e) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                cleanup();
            }
        };
        document.addEventListener('keydown', onKeyDown, true);
        backdrop.addEventListener('mousedown', (e) => {
            if (e.target === backdrop) cleanup();
        });

        btnRow.appendChild(cancelBtn);
        dialog.appendChild(titleEl);
        dialog.appendChild(msgEl);
        dialog.appendChild(fileInput);
        dialog.appendChild(btnRow);
        backdrop.appendChild(dialog);
        root.appendChild(backdrop);
    }

    function applyBoxesList(boxesList) {
        const { playerContainer } = getActivePlayerAndVideo();
        if (!playerContainer) return;

        injectLayeringStyles();
        closeBoxContextMenu();
        closePlayerQuickMenu();
        selectBlockerBox(null);
        document.querySelectorAll('.custom-twitch-blocker').forEach(el => el.remove());
        activeInteraction = null;
        isUserInteracting = false;

        boxesList.forEach(boxData => createBlockerBox(boxData));
        saveBoxes();
        updatePlayerButtonIndicator();
    }

    async function saveCurrentAsChannelPreset() {
        const channel = getChannelName();
        if (!channel) {
            showToast('Could not detect streamer channel on this page');
            return;
        }

        const boxes = getCurrentBoxesData();
        const store = getChannelPresetStore(channel);
        const isFirstPresetSave = store.presets.length === 0;

        const items = store.presets.map((p, idx) => ({
            label: `Overwrite "${p.name}" (${p.boxes.length} box${p.boxes.length === 1 ? '' : 'es'})`,
            value: p.name,
            active: idx === store.activeIndex
        }));

        const defaultName = boxes.length === 0 ? 'none' : 'Preset 1';
        const countLabel = boxes.length === 0 ? '0 windows (empty/clear layout)' : `${boxes.length} window${boxes.length === 1 ? '' : 's'}`;
        const subtext = items.length > 0
            ? `Current layout: ${countLabel}\nType a new preset name below or click an existing preset to overwrite:`
            : `Current layout: ${countLabel}\nEnter a name for this preset:`;

        const name = await openCustomModal({
            title: `Save Preset for ${channel}`,
            message: subtext,
            inputDefault: defaultName,
            items,
            confirmText: 'Save Preset',
            onReorder: (fromIdx, toIdx) => reorderChannelPresets(channel, fromIdx, toIdx)
        });

        if (!name || !name.trim()) return;
        const cleanName = name.trim();

        if (isFirstPresetSave && cleanName.toLowerCase() !== 'none') {
            store.presets.push({ name: 'none', boxes: [] });
        }

        const existingIdx = store.presets.findIndex(p => p.name.toLowerCase() === cleanName.toLowerCase());
        if (existingIdx !== -1) {
            store.presets[existingIdx] = { name: cleanName, boxes };
            store.activeIndex = existingIdx;
        } else {
            store.presets.push({ name: cleanName, boxes });
            store.activeIndex = store.presets.length - 1;
        }

        setChannelPresetStore(channel, store);
        saveBoxes();

        if (isFirstPresetSave && cleanName.toLowerCase() !== 'none') {
            showToast(`Saved "${cleanName}" + auto-created "none" preset`);
        } else {
            showToast(`Saved preset "${cleanName}" (${boxes.length} box${boxes.length === 1 ? '' : 'es'})`);
        }
    }

    async function loadChannelPreset() {
        const channel = getChannelName();
        if (!channel) {
            showToast('Could not detect streamer channel on this page');
            return;
        }

        const store = getChannelPresetStore(channel);
        if (store.presets.length === 0) {
            showToast(`No saved presets found for ${channel}`);
            return;
        }

        const items = store.presets.map((p, i) => ({
            label: `${i + 1}. ${p.name} (${p.boxes.length} box${p.boxes.length === 1 ? '' : 'es'})${i === store.activeIndex ? ' [Active]' : ''}`,
            value: i,
            active: i === store.activeIndex
        }));

        const targetIdx = await openCustomModal({
            title: `Load Preset for ${channel}`,
            message: 'Select a preset to apply:',
            items,
            confirmText: null,
            cancelText: 'Close',
            onReorder: (fromIdx, toIdx) => reorderChannelPresets(channel, fromIdx, toIdx)
        });

        if (targetIdx === null || typeof targetIdx !== 'number') return;

        store.activeIndex = targetIdx;
        setChannelPresetStore(channel, store);
        applyBoxesList(store.presets[targetIdx].boxes);
        showToast(`Preset (${targetIdx + 1}/${store.presets.length}): ${store.presets[targetIdx].name}`);
    }

    async function deleteChannelPreset() {
        const channel = getChannelName();
        if (!channel) {
            showToast('Could not detect streamer channel on this page');
            return;
        }

        const store = getChannelPresetStore(channel);
        if (store.presets.length === 0) {
            showToast(`No saved presets to delete for ${channel}`);
            return;
        }

        const items = store.presets.map((p, i) => ({
            label: `${i + 1}. ${p.name} (${p.boxes.length} box${p.boxes.length === 1 ? '' : 'es'})`,
            value: i,
            active: false
        }));

        const targetIdx = await openCustomModal({
            title: `Delete Preset for ${channel}`,
            message: 'Click a preset to delete it:',
            items,
            confirmText: null,
            cancelText: 'Cancel',
            danger: true,
            onReorder: (fromIdx, toIdx) => reorderChannelPresets(channel, fromIdx, toIdx)
        });

        if (targetIdx === null || typeof targetIdx !== 'number') return;

        const removedName = store.presets[targetIdx].name;
        const wasActive = targetIdx === store.activeIndex;

        store.presets.splice(targetIdx, 1);

        // If the only remaining preset is the auto-created "none" preset, remove it too
        const autoRemovedNone =
            removedName.toLowerCase() !== 'none' &&
            store.presets.length === 1 &&
            store.presets[0].name.toLowerCase() === 'none';

        if (autoRemovedNone) {
            store.presets = [];
            store.activeIndex = -1;
        } else if (store.presets.length === 0 || wasActive) {
            store.activeIndex = -1;
        } else if (targetIdx < store.activeIndex) {
            store.activeIndex -= 1;
        }

        setChannelPresetStore(channel, store);
        showToast(
            autoRemovedNone
                ? `Deleted preset "${removedName}" (and empty "none" preset)`
                : `Deleted preset "${removedName}"`
        );
    }

    function cycleChannelPreset() {
        const channel = getChannelName();
        if (!channel) {
            showToast('Could not detect streamer channel on this page');
            return;
        }

        const store = getChannelPresetStore(channel);
        if (store.presets.length === 0) {
            showToast(`No saved presets for ${channel}`);
            return;
        }

        const nextIndex = (store.activeIndex + 1) % store.presets.length;
        store.activeIndex = nextIndex;
        setChannelPresetStore(channel, store);

        const chosen = store.presets[nextIndex];
        applyBoxesList(chosen.boxes);
        showToast(`Preset (${nextIndex + 1}/${store.presets.length}): ${chosen.name}`);
    }

    // Determine which edge/corner (if any) the cursor is hovering over
    function getResizeDirection(e, box) {
        const rect = box.getBoundingClientRect();
        const grabX = Math.min(EDGE_GRAB_PX, Math.max(2, Math.floor(rect.width / 3)));
        const grabY = Math.min(EDGE_GRAB_PX, Math.max(2, Math.floor(rect.height / 3)));

        const nearLeft = (e.clientX - rect.left) <= grabX;
        const nearRight = (rect.right - e.clientX) <= grabX;
        const nearTop = (e.clientY - rect.top) <= grabY;
        const nearBottom = (rect.bottom - e.clientY) <= grabY;

        let dir = '';
        if (nearTop) dir += 'n';
        else if (nearBottom) dir += 's';

        if (nearLeft) dir += 'w';
        else if (nearRight) dir += 'e';

        return dir;
    }

    function getCursorForDirection(dir) {
        switch (dir) {
            case 'n':
            case 's':
                return 'ns-resize';
            case 'e':
            case 'w':
                return 'ew-resize';
            case 'nw':
            case 'se':
                return 'nwse-resize';
            case 'ne':
            case 'sw':
                return 'nesw-resize';
            default:
                return 'move';
        }
    }

    // Create a blocker box (either default size or from saved video-frame data)
    function createBlockerBox(savedData = null) {
        if (isClipPage()) return;

        const { playerContainer, video } = getActivePlayerAndVideo();
        if (!playerContainer) return;

        injectLayeringStyles();

        const box = document.createElement('div');
        box.className = 'custom-twitch-blocker';
        box.dataset.vLeft = savedData ? savedData.left : 20;
        box.dataset.vTop = savedData ? savedData.top : 20;
        box.dataset.vWidth = savedData ? savedData.width : 20;
        box.dataset.vHeight = savedData ? savedData.height : 15;

        const defaultTooltip = 'Click to select (Arrow keys nudge 1px, D or Esc to deselect) • Drag center to move • Drag edge/corner to resize (Alt bypasses snap) • Right-click to delete';
        box.dataset.savedTitle = defaultTooltip;
        if (!isWindowsLocked) {
            box.title = defaultTooltip;
        }

        Object.assign(box.style, {
            position: 'absolute',
            backgroundColor: BOX_FILL_COLOR,
            border: '1px solid transparent',
            borderRadius: '0px',
            pointerEvents: isWindowsLocked ? 'none' : 'auto',
            cursor: isWindowsLocked ? 'default' : 'move',
            boxSizing: 'border-box',
            opacity: '1',
            userSelect: 'none',
            transition: 'border-color 0.15s ease'
        });

        const stage = getVideoStage(playerContainer, video);
        stage.appendChild(box);
        renderBoxFromDataset(box, stage, video);

        box.addEventListener('mouseenter', () => {
            if (isWindowsLocked) return;
            box.style.borderColor = '#9147ff';
        });

        box.addEventListener('mouseleave', () => {
            if ((!activeInteraction || activeInteraction.box !== box) && selectedBox !== box) {
                box.style.borderColor = 'transparent';
            }
        });

        box.addEventListener('mousemove', (e) => {
            if (isWindowsLocked || activeInteraction) return;
            const dir = getResizeDirection(e, box);
            box.style.cursor = getCursorForDirection(dir);
        });

        box.addEventListener('contextmenu', (e) => {
            if (isWindowsLocked) return;
            e.preventDefault();
            e.stopPropagation();
            selectBlockerBox(box);
            openBoxContextMenu(e.clientX, e.clientY, box);
        });

        box.addEventListener('mousedown', (e) => {
            if (isWindowsLocked || e.button !== 0) return;

            closeBoxContextMenu();
            closePlayerQuickMenu();
            selectBlockerBox(box);
            const dir = getResizeDirection(e, box);
            activeInteraction = {
                box,
                mode: dir ? 'resize' : 'drag',
                dir,
                startX: e.clientX,
                startY: e.clientY,
                initialLeft: parseFloat(box.style.left) || 0,
                initialTop: parseFloat(box.style.top) || 0,
                initialWidth: parseFloat(box.style.width) || 100,
                initialHeight: parseFloat(box.style.height) || 100
            };

            isUserInteracting = true;
            e.preventDefault();
            e.stopPropagation();
        });

        box.addEventListener('click', (e) => {
            if (isWindowsLocked) return;
            e.stopPropagation();
        });

        if (video) {
            video.addEventListener('loadedmetadata', repositionAllBoxes, { once: true });
        }

        if (!savedData) {
            if (!isWindowsLocked) {
                selectBlockerBox(box);
            }
            saveBoxes();
            updatePlayerButtonIndicator();
        }
    }

    // Single global delegated listeners for 8-way Dragging & Resizing (prevents memory leaks)
    document.addEventListener('mousemove', (e) => {
        if (!activeInteraction) return;

        const { box, mode, dir, startX, startY, initialLeft, initialTop, initialWidth, initialHeight } = activeInteraction;

        if (isWindowsLocked || !box.isConnected) {
            activeInteraction = null;
            isUserInteracting = false;
            return;
        }

        const active = getActivePlayerAndVideo();
        if (!active.playerContainer) return;

        const activeStage = getVideoStage(active.playerContainer, active.video);
        const { xTargets, yTargets, minX, maxX, minY, maxY } = getSnapTargets(activeStage, active.video, box);
        const videoWidth = maxX - minX;
        const videoHeight = maxY - minY;
        if (videoWidth <= 0 || videoHeight <= 0) return;

        const disableSnap = e.altKey;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;

        let finalLeft = initialLeft;
        let finalTop = initialTop;
        let finalWidth = initialWidth;
        let finalHeight = initialHeight;

        if (mode === 'drag') {
            const clampedWidth = Math.min(initialWidth, videoWidth);
            const clampedHeight = Math.min(initialHeight, videoHeight);
            let proposedLeft = initialLeft + dx;
            let proposedTop = initialTop + dy;

            if (!disableSnap) {
                let bestXDiff = SNAP_THRESHOLD_PX + 1;
                let snappedLeft = proposedLeft;

                for (const targetX of xTargets) {
                    const diffLeft = Math.abs(proposedLeft - targetX);
                    if (diffLeft < bestXDiff) {
                        bestXDiff = diffLeft;
                        snappedLeft = targetX;
                    }
                    const diffRight = Math.abs((proposedLeft + clampedWidth) - targetX);
                    if (diffRight < bestXDiff) {
                        bestXDiff = diffRight;
                        snappedLeft = targetX - clampedWidth;
                    }
                }
                proposedLeft = snappedLeft;

                let bestYDiff = SNAP_THRESHOLD_PX + 1;
                let snappedTop = proposedTop;

                for (const targetY of yTargets) {
                    const diffTop = Math.abs(proposedTop - targetY);
                    if (diffTop < bestYDiff) {
                        bestYDiff = diffTop;
                        snappedTop = targetY;
                    }
                    const diffBottom = Math.abs((proposedTop + clampedHeight) - targetY);
                    if (diffBottom < bestYDiff) {
                        bestYDiff = diffBottom;
                        snappedTop = targetY - clampedHeight;
                    }
                }
                proposedTop = snappedTop;
            }

            finalLeft = Math.max(minX, Math.min(maxX - clampedWidth, proposedLeft));
            finalTop = Math.max(minY, Math.min(maxY - clampedHeight, proposedTop));
            finalWidth = clampedWidth;
            finalHeight = clampedHeight;

        } else if (mode === 'resize') {
            let newLeft = Math.max(minX, initialLeft);
            let newTop = Math.max(minY, initialTop);
            let newRight = Math.min(maxX, initialLeft + initialWidth);
            let newBottom = Math.min(maxY, initialTop + initialHeight);

            if (dir.includes('w')) {
                newLeft = Math.min(newRight - MIN_BOX_SIZE_PX, Math.max(minX, initialLeft + dx));
                if (!disableSnap) {
                    let bestDiff = SNAP_THRESHOLD_PX + 1;
                    for (const targetX of xTargets) {
                        const diff = Math.abs(newLeft - targetX);
                        if (diff < bestDiff && targetX >= minX && targetX <= newRight - MIN_BOX_SIZE_PX) {
                            bestDiff = diff;
                            newLeft = targetX;
                        }
                    }
                }
            } else if (dir.includes('e')) {
                newRight = Math.max(newLeft + MIN_BOX_SIZE_PX, Math.min(maxX, initialLeft + initialWidth + dx));
                if (!disableSnap) {
                    let bestDiff = SNAP_THRESHOLD_PX + 1;
                    for (const targetX of xTargets) {
                        const diff = Math.abs(newRight - targetX);
                        if (diff < bestDiff && targetX <= maxX && targetX >= newLeft + MIN_BOX_SIZE_PX) {
                            bestDiff = diff;
                            newRight = targetX;
                        }
                    }
                }
            }

            if (dir.includes('n')) {
                newTop = Math.min(newBottom - MIN_BOX_SIZE_PX, Math.max(minY, initialTop + dy));
                if (!disableSnap) {
                    let bestDiff = SNAP_THRESHOLD_PX + 1;
                    for (const targetY of yTargets) {
                        const diff = Math.abs(newTop - targetY);
                        if (diff < bestDiff && targetY >= minY && targetY <= newBottom - MIN_BOX_SIZE_PX) {
                            bestDiff = diff;
                            newTop = targetY;
                        }
                    }
                }
            } else if (dir.includes('s')) {
                newBottom = Math.max(newTop + MIN_BOX_SIZE_PX, Math.min(maxY, initialTop + initialHeight + dy));
                if (!disableSnap) {
                    let bestDiff = SNAP_THRESHOLD_PX + 1;
                    for (const targetY of yTargets) {
                        const diff = Math.abs(newBottom - targetY);
                        if (diff < bestDiff && targetY <= maxY && targetY >= newTop + MIN_BOX_SIZE_PX) {
                            bestDiff = diff;
                            newBottom = targetY;
                        }
                    }
                }
            }

            finalLeft = newLeft;
            finalTop = newTop;
            finalWidth = newRight - newLeft;
            finalHeight = newBottom - newTop;
        }

        box.style.left = `${finalLeft}px`;
        box.style.top = `${finalTop}px`;
        box.style.width = `${finalWidth}px`;
        box.style.height = `${finalHeight}px`;

        box.dataset.vLeft = Math.max(0, Math.min(100, ((finalLeft - minX) / videoWidth) * 100));
        box.dataset.vTop = Math.max(0, Math.min(100, ((finalTop - minY) / videoHeight) * 100));
        box.dataset.vWidth = Math.max(0, Math.min(100, (finalWidth / videoWidth) * 100));
        box.dataset.vHeight = Math.max(0, Math.min(100, (finalHeight / videoHeight) * 100));
    });

    document.addEventListener('mouseup', () => {
        if (!activeInteraction) return;

        const { box } = activeInteraction;
        activeInteraction = null;
        isUserInteracting = false;

        if (box.isConnected) {
            if (!box.matches(':hover') && selectedBox !== box) {
                box.style.borderColor = 'transparent';
            }
            const active = getActivePlayerAndVideo();
            if (active.playerContainer) {
                renderBoxFromDataset(box, getVideoStage(active.playerContainer, active.video), active.video);
            }
            saveBoxes();
        }
    });

    // Load saved boxes for the active streamer
    function loadBoxesForChannel() {
        const channel = getChannelName();
        const { playerContainer } = getActivePlayerAndVideo();
        if (!channel || !playerContainer) return;

        injectLayeringStyles();
        closeBoxContextMenu();
        closePlayerQuickMenu();
        selectBlockerBox(null);
        document.querySelectorAll('.custom-twitch-blocker').forEach(el => el.remove());
        activeInteraction = null;
        isUserInteracting = false;

        const rawData = localStorage.getItem(STORAGE_PREFIX + channel);
        if (rawData) {
            try {
                const boxes = JSON.parse(rawData);
                if (Array.isArray(boxes)) {
                    boxes.forEach(boxData => createBlockerBox(boxData));
                }
            } catch (err) {
                console.error('Twitch Blocker: Failed to parse saved boxes', err);
            }
        }
        updatePlayerButtonIndicator();
    }

    // Clear all boxes for the current streamer
    function clearCurrentChannelBoxes() {
        const channel = getChannelName();
        if (!channel) return;
        localStorage.removeItem(STORAGE_PREFIX + channel);
        closeBoxContextMenu();
        closePlayerQuickMenu();
        selectBlockerBox(null);
        document.querySelectorAll('.custom-twitch-blocker').forEach(el => el.remove());
        activeInteraction = null;
        isUserInteracting = false;
        updatePlayerButtonIndicator();
    }

    // Keyboard shortcuts: Escape closes menus/deselects; Arrow keys nudge selected box 1px; (\) cycles presets
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            closeBoxContextMenu();
            closePlayerQuickMenu();
            selectBlockerBox(null);
            return;
        }

        const activeTag = document.activeElement ? document.activeElement.tagName.toLowerCase() : '';
        const isEditable = document.activeElement && (
            activeTag === 'input' ||
            activeTag === 'textarea' ||
            document.activeElement.isContentEditable ||
            document.activeElement.getAttribute('role') === 'textbox'
        );
        if (isEditable) return;

        // Press 'D' to deselect the currently selected blocker box
        if ((e.key === 'd' || e.key === 'D') && !e.ctrlKey && !e.altKey && !e.metaKey) {
            if (selectedBox && selectedBox.isConnected) {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
                selectBlockerBox(null);
                return;
            }
        }
		
        // Arrow keys nudge selected box 1px at a time (intercepted before Twitch seekbar/volume shortcuts)
        if (!isWindowsLocked && selectedBox && selectedBox.isConnected && !e.ctrlKey && !e.altKey && !e.metaKey) {
            let dx = 0;
            let dy = 0;
            if (e.key === 'ArrowLeft') dx = -1;
            else if (e.key === 'ArrowRight') dx = 1;
            else if (e.key === 'ArrowUp') dy = -1;
            else if (e.key === 'ArrowDown') dy = 1;

            if (dx !== 0 || dy !== 0) {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
                nudgeSelectedBox(dx, dy);
                return;
            }
        }

        if (e.key !== CYCLE_KEY || e.ctrlKey || e.altKey || e.metaKey) return;

        const channel = getChannelName();
        const { playerContainer } = getActivePlayerAndVideo();
        if (!channel || !playerContainer) return;

        e.preventDefault();
        cycleChannelPreset();
    }, true);

    // --- EVENT-DRIVEN OBSERVERS & SPA NAVIGATION HOOKS ---
    let observedVideo = null;
    let observedStage = null;
    const playerResizeObserver = new ResizeObserver(() => {
        if (!isUserInteracting) {
            repositionAllBoxes();
        }
    });

    function clearActiveDomBoxesOnly() {
        closeBoxContextMenu();
        closePlayerQuickMenu();
        closeCustomModal();
        selectBlockerBox(null);
        document.querySelectorAll('.custom-twitch-blocker').forEach(el => el.remove());
        activeInteraction = null;
        isUserInteracting = false;
        updatePlayerButtonIndicator();
    }

    function handleRouteChangeIfNeeded() {
        const newPathname = window.location.pathname;
        if (newPathname === lastPathname) return;

        const prevChannel = currentChannel;
        lastPathname = newPathname;
        currentChannel = null;

        // Immediately clear on-screen boxes without saving so stale layouts never flash or overwrite
        clearActiveDomBoxesOnly();

        if (staleVodClearTimer) {
            clearTimeout(staleVodClearTimer);
            staleVodClearTimer = null;
        }

        // On /videos routes, treat the previous channel as stale until Twitch re-renders the VOD info card
        if (newPathname.toLowerCase().startsWith('/videos') && prevChannel) {
            staleVodChannel = prevChannel;
            staleVodClearTimer = setTimeout(() => {
                staleVodChannel = null;
                staleVodClearTimer = null;
                scheduleSync();
            }, 1200);
        } else {
            staleVodChannel = null;
        }
    }

    function runTransitionSyncBurst() {
        closeBoxContextMenu();
        closePlayerQuickMenu();
        closeCustomModal();
        const startTime = performance.now();
        function step(now) {
            if (!isUserInteracting) {
                repositionAllBoxes();
            }
            if (now - startTime < 800) {
                requestAnimationFrame(step);
            }
        }
        requestAnimationFrame(step);
        setTimeout(() => {
            if (!isUserInteracting) repositionAllBoxes();
        }, 1000);
    }

    function syncPlayerAndChannel() {
        handleRouteChangeIfNeeded();

        // Completely disable styling, buttons, and overlays on clip pages
        if (isClipPage()) {
            injectLayeringStyles();
            ensurePlayerControlButton();
            clearActiveDomBoxesOnly();
            currentChannel = null;
            return;
        }

        const channel = getChannelName();
        const { playerContainer, video } = getActivePlayerAndVideo();

        if (playerContainer && video) {
            ensurePlayerControlButton();
            const stage = getVideoStage(playerContainer, video);
            if (video !== observedVideo) {
                if (observedVideo) {
                    playerResizeObserver.unobserve(observedVideo);
                    observedVideo.removeEventListener('resize', repositionAllBoxes);
                }
                observedVideo = video;
                playerResizeObserver.observe(video);
                video.addEventListener('resize', repositionAllBoxes);
            }
            if (stage && stage !== observedStage) {
                if (observedStage) playerResizeObserver.unobserve(observedStage);
                observedStage = stage;
                playerResizeObserver.observe(stage);
            }
            if (!isUserInteracting) {
                repositionAllBoxes();
            }
        }

        if (channel && playerContainer) {
            const hasBoxesInDom = Boolean(document.querySelector('.custom-twitch-blocker'));
            let savedBoxesCount = 0;
            try {
                const rawData = localStorage.getItem(STORAGE_PREFIX + channel);
                if (rawData) {
                    const parsed = JSON.parse(rawData);
                    if (Array.isArray(parsed)) savedBoxesCount = parsed.length;
                }
            } catch (_) {}

            if (channel !== currentChannel || (!hasBoxesInDom && savedBoxesCount > 0)) {
                currentChannel = channel;
                loadBoxesForChannel();
            }
        } else if (!channel) {
            currentChannel = null;
        }
    }

    function scheduleSync() {
        if (syncScheduled) return;
        syncScheduled = true;
        requestAnimationFrame(() => {
            syncScheduled = false;
            syncPlayerAndChannel();
        });
    }

    function isRelevantNode(node) {
        if (node.nodeType !== Node.ELEMENT_NODE) return false;
        if (node.classList.contains('custom-twitch-blocker') || node.id.startsWith('twitch-blocker-')) {
            return false;
        }
        if (node.tagName === 'VIDEO' || node.tagName === 'SCRIPT') {
            return true;
        }
        return Boolean(
            node.matches?.('[data-a-target="video-player"], [data-a-target="stream-info-card-component"], #live-channel-stream-information, [data-test-selector="stream-info-card-component__title-link"], .player-controls__right-control-group') ||
            node.querySelector?.('video, [data-a-target="video-player"], [data-a-target="stream-info-card-component"], #live-channel-stream-information, [data-test-selector="stream-info-card-component__title-link"], .player-controls__right-control-group')
        );
    }

    function isChatMutation(target) {
        return Boolean(
            target.closest?.('.chat-scrollable-area__message-container, [data-test-selector="chat-scrollable-area__message-container"], .stream-chat')
        );
    }

    // Hook SPA navigation (History API) so route transitions trigger immediate syncs
    const origPushState = history.pushState;
    history.pushState = function(...args) {
        const res = origPushState.apply(this, args);
        scheduleSync();
        return res;
    };

    const origReplaceState = history.replaceState;
    history.replaceState = function(...args) {
        const res = origReplaceState.apply(this, args);
        scheduleSync();
        return res;
    };

    window.addEventListener('popstate', scheduleSync);
    window.addEventListener('resize', runTransitionSyncBurst);

    // --- FULLSCREEN CURSOR AUTO-HIDE (3-SECOND IDLE TIMER + TOOLTIP DISMISSAL) ---
    function setBlockerBoxesTooltipVisible(visible) {
        document.querySelectorAll('.custom-twitch-blocker').forEach(box => {
            if (!visible || isWindowsLocked) {
                if (box.title) {
                    box.dataset.savedTitle = box.title;
                    box.removeAttribute('title');
                }
            } else if (box.dataset.savedTitle && !box.title) {
                box.title = box.dataset.savedTitle;
            }
        });
    }

    function showFullscreenCursor() {
        if (cursorHideTimer) {
            clearTimeout(cursorHideTimer);
            cursorHideTimer = null;
        }
        document.querySelectorAll('.twitch-blocker-hide-cursor').forEach(el => {
            el.classList.remove('twitch-blocker-hide-cursor');
        });
        if (document.body) {
            document.body.classList.remove('twitch-blocker-hide-cursor');
        }
        setBlockerBoxesTooltipVisible(true);
    }

    function resetFullscreenCursorTimer() {
        const fsEl = document.fullscreenElement || document.mozFullScreenElement || document.webkitFullscreenElement;
        if (!fsEl) return;

        showFullscreenCursor();

        cursorHideTimer = setTimeout(() => {
            const activeFs = document.fullscreenElement || document.mozFullScreenElement || document.webkitFullscreenElement;
            if (!activeFs) return;
            if (isUserInteracting || document.getElementById('twitch-blocker-player-menu') || document.getElementById('twitch-blocker-context-menu') || document.getElementById('twitch-blocker-modal-backdrop')) {
                resetFullscreenCursorTimer();
                return;
            }
            activeFs.classList.add('twitch-blocker-hide-cursor');
            setBlockerBoxesTooltipVisible(false);
        }, CURSOR_HIDE_DELAY_MS);
    }

    function onFullscreenStateChange() {
        runTransitionSyncBurst();
        const fsEl = document.fullscreenElement || document.mozFullScreenElement || document.webkitFullscreenElement;
        if (fsEl) {
            resetFullscreenCursorTimer();
        } else {
            showFullscreenCursor();
        }
    }

    document.addEventListener('fullscreenchange', onFullscreenStateChange);
    document.addEventListener('mozfullscreenchange', onFullscreenStateChange);
    document.addEventListener('webkitfullscreenchange', onFullscreenStateChange);
    document.addEventListener('pointermove', resetFullscreenCursorTimer, { capture: true, passive: true });
    document.addEventListener('pointerdown', resetFullscreenCursorTimer, { capture: true, passive: true });
    document.addEventListener('keydown', resetFullscreenCursorTimer, { capture: true, passive: true });
    window.addEventListener('blur', resetFullscreenCursorTimer);

    // Filtered MutationObserver watches for video mounts, control bar re-renders, and VOD metadata without firing on live chat spam
    const domObserver = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
            if (isChatMutation(mutation.target)) continue;
            for (const node of mutation.addedNodes) {
                if (isRelevantNode(node)) {
                    scheduleSync();
                    return;
                }
            }
            for (const node of mutation.removedNodes) {
                if (isRelevantNode(node)) {
                    scheduleSync();
                    return;
                }
            }
        }
    });

    if (document.body) {
        domObserver.observe(document.body, { childList: true, subtree: true });
    } else {
        window.addEventListener('DOMContentLoaded', () => {
            domObserver.observe(document.body, { childList: true, subtree: true });
            scheduleSync();
        }, { once: true });
    }

    // Register Tampermonkey / userscript manager menu command
	if (typeof GM_registerMenuCommand === 'function') {
		GM_registerMenuCommand('Create Blocking Window', () => createBlockerBox());
		GM_registerMenuCommand('Export Presets (.json)...', () => exportPresetsToJsonFile());
		GM_registerMenuCommand('Import Presets (.json)...', () => importPresetsFromJsonFile());
	}

    // Initial run
    scheduleSync();
})();
