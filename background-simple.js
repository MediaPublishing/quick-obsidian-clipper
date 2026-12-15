// Simple, reliable background script for Quick Obsidian Clipper
// Phase 1 MVP: Downloads folder + history tracking
// Phase 2: Advanced features + rate limiting

import { getClippablePageError, isClippablePage } from './src/url-guards.js';

console.log('Quick Obsidian Clipper - Background script loaded');

// Import rate limiter utility (will be injected dynamically)
// If dynamic import fails for any reason, fall back to a simple delay-based limiter.
class SimpleDelayRateLimiter {
  constructor(maxRequests = 5, windowMs = 1000) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
    this.minDelayMs = Math.ceil(windowMs / maxRequests);
    this.lastRequestAt = 0;
  }

  async batchProcess(items, processFn, options = {}) {
    const {
      onProgress = null,
      continueOnError = true
    } = options;

    const results = [];
    const errors = [];

    for (let i = 0; i < items.length; i++) {
      try {
        const now = Date.now();
        const waitTime = this.minDelayMs - (now - this.lastRequestAt);
        if (waitTime > 0) {
          await sleep(waitTime);
        }
        this.lastRequestAt = Date.now();

        const result = await processFn(items[i], i);
        results.push({ success: true, data: result, index: i });

        if (onProgress) {
          onProgress({
            current: i + 1,
            total: items.length,
            success: results.filter(r => r.success).length,
            failed: errors.length
          });
        }
      } catch (error) {
        errors.push({ error, item: items[i], index: i });
        results.push({ success: false, error, index: i });

        if (onProgress) {
          onProgress({
            current: i + 1,
            total: items.length,
            success: results.filter(r => r.success).length,
            failed: errors.length
          });
        }

        if (!continueOnError) {
          throw error;
        }
      }
    }

    return {
      results,
      errors,
      successCount: results.filter(r => r.success).length,
      errorCount: errors.length
    };
  }
}

let RateLimiter = null;
const rateLimiterReady = import('./rate-limiter.js')
  .then(module => {
    // window is not available in MV3 service workers; module export is the primary path.
    RateLimiter = module.RateLimiter || (typeof window !== 'undefined' ? window.RateLimiter : null);
    console.log('Rate limiter loaded');
  })
  .catch(error => {
    console.warn('Rate limiter import failed; using simple delay limiter:', error);
    RateLimiter = SimpleDelayRateLimiter;
  });

// Bulk clip state for status popup
let bulkClipState = {};
let bulkClipPopupId = null;

// Default settings
const DEFAULT_SETTINGS = {
  saveLocation: 'Obsidian-Clips',
  customDownloadPath: '',  // Legacy setting; absolute paths are not supported by downloads API
  notifications: true,
  trackHistory: true,
  showClippedBadge: true,  // Show indicator when page has been clipped
  useDomainPrefixes: true,  // Add domain prefixes to filenames
  homepageAsBookmark: false,  // Treat homepage URLs as lightweight bookmarks
  domainPrefixRules: [
    { domain: 'x.com', prefix: 'x' },
    { domain: 'twitter.com', prefix: 'x' },
    { domain: 'youtube.com', prefix: 'yt' },
    { domain: 'youtu.be', prefix: 'yt' },
    { domain: 'github.com', prefix: 'gh' },
    { domain: 'wsj.com', prefix: 'wsj' },
    { domain: 'nytimes.com', prefix: 'nyt' },
    { domain: 'substack.com', prefix: 'sub' },
    { domain: 'movieinsider.com', prefix: 'mi' },
    { domain: 'reddit.com', prefix: 'rd' },
    { domain: 'techcrunch.com', prefix: 'tc' },
    { domain: 'venturebeat.com', prefix: 'vb' }
  ],
  autoArchive: false,  // User enables and manages site list
  bypassMedium: false,  // User enables manually
  archiveSites: [       // User-editable list of sites to route through archive.ph
    'nytimes.com',
    'newyorker.com',
    'washingtonpost.com',
    'ft.com',
    'wsj.com',
    'forbes.com',
    'economist.com',
    'bloomberg.com',
    'theatlantic.com',
    'wired.com',
    'theinformation.com',
    'barrons.com',
    'telegraph.co.uk',
    'thetimes.co.uk',
    'foreignpolicy.com',
    'hbr.org',
    'scientificamerican.com',
    'newscientist.com',
    'businessinsider.com',
    'visualcapitalist.com',
    'seekingalpha.com'
  ],
  actualDownloadPath: null,  // Will be detected on first download
  lastDownloadId: null,
  twitterBookmarkSync: {
    enabled: false,
    autoSyncInterval: 30,  // Minutes
    syncedTweetIds: [],
    lastSyncTimestamp: null,
    totalBookmarksFound: 0,
    totalNewlySynced: 0,
    syncInProgress: false,
    lastError: null
  }
};

function normalizeDownloadFolder(folder) {
  const value = typeof folder === 'string'
    ? folder.trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/')
    : '';

  if (
    !value ||
    value.startsWith('/') ||
    value.startsWith('~') ||
    /^[A-Za-z]:\//.test(value) ||
    value.split('/').includes('..')
  ) {
    return DEFAULT_SETTINGS.saveLocation;
  }

  return value.replace(/^\/+|\/+$/g, '') || DEFAULT_SETTINGS.saveLocation;
}

async function migrateDownloadSettings() {
  const result = await chrome.storage.local.get(['settings']);
  const existingSettings = result.settings || {};
  const settings = {
    ...DEFAULT_SETTINGS,
    ...existingSettings,
    saveLocation: normalizeDownloadFolder(existingSettings.saveLocation),
    customDownloadPath: ''
  };

  if (existingSettings.twitterBookmarkSync) {
    settings.twitterBookmarkSync = {
      ...DEFAULT_SETTINGS.twitterBookmarkSync,
      ...existingSettings.twitterBookmarkSync
    };
  }

  const needsMigration =
    settings.saveLocation !== existingSettings.saveLocation ||
    Boolean(existingSettings.customDownloadPath);

  if (needsMigration) {
    await chrome.storage.local.set({
      settings,
      clipperDownloadPath: null
    });
    console.log('Normalized download settings for automatic saving:', settings.saveLocation);
  }

  return settings;
}

// Initialize extension
chrome.runtime.onInstalled.addListener(() => {
  console.log('Extension installed/updated');

  // Merge existing settings with defaults (ensures new properties are added)
  chrome.storage.local.get(['settings'], (result) => {
    const existingSettings = result.settings || {};
    // Merge defaults with existing settings (existing values take precedence)
    const mergedSettings = { ...DEFAULT_SETTINGS, ...existingSettings };

    // Ensure nested objects are also merged
    if (existingSettings.twitterBookmarkSync) {
      mergedSettings.twitterBookmarkSync = {
        ...DEFAULT_SETTINGS.twitterBookmarkSync,
        ...existingSettings.twitterBookmarkSync
      };
    }

    mergedSettings.saveLocation = normalizeDownloadFolder(mergedSettings.saveLocation);
    mergedSettings.customDownloadPath = '';

    chrome.storage.local.set({ settings: mergedSettings, clipperDownloadPath: null }, () => {
      console.log('Settings initialized/updated:', mergedSettings);
      // Set up Twitter auto-sync alarm if enabled
      setupAutoSyncAlarm();
    });
  });
});

// Also set up alarm when service worker starts (in case it was terminated)
chrome.runtime.onStartup.addListener(() => {
  console.log('Service worker started - setting up alarms');
  setupAutoSyncAlarm();
});

// Ensure alarms are set up immediately when service worker loads
// This handles the case where the worker was terminated and restarted
(async function initializeServiceWorker() {
  console.log('Service worker initializing...');

  try {
    // 1. Normalize legacy absolute download paths.
    await migrateDownloadSettings();

    // 2. Check and set up alarms
    const alarm = await chrome.alarms.get('twitterBookmarkAutoSync');
    if (!alarm) {
      console.log('No existing alarm found, setting up auto-sync alarm...');
      await setupAutoSyncAlarm();
    } else {
      console.log('Existing alarm found:', alarm);
    }

    // 3. Clear any stale sync locks (if service worker was terminated during sync)
    const result = await chrome.storage.local.get(['settings']);
    const settings = result.settings || {};
    const syncSettings = settings.twitterBookmarkSync;

    if (syncSettings?.syncInProgress) {
      const lockTime = syncSettings.syncLockTimestamp ? new Date(syncSettings.syncLockTimestamp).getTime() : 0;
      const fiveMinutesAgo = Date.now() - (5 * 60 * 1000);

      if (lockTime < fiveMinutesAgo) {
        console.warn('Clearing stale sync lock from previous session');
        syncSettings.syncInProgress = false;
        syncSettings.syncLockTimestamp = null;
        settings.twitterBookmarkSync = syncSettings;
        await chrome.storage.local.set({ settings });
      }
    }

    // 4. Clear overly old persisted sync progress (prevents resuming days later)
    const progressResult = await chrome.storage.local.get(['twitterBookmarkSyncProgress']);
    const progress = progressResult.twitterBookmarkSyncProgress;
    if (progress?.pendingTweetIds?.length) {
      const startedAt = progress.queuedAt || progress.startedAt || progress.createdAt;
      if (startedAt) {
        const ageMs = Date.now() - new Date(startedAt).getTime();
        if (ageMs > (24 * 60 * 60 * 1000)) {
          console.warn('Clearing old persisted Twitter sync progress');
          await chrome.storage.local.remove(['twitterBookmarkSyncProgress']);
        }
      }
    }
  } catch (e) {
    console.warn('Failed during service worker initialization:', e);
  }
})();

