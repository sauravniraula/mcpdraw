MCPDraw is an editor for Markdown, HTML and edgeless boards, with a built-in MCP server.

**New in 0.5.1**

- **Fixed:** exporting a selection put a border around it. A selection now ends at its own edges, and as PNG or SVG its background is transparent. A whole board keeps its margin and background colour.
- **Fixed:** a picture whose size is no whole number of pixels had a faint line at its right or bottom edge.

**New in 0.5.0**

- **A new name.** Openpleat is now called MCPDraw. Quit Openpleat before you open MCPDraw for the first time: it then takes over your documents, settings, fonts, connected AI apps and sign-in. Afterwards you can delete Openpleat.
- **A new address.** The web version is now at [mcpdraw.pages.dev](https://mcpdraw.pages.dev). Your account and password stay the same, but the browser asks you to sign in again. Old links lead there, and AI apps that are already connected keep working.

**New in 0.4.6**

- **SVG looks right as shapes.** Clips, masks, blurs, shadows and gradients that are off the middle now come along when you paste or convert SVG, and named groups stay together in folders.
- **AI apps keep things together.** An icon and its tile, or a logo and its label, now go into one folder, so one click selects both.
- **Fixed:** parts of a PDF with masks or see-through gradients could be cut off in Preview and other Mac apps.
- **Faster PDFs** of drawings with many blurs, and much smaller files.

**New in 0.4.5**

- **Wider Markdown preview.** It uses more of a large window, also for documents shared on the web.
- **Fixed:** exporting a document could turn the app from dark to light on a Mac.

**New in 0.4.4**

- **AI apps and workspaces.** AI apps can now also delete local workspaces, which go to the trash, make and rename workspaces in the cloud, and take one off this computer while it stays in the cloud.
- **On the web,** one AI app can work in several workspaces at once. You tick which ones when you allow it, and can change that in your account.
- **Fixed:** making a file right after naming a new workspace could fail with “no longer exists”.

**New in 0.4.3**

- **Workspaces.** The sidebar lists them, and choosing one shows its files. *My workspace* has everything you already had, where it was. Make more with +, and give each a folder of its own, also outside the library.
- **Cloud.** Sign in to keep workspaces the same on this computer and at [mcpdraw.pages.dev](https://mcpdraw.pages.dev), where several people can edit one document at once. A local workspace can move to the cloud, and one from the cloud can stay only on this computer. It is optional: without an account, everything stays local.
- **Sidebar heights.** Drag the line between workspaces and files, or between pages and layers. Each part scrolls on its own.
- **Quick clicks.** Clicking several times in a row on a board goes one level deeper each time, however fast you click.
- **AI apps** can list, open, make and rename workspaces.

**New in 0.4.2**

- **Sharp text when you zoom in.** Text and shapes on a board could turn blurry above 100%. They are now drawn again at every size.

**New in 0.4.1**

- **Large shadows no longer freeze a board.** A page with several large shadows could stop for seconds when you opened it or zoomed out. It now opens at once, and exports of such shadows are quicker too.
- **Smaller files.** Large boards take about 40% less space, from the next time they are saved.
- **Faster editing** on boards with several pages.
- **Switching pages.** Coming back to a large page that you see from far takes about half as long.
- The variables icon is a hexagon now, which no longer reads as text.

**New in 0.4.0**

- **Pages.** A board can have several, each with its own layers and background. Move elements between them, and use a component from one page on another.
- **Variables.** Name colours, sizes and fonts. Change one, and everything that uses it changes on every page. Colours can have a light and a dark value.
- **Selecting.** A group or frame is selected as one thing, with one box around it. Double-click to go one level further in, or ⌘-click to pick the element itself.
- **Properties panel.** Rebuilt with icons, and with names that show when you point at them.
- **Text and looks.** Text weights and spacing, different looks within one text, strokes per side, frames that clip what is on them, and variants of components.
- **SVG.** Paste SVG markup, or convert an SVG image, to get shapes you can edit.
- **AI apps.** Clear steps for connecting Claude Code, Cursor and others. AI apps now get a guide for building well-structured boards. Copy for AI puts what you have selected into words you can paste into a chat.
- **Large boards** stay smooth when you zoom out or drag.

Boards with one page still open in older versions. Once a board has several pages, it needs 0.4.0 or later.

Coming from Openpleat or Openfold? Those were the names until 0.4.6 and 0.2.0. The first time you open MCPDraw, it takes over your documents, settings, fonts, connected AI apps and sign-in. Quit the old app before that; afterwards you can delete it.

**Which file**

| System | File |
| --- | --- |
| Mac with Apple silicon, macOS 13 or later | `.dmg` |
| Debian, Ubuntu | `.deb`: `amd64` for Intel and AMD, `arm64` for ARM |
| Fedora, openSUSE | `.rpm`: `x86_64` for Intel and AMD, `aarch64` for ARM |
| Other Linux | `.AppImage`: `amd64` or `aarch64`. Make it executable, then run it |

Apple has not checked this app, so macOS stops it the first time. Open System Settings > Privacy & Security and choose Open Anyway.

The Linux builds are new and have been tried much less than the Mac one. HTML pages, and boards with HTML documents on them, cannot be exported as PDF or PNG on Linux yet. Please report what else does not work.
