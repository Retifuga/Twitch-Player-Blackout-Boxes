<img width="640" height="360" alt="preview" src="https://github.com/user-attachments/assets/c1636614-1617-4cb1-8fdd-0a4e7f9b92ed" />

# Twitch Player Blackout Boxes

A userscript for Twitch that lets users place draggable, 8-way resizable 100% opaque `#000000` blackout boxes directly over the video player. Ideal for tuning out visual noise, bright banners, or distracting overlays.

<img alt="menu" src="https://github.com/user-attachments/assets/95dc30e9-7e11-4d31-9b9a-e024ce27bfc6" />

## Features

- **Player Control Bar Menu**: Adds a native-styled overlay button right next to Twitch's Settings gear icon for quick access in both windowed and fullscreen modes.
- **Aspect-Ratio-Locked Positioning**: Boxes are stored as percentages relative to the exact rendered video frame (accounting for letterboxing/pillarboxing) and scale accurately across window resizes, Theater Mode, and Fullscreen.
- **8-Way Resizing & Magnetic Edge Snapping**: Drag the center to move or grab any edge/corner to resize. Edges automatically snap to video borders and neighboring boxes (hold `Alt` while dragging/resizing to bypass snapping).
- **Per-Streamer Presets**: Save multiple named layouts per channel—shared automatically between a streamer's live channel and their VODs—and cycle through them on the fly. Saving your first preset automatically creates an empty `"none"` layout for quick toggling, and deleting your last custom preset automatically removes `"none"` as well.
- **Lock Windows (Click-Through Mode)**: Lock active boxes so mouse clicks and hovers pass straight through to the video player or underlying Twitch Extensions.
- **Cover Twitch Overlays Toggle**: Choose whether Twitch interactive extensions and player overlays sit above your boxes or get masked underneath them.
- **JSON Export & Import**: Back up all saved channel layouts and presets to a `.json` file to migrate across browsers or PCs.
- **Fullscreen Cursor Auto-Hide**: Automatically hides the mouse cursor (and dismisses box hover tooltips) after 3 seconds of inactivity in fullscreen.

## Controls & Shortcuts

| Action | Control / Shortcut |
| :--- | :--- |
| **Open Overlay Menu** | Click the square overlay icon to the right of Twitch's **Settings** gear |
| **Create New Box** | Quick Menu → **Create Blocking Window** (or via your userscript extension menu) |
| **Move Box** | Click and drag the center of any unlocked box |
| **Resize Box** | Drag any of the 8 edges or corners (`Alt` bypasses magnetic snap) |
| **Deselect Box** | Press `D` (or `Esc`) |
| **1px Micro-Nudge** | Click a box to select it (purple border), then press **Arrow Keys** (`↑` `↓` `←` `→`) |
| **Delete Single Box** | Right-click a box → **Delete Window** |
| **Cycle Channel Presets** | Press `\` (Backslash) or click **Cycle Next Preset** in the quick menu |
| **Deselect / Close Menus** | Press `Esc` |

## Installation

1. Install a userscript manager extension for your browser:
   - [Tampermonkey](https://www.tampermonkey.net/) (Chrome, Edge, Firefox, Safari, Opera)
   - [Violentmonkey](https://violentmonkey.github.io/) (Chrome, Edge, Firefox)
2. Open the `.user.js` file in this repository and click **Raw** (or copy the script contents into a new userscript in your extension dashboard).
3. Save the script and refresh any open `twitch.tv` tab.

## Credits

Author: Retifuga (developed with assistance from Google Gemini)