// Listen for clip requests from content script
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  console.log('Message received:', message.type);

  if (message.type === 'CONTENT_EXTRACTED') {
    const tabId = sender.tab?.id;

    if (tabId && (message.data?.source === 'perplexity' || isPerplexitySite(sender.tab?.url || ''))) {
      clearPerplexityFallback(tabId);
    }

    // Check if this is a pending extraction from archive/medium/bookmark-sync handler
    if (tabId && pendingExtractions.has(tabId)) {
      const pending = pendingExtractions.get(tabId);
      // Use the original URL instead of archive.ph/freedium URL
      if (pending.originalUrl) {
        message.data.url = pending.originalUrl;
      }
      pending.resolve(message.data);
      // Don't also call handleContentExtracted — the caller will handle it
      sendResponse({ success: true, handled: 'pending-extraction' });
      return true;
    }

    handleContentExtracted(message.data, sender.tab)
      .then(result => sendResponse({ success: true, ...result }))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true; // Keep channel open for async response
  }

  if (message.type === 'GET_SETTINGS') {
    chrome.storage.local.get(['settings'], (result) => {
      sendResponse(result.settings || DEFAULT_SETTINGS);
    });
    return true;
  }

  if (message.type === 'SYNC_TWITTER_BOOKMARKS') {
    handleTwitterBookmarkSync()
      .then(result => sendResponse({ success: true, ...result }))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (message.type === 'BOOKMARKS_SCRAPED') {
    handleBookmarksScraped(message.data)
      .then(result => sendResponse({ success: true, ...result }))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (message.type === 'BOOKMARKS_SCRAPE_FAILED') {
    console.error('Bookmark scrape failed:', message.error);

    (async () => {
      try {
        // Clean up tab if it exists
        if (bookmarkSyncTabId) {
          try {
            await chrome.tabs.remove(bookmarkSyncTabId);
          } catch (e) {
            console.warn('Failed to close bookmark tab after scrape failure:', e);
          }
          bookmarkSyncTabId = null;
        }

        // Unlock sync + stop keepalive
        await updateSyncStatus({ syncInProgress: false, syncLockTimestamp: null });

        // Clear any partially stored progress
        await clearTwitterSyncProgress();
      } catch (e) {
        console.warn('Cleanup after BOOKMARKS_SCRAPE_FAILED failed:', e);
      }

      showNotification('Bookmark Sync Failed', message.error, 'icons/icon48.png');
      sendResponse({ success: false, error: message.error });
    })();

    return true;
  }

  if (message.type === 'BOOKMARK_SCRAPE_PROGRESS') {
    console.log('Scrape progress:', message.data);
    if (Number.isFinite(message.data?.tweetsFound)) {
      updateSyncStatus({
        totalBookmarksFound: message.data.tweetsFound,
        syncInProgress: true
      }).catch(error => console.warn('Could not persist scrape progress:', error));
    }
    sendResponse({ success: true });
    return true;
  }

  // Debug: Track when Twitter handler is loaded
  if (message.type === 'TWITTER_HANDLER_LOADED') {
    console.log('🐦 Twitter handler loaded in tab', sender.tab?.id, 'for URL:', message.url);
    sendResponse({ success: true });
    return true;
  }

  if (message.type === 'UPDATE_TWITTER_SYNC_SETTINGS') {
    updateTwitterSyncSettings(message.data)
      .then(() => sendResponse({ success: true }))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (message.type === 'RESET_TWITTER_SYNC_TRACKING') {
    resetTwitterSyncTracking()
      .then(() => sendResponse({ success: true }))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (message.type === 'SHOW_DOWNLOAD_LOCATION') {
    chrome.storage.local.get(['settings'], (result) => {
      const downloadId = result.settings?.lastDownloadId;
      if (!downloadId) {
        chrome.downloads.showDefaultFolder();
        sendResponse({ success: true, fallback: true });
        return;
      }

      chrome.downloads.show(downloadId, () => {
        if (chrome.runtime.lastError) {
          chrome.downloads.showDefaultFolder();
          sendResponse({ success: true, fallback: true });
          return;
        }
        sendResponse({ success: true });
      });
    });
    return true;
  }

  if (message.type === 'BULK_CLIP_TABS') {
    handleBulkClipTabs(message.windowId)
      .then(result => sendResponse({ success: true, ...result }))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (message.type === 'GET_BULK_CLIP_STATE') {
    sendResponse({ state: bulkClipState });
    return true;
  }

  // Handle Perplexity status updates
  if (message.type === 'PERPLEXITY_STATUS') {
    console.log('Perplexity status:', message.status);
    if (sender.tab?.id) {
      clearPerplexityFallback(sender.tab.id);
    }
    if (message.status === 'download_triggered') {
      showNotification(
        'Perplexity Export',
        'Download triggered - check your Downloads folder.',
        'icons/icon48.png'
      );
    }
    sendResponse({ success: true });
    return true;
  }

  // Handle clip errors from handlers
  if (message.type === 'CLIP_ERROR') {
    console.error('Clip error:', message.error);
    if (sender.tab?.id && isPerplexitySite(sender.tab?.url || '')) {
      clearPerplexityFallback(sender.tab.id);
    }
    showNotification('Clipping Failed', message.error, 'icons/icon48.png');
    sendResponse({ success: false, error: message.error });
    return true;
  }

  // Handle re-clip request from history page
  if (message.type === 'CLIP_TAB') {
    const tabId = message.tabId;
    if (tabId) {
      chrome.tabs.get(tabId, (tab) => {
        if (chrome.runtime.lastError) {
          console.error('Failed to get tab:', chrome.runtime.lastError);
          sendResponse({ success: false, error: chrome.runtime.lastError.message });
          return;
        }
        console.log('Re-clipping tab:', tab.url);
        getSettings()
          .then(settings => clipTabSmart(tab, settings))
          .then(() => sendResponse({ success: true }))
          .catch(error => {
            console.error('Re-clip failed:', error);
            sendResponse({ success: false, error: error.message });
          });
      });
    } else {
      sendResponse({ success: false, error: 'No tab ID provided' });
    }
    return true;
  }
});

// Handle extracted content
async function handleContentExtracted(data, tab) {
  console.log('Processing content from:', data.url);

  try {
    // Check for duplicate URL (clipped within last 24 hours)
    const duplicateInfo = await checkForDuplicateUrl(data.url);
    if (duplicateInfo.isDuplicate) {
      console.log('Duplicate URL detected:', data.url);

      // Show badge on extension icon (async, don't block)
      const tabId = tab?.id || null;
      showDuplicateBadge(tabId).catch(() => {});

      // Also show notification
      showNotification(
        'Already Clipped',
        `This URL was clipped ${duplicateInfo.timeAgo}. Clipping again...`,
        'icons/icon48.png'
      );
    }

    // Clean up YouTube content if applicable
    const cleanedData = cleanYouTubeContent(data);
    const normalizedData = normalizeContent(cleanedData);

    // Get settings
    const settings = await getSettings();
    const classifiedData = applyClipClassification(normalizedData, settings);

    if (isLikelyTwitterLoginGate(classifiedData)) {
      throw new Error('Twitter/X login required. Please log in and try again.');
    }

    // Create markdown content
    const markdown = createMarkdown(classifiedData);

    // Create filename
    const filename = createFilename(classifiedData, settings);

    // Download file
    const saved = await downloadFile(markdown, filename, settings.saveLocation);

    // Log to history
    await logToHistory({
      url: classifiedData.url,
      title: classifiedData.title,
      filename: saved.filename,
      timestamp: new Date().toISOString(),
      status: 'success',
      downloadId: saved.id
    });

    // Show notification
    if (settings.notifications) {
      showNotification('Clipped Successfully', `Saved: ${data.title}`, 'icons/icon48.png');
    }

    // Show clipped badge on this tab (replaces any duplicate badge, async don't block)
    if (tab?.id) {
      showClippedBadge(tab.id).catch(() => {});
    }

    return { filename: saved.filename, downloadId: saved.id };

  } catch (error) {
    console.error('Clipping failed:', error);

    // Log failure to history (use data as fallback since classifiedData may not exist)
    await logToHistory({
      url: data?.url || 'unknown',
      title: data?.title || 'unknown',
      timestamp: new Date().toISOString(),
      status: 'failed',
      error: error.message
    });

    // Show error notification
    showNotification('Clipping Failed', error.message, 'icons/icon48.png');

    throw error;
  }
}

// Post-process YouTube content to clean up transcripts and fix duplicates
function cleanYouTubeContent(data) {
  if (!data.url?.includes('youtube.com') && !data.url?.includes('youtu.be')) {
    return data;
  }

  let content = data.content || '';

  // Remove timestamp patterns from transcript: [0:00], [1:23], **[0:00]**, etc.
  content = content.replace(/\*?\*?\[?\d{1,2}:\d{2}(?::\d{2})?\]?\*?\*?\s*/g, '');

  // Remove duplicate Description sections (keep only the first one)
  const descriptionMatches = content.match(/## Description\n\n[\s\S]*?(?=\n## |\n---|\n$)/g);
  if (descriptionMatches && descriptionMatches.length > 1) {
    // Keep only the first description section
    for (let i = 1; i < descriptionMatches.length; i++) {
      content = content.replace(descriptionMatches[i], '');
    }
  }

  // Clean up Transcript section - convert to flowing paragraph text
  const transcriptMatch = content.match(/## Transcript\n\n([\s\S]*?)(?=\n## |\n---\n|$)/);
  if (transcriptMatch) {
    let transcript = transcriptMatch[1];

    // Remove any remaining timestamp-like patterns
    transcript = transcript.replace(/\*?\*?\[?\d{1,2}:\d{2}(?::\d{2})?\]?\*?\*?\s*/g, '');

    // Remove excessive newlines and normalize to paragraph text
    transcript = transcript
      .replace(/\n{3,}/g, '\n\n')  // Max 2 newlines
      .replace(/\n\n/g, ' ')       // Convert double newlines to spaces
      .replace(/\n/g, ' ')         // Convert single newlines to spaces
      .replace(/\s{2,}/g, ' ')     // Normalize multiple spaces
      .trim();

    // Replace the transcript section with cleaned version
    content = content.replace(
      /## Transcript\n\n[\s\S]*?(?=\n## |\n---\n|$)/,
      `## Transcript\n\n${transcript}\n\n`
    );
  }

  // Remove empty sections
  content = content.replace(/## \w+\n\n(?=## |---)/g, '');

  // Clean up multiple consecutive separators
  content = content.replace(/(---\n\n){2,}/g, '---\n\n');

  return { ...data, content };
}

function normalizeContent(data) {
  if (!data || typeof data !== 'object') {
    return data;
  }

  const normalized = { ...data };

  if (normalized.url && isTwitterSite(normalized.url) && typeof normalized.content === 'string') {
    normalized.content = stripNestedFrontmatter(normalized.content);
    normalized.url = normalizeTwitterUrl(normalized.url);
  }

  if (typeof normalized.content === 'string' && normalized.title) {
    normalized.content = stripDuplicateTitle(normalized.content, normalized.title);
  }

  if (normalized.authorHandle) {
    normalized.authorHandle = normalizeHandle(normalized.authorHandle);
  } else if (normalized.author_handle) {
    normalized.authorHandle = normalizeHandle(normalized.author_handle);
  }

  return normalized;
}

function applyClipClassification(data, settings) {
  if (!data || typeof data !== 'object') {
    return data;
  }

  const clipKind = detectClipKind(data, settings);
  const tags = buildTags(data, clipKind);

  const classified = {
    ...data,
    clip_kind: clipKind,
    tags
  };

  if (!classified.type) {
    classified.type = clipKind;
  }

  return classified;
}

function detectClipKind(data, settings) {
  if (data.type === 'tweet' || data.source === 'twitter') {
    return 'tweet';
  }

  if (data.selectionOnly) {
    return 'selection';
  }

  if (data.imageOnly) {
    return 'image';
  }

  if (isYouTubeSite(data.url || '')) {
    return 'video';
  }

  if (isGitHubRepoUrl(data.url || '')) {
    return 'repo';
  }

  if (isNewsDomain(data.url || '', settings)) {
    return 'news';
  }

  if (settings?.homepageAsBookmark && isLikelyHomepageUrl(data.url || '')) {
    return 'bookmark';
  }

  return 'article';
}

function buildTags(data, clipKind) {
  const tags = new Set();

  if (clipKind === 'bookmark') {
    tags.add('clipping/bookmark');
  } else {
    tags.add('clipping/web');
  }

  if (clipKind === 'news') {
    tags.add('clipping/news');
  }

  if (clipKind === 'repo') {
    tags.add('clipping/github');
  }

  if (clipKind === 'video') {
    tags.add('clipping/youtube');
  }

  if (clipKind !== 'bookmark') {
    tags.add('to-process');
  }

  if (Array.isArray(data.tags)) {
    data.tags.forEach(tag => tags.add(tag));
  }

  return Array.from(tags);
}

function isNewsDomain(url, settings) {
  const domain = getDomainFromUrl(url);
  if (!domain) {
    return false;
  }
  const sites = settings?.archiveSites || DEFAULT_SETTINGS.archiveSites || [];
  return sites.some(site => domain === site || domain.endsWith(`.${site}`));
}

function isLikelyHomepageUrl(url) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const path = parsed.pathname || '/';
    const normalized = path.replace(/\/+$/, '/') || '/';
    const homepagePaths = ['/', '/home', '/index.html', '/index.htm'];
    if (!homepagePaths.includes(normalized.toLowerCase())) {
      return false;
    }
    if (!parsed.search) {
      return true;
    }
    const allowedParams = new Set([
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_term',
      'utm_content',
      'ref',
      'source'
    ]);
    for (const key of parsed.searchParams.keys()) {
      if (!allowedParams.has(key)) {
        return false;
      }
    }
    return true;
  } catch (error) {
    return false;
  }
}

function stripDuplicateTitle(content, title) {
  const trimmed = content.trimStart();
  const header = `# ${title}`;
  if (trimmed.startsWith(header)) {
    return trimmed.slice(header.length).trimStart();
  }
  return content;
}

function stripNestedFrontmatter(content) {
  if (!content || typeof content !== 'string') {
    return content;
  }

  if (!content.startsWith('---\n')) {
    return content;
  }

  const endIndex = content.indexOf('\n---', 4);
  if (endIndex === -1) {
    return content;
  }

  const after = content.slice(endIndex + 4);
  return after.trimStart();
}

function normalizeTwitterUrl(url) {
  if (!url) return url;

  try {
    const parsed = new URL(url);
    if (parsed.hostname === 'twitter.com' || parsed.hostname.endsWith('.twitter.com')) {
      parsed.hostname = 'x.com';
    }
    return parsed.toString();
  } catch (error) {
    return url;
  }
}

function isLikelyTwitterLoginGate(data) {
  if (!data?.url || !isTwitterSite(data.url) || data.type === 'tweet') {
    return false;
  }

  const content = (data.content || '').toLowerCase();
  const stats = calculateReadingStats(content);

  const hasGateText =
    content.includes('terms of service') &&
    content.includes('privacy policy') &&
    content.includes('cookie policy');

  if (hasGateText && stats.wordCount < 50) {
    return true;
  }

  if ((data.title || '').toLowerCase() === 'untitled' && stats.wordCount < 30) {
    return true;
  }

  if (content.includes('x corp') && stats.wordCount < 50) {
    return true;
  }

  return false;
}

// Create markdown content
function createMarkdown(data) {
  if (data.type === 'tweet') {
    return createTweetMarkdown(data);
  }

  if (data.clip_kind === 'bookmark') {
    return createBookmarkMarkdown(data);
  }

  const date = new Date().toISOString().split('T')[0];
  const now = new Date().toLocaleString();

  // Calculate reading stats
  const stats = calculateReadingStats(data.content);

  // Determine content type
  const contentType = data.type || (data.selectionOnly ? 'selection' :
                      data.imageOnly ? 'image' :
                      isYouTubeSite(data.url || '') ? 'video' :
                      'article');

  const source = data.source || 'web-clip';
  const clipKind = data.clip_kind || contentType;
  const tags = Array.isArray(data.tags) ? data.tags : buildTags(data, clipKind);
  const tagsBlock = tags.map(tag => `  - ${tag}`).join('\n');

  const frontmatter = `---
title: "${escapeQuotes(data.title)}"
source: ${source}
url: "${data.url}"
date_saved: ${date}
date_published: ${data.published || ''}
author: ${data.author ? JSON.stringify(data.author) : '[]'}
type: ${contentType}
clip_kind: ${clipKind}
word_count: ${stats.wordCount}
reading_time: ${stats.readingTime}
tags:
${tagsBlock}
---

`;

  const body = `# ${data.title}

**URL:** ${data.url}
**Saved:** ${now}
${stats.wordCount > 0 ? `**Words:** ${stats.wordCount} (~${stats.readingTime} min read)\n` : ''}
${data.description ? `**Description:** ${data.description}\n\n` : ''}${data.author ? `**Author:** ${Array.isArray(data.author) ? data.author.join(', ') : data.author}\n\n` : ''}---

${data.content}

---

## Notes

<!-- Add your thoughts here -->
`;

  return frontmatter + body;
}

function createTweetMarkdown(data) {
  const dateSaved = new Date().toISOString().split('T')[0];
  const authorName = Array.isArray(data.author) ? data.author[0] : data.author;
  const author = authorName || 'Unknown';
  const handle = normalizeHandle(data.authorHandle || data.author_handle);
  const tweetId = data.tweetId || extractTweetIdFromUrl(data.url);
  const url = normalizeTwitterUrl(data.url);
  const published = data.published || '';
  const datePublished = published ? published.split('T')[0] : '';
  const likes = Number.isFinite(data.likes) ? data.likes : 0;
  const retweets = Number.isFinite(data.retweets) ? data.retweets : 0;
  const repliesCount = Number.isFinite(data.repliesCount)
    ? data.repliesCount
    : (typeof data.replies === 'number' ? data.replies : 0);
  const mediaUrls = data.mediaUrls || data.media_urls || [];
  const replies = Array.isArray(data.replies) ? data.replies : [];

  const lines = [
    '---',
    `title: "Tweet by ${escapeQuotes(author)}"`,
    'source: twitter',
    `url: "${url}"`,
    `author: "${escapeQuotes(author)}"`,
    `author_handle: "${escapeQuotes(handle)}"`,
    `date_saved: ${dateSaved}`,
    `date_published: ${datePublished}`,
    'type: tweet',
    'clip_kind: tweet',
    `tweet_id: "${tweetId || ''}"`,
    `likes: ${likes}`,
    `retweets: ${retweets}`,
    `replies: ${repliesCount}`,
    'tags:',
    '  - clipping/twitter',
    '  - social-media',
    'related:',
    `  - "[[${escapeQuotes(author)}]]"`,
    '---',
    '',
    `# Tweet by ${author}`,
    '',
    `**Author:** [[${author}]] (${handle})`,
    published ? `**Published:** ${new Date(published).toLocaleString()}` : '**Published:**',
    `**URL:** ${url}`,
    '',
    '## Tweet',
    '',
    data.content ? `> ${data.content.split('\n').join('\n> ')}` : '> (No tweet text captured)',
    '',
    '**Engagement:**',
    `- 💬 ${Number(repliesCount).toLocaleString()} replies`,
    `- 🔁 ${Number(retweets).toLocaleString()} reposts`,
    `- ❤️ ${Number(likes).toLocaleString()} likes`,
    ''
  ];

  if (mediaUrls.length > 0) {
    lines.push('## Media', '');
    mediaUrls.forEach((mediaUrl, index) => {
      lines.push(`![Image ${index + 1}](${mediaUrl})`, '');
    });
  }

  if (replies.length > 0) {
    lines.push('## Top Replies', '');
    replies.forEach((reply, index) => {
      const replyHandle = normalizeHandle(reply.authorHandle || reply.author_handle);
      lines.push(
        `### ${index + 1}. ${reply.author} (${replyHandle})`,
        '',
        reply.content ? `> ${reply.content.split('\n').join('\n> ')}` : '> (No reply text captured)',
        '',
        `**Engagement:** ${Number(reply.likes || 0).toLocaleString()} likes, ${Number(reply.retweets || 0).toLocaleString()} reposts`,
        '',
        '---',
        ''
      );
    });
  }

  lines.push('## Notes', '', '<!-- Add your thoughts here -->', '');

  return lines.join('\n');
}

function createBookmarkMarkdown(data) {
  const dateSaved = new Date().toISOString().split('T')[0];
  const now = new Date().toLocaleString();
  const clipKind = data.clip_kind || 'bookmark';
  const tags = Array.isArray(data.tags) ? data.tags : buildTags(data, clipKind);
  const tagsBlock = tags.map(tag => `  - ${tag}`).join('\n');
  const source = data.source || 'web-clip';

  const frontmatter = `---
title: "${escapeQuotes(data.title)}"
source: ${source}
url: "${data.url}"
date_saved: ${dateSaved}
date_published: ${data.published || ''}
author: ${data.author ? JSON.stringify(data.author) : '[]'}
type: bookmark
clip_kind: bookmark
word_count: 0
reading_time: 0
tags:
${tagsBlock}
---

`;

  const bodyLines = [
    `# ${data.title}`,
    '',
    `**URL:** ${data.url}`,
    `**Saved:** ${now}`,
    data.siteName ? `**Site:** ${data.siteName}` : '',
    data.description ? `**Description:** ${data.description}` : '',
    '',
    '---',
    '',
    '## Notes',
    '',
    '<!-- Add your thoughts here -->',
    ''
  ];

  return frontmatter + bodyLines.filter(Boolean).join('\n');
}

// Calculate word count and reading time
function calculateReadingStats(content) {
  if (!content || typeof content !== 'string') {
    return { wordCount: 0, readingTime: 0 };
  }

  // Remove markdown syntax for accurate word count
  const plainText = content
    .replace(/```[\s\S]*?```/g, '') // Remove code blocks
    .replace(/`[^`]+`/g, '') // Remove inline code
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1') // Extract link text
    .replace(/[#*_~`]/g, '') // Remove markdown formatting
    .replace(/\s+/g, ' ') // Normalize whitespace
    .trim();

  const wordCount = plainText.split(/\s+/).filter(word => word.length > 0).length;

  if (!wordCount) {
    return { wordCount: 0, readingTime: 0 };
  }

  // Average reading speed: 200 words per minute
  const readingTime = Math.ceil(wordCount / 200);

  return {
    wordCount,
    readingTime
  };
}

function getFilenamePrefix(data, settings) {
  if (!settings?.useDomainPrefixes) {
    return '';
  }

  const rules = settings.domainPrefixRules || DEFAULT_SETTINGS.domainPrefixRules || [];
  const domain = getDomainFromUrl(data?.url);
  if (domain) {
    for (const rule of rules) {
      if (!rule?.domain || !rule?.prefix) {
        continue;
      }
      const ruleDomain = rule.domain.toLowerCase();
      if (domain === ruleDomain || domain.endsWith(`.${ruleDomain}`)) {
        return normalizePrefix(rule.prefix);
      }
    }
  }

  if (data?.type === 'tweet') {
    return 'x';
  }

  if (isYouTubeSite(data?.url || '')) {
    return 'yt';
  }

  if (isGitHubRepoUrl(data?.url || '')) {
    return 'gh';
  }

  return '';
}

function buildFilenameSlug(data) {
  if (data?.type === 'tweet') {
    return truncateSlug(buildTweetSlug(data), 60);
  }

  if (isGitHubRepoUrl(data?.url || '')) {
    const repoSlug = extractGitHubSlug(data.url);
    if (repoSlug) {
      return truncateSlug(repoSlug, 60);
    }
  }

  if (isYouTubeSite(data?.url || '')) {
    const titleSlug = slugify(data?.title || '');
    const videoId = extractYouTubeId(data?.url || '');
    if (videoId && titleSlug) {
      return truncateSlug(`${titleSlug}-${videoId}`, 60);
    }
    if (titleSlug) {
      return truncateSlug(titleSlug, 60);
    }
  }

  return truncateSlug(slugify(data?.title || ''), 60);
}

function buildTweetSlug(data) {
  const handle = normalizeHandleForSlug(data?.authorHandle || data?.author_handle || (Array.isArray(data?.author) ? data.author[0] : data?.author));
  const tweetId = data?.tweetId || extractTweetIdFromUrl(data?.url || '');

  if (handle && tweetId) {
    return `${handle}-${tweetId}`;
  }

  if (handle) {
    return handle;
  }

  const snippet = extractContentSnippet(data?.content || '');
  return snippet || 'tweet';
}

function extractContentSnippet(content, maxWords = 8) {
  if (!content) {
    return '';
  }
  const words = content.replace(/\s+/g, ' ').trim().split(' ').slice(0, maxWords);
  return slugify(words.join(' '));
}

function extractTweetIdFromUrl(url) {
  if (!url) return '';
  const match = url.match(/\/status\/(\d+)/);
  return match ? match[1] : '';
}

function extractYouTubeId(url) {
  if (!url) return '';
  const match = url.match(/[?&]v=([^&]+)/) ||
    url.match(/youtu\.be\/([^?]+)/) ||
    url.match(/\/shorts\/([^?]+)/);
  return match ? match[1] : '';
}

function isGitHubRepoUrl(url) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (!parsed.hostname.includes('github.com')) {
      return false;
    }
    const parts = parsed.pathname.split('/').filter(Boolean);
    return parts.length >= 2;
  } catch (error) {
    return false;
  }
}

