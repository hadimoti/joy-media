# JOY Media v1.1.2

JOY Media v1.1.2 is an update to v1.1.1. It remains a local Windows desktop editor: core editing does not require a JOY account or hosted JOY server. Optional AI providers have their own account, connection and usage requirements. This version shows your pictures in the Asset Library, adds smart guides and snapping on the Monitor, and makes the Joy Code chat and settings clearer when something goes wrong.

For step-by-step workflows, see the [v1.1.2 designer guide](docs/USER-GUIDE-v1.1.2.md).

## What is new

### Workspace

- JOY Media opens fullscreen. Use the window controls to restore a smaller window.
- Projects, workspace tabs, the Inspector, the Program Monitor and the Timeline use clearer grouping and keyboard focus. On wider layouts the export button says **Export MP4**.

### Speech on your PC

- **Subtitles from speech.** The Captions panel can make subtitles from a voice recording on the timeline, in English or Persian. Recognition runs on your PC with the faster-whisper large-v3-turbo model. No account and no server are needed.
- **Voice-over.** The Generate tab makes a voice from text on your PC. English voices use Kokoro (82M) or Chatterbox English. The Persian voice uses Chatterbox Persian Expressive.
- **Reference voice.** Chatterbox can copy a voice from a short recording. Use a clean clip of 5 to 10 seconds, and only a voice you have the right to use. Put the clip on the timeline first, then choose it in the Generate tab.
- **Local setup.** The Windows package includes JOY's three speech runner scripts. Configure Python, its dependencies, and your model folders locally. Set an FFmpeg path for speech if your audio setup needs it. JOY Media shows which engines are ready.
- **Credit and licence.** [Chatterbox Persian Expressive by Ramin Mahmoodi](https://huggingface.co/ramin-mahmoodi/Chatterbox-Persian-Expressive) is licensed under [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/) for non-commercial use. The Generate tab and speech guide credit the model.

### Asset Library

- Library cards and the big preview show the picture itself, taken from the asset library folder. Before, they showed an icon. This works in the desktop app for pictures and videos.
- The library file check is stricter. A folder with a name like the library's (for example, library2) can no longer be read as if it were the library.

### Monitor

- Smart guides help you line things up. While you move or scale a box on the Monitor, it snaps when it is within 6 screen pixels of the centre, the edges, the safe margins, your guides, or another item in the picture.
- A small readout shows the box's position, size and angle while you work.
- Hold Ctrl to turn snapping off.

### Timeline

- Holding the left mouse button on a clip no longer sometimes turns the pointer into an arrow with a small plus and stops the drag. Clips, tracks and lanes no longer select text, and a clip cannot start a browser drag of its own.
- **Split at the playhead** cuts the selected clip where the playhead is.
- **Space** plays and pauses when the timeline or the Monitor has focus. It does not act while you type in a box or inside a dialog.
- **Inspector numbers** can be typed or dragged. Each change is one Undo step.
- **Captions:** in the caption text, Enter splits the caption at the cursor, Ctrl+Enter saves the text, and Backspace at the very start joins the caption to the one before.
- **Tracks** have lock, hide, mute and solo buttons.
- **Add to timeline** from the Media panel places the clip at the playhead, on the first track that is free there.

### Quality check

- The quality check now also reports a **low resolution** picture (under 360 pixels on the short side, for example a 320 by 180 clip) and **black bars baked into the picture** (a letterbox or pillarbox of 8 percent of the frame or more, for example 16:9 content padded into a 4:3 frame). Both are advice: JOY Media does not change the picture for you.
- The check for a frozen picture is unchanged and stays strict.

### Generated pictures and video

- Joy Code can start a picture or a video from MiniMax, show a cost card first, and attach the finished file to the timeline.
- The MiniMax video request now uses the format the current MiniMax service expects.

### Joy Code and chat

- Joy Code can look up title, caption and transition presets and use supported choices in an edit preview.
- The bundled Joy Code skills cover titles, captions, transitions, color, motion and export review. They help the agent choose presets and work through previews and approvals.
- The Joy Code menu shows activity, the current target and Stop. The composer keeps Stop within reach while a request runs.
- Open Joy Code Settings from the gear beside the composer tabs. Use the category sidebar to move between models, safety, live preview, permissions and media support.
- A sign-in section shows "Signed in." when you already have a saved sign-in. This does not show yet for xAI.
- When a provider says your usage limit is reached, the app says "Usage limit reached". Before, it said the model was incompatible or that you were offline.
- MiniMax gets a bigger answer budget, so it can think longer before it replies. If a model still runs out of room, the chat says "The model ran out of room" instead of saying you are offline.
- The chat keeps your typed text when the model has not been tested yet, so the message is not lost.
- The chat shows bold, italic and code formatting instead of the raw symbols.

### Command line

- The command line says "usage limit" when a provider reaches its limit.

## Fixes

- **Animate.** Channel labels stay readable, and the previous and next keyframe controls stay together above the graph in narrow panels.
- **Arabic and Persian text.** Arabic final yeh keeps its two dots and Persian final yeh stays dotless. URLs stay together and read left to right in mixed-script titles and captions. These fixes apply to preview and export.
- **Title-only projects export.** A project that holds only titles now exports over the background. Before, the export refused it with "No playable visual clips are available for export".
- **Add to timeline starts at the playhead.** Before, the clip went after the clips already on the first track.

## Under the hood

- The release workflow was rebuilt without the old server-based test lanes. An offline smoke step for the Windows Sandbox test is in place.

## Known limits

- **Unsigned.** Windows may show a warning when you run the unsigned installer.
- **xAI sign-in.** The "Signed in." label does not show yet for xAI.
- **Missing library files.** A library file that is missing is asked for again at every refresh.
- **Kimi limit.** When Kimi says the usage limit is reached, the limit is on your own Kimi plan. JOY Media cannot change it.
- **MiniMax video.** The video steps are tested against test servers only. A real video request reached MiniMax and was answered with "no balance or rate limited", because the Go plan credits do not cover pay-as-you-go video. A picture from MiniMax was made and placed on the timeline for real.
- **Monitor menu.** The right-click menu on the Monitor has no Bring forward or Send backward yet. To change which layer is on top, move its track in the Timeline. Both items, and pressing Esc to cancel a title edit on the Monitor, are planned for a later version; for now Esc keeps the edit.
- **MiniMax.** MiniMax models think before they answer. A very long thought can still use up the room, and then the chat gives no answer. The app now says so.
- **Subtitle cues.** Speech transcripts with timed words are grouped into editable cues at pauses and sentence endings, and when a cue grows beyond about two lines or six seconds. Persian display repair inserts a half-space only for the recognized `می` / `نمی` + `باشد` pairs; source words, measured word times and provider-supplied confidence stay unchanged. A local Whisper reply without timed words is refused instead of receiving guessed word boundaries. Review recognition and cue timing before delivery.
- **Reference voice.** A reference voice must be a clip on the timeline. A file that is only in the Asset Library cannot be picked yet.
- **Persian voice licence.** The Persian voice model is for non-commercial use only (CC-BY-NC-4.0).

## Not yet checked on screen

These are built and tested in code. They were not yet confirmed in the running app when these notes were written.

- Smart guides and snapping on the Monitor.
- The gear icon, the "Signed in." label and the usage limit wording in Joy Code.
- The chat keeping your typed text and showing bold, italic and code formatting.

## Checked in the desktop app (23 Nov, scratch profile)

- A project that holds only titles exports, and the title is in the exported picture.
- Add to timeline places the clip at the playhead, on the first track that is free there.
- Local speech subtitles, voice-over and the timeline controls ran in the desktop app.
- A clean install, offline smoke test and upgrades from v1.0.2 and v1.1.0 passed in Windows Sandbox. Both upgrades kept the app data.

## Download and check

Download `SHA256SUMS.txt` with the installer or portable ZIP. In PowerShell, use `Get-FileHash` to compare the downloaded file with its SHA-256 entry. [Windows downloads](https://github.com/hadimoti/joy-media/releases/tag/v1.1.2) · [Installation guide](docs/USER-GUIDE-v1.1.2.md#install-and-check-the-download)
