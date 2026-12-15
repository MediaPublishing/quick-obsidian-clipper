---
date: 2026-12-14
status: published-on-github-pages
version: 2.4.19
---

# Quick Obsidian Clipper Privacy Policy

*Last updated December 14, 2026*

Quick Obsidian Clipper turns pages and posts you choose into Markdown files on your device. The extension processes the content in your browser. It does not send your clips, history, settings or X bookmark list to the developer. The optional services below can receive requests from your browser.

## What the extension reads

When you clip a page, the extension can read the page URL, title, text, selected text, author, dates, links, image addresses and other visible page information. Depending on the site, a clip may include a video transcript, a post's author and engagement counts, or text and citations you paste into the clipper.

The Perplexity clipping window tries to read clipboard text when it opens to prefill the editor, subject to browser permissions. Review the text before saving. You can also paste it manually or use the clipboard button to save it directly.

Bulk clipping reads the tabs in the current window to identify eligible pages. It uses their URLs, titles and icons to show progress. The extension checks the browser's download status to report success or failure and to close successfully clipped tabs if you select that option.

The extension requests `<all_urls>` so it can extract content across sites you choose to clip. When you activate a tab or a page loads, it can compare the URL with your clip history locally to display a saved badge. This check does not save the page as a clip.

## X bookmark sync

Automatic sync is **off by default**. You can run a sync manually or enable recurring checks at your chosen interval. A scheduled check can run while you are using other tabs.

The extension opens the bookmarks page and individual posts on `x.com` in background tabs using your existing signed-in browser session. X receives these page requests and can associate them with your account. The extension does not ask for your X password or copy your session cookies. It reads bookmarks to save posts locally. It does not post, like, add or remove bookmarks on your behalf.

Saved files may contain post text, URLs, post IDs, author names, handles, timestamps, engagement counts and media links. The extension stores post IDs, progress, counters, timestamps and errors locally to resume interrupted work and avoid duplicate imports. It keeps up to 10,000 processed post IDs.

Turn off **Auto-Sync** to stop scheduled checks. **Reset X Sync History** clears the local tracking records and pending queue. It keeps your scheduling preference and can cause previously saved posts to be imported again. It does not change bookmarks on X or erase downloaded files.

## Other connections

- **Archive.ph** is off by default. If enabled for a matching site, clipping can send the full page URL to `archive.ph` to look up or request an archive. A new snapshot may become publicly accessible. Avoid this option for private URLs or links containing access tokens.
- **Freedium** is off by default. If you enable it, the browser may send the full URL of a Medium article to `freedium-mirror.cfd` to retrieve the article.
- The settings page requests fonts from Google Fonts. The bulk status window can request page icons from their hosts. Like other web requests, these can disclose your IP address and browser information to the service receiving the request.

These services handle requests under their own privacy policies. If you use a separate tool to sync your Downloads folder or Obsidian vault, that tool controls where copies of your files are sent.

## Local storage and deletion

The extension uses the browser's local extension storage (`chrome.storage.local`) for preferences, folder paths, site lists, X sync records and up to 2,000 history entries. Entries can include titles, URLs, timestamps, filenames, download IDs, results, error messages and batch summaries. The history supports duplicate checks, progress reports and access to saved files.

- Use **Clear History** on the history page to remove the local clip log. X sync tracking has its own reset control.
- **Export Settings** can include the entire extension storage, including clip history, folder paths and X post IDs. Keep the exported file private. Importing a settings file can restore these records and preferences.
- Clear extension storage or remove the extension to remove its local settings and records. Downloaded Markdown files and exported files remain on your device until you delete them separately. Your browser may also keep its own download and browsing history.

## Data use

The extension has no advertising, analytics or telemetry SDK. The developer does not sell user data or use it for advertising, credit or lending decisions. Use of data received from Google APIs follows the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/limited-use), including its Limited Use requirements.

## Children and policy changes

The extension is not directed at children under 13. We will update this page if the extension's data practices change.

## Contact

For privacy questions, email [webonomy@gmail.com](mailto:webonomy@gmail.com). Please keep private clips and exported settings out of public issues on [GitHub](https://github.com/MediaPublishing/quick-obsidian-clipper).