function extractGitHubSlug(url) {
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0]}-${parts[1]}`.toLowerCase();
    }
  } catch (error) {
    return '';
  }
  return '';
}

function getDomainFromUrl(url) {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    return parsed.hostname.toLowerCase().replace(/^www\./, '');
  } catch (error) {
    return '';
  }
}

function normalizePrefix(prefix) {
  return String(prefix || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function normalizeHandle(handle) {
  if (!handle) {
    return '@unknown';
  }
  const trimmed = String(handle).trim();
  if (!trimmed) {
    return '@unknown';
  }
  return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
}

function normalizeHandleForSlug(handle) {
  if (!handle) {
    return '';
  }
  return String(handle).replace('@', '').trim().toLowerCase();
}

function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function truncateSlug(slug, maxLength) {
  const safe = slug || '';
  if (safe.length <= maxLength) {
    return safe;
  }
  return safe.substring(0, maxLength).replace(/-+$/g, '');
}

// Create filename from content and domain rules
function createFilename(data, settings) {
  const date = new Date().toISOString().split('T')[0];
  const prefix = getFilenamePrefix(data, settings);
  const slug = buildFilenameSlug(data);
  const prefixPart = prefix ? `${prefix}-` : '';
  const safeSlug = slug || 'untitled';

  return `${date}--${prefixPart}${safeSlug}.md`;
}

// Download file using Chrome downloads API
// The download ID confirms acceptance only. Subscribe before querying so even
// tiny Markdown files that finish before the callback are accounted for.
function waitForDownload(id) {
  return new Promise((resolve, reject) => {
    let settled = false;
    // Recheck long downloads even if the worker misses a state transition.
    const poll = setInterval(check, 10000);
    // A paused download may still finish. Keep it pending until Chrome reports
    // a terminal state so a retry cannot race the original file.
    function finish(error, item) {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      chrome.downloads.onChanged.removeListener(onChange);
      if (error) reject(error);
      else resolve(item);
    }
    async function check() {
      try {
        const [item] = await chrome.downloads.search({ id });
        if (!item || item.state === 'interrupted' || (item.state === 'complete' && item.exists === false)) {
          finish(new Error('Download interrupted or removed.'));
        }
        else if (item.state === 'complete') finish(null, item);
      } catch (error) { finish(error); }
    }
    function onChange(delta) {
      if (delta.id !== id) return;
      if (delta.state?.current === 'interrupted') finish(new Error('Download interrupted.'));
      if (delta.state?.current === 'complete') check();
    }
    chrome.downloads.onChanged.addListener(onChange);
    check();
  });
}

async function downloadFile(content, filename, folder) {
  const safeFolder = normalizeDownloadFolder(folder);
  const id = await new Promise((resolve, reject) => {
    chrome.downloads.download({
      url: 'data:text/markdown;charset=utf-8,' + encodeURIComponent(content),
      filename: safeFolder + '/' + filename,
      conflictAction: 'uniquify'
    }, downloadId => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else if (!Number.isInteger(downloadId)) reject(new Error('Download not accepted.'));
      else resolve(downloadId);
    });
  });
  const item = await waitForDownload(id);
  // Location hints are optional. A failed hint write must not retry a saved file.
  try {
    const settings = await getSettings();
    if (settings.saveLocation === safeFolder) {
      const path = item.filename || '';
      const dir = path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'), 0)) || null;
      settings.actualDownloadPath = dir;
      settings.lastDownloadId = id;
      await chrome.storage.local.set({ settings, clipperDownloadPath: dir });
    }
  } catch (error) {
    console.warn('Could not update download location:', error.message);
  }
  return { id, filename: item.filename?.split(/[\\/]/).pop() || filename };
}

// Log clip to history
async function logToHistory(clipData) {
  return new Promise((resolve) => {
    chrome.storage.local.get(['clippingHistory'], (result) => {
      const history = result.clippingHistory || [];

      // Add to beginning of array
      history.unshift(clipData);

      // Keep last 2000 clips (increased from 500)
      if (history.length > 2000) {
        history.length = 2000;
      }

      chrome.storage.local.set({ clippingHistory: history }, () => {
        console.log('Logged to history:', clipData.title);
        resolve();
      });
    });
  });
}

// Check if URL was recently clipped (within last 24 hours)
async function checkForDuplicateUrl(url) {
  return new Promise((resolve) => {
    chrome.storage.local.get(['clippingHistory'], (result) => {
      const history = result.clippingHistory || [];
      const twentyFourHoursAgo = Date.now() - (24 * 60 * 60 * 1000);

      // Normalize URL for comparison (remove tracking params, trailing slash, www)
      const normalizeUrl = (u) => {
        // Handle undefined/null/empty URLs
        if (!u || typeof u !== 'string') return '';
        try {
          const parsed = new URL(u);

          // Remove tracking/marketing parameters
          const trackingParams = [
            // UTM parameters
            'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
            'utm_id', 'utm_source_platform', 'utm_creative_format', 'utm_marketing_tactic',
            // Facebook/Meta
            'fbclid', 'fb_action_ids', 'fb_action_types', 'fb_source', 'fb_ref',
            // Google
            'gclid', 'gclsrc', 'dclid', 'gbraid', 'wbraid',
            // Twitter/X
            'twclid', 's', 't', // Twitter uses 's' and 't' for tracking
            // Microsoft/Bing
            'msclkid',
            // Other common trackers
            'mc_cid', 'mc_eid', // Mailchimp
            'ref', 'ref_src', 'ref_url', // Generic referrer
            '_ga', '_gl', // Google Analytics
            'yclid', // Yandex
            'igshid', // Instagram
            'si', // Spotify/YouTube
            'feature', // YouTube
            'pp', // PayPal
            'trk', 'trkInfo', // LinkedIn
            'sc_campaign', 'sc_channel', 'sc_content', 'sc_medium', 'sc_outcome', 'sc_geo', 'sc_country', // Snapchat
            'vero_id', 'vero_conv', // Vero
            'spm', 'scm', // Alibaba
            '_branch_match_id', // Branch
            'mkt_tok', // Marketo
            'elqTrackId', 'elqTrack', // Eloqua
            'assetType', 'assetId', // Adobe
          ];

          // Remove tracking parameters
          trackingParams.forEach(param => {
            parsed.searchParams.delete(param);
          });

          // Build normalized URL: hostname (without www) + pathname (without trailing slash) + cleaned search params
          const hostname = parsed.hostname.replace(/^www\./, '');
          const pathname = parsed.pathname.replace(/\/$/, '');
          const search = parsed.searchParams.toString();

          let normalized = hostname + pathname;
          if (search) {
            normalized += '?' + search;
          }

          return normalized.toLowerCase();
        } catch {
          return u.toLowerCase();
        }
      };

      const normalizedUrl = normalizeUrl(url);

      // Skip if we couldn't normalize the input URL
      if (!normalizedUrl) {
        resolve({ isDuplicate: false });
        return;
      }

      // Find recent clip of this URL
      const recentClip = history.find(clip => {
        if (clip.status !== 'success') return false;
        if (!clip.url) return false; // Skip clips without URL
        const clipTime = new Date(clip.timestamp).getTime();
        if (clipTime < twentyFourHoursAgo) return false;
        const clipNormalized = normalizeUrl(clip.url);
        return clipNormalized && clipNormalized === normalizedUrl;
      });

      if (recentClip) {
        const clipTime = new Date(recentClip.timestamp).getTime();
        const timeDiff = Date.now() - clipTime;
        let timeAgo;

        if (timeDiff < 60000) {
          timeAgo = 'just now';
        } else if (timeDiff < 3600000) {
          const minutes = Math.floor(timeDiff / 60000);
          timeAgo = `${minutes} minute${minutes > 1 ? 's' : ''} ago`;
        } else {
          const hours = Math.floor(timeDiff / 3600000);
          timeAgo = `${hours} hour${hours > 1 ? 's' : ''} ago`;
        }

        resolve({ isDuplicate: true, timeAgo, previousClip: recentClip });
      } else {
        resolve({ isDuplicate: false });
      }
    });
  });
}

// Get settings
function getSettings() {
  return new Promise((resolve) => {
    chrome.storage.local.get(['settings'], (result) => {
      const settings = {
        ...DEFAULT_SETTINGS,
        ...(result.settings || {})
      };
      settings.twitterBookmarkSync = {
        ...DEFAULT_SETTINGS.twitterBookmarkSync,
        ...(result.settings?.twitterBookmarkSync || {})
      };
      settings.twitterBookmarkSync.syncedTweetIds = Array.isArray(
        settings.twitterBookmarkSync.syncedTweetIds
      ) ? settings.twitterBookmarkSync.syncedTweetIds : [];
      settings.saveLocation = normalizeDownloadFolder(settings.saveLocation);
      settings.customDownloadPath = '';
      resolve(settings);
    });
  });
}

// Show notification
function showNotification(title, message, iconUrl) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: iconUrl,
    title: title,
    message: message,
    priority: 1
  });
}

// Show badge on extension icon (for duplicates, errors, etc.)
async function showBadge(text, color, tabId = null) {
  console.log('Showing badge:', text, 'color:', color, 'tabId:', tabId);

  // Set badge text and color
  if (tabId && typeof tabId === 'number') {
    // Check if tab still exists before trying to show badge
    try {
      await chrome.tabs.get(tabId);
    } catch (e) {
      // Tab was closed, silently skip
      return;
    }
    // Show badge only on specific tab
    chrome.action.setBadgeText({ text: String(text), tabId: tabId }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: color, tabId: tabId }).catch(() => {});
  } else {
    // Show badge globally (on all tabs)
    chrome.action.setBadgeText({ text: String(text) }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: color }).catch(() => {});
  }

  // Clear badge after 5 seconds
  setTimeout(() => {
    if (tabId && typeof tabId === 'number') {
      chrome.action.setBadgeText({ text: '', tabId: tabId }).catch(() => {});
    } else {
      chrome.action.setBadgeText({ text: '' }).catch(() => {});
    }
  }, 5000);
}

// Show duplicate badge on extension icon
async function showDuplicateBadge(tabId = null) {
  // Use "2x" as badge text (shorter and clearer than "DUP")
  return showBadge('2x', [255, 107, 0, 255], tabId); // Orange badge - RGBA array format
}

// Show "clipped" badge (green checkmark) - persistent until tab changes
async function showClippedBadge(tabId) {
  if (!tabId || typeof tabId !== 'number') return;

  // Check if tab still exists before trying to show badge
  try {
    await chrome.tabs.get(tabId);
  } catch (e) {
    // Tab was closed (common during bookmark sync), silently skip
    return;
  }

  console.log('Showing clipped badge for tab:', tabId);

  // Use a green checkmark to indicate this page was clipped
  chrome.action.setBadgeText({ text: '✓', tabId: tabId }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: [0, 200, 100, 255], tabId: tabId }).catch(() => {}); // Green
}

// Clear badge for a specific tab
function clearBadge(tabId) {
  if (!tabId || typeof tabId !== 'number') return;
  chrome.action.setBadgeText({ text: '', tabId: tabId }).catch(() => {});
}

// Check if URL was clipped (any time in history) and show badge
async function checkAndShowClippedBadge(tabId, url) {
  if (!tabId || !url) return;

  // Skip non-http URLs
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    clearBadge(tabId);
    return;
  }

  try {
    const settings = await getSettings();

    // Check if badge feature is enabled
    if (!settings.showClippedBadge) {
      clearBadge(tabId);
      return;
    }

    const result = await chrome.storage.local.get(['clippingHistory']);
    const history = result.clippingHistory || [];

    // Normalize URL for comparison
    const normalizeUrl = (u) => {
      if (!u || typeof u !== 'string') return '';
      try {
        const parsed = new URL(u);
        const trackingParams = [
          'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
          'utm_id', 'fbclid', 'gclid', 'twclid', 'msclkid', 'ref', 'si', 'feature'
        ];
        trackingParams.forEach(param => parsed.searchParams.delete(param));
        const hostname = parsed.hostname.replace(/^www\./, '');
        const pathname = parsed.pathname.replace(/\/$/, '');
        const search = parsed.searchParams.toString();
        let normalized = hostname + pathname;
        if (search) normalized += '?' + search;
        return normalized.toLowerCase();
      } catch {
        return u.toLowerCase();
      }
    };

    const normalizedUrl = normalizeUrl(url);
    if (!normalizedUrl) {
      clearBadge(tabId);
      return;
    }

    // Check if this URL exists in history (successful clips only)
    const wasClipped = history.some(clip => {
      if (clip.status !== 'success') return false;
      if (!clip.url) return false;
      const clipNormalized = normalizeUrl(clip.url);
      return clipNormalized && clipNormalized === normalizedUrl;
    });

    if (wasClipped) {
      showClippedBadge(tabId);
    } else {
      clearBadge(tabId);
    }
  } catch (e) {
    console.warn('Error checking clipped status:', e);
    clearBadge(tabId);
  }
}

// Listen for tab activation to show clipped badge
chrome.tabs.onActivated.addListener(async (activeInfo) => {
  try {
    const tab = await chrome.tabs.get(activeInfo.tabId);
    if (tab.url) {
      await checkAndShowClippedBadge(activeInfo.tabId, tab.url);
    }
  } catch (e) {
    console.warn('Error in tab activation handler:', e);
  }
});

// Listen for tab URL changes to update clipped badge
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  // Only check when URL changes or page finishes loading
  if (changeInfo.url || changeInfo.status === 'complete') {
    try {
      if (tab.url) {
        await checkAndShowClippedBadge(tabId, tab.url);
      }
    } catch (e) {
      console.warn('Error in tab update handler:', e);
    }
  }
});

// Utility: Escape quotes in strings
function escapeQuotes(str) {
  return str.replace(/"/g, '\\"');
}

// Handle extension icon click
chrome.action.onClicked.addListener(async (tab) => {
  console.log('Extension icon clicked on:', tab?.url);

  const pageError = getClippablePageError(tab?.url);
  if (pageError) {
    console.warn('Cannot clip active page:', pageError, tab?.url);
    showNotification('Cannot clip this page', pageError, 'icons/icon48.png');
    return;
  }

  const settings = await getSettings();

  try {
    // Check if this is a paywalled site that needs archiving
    if (settings.autoArchive && shouldArchive(tab.url, settings.archiveSites)) {
      await handlePaywalledSite(tab);
      return;
    }

    // Check if this is a Medium article that needs bypass
    if (settings.bypassMedium && isMediumSite(tab.url)) {
      await handleMediumArticle(tab);
      return;
    }

    // Check if this is a YouTube video
    if (isYouTubeSite(tab.url)) {
      await handleYouTubeVideo(tab);
      return;
    }

    // Check if this is a Twitter/X page
    if (isTwitterSite(tab.url)) {
      await handleTwitterPage(tab);
      return;
    }

    // Check if this is a Perplexity page
    if (isPerplexitySite(tab.url)) {
      await handlePerplexityPage(tab);
      return;
    }

    // Regular clipping
    await injectContentScript(tab.id);

  } catch (error) {
    console.error('Failed to clip:', error);
    showNotification('Clipping Failed', 'Could not access page content', 'icons/icon48.png');
  }
});

// Helper: Check if URL is a paywalled site
// Helper: Check if URL is in user's archive sites list
function shouldArchive(url, archiveSites) {
  // Use provided list or fallback to default
  const sites = archiveSites || DEFAULT_SETTINGS.archiveSites;
  return sites.some(site => url.includes(site));
}

// Helper: Check if URL is Medium
function isMediumSite(url) {
  const mediumDomains = [
    'medium.com',
    'towardsdatascience.com',
    'betterprogramming.pub',
    'levelup.gitconnected.com',
    'javascript.plainenglish.io',
    'python.plainenglish.io',
    'blog.devgenius.io',
    'uxplanet.org'
  ];
  return mediumDomains.some(domain => url.includes(domain));
}

// Helper: Check if URL is YouTube
function isYouTubeSite(url) {
  return url.includes('youtube.com/watch') ||
         url.includes('youtube.com/shorts') ||
         url.includes('youtu.be/');
}

// Helper: Check if URL is Twitter/X
function isTwitterSite(url) {
  return url.includes('twitter.com/') ||
         url.includes('x.com/');
}

// Helper: Check if URL is Perplexity
function isPerplexitySite(url) {
  return url.includes('perplexity.ai');
}

// Handle Perplexity page clipping
async function handlePerplexityPage(tab) {
  console.log('🔮 Handling Perplexity page:', tab.url);

  // Content script injection is blocked by Chrome policy on perplexity.ai
  // Go directly to the manual clipboard popup
  console.log('🔮 Opening Perplexity manual clip popup...');
  await openPerplexityPopup(tab.url, tab.title);
}

// Open manual clip popup for Perplexity (when content scripts are blocked)
async function openPerplexityPopup(pageUrl, pageTitle) {
  // Pass the original page URL and title as query parameters
  const params = new URLSearchParams({
    url: pageUrl || '',
    title: pageTitle || 'Perplexity Search'
  });
  const popupUrl = chrome.runtime.getURL('perplexity-popup.html') + '?' + params.toString();

  // Create popup window sized to fit content without scrolling
  await chrome.windows.create({
    url: popupUrl,
    type: 'popup',
    width: 480,
    height: 600,
    focused: true
  });
}

// Helper: Inject content script
async function injectContentScript(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const pageError = getClippablePageError(tab?.url);
  if (pageError) {
    throw new Error(pageError);
  }

  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content.js']
  });
  console.log('Content script injected');
}

async function tryInjectScriptFiles(tabId, files, label) {
  try {
    console.log(`Injecting ${label} into tab ${tabId}:`, files);
    const result = await chrome.scripting.executeScript({
      target: { tabId },
      files
    });
    console.log(`${label} injection succeeded:`, result);
    return true;
  } catch (error) {
    const log = /Frame with ID \d+ was removed|frame was removed/i.test(error.message)
      ? console.warn
      : console.error;
    log(`${label} injection interrupted for ${files[0]}: ${error.message}`);
    throw error;
  }
}

async function injectScriptFilesWithNavigationRetry(tabId, files, label) {
  try {
    return await tryInjectScriptFiles(tabId, files, label);
  } catch (error) {
    if (/No tab with id|tab was closed/i.test(error.message)) {
      throw new Error('The page tab was closed before clipping finished.', { cause: error });
    }
    if (!/Frame with ID \d+ was removed|frame was removed/i.test(error.message)) {
      return false;
    }

    // X can replace its main frame during redirects even after a tab reports
    // "complete". Retry the packaged file only after the new frame is ready.
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch (tabError) {
      throw new Error('The page tab was closed before clipping finished.', { cause: tabError });
    }
    const pageError = getClippablePageError(tab.url);
    if (pageError) throw new Error(pageError);
    await waitForTabLoad(tabId);
    try {
      return await tryInjectScriptFiles(tabId, files, `${label} (after navigation)`);
    } catch (retryError) {
      if (/No tab with id|tab was closed|Frame with ID \d+ was removed|frame was removed/i.test(retryError.message)) {
        throw new Error('The page changed or closed while clipping. Please try again after it finishes loading.', { cause: retryError });
      }
      return false;
    }
  }
}

// Track pending extractions by tab ID
const pendingExtractions = new Map();

// CONTENT_EXTRACTED arrives separately from the script injection result.
// Claim it before injecting so only this caller starts and awaits the save.
async function extractForClip(tabId, originalUrl) {
  if (pendingExtractions.has(tabId)) throw new Error('Tab already being clipped.');
  let timer;
  const extracted = new Promise((resolve, reject) => {
    pendingExtractions.set(tabId, { resolve, reject, originalUrl });
    timer = setTimeout(() => reject(new Error('Content extraction timed out.')), 25000);
  });
  const onRemoved = id => {
    if (id === tabId) pendingExtractions.get(id)?.reject(new Error('Tab closed during extraction.'));
  };
  chrome.tabs.onRemoved.addListener(onRemoved);
  try {
    const [data] = await Promise.all([extracted, injectContentScript(tabId)]);
    if (!data?.url) throw new Error('No page returned by the extractor.');
    return data;
  } finally {
    clearTimeout(timer);
    chrome.tabs.onRemoved.removeListener(onRemoved);
    pendingExtractions.delete(tabId);
  }
}
const perplexityFallbackTimers = new Map();

function clearPerplexityFallback(tabId) {
  const timer = perplexityFallbackTimers.get(tabId);
  if (timer) {
    clearTimeout(timer);
    perplexityFallbackTimers.delete(tabId);
  }
}

function schedulePerplexityFallback(tabId, timeoutMs = 12000) {
  clearPerplexityFallback(tabId);

  const timer = setTimeout(async () => {
    perplexityFallbackTimers.delete(tabId);
    try {
      console.warn('Perplexity handler timed out, falling back to general extraction.');
      await injectContentScript(tabId);
    } catch (error) {
      console.warn('Perplexity fallback injection failed:', error);
    }
  }, timeoutMs);

  perplexityFallbackTimers.set(tabId, timer);
}

// Helper: Handle CAPTCHA on archive.ph - detect, try auto-click, wait for manual if needed
async function handleArchiveCaptcha(tabId) {
  let captchaDetected = await isArchiveCaptchaPage(tabId);

  if (!captchaDetected) {
    return true; // No CAPTCHA, success
  }

  console.log('CAPTCHA detected on archive.ph, attempting auto-click...');

  // Try to auto-click the CAPTCHA checkbox first
  const autoClickResult = await tryAutoClickCaptcha(tabId);

  if (autoClickResult?.clicked) {
    console.log('Auto-clicked CAPTCHA element:', autoClickResult.type);
    await sleep(3000);
    captchaDetected = await isArchiveCaptchaPage(tabId);
  }

  // If still showing CAPTCHA, bring to front for manual solving
  if (captchaDetected) {
    console.log('CAPTCHA requires manual solving...');

    // Bring tab to front
    await chrome.tabs.update(tabId, { active: true });

    // Show notification
    showNotification(
      'CAPTCHA Required',
      'Please solve the archive.ph security check.',
      'icons/icon48.png'
    );

    // Poll until CAPTCHA is solved (up to 2 minutes)
    const maxWaitTime = 120000;
    const pollInterval = 2000;
    const startTime = Date.now();

    while (Date.now() - startTime < maxWaitTime) {
      await sleep(pollInterval);

      // Check if tab still exists
      try {
        await chrome.tabs.get(tabId);
      } catch (e) {
        console.log('Tab was closed during CAPTCHA');
        return false;
      }

      captchaDetected = await isArchiveCaptchaPage(tabId);
      if (!captchaDetected) {
        console.log('CAPTCHA solved!');
        await sleep(1500);
        return true;
      }
    }

    console.error('CAPTCHA timeout');
    return false;
  }

  return true;
}

// Helper: Check if archive.ph page is showing CAPTCHA/security check
async function isArchiveCaptchaPage(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const pageText = document.body?.innerText || '';
        const title = document.title || '';
        // Detect CAPTCHA page indicators
        return pageText.includes('complete the security check') ||
               pageText.includes('One more step') ||
               pageText.includes('Why do I have to complete a CAPTCHA') ||
               title.includes('Just a moment');
      }
    });
    return results?.[0]?.result || false;
  } catch (e) {
    console.warn('Could not check for CAPTCHA:', e);
    return false;
  }
}

// Helper: Try to automatically click the CAPTCHA checkbox
async function tryAutoClickCaptcha(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        // Try common CAPTCHA checkbox selectors
        const selectors = [
          // hCaptcha
          'iframe[src*="hcaptcha"]',
          '#h-captcha iframe',
          '.h-captcha iframe',
          // reCAPTCHA
          'iframe[src*="recaptcha"]',
          '.g-recaptcha iframe',
          '#rc-anchor-container',
          // Generic checkbox
          'input[type="checkbox"]',
          '.checkbox',
          '[role="checkbox"]'
        ];

        // First try to find and click any visible checkbox on the page
        const checkboxes = document.querySelectorAll('input[type="checkbox"]:not(:checked)');
        for (const checkbox of checkboxes) {
          if (checkbox.offsetParent !== null) { // Is visible
            checkbox.click();
            return { clicked: true, type: 'checkbox' };
          }
        }

        // Try to find CAPTCHA iframe and interact with it
        for (const selector of selectors) {
          const element = document.querySelector(selector);
          if (element) {
            if (element.tagName === 'IFRAME') {
              // Can't click inside iframe due to cross-origin, but we found it
              return { clicked: false, type: 'iframe-found', message: 'CAPTCHA iframe found - manual interaction required' };
            } else {
              element.click();
              return { clicked: true, type: selector };
            }
          }
        }

        // Try clicking any button that might submit the challenge
        const buttons = document.querySelectorAll('button, input[type="submit"]');
        for (const btn of buttons) {
          const text = btn.textContent?.toLowerCase() || btn.value?.toLowerCase() || '';
          if (text.includes('verify') || text.includes('continue') || text.includes('submit')) {
            btn.click();
            return { clicked: true, type: 'verify-button' };
          }
        }

        return { clicked: false, type: 'none', message: 'No clickable CAPTCHA element found' };
      }
    });

    const result = results?.[0]?.result;
    console.log('CAPTCHA auto-click result:', result);
    return result;
  } catch (e) {
    console.warn('Could not auto-click CAPTCHA:', e);
    return { clicked: false, error: e.message };
  }
}

// Helper: Check if archive.ph page has loaded actual content
async function isArchiveContentLoaded(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        // Check for archive.ph content indicators
        const hasArchiveHeader = !!document.querySelector('#HEADER, .HEADER, [id*="HEADER"]');
        const hasContent = document.body?.innerText?.length > 1000;
        const url = window.location.href;
        // Valid archive URL pattern: archive.ph/XXXXX (not /newest/, /submit/, or captcha)
        const isValidArchiveUrl = url.includes('archive.ph/') &&
                                  !url.includes('/newest/') &&
                                  !url.includes('/submit/') &&
                                  !url.includes('challenge');
        return isValidArchiveUrl && hasContent && !document.body.innerText.includes('complete the security check');
      }
    });
    return results?.[0]?.result || false;
  } catch (e) {
    console.warn('Could not check archive content:', e);
    return false;
  }
}

// Helper: Check if we're on archive.ph and the form needs to be filled
async function checkIfNeedsFormFill(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const url = window.location.href;

        // Only check on archive.ph pages
        if (!url.includes('archive.ph') && !url.includes('archive.today') && !url.includes('archive.is')) {
          return { needsFill: false, reason: 'not archive.ph' };
        }

        // Look for the URL input field
        const urlInput = document.getElementById('url') ||
                         document.querySelector('input[name="url"]') ||
                         document.querySelector('form input[type="text"]');

        if (!urlInput) {
          return { needsFill: false, reason: 'no input field found' };
        }

        // Check if input is empty or has placeholder only
        const inputValue = urlInput.value?.trim() || '';
        const isEmpty = inputValue === '' || inputValue === 'https://' || inputValue === 'http://';

        // Check if there's a submit form visible
        const hasForm = !!document.querySelector('form');

        return {
          needsFill: isEmpty && hasForm,
          reason: isEmpty ? 'input is empty' : 'input has value',
          currentValue: inputValue,
          hasForm
        };
      }
    });

    const result = results?.[0]?.result;
    console.log('checkIfNeedsFormFill result:', result);
    return result?.needsFill || false;
  } catch (e) {
    console.warn('Could not check form fill status:', e);
    return false;
  }
}

// Helper: Fill the archive.ph form and submit it
async function fillAndSubmitArchiveForm(tabId, urlToArchive) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      args: [urlToArchive],
      func: (targetUrl) => {
        // Find the URL input - archive.ph uses id="url"
        const urlInput = document.getElementById('url') ||
                         document.querySelector('input[name="url"]') ||
                         document.querySelector('form input[type="text"]');

        if (!urlInput) {
          return { submitted: false, error: 'Could not find URL input field' };
        }

        // Multiple methods to set the value (some sites use React/Vue which intercepts .value)

        // Method 1: Direct value assignment
        urlInput.value = targetUrl;

        // Method 2: Use native input value setter to bypass frameworks
        const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        nativeInputValueSetter.call(urlInput, targetUrl);

        // Method 3: Dispatch events
        urlInput.dispatchEvent(new Event('input', { bubbles: true }));
        urlInput.dispatchEvent(new Event('change', { bubbles: true }));
        urlInput.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true }));
        urlInput.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));

        // Verify the value was set
        const valueAfter = urlInput.value;
        console.log('URL input value after setting:', valueAfter);

        if (valueAfter !== targetUrl) {
          return { submitted: false, error: 'Value was not set correctly', attempted: targetUrl, actual: valueAfter };
        }

        // Find submit button - in archive.ph it's in the first form (red "save" box)
        const forms = document.querySelectorAll('form');
        let submitBtn = null;

        // Look in the form that contains our input
        const parentForm = urlInput.closest('form');
        if (parentForm) {
          submitBtn = parentForm.querySelector('input[type="submit"]');
        }

        // Fallback: first form's submit
        if (!submitBtn && forms.length > 0) {
          submitBtn = forms[0].querySelector('input[type="submit"]');
        }

        // Last fallback: any submit button
        if (!submitBtn) {
          submitBtn = document.querySelector('input[type="submit"]');
        }

        if (submitBtn) {
          console.log('Clicking submit button:', submitBtn);
          submitBtn.click();
          return { submitted: true, message: 'Clicked submit button', value: valueAfter };
        }

        // Try form.submit() as last resort
        if (parentForm) {
          parentForm.submit();
          return { submitted: true, message: 'Called form.submit()', value: valueAfter };
        }

        return { submitted: false, error: 'Could not find submit button', value: valueAfter };
      }
    });

    return results?.[0]?.result;
  } catch (e) {
    console.error('fillAndSubmitArchiveForm error:', e);
    return { submitted: false, error: e.message };
  }
}

// Helper: Check if we're on the archive.ph submission form page
async function isArchiveSubmitPage(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const url = window.location.href;
        // Check if we're on the submit page with the form
        const isSubmitUrl = url.includes('archive.ph/submit') || url.includes('archive.ph/?url=');
        const hasForm = !!document.querySelector('form[action*="submit"], input[name="url"], #url');
        const hasSubmitButton = !!document.querySelector('input[type="submit"], button[type="submit"]');
        return isSubmitUrl || (hasForm && hasSubmitButton);
      }
    });
    return results?.[0]?.result || false;
  } catch (e) {
    console.warn('Could not check for submit page:', e);
    return false;
  }
}

// Helper: Fill and submit the archive.ph form
async function submitArchiveForm(tabId, urlToArchive) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      args: [urlToArchive],
      func: (targetUrl) => {
        // Archive.ph uses id="url" for the input field
        // Try multiple selectors in order of specificity
        const urlInput = document.getElementById('url') ||
                         document.querySelector('input#url') ||
                         document.querySelector('input[name="url"]') ||
                         document.querySelector('form input[type="text"]');

        if (!urlInput) {
          return { submitted: false, message: 'Could not find URL input field', debug: 'No input found' };
        }

        // Clear and fill the URL field - use multiple methods to ensure it works
        urlInput.focus();
        urlInput.value = '';
        urlInput.value = targetUrl;

        // Dispatch events to trigger any listeners
        urlInput.dispatchEvent(new Event('input', { bubbles: true }));
        urlInput.dispatchEvent(new Event('change', { bubbles: true }));
        urlInput.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));

        // Small delay to let any JS process the input
        // Then find and click the submit button

        // Archive.ph submit button is typically in the first form (red box for "save")
        // XPath equivalent: /html/body/center/div/form[1]/div[3]/input
        const forms = document.querySelectorAll('form');
        let submitBtn = null;

        // First form is usually the "save" form (red box)
        if (forms.length > 0) {
          const firstForm = forms[0];
          submitBtn = firstForm.querySelector('input[type="submit"]') ||
                      firstForm.querySelector('button[type="submit"]') ||
                      firstForm.querySelector('input[value*="save" i]');
        }

        // Fallback: look for any submit button
        if (!submitBtn) {
          submitBtn = document.querySelector('input[type="submit"]') ||
                      document.querySelector('button[type="submit"]');
        }

        if (submitBtn) {
          submitBtn.click();
          return { submitted: true, message: 'Form submitted via button click', inputValue: urlInput.value };
        }

        // Last resort: submit the form directly
        if (forms.length > 0) {
          forms[0].submit();
          return { submitted: true, message: 'Form submitted via form.submit()', inputValue: urlInput.value };
        }

        return { submitted: false, message: 'Could not find submit button', inputValue: urlInput.value };
      }
    });

    const result = results?.[0]?.result;
    console.log('Archive form submission result:', result);
    return result;
  } catch (e) {
    console.warn('Could not submit archive form:', e);
    return { submitted: false, error: e.message };
  }
}

// Helper: Check if we're on a successful archived page (shows "archived X days/hours ago")
async function isArchiveComplete(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const url = window.location.href;
        const pageText = document.body?.innerText || '';

        // Check URL pattern - successful archive has format archive.ph/XXXXX (5+ char hash)
        const archiveHashPattern = /archive\.(ph|today|is|md|vn)\/[a-zA-Z0-9]{5,}/;
        const hasArchiveHash = archiveHashPattern.test(url);

        // Check for "archived X time ago" indicators
        const archivedIndicators = [
          /archived?\s+\d+\s+(second|minute|hour|day|week|month|year)s?\s+ago/i,
          /saved?\s+\d+\s+(second|minute|hour|day|week|month|year)s?\s+ago/i,
          /archiv(ed|iert)\s+vor\s+\d+/i,  // German
          /snapshot\s+from/i,
          /webpage\s+capture/i
        ];

        const hasArchivedText = archivedIndicators.some(pattern => pattern.test(pageText));

        // Check for archive.ph specific elements
        const hasArchiveElements = !!document.querySelector('#HEADER, .HEADER, #CONTENT, #TEXT-BLOCK');

        // Not on submit/newest page
        const notSubmitPage = !url.includes('/submit') && !url.includes('/newest/') && !url.includes('?url=');

        return {
          isComplete: hasArchiveHash && notSubmitPage && (hasArchivedText || hasArchiveElements),
          hasHash: hasArchiveHash,
          hasArchivedText,
          hasArchiveElements,
          notSubmitPage,
          url
        };
      }
    });

    const result = results?.[0]?.result;
    console.log('Archive complete check:', result);
    return result?.isComplete || false;
  } catch (e) {
    console.warn('Could not check archive completion:', e);
    return false;
  }
}

// Handler: Paywalled sites via archive.ph
async function handlePaywalledSite(tab) {
  console.log('Paywalled site detected, using archive.ph...');

  // First, try to find existing archive (saves time)
  const existingArchiveUrl = await checkForExistingArchive(tab.url);

  let archiveTab;
  let isNewArchive = false;

  if (existingArchiveUrl) {
    console.log('Found existing archive:', existingArchiveUrl);
    archiveTab = await chrome.tabs.create({
      url: existingArchiveUrl,
      active: false
    });
    await sleep(3000);
  } else {
    console.log('No existing archive, creating new one via form submission...');
    isNewArchive = true;

    // Go to archive.ph main page (NOT with URL in path - use form submission)
    archiveTab = await chrome.tabs.create({
      url: 'https://archive.ph/',
      active: false
    });

    // Wait for page to load
    await sleep(3000);

    // Handle initial CAPTCHA if present (before form is accessible)
    await handleArchiveCaptcha(archiveTab.id);

    // Now fill and submit the form
    console.log('Filling archive.ph form with URL:', tab.url);
    const fillResult = await fillAndSubmitArchiveForm(archiveTab.id, tab.url);
    console.log('Form fill result:', fillResult);

    if (!fillResult?.submitted) {
      console.error('Failed to submit form:', fillResult);
      showNotification('Archive Failed', 'Could not submit URL to archive.ph', 'icons/icon48.png');
      try { await chrome.tabs.remove(archiveTab.id); } catch (e) {}
      throw new Error('Archive submission failed.');
    }

    // Wait for form submission to process
    await sleep(3000);

    // Handle CAPTCHA that appears after form submission
    await handleArchiveCaptcha(archiveTab.id);

    // Now wait for archiving to complete
    console.log('Waiting for archive.ph to finish archiving...');

    const archiveTimeout = 180000; // 3 minutes max for archiving
    const pollInterval = 3000;
    const startTime = Date.now();

    while (Date.now() - startTime < archiveTimeout) {
      // Check if tab still exists
      try {
        await chrome.tabs.get(archiveTab.id);
      } catch (e) {
        throw new Error('Archive tab was closed.');
      }

      // Check if archiving is complete (page shows "archived X ago")
      const archiveComplete = await isArchiveComplete(archiveTab.id);
      if (archiveComplete) {
        console.log('Archive complete! Page shows archived content.');
        break;
      }

      // Check for CAPTCHA that might appear during archiving
      const hasCaptcha = await isArchiveCaptchaPage(archiveTab.id);
      if (hasCaptcha) {
        console.log('CAPTCHA appeared during archiving...');
        await handleArchiveCaptcha(archiveTab.id);
      }

      console.log('Still archiving... waiting...');
      await sleep(pollInterval);
    }
  }

  // Verify content is actually loaded
  let contentLoaded = await isArchiveContentLoaded(archiveTab.id);
  if (!contentLoaded) {
    // Wait a bit more and check again
    await sleep(3000);
    contentLoaded = await isArchiveContentLoaded(archiveTab.id);
  }

  // Final check - is the archive complete?
  const finalCheck = await isArchiveComplete(archiveTab.id);
  if (!finalCheck && !contentLoaded) {
    console.warn('Archive content may not be fully loaded, but attempting extraction...');
  }

  try {
    const data = await extractForClip(archiveTab.id, tab.url);
    return await handleContentExtracted(data, tab);
  } finally {
    // Close archive tab
    try {
      await chrome.tabs.remove(archiveTab.id);
    } catch (e) {
      console.warn('Failed to close archive tab:', e);
    }
  }
}

// Check if archive already exists (saves time)
async function checkForExistingArchive(url) {
  try {
    // archive.ph expects the raw URL in the path, not encoded
    const checkUrl = `https://archive.ph/newest/${url}`;

    // Create a temporary tab to check
    const checkTab = await chrome.tabs.create({
      url: checkUrl,
      active: false
    });

    // Wait for potential redirect (increased for reliability)
    await sleep(3000);

    // Get the final URL
    const tab = await chrome.tabs.get(checkTab.id);
    const finalUrl = tab.url;

    // Close check tab
    await chrome.tabs.remove(checkTab.id);

    // If we got redirected to an archive (not to submit or newest)
    if (finalUrl.includes('archive.ph/') &&
        !finalUrl.includes('/newest/') &&
        !finalUrl.includes('/submit/')) {
      return finalUrl;
    }

    return null;
  } catch (error) {
    console.warn('Archive check failed:', error);
    return null;
  }
}

