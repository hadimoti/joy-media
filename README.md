# ![JOY Media](docs/images/v1.1.2/github/editorial-cover.webp)

**A Windows desktop editor for graphic and motion design.** Layer artwork and video, set type, animate with keyframes, and finish on a multitrack timeline.

[![Windows downloads](docs/images/v1.1.2/github/windows-downloads.png)](https://github.com/hadimoti/joy-media/releases/tag/v1.1.3)
[![Designer guide](docs/images/v1.1.2/github/designer-guide.png)](docs/USER-GUIDE-v1.1.3.md)
[![Release notes](docs/images/v1.1.2/github/release-notes.png)](RELEASE_NOTES_v1.1.3.md)
[![MIT License](docs/images/v1.1.2/github/mit-license.png)](LICENSE)

## What changed in v1.1.3

- **Desktop.** Reopen projects saved by the CLI, recover supported missing media, and work with track Solo, layer ordering, and keyboard-accessible Monitor guides.
- **Terminal.** Edit saved projects with revision-checked plans, use interactive Studio, and encode and verify supported MP4 exports from the Windows package.
- **Appearance and settings.** Script supported effects, signed Color animation, preset transitions, and all five Living Looks, with reviewed updates and Undo. Read or change selected Desktop preferences.
- **Joy Code.** Keep multiple sessions per project and review supported edits before approving them.

Core editing runs locally without a JOY account. Headless editing and MP4 encoding need no AI model. Local speech requires opt-in Python and model setup. Optional Joy Code and generation requests use the provider you configure, subject to its quotas and charges. [Release notes and limits](RELEASE_NOTES_v1.1.3.md) · [Windows and terminal guide](docs/USER-GUIDE-v1.1.3.md)

## From type on a canvas to a finished MP4

The artwork and screenshots on this page are from v1.1.2.

[![JOY Media v1.1.2 Studio showing a logo animation in the Program Monitor, five populated Timeline tracks, and a Joy Code conversation with Kimi.](docs/images/v1.1.2/github/joy-code-kimi-studio.png)](docs/images/v1.1.2/github/joy-code-kimi-studio.png)

In this v1.1.2 example, Joy Code uses Kimi to discuss the logo reveal and suggest when to cut. The five-track Timeline holds the motion assets and audio.

1. **Build the frame.** Choose a canvas format, bring in your artwork and video, and stack the elements on tracks.
2. **Shape the type and color.** Position the title in the Monitor and refine it in the Typography and Color panels.
3. **Set the timing.** Add keyframes, scrub the Timeline, and adjust audio and captions.
4. **Export the result.** Select **Export MP4**, review the preset and warnings, and find the completed file in **Recent processes**.

The Form & Time motion study uses this workflow to animate a bilingual title over gold rings.

[![Frame from the v1.1.2 Form & Time MP4 showing Persian and English titles beside gold rings on a dark grid.](docs/images/v1.1.2/rendered-frame.png)](docs/images/v1.1.2/rendered-frame.png)

[Projects workspace](docs/images/v1.1.2/projects.png) · [Typography panel](docs/images/v1.1.2/typography.png) · [Color panel](docs/images/v1.1.2/color.png) · [Joy Code settings](docs/images/v1.1.2/joy-code-settings.png)

## Install on Windows

The v1.1.3 Windows x64 download page is the place to get `joy-media-setup.exe`, the portable ZIP, and `SHA256SUMS.txt`. Check the installer from the download folder in PowerShell. [v1.1.3 Windows downloads](https://github.com/hadimoti/joy-media/releases/tag/v1.1.3)

```powershell
Get-FileHash .\joy-media-setup.exe -Algorithm SHA256
```

Match the hash to the installer entry in `SHA256SUMS.txt`. The installer is unsigned, so Windows may warn or block it under local policy. [Installation and portable setup](docs/USER-GUIDE-v1.1.3.md#install-and-check-the-download)

## Help and contributor setup

- [v1.1.3 Windows and terminal guide](docs/USER-GUIDE-v1.1.3.md) · [v1.1.3 release notes](RELEASE_NOTES_v1.1.3.md)
- [v1.1.2 designer walkthroughs](docs/USER-GUIDE-v1.1.2.md) · [v1.1.2 release notes](RELEASE_NOTES_v1.1.2.md)
- [Developer and contributor guide](docs/DEVELOPMENT.md) · [MIT License](LICENSE)

JOY Media is built with Electron and React and released under the MIT License.