// Handler: Medium articles via bypass services
// Tries multiple services: freedium-mirror.cfd -> archive.ph -> direct
async function handleMediumArticle(tab) {
  console.log('Medium article detected, attempting bypass...');

  // List of bypass services to try (in order)
  // NOTE: We only try Freedium, NOT archive.ph, because archive.ph requires its own handling
  const bypassServices = [
    { name: 'Freedium Mirror', urlTemplate: (url) => `https://freedium-mirror.cfd/${url}` }
  ];

  for (const service of bypassServices) {
    console.log(`Trying ${service.name}...`);
    const bypassUrl = service.urlTemplate(tab.url);

    // Open bypass page
    const bypassTab = await chrome.tabs.create({
      url: bypassUrl,
      active: false
    });

    // Wait for page to load
    await sleep(5000);

    // CRITICAL: Check the actual tab URL to see if we got redirected
    let currentTab;
    try {
      currentTab = await chrome.tabs.get(bypassTab.id);
    } catch (e) {
      console.warn('Tab was closed:', e);
      continue;
    }

    const currentUrl = currentTab.url;
    console.log(`${service.name} final URL:`, currentUrl);

    // Check if we got redirected to archive.ph - this is a FAILURE
    if (isArchiveDomain(currentUrl)) {
      console.warn(`${service.name} redirected to archive.ph - treating as failure`);
      try {
        await chrome.tabs.remove(bypassTab.id);
      } catch (e) {}
      continue;
    }

    // Check if service successfully loaded content
    const serviceWorked = await checkBypassSuccess(bypassTab.id, service.name);

    if (!serviceWorked) {
      console.warn(`${service.name} failed, trying next...`);
      try {
        await chrome.tabs.remove(bypassTab.id);
      } catch (e) {
        console.warn('Failed to close tab:', e);
      }
      continue;
    }

    let data;
    try {
      data = await extractForClip(bypassTab.id, tab.url);
    } catch (error) {
      console.error(`${service.name} extraction failed:`, error);
      continue;
    } finally {
      try {
        await chrome.tabs.remove(bypassTab.id);
      } catch (e) {
        console.warn('Failed to close tab:', e);
      }
    }
    // A failed download must not trigger a second extraction and save.
    return handleContentExtracted(data, tab);
  }

  // All services failed - fall back to direct page
  console.warn('All bypass services failed, clipping direct Medium page');
  return handleContentExtracted(await extractForClip(tab.id), tab);
}

// Check if bypass service successfully loaded content
async function checkBypassSuccess(tabId, serviceName) {
  try {
    const result = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const currentUrl = window.location.href;

        // Check if we got redirected to archive.ph - this is a FAILURE for Freedium
        // We want the Freedium content, not archive.ph
        const redirectedToArchive = currentUrl.includes('archive.ph') ||
                                     currentUrl.includes('archive.today') ||
                                     currentUrl.includes('archive.is');

        if (redirectedToArchive) {
          return {
            success: false,
            reason: 'redirected_to_archive',
            url: currentUrl
          };
        }

        // Check for common error indicators across bypass services
        const bodyText = document.body.textContent.toLowerCase();
        const hasFreediumError =
          bodyText.includes('service unavailable') ||
          bodyText.includes('failed to load article') ||
          bodyText.includes('freedium error') ||
          bodyText.includes('unable to fetch') ||
          bodyText.includes('article not found') ||
          bodyText.includes('403 forbidden') ||
          bodyText.includes('500 internal') ||
          bodyText.includes('502 bad gateway') ||
          bodyText.includes('503 service') ||
          bodyText.includes('cloudflare') ||
          document.title.toLowerCase().includes('error') ||
          document.title.toLowerCase().includes('blocked');

        // Check if article content exists (more thorough check)
        const hasContent =
          document.querySelector('article') !== null ||
          document.querySelector('[role="article"]') !== null ||
          document.querySelector('.post-content') !== null ||
          document.querySelector('.article-content') !== null ||
          (document.body.textContent.length > 500 && !hasFreediumError);

        return {
          success: hasContent && !hasFreediumError,
          reason: hasFreediumError ? 'error_detected' : (hasContent ? 'content_found' : 'no_content'),
          url: currentUrl
        };
      }
    });

    const checkResult = result[0]?.result;
    console.log(`Bypass check result for ${serviceName}:`, checkResult);

    // Handle both old boolean and new object format
    if (typeof checkResult === 'boolean') {
      return checkResult;
    }

    if (checkResult?.reason === 'redirected_to_archive') {
      console.warn(`${serviceName} redirected to archive.ph - treating as failure`);
      return false;
    }

    return checkResult?.success || false;
  } catch (error) {
    console.warn('Freedium check failed:', error);
    return false; // Assume failure if we can't check
  }
}

// Helper: Check if a URL is on archive.ph domain
function isArchiveDomain(url) {
  if (!url) return false;
  return url.includes('archive.ph') ||
         url.includes('archive.today') ||
         url.includes('archive.is') ||
         url.includes('archive.md') ||
         url.includes('archive.vn');
}

// Handler: YouTube videos with transcript
async function handleYouTubeVideo(tab) {
  console.log('YouTube video detected, extracting with transcript...');

  await injectContentScript(tab.id);

  console.log('YouTube content script injected');
}

// Handler: Twitter/X pages
async function handleTwitterPage(tab) {
  console.log('Twitter/X page detected, using dedicated handler...');

  const handlerInjected = await injectScriptFilesWithNavigationRetry(
    tab.id,
    ['src/handlers/twitter-handler.js'],
    'Twitter handler'
  );

  if (handlerInjected) {
    console.log('Twitter handler injected');
    return;
  }

  console.warn('Twitter handler unavailable, falling back to general extraction.');
  await injectContentScript(tab.id);
}

// ===== TWITTER BOOKMARK SYNC FUNCTIONS =====

// Global state for tracking bookmark sync tab
let bookmarkSyncTabId = null;

// Persisted progress so a subsequent run can resume after service worker termination.
const TWITTER_SYNC_PROGRESS_KEY = 'twitterBookmarkSyncProgress';
const TWITTER_SYNC_PROGRESS_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24h

async function getTwitterSyncProgress() {
  const result = await chrome.storage.local.get([TWITTER_SYNC_PROGRESS_KEY]);
  return result[TWITTER_SYNC_PROGRESS_KEY] || null;
}

async function setTwitterSyncProgress(progress) {
  if (!progress) {
    await chrome.storage.local.remove([TWITTER_SYNC_PROGRESS_KEY]);
    return;
  }
  await chrome.storage.local.set({ [TWITTER_SYNC_PROGRESS_KEY]: progress });
}

async function clearTwitterSyncProgress() {
  await chrome.storage.local.remove([TWITTER_SYNC_PROGRESS_KEY]);
}

function buildTweetUrl(tweetId) {
  // Works reliably without needing the username part of the URL.
  return `https://x.com/i/web/status/${tweetId}`;
}

async function clipTweetFromBookmarkWithRetry(bookmark, options = {}) {
  const {
    maxRetries = 2,
    baseDelayMs = 1000
  } = options;

  let attempt = 0;
  // total attempts = 1 + maxRetries
  while (true) {
    try {
      return await clipTweetFromBookmark(bookmark);
    } catch (error) {
      if (attempt >= maxRetries) {
        throw error;
      }

      const backoffMs = baseDelayMs * Math.pow(2, attempt); // 1s, 2s, ...
      console.warn(
        `Retrying tweet clip ${bookmark.tweetId} (attempt ${attempt + 1}/${maxRetries}) after ${backoffMs}ms:`,
        error
      );
      await sleep(backoffMs);
      attempt++;
    }
  }
}

async function runTwitterBookmarkQueueSync(progress, { resumed = false } = {}) {
  const pendingTweetIds = progress?.pendingTweetIds || [];
  const totalQueued = pendingTweetIds.length;
  const totalFound = progress?.totalFound ?? totalQueued;
  const alreadySyncedAtStart = progress?.alreadySyncedAtStart ?? Math.max(0, totalFound - totalQueued);

  if (totalQueued === 0) {
    return { totalFound, newlySynced: 0, alreadySynced: alreadySyncedAtStart, failed: 0 };
  }

  // Load synced IDs once; we'll also maintain an in-memory set during this run.
  const settings = await getSettings();
  const syncSettings = settings.twitterBookmarkSync || DEFAULT_SETTINGS.twitterBookmarkSync;
  const syncedIds = new Set(syncSettings.syncedTweetIds || []);

  // Ensure we have a limiter (module or fallback)
  await rateLimiterReady;
  const limiter = RateLimiter ? new RateLimiter(5, 1000) : new SimpleDelayRateLimiter(5, 1000);

  let cursor = progress?.cursor || 0;
  let failCount = progress?.failCount || 0;

  // Cap failure history to avoid storage bloat
  const failedTweets = Array.isArray(progress?.failedTweets) ? progress.failedTweets.slice(0, 100) : [];

  const toProcess = pendingTweetIds.slice(cursor);

  if (resumed) {
    console.log(`Resuming bookmark sync: cursor=${cursor}/${totalQueued}`);
  } else {
    console.log(`Starting bookmark sync queue: total=${totalQueued}`);
  }

  const result = await limiter.batchProcess(
    toProcess,
    async (tweetId, idx) => {
      const absoluteIndex = cursor + idx;

      // If it was synced earlier (e.g. during a previous partial run), just advance.
      if (syncedIds.has(tweetId)) {
        const newProgress = {
          ...progress,
          cursor: absoluteIndex + 1,
          lastTweetId: tweetId,
          lastUpdatedAt: new Date().toISOString(),
          failCount,
          failedTweets
        };
        await setTwitterSyncProgress(newProgress);
        return { tweetId, skipped: true };
      }

      try {
        await clipTweetFromBookmarkWithRetry(
          { tweetId, url: buildTweetUrl(tweetId) },
          { maxRetries: 2, baseDelayMs: 1000 }
        );

        await markTweetSynced(tweetId);
        syncedIds.add(tweetId);

        const newProgress = {
          ...progress,
          cursor: absoluteIndex + 1,
          lastTweetId: tweetId,
          lastUpdatedAt: new Date().toISOString(),
          failCount,
          failedTweets
        };
        await setTwitterSyncProgress(newProgress);

        return { tweetId, success: true };
      } catch (error) {
        failCount++;

        failedTweets.unshift({
          tweetId,
          error: error?.message || String(error),
          at: new Date().toISOString()
        });
        if (failedTweets.length > 100) failedTweets.length = 100;

        const newProgress = {
          ...progress,
          cursor: absoluteIndex + 1,
          lastTweetId: tweetId,
          lastUpdatedAt: new Date().toISOString(),
          failCount,
          failedTweets
        };
        await setTwitterSyncProgress(newProgress);

        // Let limiter count this as an error
        throw error;
      }
    },
    {
      onProgress: (p) => {
        const absoluteCurrent = cursor + p.current;
        console.log(
          `Progress: ${absoluteCurrent}/${totalQueued} (${p.success} success, ${p.failed} failed)`
        );

        chrome.action.setBadgeText({
          text: `${absoluteCurrent}/${totalQueued}`
        });
        chrome.action.setBadgeBackgroundColor({ color: '#1DA1F2' });
        updateSyncStatus({
          totalNewlySynced: p.success,
          lastError: p.failed ? `${p.failed} bookmark${p.failed === 1 ? '' : 's'} failed` : null
        }).catch(error => console.warn('Could not persist queue progress:', error));
      },
      continueOnError: true
    }
  );

  // Clear badge when done
  chrome.action.setBadgeText({ text: '' });

  // Compute overall success for this queue (successful = queued - failed)
  const successfulQueueCount = totalQueued - failCount;

  // Finish sync
  await updateSyncStatus({
    syncInProgress: false,
    syncLockTimestamp: null,
    lastSyncTimestamp: new Date().toISOString(),
    totalBookmarksFound: totalFound,
    totalNewlySynced: successfulQueueCount
  });

  // Log to history
  await logToHistory({
    type: 'twitter-bookmark-sync',
    timestamp: new Date().toISOString(),
    bookmarksFound: totalFound,
    newlySynced: successfulQueueCount,
    alreadySynced: alreadySyncedAtStart,
    failed: failCount,
    resumed: resumed,
    status: failCount > 0 ? 'partial' : 'success'
  });

  // Show notification
  if (successfulQueueCount > 0) {
    showNotification(
      resumed ? 'Twitter Bookmarks Sync Resumed' : 'Twitter Bookmarks Synced',
      `Synced ${successfulQueueCount} new bookmark${successfulQueueCount > 1 ? 's' : ''}${failCount > 0 ? ` (${failCount} failed)` : ''}`,
      'icons/icon48.png'
    );
  } else if (failCount > 0) {
    showNotification(
      'Twitter Bookmark Sync Finished',
      `No new bookmarks synced (${failCount} failed)` ,
      'icons/icon48.png'
    );
  }

  // Clear persisted progress now that we're done
  await clearTwitterSyncProgress();

  return {
    totalFound,
    newlySynced: successfulQueueCount,
    alreadySynced: alreadySyncedAtStart,
    failed: failCount,
    rateLimiter: RateLimiter ? 'available' : 'fallback'
  };
}

async function handleTwitterBookmarkSync() {
  console.log('Starting Twitter bookmark sync...');

  const settings = await getSettings();
  const syncSettings = settings.twitterBookmarkSync || DEFAULT_SETTINGS.twitterBookmarkSync;

  // Check if sync already in progress - but with a timeout check
  if (syncSettings.syncInProgress) {
    // Check if the lock is stale (stuck for more than 5 minutes)
    const lockTime = syncSettings.syncLockTimestamp ? new Date(syncSettings.syncLockTimestamp).getTime() : 0;
    const fiveMinutesAgo = Date.now() - (5 * 60 * 1000);

    if (lockTime > fiveMinutesAgo) {
      // Lock is recent, sync is genuinely in progress
      console.warn('Bookmark sync already in progress (started', Math.round((Date.now() - lockTime) / 1000), 'seconds ago)');
      throw new Error('Bookmark sync already in progress');
    } else {
      // Lock is stale, auto-reset it
      console.warn('Stale sync lock detected, resetting...');
      await updateSyncStatus({ syncInProgress: false, syncLockTimestamp: null });
    }
  }

  // If there is persisted progress from a previous partial run, resume it.
  const existingProgress = await getTwitterSyncProgress();
  if (existingProgress?.pendingTweetIds?.length) {
    const progressCursor = existingProgress.cursor || 0;
    const total = existingProgress.pendingTweetIds.length;

    // If progress is already complete, clear it.
    if (progressCursor >= total) {
      await clearTwitterSyncProgress();
    } else {
      const startedAt = existingProgress.queuedAt || existingProgress.startedAt || existingProgress.createdAt;
      const ageMs = startedAt ? (Date.now() - new Date(startedAt).getTime()) : 0;

      if (startedAt && ageMs > TWITTER_SYNC_PROGRESS_MAX_AGE_MS) {
        console.warn('Persisted sync progress is too old; clearing it.');
        await clearTwitterSyncProgress();
      } else {
        console.log('Resuming Twitter bookmark sync from persisted progress...');

        // Mark sync as in progress with timestamp
        await updateSyncStatus({ syncInProgress: true, syncLockTimestamp: new Date().toISOString() });

        // Keep service worker alive during sync via periodic alarm
        await chrome.alarms.create('syncKeepalive', { periodInMinutes: 0.5 }); // Chrome minimum: ~30 seconds

        try {
          return await runTwitterBookmarkQueueSync(existingProgress, { resumed: true });
        } catch (error) {
          // Leave progress in place so the user can try again.
          await updateSyncStatus({ syncInProgress: false, syncLockTimestamp: null });
          throw error;
        }
      }
    }
  }

  // Mark sync as in progress with timestamp
  await updateSyncStatus({ syncInProgress: true, syncLockTimestamp: new Date().toISOString() });

  // Keep service worker alive during sync via periodic alarm
  await chrome.alarms.create('syncKeepalive', { periodInMinutes: 0.5 }); // Chrome minimum: ~30 seconds

  try {
    // Open Twitter bookmarks page in new tab
    const BOOKMARKS_URL = 'https://x.com/i/bookmarks';

    const tab = await chrome.tabs.create({
      url: BOOKMARKS_URL,
      active: false  // Hidden tab
    });

    // Store tab ID globally so we can close it after scraping
    bookmarkSyncTabId = tab.id;

    console.log('Opened Twitter bookmarks tab:', tab.id);

    // Wait for page to load
    await waitForTabLoad(tab.id);

    // Inject bookmark scraper script
    const scraperInjected = await injectScriptFilesWithNavigationRetry(
      tab.id,
      ['src/handlers/twitter-bookmark-scraper.js'],
      'Twitter bookmark scraper'
    );

    if (!scraperInjected) {
      throw new Error('Twitter bookmark scraper script not found. Ensure src/handlers is included in the extension package.');
    }

    console.log('Scraper script injected - waiting for results...');

    // The scraper will send BOOKMARKS_SCRAPED message when complete
    return { tabId: tab.id, status: 'scraping' };

  } catch (error) {
    await updateSyncStatus({ syncInProgress: false, syncLockTimestamp: null });
    // Clean up tab on error
    if (bookmarkSyncTabId) {
      try {
        await chrome.tabs.remove(bookmarkSyncTabId);
      } catch (e) {
        console.warn('Failed to close bookmark tab:', e);
      }
      bookmarkSyncTabId = null;
    }
    throw error;
  }
}

async function handleBookmarksScraped(data) {
  console.log('Processing scraped bookmarks:', data);

  // Close bookmark scraping tab
  if (bookmarkSyncTabId) {
    try {
      await chrome.tabs.remove(bookmarkSyncTabId);
      console.log('Closed bookmark scraping tab');
    } catch (e) {
      console.warn('Failed to close bookmark tab:', e);
    }
    bookmarkSyncTabId = null;
  }

  const rawBookmarks = Array.isArray(data?.bookmarks) ? data.bookmarks : [];
  const bookmarks = Array.from(new Map(
    rawBookmarks
      .filter(bookmark => /^\d+$/.test(String(bookmark?.tweetId || '')))
      .map(bookmark => [String(bookmark.tweetId), {
        ...bookmark,
        tweetId: String(bookmark.tweetId),
        url: bookmark.url || buildTweetUrl(bookmark.tweetId)
      }])
  ).values());
  const totalFound = bookmarks.length;

  const settings = await getSettings();
  const syncSettings = settings.twitterBookmarkSync || DEFAULT_SETTINGS.twitterBookmarkSync;

  // Get already-synced tweet IDs
  const syncedIds = new Set(syncSettings.syncedTweetIds || []);

  // Filter out already-synced bookmarks
  const newBookmarks = bookmarks.filter(b => !syncedIds.has(b.tweetId));
  const alreadySyncedAtStart = totalFound - newBookmarks.length;

  console.log(`Total bookmarks: ${totalFound}, New: ${newBookmarks.length}, Already synced: ${alreadySyncedAtStart}`);

  if (newBookmarks.length === 0) {
    await updateSyncStatus({
      syncInProgress: false,
      syncLockTimestamp: null,
      lastSyncTimestamp: new Date().toISOString(),
      totalBookmarksFound: totalFound,
      totalNewlySynced: 0
    });

    await clearTwitterSyncProgress();

    showNotification(
      'Twitter Bookmarks Up to Date',
      'No new bookmarks to sync',
      'icons/icon48.png'
    );

    return {
      totalFound,
      newlySynced: 0,
      alreadySynced: totalFound,
      failed: 0
    };
  }

  // Persist progress so we can resume later if the service worker is terminated mid-sync.
  const progress = {
    version: 1,
    queuedAt: new Date().toISOString(),
    totalFound,
    alreadySyncedAtStart,
    pendingTweetIds: newBookmarks.map(b => b.tweetId),
    cursor: 0,
    failCount: 0,
    failedTweets: []
  };

  await setTwitterSyncProgress(progress);

  // Process the queue (includes retry logic + final stats update)
  return await runTwitterBookmarkQueueSync(progress, { resumed: false });
}

async function clipTweetFromBookmark(bookmark) {
  console.log(`📋 clipTweetFromBookmark: Starting for ${bookmark.url}`);

  // Open tweet in new tab
  const tab = await chrome.tabs.create({
    url: bookmark.url,
    active: false
  });
  console.log(`📋 clipTweetFromBookmark: Tab created with ID ${tab.id}`);

  // IMPORTANT: Set up the message listener BEFORE injecting the script
  // to avoid race condition where script sends message before listener is ready
  console.log(`📋 clipTweetFromBookmark: Setting up extraction listener for tab ${tab.id}`);
  const extractionPromise = waitForExtraction(tab.id, 25000);

  try {
    // Wait for page to load
    console.log(`📋 clipTweetFromBookmark: Waiting for tab ${tab.id} to load...`);
    await waitForTabLoad(tab.id);
    console.log(`📋 clipTweetFromBookmark: Tab ${tab.id} loaded`);

    // Get the actual URL after redirects (twitter.com -> x.com)
    const actualTab = await chrome.tabs.get(tab.id);
    console.log(`📋 clipTweetFromBookmark: Actual URL after load: ${actualTab.url}`);

    // Extra wait for Twitter's React app to hydrate
    // Background tabs may load slower than active tabs
    console.log(`📋 clipTweetFromBookmark: Waiting 3s for React hydration...`);
    await sleep(3000);

    // Use the dedicated Twitter handler instead of generic content.js
    // This ensures we use the updated DOM selectors for 2026 X.com
    console.log(`📋 clipTweetFromBookmark: Injecting Twitter handler...`);
    const handlerInjected = await injectScriptFilesWithNavigationRetry(
      tab.id,
      ['src/handlers/twitter-handler.js'],
      'Twitter handler'
    );
    console.log(`📋 clipTweetFromBookmark: Handler injection result: ${handlerInjected}`);

    if (!handlerInjected) {
      // Fallback to content.js only if Twitter handler unavailable
      console.warn('📋 clipTweetFromBookmark: Twitter handler not found, falling back to content.js');
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['content.js']
      });
    }

    // Wait for extraction to complete (listener was set up before injection)
    console.log(`📋 clipTweetFromBookmark: Waiting for extraction message...`);
    await extractionPromise;
    console.log(`📋 clipTweetFromBookmark: Extraction complete!`);

    // Close tab
    await chrome.tabs.remove(tab.id);
    console.log(`📋 clipTweetFromBookmark: Tab ${tab.id} closed`);

  } catch (error) {
    console.error(`📋 clipTweetFromBookmark: ERROR - ${error.message}`);
    // Make sure to close tab even on error
    try {
      await chrome.tabs.remove(tab.id);
    } catch (closeError) {
      console.warn('Failed to close tab:', closeError);
    }
    throw error;
  }
}

// Helper: Wait for content extraction to complete
function waitForExtraction(tabId, timeout = 20000) {
  console.log(`⏳ waitForExtraction: Setting up listener for tab ${tabId} with ${timeout}ms timeout`);

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      console.error(`⏳ waitForExtraction: TIMEOUT after ${timeout}ms for tab ${tabId}`);
      cleanup();
      reject(new Error('Content extraction timed out'));
    }, timeout);

    function cleanup() {
      clearTimeout(timer);
      chrome.runtime.onMessage.removeListener(messageListener);
    }

    function messageListener(message, sender) {
      // Log ALL messages for debugging
      if (sender.tab?.id === tabId) {
        console.log(`⏳ waitForExtraction: Received message type="${message.type}" from tab ${tabId}`);
      }

      if (message.type === 'CONTENT_EXTRACTED' && sender.tab?.id === tabId) {
        console.log(`⏳ waitForExtraction: Got CONTENT_EXTRACTED from tab ${tabId}, resolving...`);
        cleanup();
        resolve();
      }
    }

    chrome.runtime.onMessage.addListener(messageListener);
    console.log(`⏳ waitForExtraction: Listener registered for tab ${tabId}`);
  });
}

async function markTweetSynced(tweetId) {
  const settings = await getSettings();
  const syncSettings = settings.twitterBookmarkSync || DEFAULT_SETTINGS.twitterBookmarkSync;

  // Add to synced IDs (capped at 10000 to prevent storage bloat)
  if (!syncSettings.syncedTweetIds.includes(tweetId)) {
    syncSettings.syncedTweetIds.push(tweetId);
    if (syncSettings.syncedTweetIds.length > 10000) {
      syncSettings.syncedTweetIds = syncSettings.syncedTweetIds.slice(-10000);
    }
  }

  // Update settings
  settings.twitterBookmarkSync = syncSettings;
  await chrome.storage.local.set({ settings });

  console.log(`Marked tweet ${tweetId} as synced`);
}

async function updateSyncStatus(updates) {
  const settings = await getSettings();
  const syncSettings = settings.twitterBookmarkSync || DEFAULT_SETTINGS.twitterBookmarkSync;

  // Merge updates
  Object.assign(syncSettings, updates);

  settings.twitterBookmarkSync = syncSettings;
  await chrome.storage.local.set({ settings });

  // Clear keepalive alarm when sync ends
  if (updates.syncInProgress === false) {
    chrome.alarms.clear('syncKeepalive').catch(() => {});
  }

  console.log('Updated sync status:', updates);
}

async function updateTwitterSyncSettings(updates) {
  const settings = await getSettings();
  const syncSettings = settings.twitterBookmarkSync || DEFAULT_SETTINGS.twitterBookmarkSync;

  // Merge updates
  Object.assign(syncSettings, updates);

  settings.twitterBookmarkSync = syncSettings;
  await chrome.storage.local.set({ settings });

  console.log('Updated Twitter sync settings:', updates);

  // If auto-sync interval changed, update alarm
  if (updates.autoSyncInterval !== undefined || updates.enabled !== undefined) {
    await setupAutoSyncAlarm();
  }
}

async function resetTwitterSyncTracking() {
  const settings = await getSettings();

  settings.twitterBookmarkSync = {
    ...DEFAULT_SETTINGS.twitterBookmarkSync,
    enabled: settings.twitterBookmarkSync?.enabled || false,
    autoSyncInterval: settings.twitterBookmarkSync?.autoSyncInterval || 30
  };

  await chrome.storage.local.set({ settings });
  await clearTwitterSyncProgress();

  console.log('Reset Twitter sync tracking');

  showNotification(
    'Sync Tracking Reset',
    'All tweet sync history cleared',
    'icons/icon48.png'
  );
}

async function setupAutoSyncAlarm() {
  const settings = await getSettings();
  const syncSettings = settings.twitterBookmarkSync || DEFAULT_SETTINGS.twitterBookmarkSync;

  // Clear existing alarm
  await chrome.alarms.clear('twitterBookmarkAutoSync');

  // Create new alarm if enabled
  if (syncSettings.enabled) {
    await chrome.alarms.create('twitterBookmarkAutoSync', {
      periodInMinutes: syncSettings.autoSyncInterval
    });
    console.log(`Auto-sync alarm set for every ${syncSettings.autoSyncInterval} minutes`);
  } else {
    console.log('Auto-sync disabled');
  }
}

// Alarm listener for auto-sync
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'syncKeepalive') {
    // Just a keepalive ping to prevent service worker termination during sync
    console.log('🔄 Sync keepalive ping');
    return;
  }

  if (alarm.name === 'twitterBookmarkAutoSync') {
    console.log('Auto-sync alarm triggered');
    try {
      await handleTwitterBookmarkSync();
    } catch (error) {
      console.error('Auto-sync failed:', error);
    }
  }
});

// Helper: Wait for tab to finish loading (with timeout to prevent hanging)
function waitForTabLoad(tabId, timeout = 30000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      callback(value);
    };

    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      finish(reject, new Error(`Tab ${tabId} load timeout after ${timeout}ms`));
    }, timeout);

    function listener(updatedTabId, changeInfo) {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        finish(resolve);
      }
    }
    chrome.tabs.onUpdated.addListener(listener);

    // The tab can finish before the listener is registered, especially for a
    // cached X page. Read the current state once to avoid a needless timeout.
    chrome.tabs.get(tabId).then(tab => {
      if (tab?.status === 'complete') finish(resolve);
    }).catch(error => finish(reject, error));
  });
}

// Helper: Sleep utility
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ===== CONTEXT MENU & KEYBOARD SHORTCUTS =====

// Create context menus function (called on install and startup)
function createContextMenus() {
  // Remove existing menus first to avoid duplicates
  chrome.contextMenus.removeAll(() => {
    // Create parent menu
    chrome.contextMenus.create({
      id: 'obsidian-clipper',
      title: 'Clip to Obsidian',
      contexts: ['page', 'selection', 'link', 'image']
    });

    // Clip full page
    chrome.contextMenus.create({
      id: 'clip-page',
      parentId: 'obsidian-clipper',
      title: 'Clip Full Page',
      contexts: ['page']
    });

    // Clip selection
    chrome.contextMenus.create({
      id: 'clip-selection',
      parentId: 'obsidian-clipper',
      title: 'Clip Selection',
      contexts: ['selection']
    });

    // Clip link
    chrome.contextMenus.create({
      id: 'clip-link',
      parentId: 'obsidian-clipper',
      title: 'Clip Linked Page',
      contexts: ['link']
    });

    // Clip image
    chrome.contextMenus.create({
      id: 'clip-image',
      parentId: 'obsidian-clipper',
      title: 'Clip Image',
      contexts: ['image']
    });

    // Separator
    chrome.contextMenus.create({
      id: 'separator-1',
      parentId: 'obsidian-clipper',
      type: 'separator',
      contexts: ['page']
    });

    // Bulk clip all tabs
    chrome.contextMenus.create({
      id: 'bulk-clip-tabs',
      parentId: 'obsidian-clipper',
      title: 'Clip All Tabs in Window',
      contexts: ['page']
    });

    console.log('Context menus created');
  });
}

// Create context menus on install/update
chrome.runtime.onInstalled.addListener(() => {
  createContextMenus();
});

// Also create on service worker startup (in case it was terminated)
createContextMenus();

// Handle context menu clicks
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  console.log('Context menu clicked:', info.menuItemId, info);

  try {
    // Safety check - tab might be undefined in some contexts
    if (!tab || !tab.url) {
      console.warn('Context menu invoked without valid tab context');
      showNotification('Context Error', 'Could not determine page context', 'icons/icon48.png');
      return;
    }

    if (info.menuItemId === 'clip-page') {
      // Clip full page (same as extension icon)
      const pageError = getClippablePageError(tab.url);
      if (pageError) {
        showNotification('Cannot clip this page', pageError, 'icons/icon48.png');
        return;
      }

      const settings = await getSettings();

      if (settings.autoArchive && shouldArchive(tab.url)) {
        await handlePaywalledSite(tab);
      } else if (settings.bypassMedium && isMediumSite(tab.url)) {
        await handleMediumArticle(tab);
      } else if (isYouTubeSite(tab.url)) {
        await handleYouTubeVideo(tab);
      } else {
        await injectContentScript(tab.id);
      }
    } else if (info.menuItemId === 'clip-selection') {
      // Clip selected text
      const pageError = getClippablePageError(tab.url);
      if (pageError) {
        showNotification('Cannot clip this page', pageError, 'icons/icon48.png');
        return;
      }

      await clipSelection(tab.id, info.selectionText);
    } else if (info.menuItemId === 'clip-link') {
      // Clip linked page
      await clipLinkedPage(info.linkUrl);
    } else if (info.menuItemId === 'clip-image') {
      // Clip image with context
      await clipImage(tab.id, info.srcUrl, info.pageUrl);
    } else if (info.menuItemId === 'bulk-clip-tabs') {
      // Bulk clip all tabs in current window
      await handleBulkClipTabs(tab.windowId);
    }
  } catch (error) {
    console.error('Context menu action failed:', error);
    showNotification('Clipping Failed', error.message, 'icons/icon48.png');
  }
});

// Handle keyboard shortcuts
chrome.commands.onCommand.addListener(async (command) => {
  console.log('Keyboard command:', command);

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  if (command === 'clip-selection') {
    const pageError = getClippablePageError(tab?.url);
    if (pageError) {
      showNotification('Cannot clip this page', pageError, 'icons/icon48.png');
      return;
    }

    // Get selected text via content script
    const result = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => window.getSelection().toString()
    });

    const selectedText = result[0]?.result;

    if (selectedText && selectedText.trim()) {
      await clipSelection(tab.id, selectedText);
    } else {
      showNotification('No Selection', 'Please select text to clip', 'icons/icon48.png');
    }
  } else if (command === 'bulk-clip-tabs') {
    // Bulk clip all tabs in current window
    await handleBulkClipTabs(tab.windowId);
  }
});

// Clip selected text only
async function clipSelection(tabId, selectionText) {
  console.log('Clipping selection:', selectionText.substring(0, 50) + '...');

  // Get page info
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const pageError = getClippablePageError(tab?.url);
  if (pageError) {
    throw new Error(pageError);
  }

  const clipData = {
    title: `Selection from ${tab.title}`,
    url: tab.url,
    content: selectionText,
    author: [],
    description: `Selected text from ${tab.title}`,
    published: null,
    selectionOnly: true
  };

  await handleContentExtracted(clipData, tab);
}

// Clip linked page (open in background and clip)
async function clipLinkedPage(linkUrl) {
  console.log('Clipping linked page:', linkUrl);

  showNotification('Clipping Link', 'Opening linked page...', 'icons/icon48.png');

  // Open link in background
  const tab = await chrome.tabs.create({
    url: linkUrl,
    active: false
  });

  try {
    // Wait for page to load
    await waitForTabLoad(tab.id);

    // Check content type and clip appropriately
    const settings = await getSettings();

    if (settings.autoArchive && shouldArchive(linkUrl, settings.archiveSites)) {
      await handlePaywalledSite(tab);
    } else if (settings.bypassMedium && isMediumSite(linkUrl)) {
      await handleMediumArticle(tab);
    } else if (isYouTubeSite(linkUrl)) {
      await handleYouTubeVideo(tab);
    } else {
      await injectContentScript(tab.id);
    }

    // Close background tab
    setTimeout(async () => {
      try {
        await chrome.tabs.remove(tab.id);
      } catch (e) {
        console.warn('Failed to close background tab:', e);
      }
    }, 5000);

  } catch (error) {
    try {
      await chrome.tabs.remove(tab.id);
    } catch (e) {
      console.warn('Failed to close background tab:', e);
    }
    throw error;
  }
}

// Clip image with page context
async function clipImage(tabId, imageUrl, pageUrl) {
  console.log('Clipping image:', imageUrl);

  // Get page info
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  // Get image alt text and context via content script
  const result = await chrome.scripting.executeScript({
    target: { tabId },
    args: [imageUrl],
    func: (imgUrl) => {
      const img = document.querySelector(`img[src="${imgUrl}"]`);
      if (img) {
        return {
          alt: img.alt || '',
          title: img.title || '',
          width: img.naturalWidth,
          height: img.naturalHeight,
          caption: img.closest('figure')?.querySelector('figcaption')?.textContent || ''
        };
      }
      return null;
    }
  });

  const imageInfo = result[0]?.result || {};

  const clipData = {
    title: imageInfo.alt || `Image from ${tab.title}`,
    url: pageUrl,
    content: `![${imageInfo.alt || 'Image'}](${imageUrl})

${imageInfo.caption ? `**Caption:** ${imageInfo.caption}\n\n` : ''}${imageInfo.width && imageInfo.height ? `**Dimensions:** ${imageInfo.width} × ${imageInfo.height}px\n\n` : ''}**Source:** ${pageUrl}`,
    author: [],
    description: imageInfo.alt || 'Image clip',
    published: null,
    imageOnly: true
  };

  await handleContentExtracted(clipData, tab);
}

// ===== BULK CLIP ALL TABS =====

// Helper: Send update to status popup
function sendBulkClipUpdate(data) {
  // Update local state
  if (data.tabId) {
    bulkClipState[data.tabId] = { ...bulkClipState[data.tabId], ...data };
  }

  // Broadcast to popup
  chrome.runtime.sendMessage({
    type: 'BULK_CLIP_UPDATE',
    data
  }).catch(() => {
    // Popup might not be open, ignore error
  });
}

// Helper: Determine processing type for a tab
function getProcessingType(url, settings) {
  if (isYouTubeSite(url)) {
    return url.includes('/shorts/') ? 'youtube-shorts' : 'youtube';
  }
  if (settings.bypassMedium && isMediumSite(url)) {
    return 'medium';
  }
  if (settings.autoArchive && shouldArchive(url, settings.archiveSites)) {
    return 'archive';
  }
  if (url.includes('twitter.com') || url.includes('x.com')) {
    return 'twitter';
  }
  return 'standard';
}

let bulkInProgress = false;
async function handleBulkClipTabs(windowId) {
  if (bulkInProgress) {
    showNotification('Bulk clip running', 'Wait for the current batch to finish.', 'icons/icon48.png');
    return;
  }
  bulkInProgress = true;
  try {
    await runBulkClipTabs(windowId);
  } finally {
    bulkInProgress = false;
  }
}

async function runBulkClipTabs(windowId) {
  console.log('Starting bulk clip for window:', windowId);

  // Reset state for new bulk clip
  bulkClipState = {};

  // Get all tabs in the current window
  const tabs = await chrome.tabs.query({ windowId });

  console.log(`Found ${tabs.length} tabs to clip`);

  // Filter out invalid tabs
  const validTabs = tabs.filter(tab => {
    // Skip tabs without URL first (prevents TypeError on .startsWith())
    if (!tab.url) {
      console.log('Skipping tab without URL');
      return false;
    }
    // Skip browser-internal and non-web pages
    if (!isClippablePage(tab.url)) {
      console.log('Skipping invalid tab:', tab.url);
      return false;
    }
    return true;
  });

  console.log(`${validTabs.length} valid tabs to clip (${tabs.length - validTabs.length} skipped)`);

  if (validTabs.length === 0) {
    showNotification(
      'No Valid Tabs',
      'No clippable tabs found in this window',
      'icons/icon48.png'
    );
    return;
  }

  // Get recently clipped URLs to avoid duplicates
  const history = await new Promise(resolve => {
    chrome.storage.local.get(['clippingHistory'], (result) => {
      resolve(result.clippingHistory || []);
    });
  });

  // Get URLs clipped in last 5 minutes to avoid immediate duplicates
  const fiveMinutesAgo = Date.now() - (5 * 60 * 1000);
  const recentlyClippedUrls = new Set(
    history
      .filter(h => h.status === 'success' && h.url && new Date(h.timestamp).getTime() > fiveMinutesAgo)
      .map(h => h.url)
  );

  // Filter out recently clipped URLs
  const tabsToClip = validTabs.filter(tab => {
    if (recentlyClippedUrls.has(tab.url)) {
      console.log('Skipping recently clipped:', tab.url);
      return false;
    }
    return true;
  });

  const duplicatesSkipped = validTabs.length - tabsToClip.length;

  console.log(`${tabsToClip.length} tabs to clip (${duplicatesSkipped} duplicates skipped)`);

  if (tabsToClip.length === 0) {
    showNotification(
      'All Tabs Already Clipped',
      'All tabs were clipped in the last 5 minutes',
      'icons/icon48.png'
    );
    return;
  }

  const settings = await getSettings();

  // Initialize state for all tabs
  tabsToClip.forEach(tab => {
    bulkClipState[tab.id] = {
      tabId: tab.id,
      title: tab.title,
      url: tab.url,
      favicon: tab.favIconUrl,
      status: 'pending',
      processingType: getProcessingType(tab.url, settings)
    };
  });

  // Open status popup
  try {
    const popup = await chrome.windows.create({
      url: chrome.runtime.getURL('bulk-clip-status.html'),
      type: 'popup',
      width: 500,
      height: 550,
      focused: true
    });
    bulkClipPopupId = popup.id;
  } catch (error) {
    console.warn('Could not open status popup:', error);
  }

  // Small delay to let popup initialize
  await new Promise(resolve => setTimeout(resolve, 300));

  // Use rate limiter for safety (3 clips per second)
  await rateLimiterReady;
  const limiter = RateLimiter ? new RateLimiter(3, 1000) : null;

  let successCount = 0;
  let failCount = 0;

  if (limiter) {
    console.log(`Using rate limiter for ${tabsToClip.length} tabs (3 req/sec)`);

    const result = await limiter.batchProcess(
      tabsToClip,
      async (tab) => {
        // Send processing update
        sendBulkClipUpdate({
          tabId: tab.id,
          status: 'processing',
          processingType: getProcessingType(tab.url, settings)
        });

        try {
          await clipTabSmart(tab, settings);
          sendBulkClipUpdate({
            tabId: tab.id,
            status: 'success'
          });
        } catch (error) {
          sendBulkClipUpdate({
            tabId: tab.id,
            status: 'failed',
            error: error.message
          });
          throw error;
        }
        return tab;
      },
      {
        onProgress: (progress) => {
          console.log(`Bulk clip progress: ${progress.current}/${progress.total}`);

          // Update badge
          chrome.action.setBadgeText({
            text: `${progress.current}/${progress.total}`
          });
          chrome.action.setBadgeBackgroundColor({ color: '#4CAF50' }); // Green
        },
        continueOnError: true
      }
    );

    successCount = result.successCount;
    failCount = result.errorCount;

    // Clear badge
    chrome.action.setBadgeText({ text: '' });

  } else {
    // Fallback: sequential processing
    console.warn('Rate limiter not available, using sequential processing');

    for (let i = 0; i < tabsToClip.length; i++) {
      const tab = tabsToClip[i];

      // Send processing update
      sendBulkClipUpdate({
        tabId: tab.id,
        status: 'processing',
        processingType: getProcessingType(tab.url, settings)
      });

      try {
        console.log(`Clipping tab ${i + 1}/${tabsToClip.length}: ${tab.url}`);

        // Update badge
        chrome.action.setBadgeText({ text: `${i + 1}/${tabsToClip.length}` });
        chrome.action.setBadgeBackgroundColor({ color: '#4CAF50' });

        await clipTabSmart(tab, settings);
        sendBulkClipUpdate({
          tabId: tab.id,
          status: 'success'
        });
        successCount++;
      } catch (error) {
        console.error(`Failed to clip tab ${tab.url}:`, error);
        sendBulkClipUpdate({
          tabId: tab.id,
          status: 'failed',
          error: error.message
        });
        failCount++;
      }
    }

    // Clear badge
    chrome.action.setBadgeText({ text: '' });
  }

  // Send completion message to popup
  chrome.runtime.sendMessage({
    type: 'BULK_CLIP_COMPLETE',
    data: { successCount, failCount, duplicatesSkipped }
  }).catch(() => {});

  // Log to history
  await logToHistory({
    type: 'bulk-clip-tabs',
    timestamp: new Date().toISOString(),
    tabsFound: tabs.length,
    validTabs: validTabs.length,
    duplicatesSkipped,
    clipped: successCount,
    failed: failCount,
    title: `Bulk clip (${successCount} saved, ${failCount} failed)`,
    status: failCount ? 'failed' : 'success'
  });

  // Show completion notification
  const message = `Clipped ${successCount} tab${successCount !== 1 ? 's' : ''}${failCount > 0 ? ` (${failCount} failed)` : ''}${duplicatesSkipped > 0 ? ` • ${duplicatesSkipped} duplicate${duplicatesSkipped !== 1 ? 's' : ''} skipped` : ''}`;

  showNotification(
    'Bulk Clip Complete',
    message,
    'icons/icon48.png'
  );

  console.log('Bulk clip complete:', { successCount, failCount, duplicatesSkipped });
}

// Clip a single tab with smart routing
async function clipTabSmart(tab, settings) {
  console.log('Clipping tab:', tab.url);

  // Check if this is a paywalled site
  if (settings.autoArchive && shouldArchive(tab.url, settings.archiveSites)) {
    await handlePaywalledSite(tab);
    return;
  }

  // Check if this is a Medium article
  if (settings.bypassMedium && isMediumSite(tab.url)) {
    await handleMediumArticle(tab);
    return;
  }

  // Standard and YouTube pages both use content.js.
  const data = await extractForClip(tab.id);
  return handleContentExtracted(data, tab);
}

// Initialize auto-sync alarm on startup
setupAutoSyncAlarm();

console.log('Background script ready (v2.1 with context menu & keyboard shortcuts)');
