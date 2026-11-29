<script setup lang='ts'>
import { onMounted, onUnmounted, ref, computed, nextTick, provide, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { PropType } from 'vue'
import { useRouter } from 'vue-router';
import { AudioPlaylistPlayer, MediaView, ItemHeader, TweetActionBar } from '@/views';
import ForwardedByLabel from '@/views/ForwardedByLabel.vue';
import { useTweetStore } from '@/stores';
import { avatarSrc, imagePreviewUrl, isImageType, isVideoType, normalizeMediaType, tweetDetailPath } from '@/lib';
import { UserAvatar } from '@/components';
import {
  TWEET_MEDIA_COORDINATOR_TWEET_ID_KEY,
  type MediaLoadState,
} from '@/composables/useTweetMediaLoadingCoordinator';

const { t } = useI18n();
const tweetStore = useTweetStore()
const router = useRouter()

const props = defineProps({
  tweet: { type: Object as PropType<Tweet>, required: true },
  isQuoted: { type: Boolean, required: false, default: false },
  isComment: { type: Boolean, required: false, default: false },
  parentTweet: { type: Object as PropType<Tweet>, required: false },
  mediaLoadStateFor: { type: Function as PropType<(media: MimeiFileType) => MediaLoadState>, required: false },
  maxContentLines: { type: Number, required: false },
});

const forwardedCommentParent = ref<Tweet | null>();
const currentTweet = ref(props.tweet);
// Derive the card from the current object so an editor's embed changes appear
// immediately, including transitions between ordinary tweets and pure retweets.
const originalTweet = computed(() => currentTweet.value.savedParentTweet ?? currentTweet.value.originalTweet);
const isRetweet = computed(() => !currentTweet.value.savedParentTweet
  && !!currentTweet.value.originalTweetId && !!originalTweet.value && !tweetHasOwnBody(currentTweet.value));

// Feed scheduling is keyed by the rendered row (the retweet wrapper), while
// the content passed to MediaView can be the original tweet. Keep registration
// on the row ID so visibility and preload lookups use the same identity.
provide(TWEET_MEDIA_COORDINATOR_TWEET_ID_KEY, computed(() => props.tweet.mid));

function tweetHasOwnBody(tweet: Tweet | null | undefined): boolean {
  if (!tweet) return false;
  if (typeof tweet.title === 'string' && tweet.title.trim()) return true;
  if (typeof tweet.content === 'string' && tweet.content.trim()) return true;
  return Array.isArray(tweet.attachments) && tweet.attachments.length > 0;
}

watch(() => currentTweet.value.originalTweetId, async (id, _previous, onCleanup) => {
  let active = true;
  onCleanup(() => { active = false; });
  if (id && !currentTweet.value.savedParentTweet && !currentTweet.value.originalTweet) {
    const original = await tweetStore.fetchTweet(
        id,
        currentTweet.value.originalAuthorId,
        false, false, false, false,
        { provider: currentTweet.value.provider }
      ).catch(() => null);
    if (active) currentTweet.value.originalTweet = original;
  }
}, { immediate: true });

watch(() => isRetweet.value && !props.isQuoted && originalTweet.value?.quotedCommentAuthorId
  ? originalTweet.value : null, async (original, _previous, onCleanup) => {
  let active = true;
  onCleanup(() => { active = false; });
  forwardedCommentParent.value = null;
  if (original?.originalTweetId) {
    const parent = original.originalTweet
      || await tweetStore.fetchTweet(
        original.originalTweetId, original.originalAuthorId
      ).catch(() => null);
    if (active) {
      forwardedCommentParent.value = parent;
      original.originalTweet = parent;
    }
  }
}, { immediate: true });

const quotedTweet = computed(() => isRetweet.value ? forwardedCommentParent.value : originalTweet.value);
const showQuote = computed(() => !props.isQuoted && (isRetweet.value
  ? !!forwardedCommentParent.value
  : !!(currentTweet.value.originalTweetId || currentTweet.value.savedParentTweet)));
const quoteAttachment = computed(() => quotedTweet.value?.attachments?.[0]);
// The quote card clips its text, but the browser still lays out all of it, so a
// long quoted document slowed the feed. Render only a bounded prefix — far more
// than the card can show (matches the iOS and Android quote cards).
const QUOTE_PREVIEW_MAX_CHARS = 4096;
const quoteText = computed(() =>
  [quotedTweet.value?.title, quotedTweet.value?.content]
    .filter(Boolean)
    .join('\n\n')
    .replace(/<br\b[^>]*\/?>|<\/(?:p|div)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .trim()
    .slice(0, QUOTE_PREVIEW_MAX_CHARS)
);

function cacheQuoteForDetail(tweet: Tweet) {
  sessionStorage.setItem('tweetDetail', JSON.stringify(tweet));
}

const displayedTweet = computed(() => {
  return isRetweet.value && originalTweet.value ? originalTweet.value : currentTweet.value;
});

function applyActionUpdate(updatedTweet: Tweet) {
  if (isRetweet.value && originalTweet.value) {
    currentTweet.value.originalTweet = updatedTweet;
    return;
  }
  currentTweet.value = updatedTweet;
}

function openDetailView() {
  cacheQuoteForDetail(displayedTweet.value);
  router.push(tweetDetailPath(displayedTweet.value, props.isComment ? props.parentTweet : undefined));
}

function onTextClick(event: MouseEvent) {
  // Don't navigate if user clicked on a link
  if ((event.target as HTMLElement).closest('a')) return;
  openDetailView();
}

function linkify(text: string) {
  const urlPattern = /(\b(https?|ftp|file):\/\/[-A-Z0-9+&@#\/%?=~_|!:,.;]*[-A-Z0-9+&@#\/%=~_|])/ig;
  return text.replace(urlPattern, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
}

const tweetContentHtml = computed(() => {
  if (!displayedTweet.value.content) {
    return '';
  }

  // Some providers encode line breaks as `<br>` tags; normalize to `\n`
  // so the same truncation algorithm works for both tweets and comments.
  const normalizedContent = displayedTweet.value.content
    // Match `<br>`, `<br/>`, and `<br ...>` (with attributes) safely.
    .replace(/<br\b[^>]*\/?>/gi, '\n')
    // Paragraph / block separators (best-effort) to keep line counting consistent.
    .replace(/<\/p>/gi, '\n')
    .replace(/<\/div>/gi, '\n')
    // Remove any remaining HTML tags so truncation never cuts through markup.
    .replace(/<[^>]+>/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');

  return linkify(normalizedContent);
});

const isContentExpanded = ref(false);
const contentClampMaxHeight = computed(() =>
  !isContentExpanded.value && props.maxContentLines && props.maxContentLines > 0
    ? `calc(${props.maxContentLines} * var(--tweet-post-line-height))`
    : 'none',
);

const contentElement = ref<HTMLElement | null>(null);
const tweetContainerElement = ref<HTMLElement | null>(null);
const isContentClipped = ref(false);
let contentResizeObserver: ResizeObserver | null = null;
let tweetVisibilityObserver: IntersectionObserver | null = null;

function updateContentOverflow() {
  const element = contentElement.value;
  isContentClipped.value = !!(
    element &&
    !isContentExpanded.value &&
    props.maxContentLines &&
    props.maxContentLines > 0 &&
    element.scrollHeight > element.clientHeight + 1
  );
}

function expandContent() {
  isContentExpanded.value = true;
  isContentClipped.value = false;
}

function restoreCollapsedContent() {
  if (!isContentExpanded.value) return;
  isContentExpanded.value = false;
  void nextTick(updateContentOverflow);
}

watch(
  [contentElement, tweetContentHtml, () => props.maxContentLines],
  ([element], [previousElement]) => {
    if (previousElement instanceof HTMLElement) contentResizeObserver?.unobserve(previousElement);
    if (element instanceof HTMLElement) contentResizeObserver?.observe(element);
    void nextTick(updateContentOverflow);
  },
  { flush: 'post' },
);

onMounted(() => {
  contentResizeObserver = new ResizeObserver(updateContentOverflow);
  if (contentElement.value) contentResizeObserver.observe(contentElement.value);

  tweetVisibilityObserver = new IntersectionObserver(([entry]) => {
    if (entry && !entry.isIntersecting) restoreCollapsedContent();
  });
  if (tweetContainerElement.value) tweetVisibilityObserver.observe(tweetContainerElement.value);

  void nextTick(updateContentOverflow);
});

onUnmounted(() => {
  contentResizeObserver?.disconnect();
  tweetVisibilityObserver?.disconnect();
});

// iOS MediaGrid algorithm implementation
const gridAspectRatio = computed(() => {
  const attachments = mediaAttachments.value;
  const count = attachments.length;
  
  if (count === 0) return 1;
  if (count === 1) {
    const ar = attachments[0].aspectRatio || 1;
    if (ar < 0.9) return 0.9; // Portrait aspect ratio
    return ar; // Use actual aspect ratio for landscape
  }
  if (count === 2) {
    const ar0 = attachments[0].aspectRatio ?? 1;
    const ar1 = attachments[1].aspectRatio ?? 1;
    const isPortrait0 = ar0 < 1;
    const isPortrait1 = ar1 < 1;
    const isLandscape0 = ar0 > 1;
    const isLandscape1 = ar1 > 1;
    
    if (isPortrait0 && isPortrait1) {
      return 3.0 / 2.0; // Both portrait: horizontal, aspect 3:2
    } else if (isLandscape0 && isLandscape1) {
      return 4.0 / 5.0; // Both landscape: vertical, aspect 4:5
    } else {
      return 2.0; // Mixed: horizontal, aspect 2:1
    }
  }
  // For 4+ items, check orientation of first 4 items
  if (count >= 4) {
    const ar0 = attachments[0].aspectRatio ?? 1;
    const ar1 = attachments[1].aspectRatio ?? 1;
    const ar2 = attachments[2].aspectRatio ?? 1;
    const ar3 = attachments[3].aspectRatio ?? 1;
    
    const allPortrait = ar0 < 1 && ar1 < 1 && ar2 < 1 && ar3 < 1;
    const allLandscape = ar0 > 1 && ar1 > 1 && ar2 > 1 && ar3 > 1;
    
    if (allPortrait) {
      return 0.8; // All portrait: aspect 0.8
    } else if (allLandscape) {
      return 1.618; // All landscape: golden ratio
    }
  }
  // Default for 4+ items (mixed orientations)
  return 1.0;
});

const isPortrait = (attachment: MimeiFileType) => {
  const ar = attachment.aspectRatio || 1;
  return ar < 1.0;
};

const isLandscape = (attachment: MimeiFileType) => {
  const ar = attachment.aspectRatio || 1;
  return ar > 1.0;
};

// Filter audio into a compact playlist separate from the visual media grid.
const audioAttachments = computed(() => {
  const attachments = displayedTweet.value.attachments || [];
  return attachments.filter((attachment: MimeiFileType) => {
    const normalizedType = normalizeMediaType(attachment.type);
    return normalizedType.includes('audio');
  });
});

// Filter visual media attachments (image, video only)
const mediaAttachments = computed(() => {
  const attachments = displayedTweet.value.attachments || [];
  return attachments.filter((attachment: MimeiFileType) => {
    const normalizedType = normalizeMediaType(attachment.type);
    return normalizedType.includes('image') || 
           normalizedType.includes('video');
  });
});

function mediaLoadState(media: MimeiFileType): MediaLoadState {
  return props.mediaLoadStateFor?.(media) ?? 'visible';
}

// Filter out media attachments (image, video, audio) to get documents
const documentAttachments = computed(() => {
  const attachments = displayedTweet.value.attachments || [];
  return attachments.filter((attachment: MimeiFileType) => {
    const normalizedType = normalizeMediaType(attachment.type);
    return !normalizedType.includes('image') && 
           !normalizedType.includes('video') && 
           !normalizedType.includes('audio');
  });
});

// Format file size in human-readable form
function formatFileSize(bytes: number | undefined): string {
  if (!bytes || bytes === 0) return '0 ' + t('size.bytes');
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

// Check if a file type can be viewed directly in the browser
function isBrowserViewable(doc: MimeiFileType): boolean {
  const normalizedType = normalizeMediaType(doc.type);
  const fileName = doc.fileName?.toLowerCase() || '';
  
  // Check MIME types that browsers can display
  const viewableMimeTypes = [
    'application/pdf',
    'text/html',
    'application/xhtml+xml',
    'text/plain',
    'text/css',
    'text/javascript',
    'text/json',
    'text/xml',
    'application/xml',
    'application/json',
    'text/markdown',
    'text/x-markdown',
    'text/csv',
    'application/javascript',
    'application/x-javascript'
  ];
  
  // Check if MIME type is viewable
  for (const viewableType of viewableMimeTypes) {
    if (normalizedType.includes(viewableType)) {
      return true;
    }
  }
  
  // Also check file extensions as fallback
  const viewableExtensions = ['.pdf', '.html', '.htm', '.txt', '.css', '.js', '.json', '.xml', '.md', '.markdown', '.csv'];
  for (const ext of viewableExtensions) {
    if (fileName.endsWith(ext)) {
      return true;
    }
  }
  
  return false;
}

// Handle document click - open browser-viewable files directly, download others with filename
async function handleDocumentClick(event: MouseEvent, doc: MimeiFileType) {
  // Prevent the tweet detail view from opening
  event.stopPropagation();
  
  // Get the document URL
  let docUrl: string;
  
  // If mid is already a full URL, use it directly
  if (doc.mid.startsWith('http://') || doc.mid.startsWith('https://')) {
    docUrl = doc.mid;
  } else {
    // Extract hash from mid if it contains a path separator
    const lastIndexOf = doc.mid.lastIndexOf("/");
    const hash = lastIndexOf > 0 ? doc.mid.substring(lastIndexOf + 1) : doc.mid;
    
    // Get provider IP from the tweet
    const providerIp = displayedTweet.value.provider || displayedTweet.value.author?.providerIp;
    const baseUrl = providerIp ? `http://${providerIp}` : window.location.origin;
    
    // Construct the full URL using tweetStore.getMediaUrl
    docUrl = tweetStore.getMediaUrl(hash, baseUrl);
  }
  
  // Check if the document can be viewed directly in the browser
  if (isBrowserViewable(doc)) {
    // Open browser-viewable files directly in a new tab
    window.open(docUrl, '_blank');
    return;
  }
  
  // For files that browsers cannot display, download with filename
  const filename = doc.fileName || 'document';
  
  try {
    // Fetch the file as a blob
    const response = await fetch(docUrl);
    if (!response.ok) {
      throw new Error('Network response was not ok');
    }
    
    const blob = await response.blob();
    
    // Create a blob URL
    const blobUrl = window.URL.createObjectURL(blob);
    
    // Create download link with the filename
    const link = document.createElement('a');
    link.href = blobUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    
    // Clean up the blob URL after a short delay
    setTimeout(() => {
      window.URL.revokeObjectURL(blobUrl);
    }, 100);
  } catch (error) {
    console.error('Download failed:', error);
    // Fallback: open in new tab if download fails
    window.open(docUrl, '_blank');
  }
}

</script>

<template>
  <div
    ref='tweetContainerElement'
    :class="['tweet-container', isQuoted ? 'is-quoted' : 'card']"
    :data-tweet-mid='props.tweet.mid'
  >
    <ForwardedByLabel v-if="!isQuoted && isRetweet" :tweet="currentTweet" />
    <div v-if="!currentTweet.savedTweetUnavailable" class='card-header d-flex align-items-start' @click.prevent='openDetailView'>
      <ItemHeader
        :tweet='originalTweet'
        :actual-tweet='currentTweet'
        :author='originalTweet?.author'
        :timestamp='displayedTweet.timestamp as number'
        :is-retweet='isRetweet'
        :parent-tweet='parentTweet'
        :is-comment='isComment'
        v-if='isRetweet && originalTweet'
      />
      <ItemHeader
        v-else
        :tweet='displayedTweet'
        :author='displayedTweet.author'
        :timestamp='displayedTweet.timestamp as number'
        :parent-tweet='parentTweet'
        :is-comment='isComment'
      />
    </div>
    <div class='card-body' :id="props.tweet.mid">
      <p v-if="currentTweet.savedTweetUnavailable" class="quoted-tweet-placeholder">
        {{ t('tweet.savedTweetUnavailable') }}
      </p>
      <div
        v-if='displayedTweet.content'
        class='tweet-content-wrapper tweet-post-text'
        @click='onTextClick'
      >
        <p ref='contentElement' class='tweet-content-clamp' :style='{ maxHeight: contentClampMaxHeight }'
          v-html='tweetContentHtml'></p>
        <button
          v-if='isContentClipped'
          type='button'
          class='tweet-content-more'
          @click.stop='expandContent'
        >
          {{ t('tweet.showMore') }}...
        </button>
      </div>
      <AudioPlaylistPlayer
        v-if='audioAttachments.length > 0'
        class='tweet-audio-player'
        :media-list='audioAttachments'
      />
      <div v-if='mediaAttachments.length > 0' class='media-attachments' :style='{ aspectRatio: gridAspectRatio }'>
        <!-- Media identity must follow the attachment, not its slot, so edits replace stateful players. -->
        <!-- 1 item -->
        <div v-if='mediaAttachments.length === 1' class='single-attachment'>
          <MediaView
            prefer-image-preview
            :key='mediaAttachments[0].mid'
            :media='mediaAttachments[0]'
            :tweet='displayedTweet'
            :media-list='mediaAttachments'
            :media-index='0'
            :media-load-state='mediaLoadState(mediaAttachments[0])'
            class='img-fluid portrait-center'
          ></MediaView>
        </div>
        
        <!-- 2 items -->
        <template v-else-if='mediaAttachments.length === 2'>
          <div v-if='isPortrait(mediaAttachments[0]) && isPortrait(mediaAttachments[1])' class='grid-2-portrait'>
            <MediaView
              prefer-image-preview
              v-for='(media, index) in mediaAttachments'
              :key='media.mid'
              :media='media'
              :tweet='displayedTweet'
              :media-list='mediaAttachments'
              :media-index='index'
              :media-load-state='mediaLoadState(media)'
              class='grid-item'
            ></MediaView>
          </div>
          <div v-else-if='isLandscape(mediaAttachments[0]) && isLandscape(mediaAttachments[1])' class='grid-2-landscape'>
            <MediaView
              prefer-image-preview
              v-for='(media, index) in mediaAttachments'
              :key='media.mid'
              :media='media'
              :tweet='displayedTweet'
              :media-list='mediaAttachments'
              :media-index='index'
              :media-load-state='mediaLoadState(media)'
              class='grid-item'
            ></MediaView>
          </div>
          <div v-else class='grid-2-mixed'>
            <MediaView
              prefer-image-preview
              :key='mediaAttachments[0].mid'
              :media='mediaAttachments[0]'
              :tweet='displayedTweet'
              :media-list='mediaAttachments'
              :media-index='0'
              :media-load-state='mediaLoadState(mediaAttachments[0])'
              :class='["grid-item", isPortrait(mediaAttachments[0]) ? "grid-item-portrait" : "grid-item-landscape"]'
            ></MediaView>
            <MediaView
              prefer-image-preview
              :key='mediaAttachments[1].mid'
              :media='mediaAttachments[1]'
              :tweet='displayedTweet'
              :media-list='mediaAttachments'
              :media-index='1'
              :media-load-state='mediaLoadState(mediaAttachments[1])'
              :class='["grid-item", isPortrait(mediaAttachments[1]) ? "grid-item-portrait" : "grid-item-landscape"]'
            ></MediaView>
          </div>
        </template>
        
        <!-- 3 items -->
        <template v-else-if='mediaAttachments.length === 3'>
          <div v-if='isPortrait(mediaAttachments[0]) && isPortrait(mediaAttachments[1]) && isPortrait(mediaAttachments[2])' class='grid-3-all-portrait'>
            <MediaView
              prefer-image-preview
              :key='mediaAttachments[0].mid'
              :media='mediaAttachments[0]'
              :tweet='displayedTweet'
              :media-list='mediaAttachments'
              :media-index='0'
              :media-load-state='mediaLoadState(mediaAttachments[0])'
              class='grid-item grid-item-golden-left'
            ></MediaView>
            <div class='grid-item-golden-right'>
              <MediaView
                prefer-image-preview
                v-for='idx in [1, 2]'
                :key='mediaAttachments[idx].mid'
                :media='mediaAttachments[idx]'
                :tweet='displayedTweet'
                :media-list='mediaAttachments'
                :media-index='idx'
                :media-load-state='mediaLoadState(mediaAttachments[idx])'
                class='grid-item'
              ></MediaView>
            </div>
          </div>
          <div v-else-if='isLandscape(mediaAttachments[0]) && isLandscape(mediaAttachments[1]) && isLandscape(mediaAttachments[2])' class='grid-3-all-landscape'>
            <MediaView
              prefer-image-preview
              :key='mediaAttachments[0].mid'
              :media='mediaAttachments[0]'
              :tweet='displayedTweet'
              :media-list='mediaAttachments'
              :media-index='0'
              :media-load-state='mediaLoadState(mediaAttachments[0])'
              class='grid-item grid-item-golden-top'
            ></MediaView>
            <div class='grid-item-golden-bottom'>
              <MediaView
                prefer-image-preview
                v-for='idx in [1, 2]'
                :key='mediaAttachments[idx].mid'
                :media='mediaAttachments[idx]'
                :tweet='displayedTweet'
                :media-list='mediaAttachments'
                :media-index='idx'
                :media-load-state='mediaLoadState(mediaAttachments[idx])'
                class='grid-item'
              ></MediaView>
            </div>
          </div>
          <div v-else-if='isPortrait(mediaAttachments[0])' class='grid-3-first-portrait'>
            <MediaView
              prefer-image-preview
              :key='mediaAttachments[0].mid'
              :media='mediaAttachments[0]'
              :tweet='displayedTweet'
              :media-list='mediaAttachments'
              :media-index='0'
              :media-load-state='mediaLoadState(mediaAttachments[0])'
              class='grid-item grid-item-left-tall'
            ></MediaView>
            <div class='grid-item-right-stacked'>
              <MediaView
                prefer-image-preview
                v-for='idx in [1, 2]'
                :key='mediaAttachments[idx].mid'
                :media='mediaAttachments[idx]'
                :tweet='displayedTweet'
                :media-list='mediaAttachments'
                :media-index='idx'
                :media-load-state='mediaLoadState(mediaAttachments[idx])'
                class='grid-item'
              ></MediaView>
            </div>
          </div>
          <div v-else class='grid-3-first-landscape'>
            <MediaView
              prefer-image-preview
              :key='mediaAttachments[0].mid'
              :media='mediaAttachments[0]'
              :tweet='displayedTweet'
              :media-list='mediaAttachments'
              :media-index='0'
              :media-load-state='mediaLoadState(mediaAttachments[0])'
              class='grid-item grid-item-top-wide'
            ></MediaView>
            <div class='grid-item-bottom-two'>
              <MediaView
                prefer-image-preview
                v-for='idx in [1, 2]'
                :key='mediaAttachments[idx].mid'
                :media='mediaAttachments[idx]'
                :tweet='displayedTweet'
                :media-list='mediaAttachments'
                :media-index='idx'
                :media-load-state='mediaLoadState(mediaAttachments[idx])'
                class='grid-item'
              ></MediaView>
            </div>
          </div>
        </template>
        
        <!-- 4+ items -->
        <div v-else class='grid-4-plus'>
          <div class='grid-row'>
            <MediaView
              prefer-image-preview
              v-for='idx in [0, 1]'
              :key='mediaAttachments[idx].mid'
              :media='mediaAttachments[idx]'
              :tweet='displayedTweet'
              :media-list='mediaAttachments'
              :media-index='idx'
              :media-load-state='mediaLoadState(mediaAttachments[idx])'
              class='grid-item'
            ></MediaView>
          </div>
          <div class='grid-row'>
            <MediaView
              prefer-image-preview
              v-for='idx in [2, 3]'
              :key='mediaAttachments[idx].mid'
              :media='mediaAttachments[idx]'
              :tweet='displayedTweet'
              :media-list='mediaAttachments'
              :media-index='idx'
              :media-load-state='mediaLoadState(mediaAttachments[idx])'
              class='grid-item'
              :addtional-items='idx === 3 && mediaAttachments.length > 4 ? mediaAttachments.length - 4 : undefined'
            ></MediaView>
          </div>
        </div>
      </div>
      <div v-if='documentAttachments.length > 0' class='document-attachments'>
        <div 
          v-for='doc in documentAttachments'
          :key='doc.mid'
          class='document-row'
          @click='handleDocumentClick($event, doc)'
        >
          <span class='document-icon'>📄</span>
          <span class='document-filename'>{{ doc.fileName || $t('tweet.unknownFile') }}</span>
          <span class='document-size'>{{ formatFileSize(doc.size) }}</span>
        </div>
      </div>
      <blockquote v-if="showQuote" class="quoted-tweet">
        <RouterLink v-if="quotedTweet" :to="tweetDetailPath(quotedTweet)" class="quote-preview"
          @click="cacheQuoteForDetail(quotedTweet)">
          <div class="quote-preview-author">
            <UserAvatar v-if="quotedTweet.author" :user="quotedTweet.author" alt="" />
            <img v-else :src="avatarSrc(undefined)" alt="" />
            <strong :class="{ 'loading-text': !quotedTweet.author }">{{ quotedTweet.author?.name || quotedTweet.author?.username || t('tweet.loadingAuthor') }}</strong>
            <span :class="{ 'loading-text': !quotedTweet.author }">@{{ quotedTweet.author?.username || t('tweet.loadingUsername') }}</span>
          </div>
          <div class="quote-preview-body">
            <div v-if="quoteAttachment" class="quote-preview-media">
              <img v-if="isImageType(quoteAttachment.type)" :src="imagePreviewUrl(quoteAttachment)" alt=""
                loading="lazy" decoding="async" />
              <template v-else-if="isVideoType(quoteAttachment.type)">
                <video v-if="normalizeMediaType(quoteAttachment.type) === 'video'"
                  :src="quoteAttachment.mid + '#t=0.1'" preload="metadata" playsinline muted aria-hidden="true" />
                <span class="quote-preview-play" aria-hidden="true">▶</span>
              </template>
              <span v-else class="quote-preview-file">{{ quoteAttachment.fileName || quoteAttachment.type }}</span>
            </div>
            <p class="quote-preview-text">{{ quoteText }}</p>
          </div>
        </RouterLink>
        <p v-else class="quoted-tweet-placeholder">{{ t('tweet.tweetNotFound') }}</p>
      </blockquote>
    </div>
    <TweetActionBar v-if="!isQuoted" :tweet="displayedTweet"
      :comment-parent-id="isComment ? parentTweet?.mid : undefined"
      :comment-parent-author-id="isComment ? parentTweet?.authorId : undefined"
      @updated="applyActionUpdate" />
  </div>
</template>

<style scoped>
/* TweetView-specific styles - scoped to .tweet-container to prevent affecting other views */
.tweet-container {
  overflow: hidden;
  /* Profile deep links: scrollIntoView clears fixed AppHeader overlap */
  scroll-margin-top: 52px;
}
.tweet-container.is-quoted {
  --bs-card-cap-bg: transparent;
  background-color: #e8f4f4;
  padding-bottom: 16px;
}
.quoted-tweet {
  margin: 8px 0;
  padding: 0;
  border: 1px solid #c5ced8;
  border-radius: 8px;
  overflow: hidden;
  background-color: #e8f4f4;
}
.quote-preview {
  display: flex;
  aspect-ratio: 3 / 1;
  box-sizing: border-box;
  min-height: 0;
  flex-direction: column;
  gap: 6px;
  padding: 8px 8px 16px;
  color: inherit;
  text-decoration: none;
  background-color: inherit;
}
.quote-preview:hover {
  color: inherit;
  text-decoration: none;
}
.quote-preview-author {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  font-size: 0.875rem;
}
.quote-preview-author strong, .quote-preview-author span {
  overflow: hidden;
  text-overflow: ellipsis;
}
.quote-preview-author :deep(img) {
  flex: none;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  object-fit: cover;
}
.quote-preview-body {
  display: flex;
  flex: 1;
  gap: 8px;
  min-height: 0;
  overflow: hidden;
}
.quote-preview-media {
  position: relative;
  display: grid;
  flex: none;
  height: 100%;
  aspect-ratio: 1;
  place-items: center;
  overflow: hidden;
  border-radius: 8px;
  background: #e6ecf0;
}
.quote-preview-media img, .quote-preview-media video {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.quote-preview-play {
  z-index: 1;
  padding: 2px 5px;
  color: white;
  background: #0009;
  border-radius: 4px;
}
.quote-preview-file {
  padding: 4px;
  font-size: 0.75rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}
.quote-preview-text {
  flex: 1;
  min-width: 0;
  margin: 0;
  overflow: hidden;
  overflow-wrap: anywhere;
  white-space: pre-line;
  font-size: 0.875rem;
}
.quoted-tweet-placeholder {
  margin: 0;
  padding: 12px;
  color: #657786;
  font-size: 14px;
  /* Match the background the embedded tweet itself uses (.tweet-container.is-quoted) */
  background-color: #e8f4f4;
}

/* Remove card styling on mobile for flush layout */
@media (max-width: 575px) {
  .tweet-container.card {
    margin: 0 0 1px 0; /* Keep bottom margin for spacing between tweets */
    border: none;
    border-radius: 0;
  }

  .tweet-container .card-body {
    padding: 0;
  }

  .tweet-container .card-header {
    padding: 0 4px;
  }
}

.single-attachment {
  width: 100%;
  height: 100%;
  display: block;
  position: relative;
  overflow: hidden;
  background-color: #000;
  margin: 0;
  padding: 0;
}

.media-attachments {
  width: 100%;
  position: relative;
  border-radius: 8px;
  overflow: hidden;
  box-sizing: border-box;
  border: 1px solid gray;
  background-color: gray;
}

/* iOS MediaGrid Algorithm Styles */
.media-attachments {
  width: 100%;
  position: relative;
  border-radius: 8px;
  overflow: hidden;
  margin-top: 8px;
}

.grid-item {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  position: relative;
  background-color: #000;
  min-width: 0;
  min-height: 0;
  margin: 0 !important;
  padding: 0 !important;
}

/* Ensure MediaView container fills the grid item */
.grid-item > * {
  width: 100%;
  height: 100%;
  display: block;
}

.grid-item :deep(.container) {
  width: 100% !important;
  height: 100% !important;
  display: block !important;
  overflow: hidden;
  background-color: #000;
  margin: 0 !important;
  padding: 0 !important;
  position: relative !important;
}

/* TweetView-specific: Force images to fill grid containers with cover */
.media-attachments .grid-item :deep(.container) {
  width: 100% !important;
  height: 100% !important;
  position: relative !important;
  display: block !important;
  margin: 0 !important;
  padding: 0 !important;
  overflow: hidden !important;
  background-color: #000 !important;
}

.media-attachments .grid-item :deep(img) {
  position: absolute !important;
  top: 0 !important;
  left: 0 !important;
  width: 100% !important;
  height: 100% !important;
  object-fit: cover !important;
  object-position: center !important;
  display: block !important;
  margin: 0 !important;
  padding: 0 !important;
}

/* TweetView-specific: Force videos to fill grid containers with cover */
.media-attachments .grid-item :deep(.video-container) {
  width: 100% !important;
  height: 100% !important;
  position: relative !important;
  overflow: hidden !important;
  background-color: #000 !important;
  margin: 0 !important;
  padding: 0 !important;
}

.media-attachments .grid-item :deep(.video-wrapper) {
  position: absolute !important;
  top: 0 !important;
  left: 0 !important;
  right: 0 !important;
  bottom: 0 !important;
  width: 100% !important;
  height: 100% !important;
  overflow: hidden !important;
  background-color: #000 !important;
  margin: 0 !important;
  padding: 0 !important;
}

.media-attachments .grid-item :deep(.video) {
  position: absolute !important;
  top: 0 !important;
  left: 0 !important;
  right: 0 !important;
  bottom: 0 !important;
  width: 100% !important;
  height: 100% !important;
  object-fit: cover !important;
  object-position: center !important;
  display: block !important;
  margin: 0 !important;
  padding: 0 !important;
}

/* 2 items - Both portrait: horizontal layout */
.grid-2-portrait {
  display: flex;
  flex-direction: row;
  gap: 1px;
  height: 100%;
  width: 100%;
}

.grid-2-portrait .grid-item {
  flex: 1 1 0;
  min-width: 0;
}

/* 2 items - Both landscape: vertical layout */
.grid-2-landscape {
  display: flex;
  flex-direction: column;
  gap: 1px;
  height: 100%;
  width: 100%;
}

.grid-2-landscape .grid-item {
  flex: 1 1 0;
  min-height: 0;
}

/* 2 items - Mixed: horizontal, portrait 1/3, landscape 2/3 */
.grid-2-mixed {
  display: flex;
  flex-direction: row;
  gap: 1px;
  height: 100%;
  width: 100%;
}

.grid-2-mixed .grid-item-portrait {
  flex: 0 0 33.333%;
  min-width: 0;
}

.grid-2-mixed .grid-item-landscape {
  flex: 0 0 66.666%;
  min-width: 0;
}

/* 3 items - All portrait: golden ratio layout */
.grid-3-all-portrait {
  display: flex;
  flex-direction: row;
  gap: 1px;
  height: 100%;
  width: 100%;
}

.grid-3-all-portrait .grid-item-golden-left {
  flex: 0 0 61.8%;
  min-width: 0;
}

.grid-3-all-portrait .grid-item-golden-right {
  flex: 0 0 38.2%;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.grid-3-all-portrait .grid-item-golden-right .grid-item {
  flex: 1 1 0;
  min-height: 0;
}

/* 3 items - All landscape: golden ratio layout */
.grid-3-all-landscape {
  display: flex;
  flex-direction: column;
  gap: 1px;
  height: 100%;
  width: 100%;
}

.grid-3-all-landscape .grid-item-golden-top {
  flex: 0 0 61.8%;
  min-height: 0;
}

.grid-3-all-landscape .grid-item-golden-bottom {
  flex: 0 0 38.2%;
  min-height: 0;
  display: flex;
  flex-direction: row;
  gap: 1px;
}

.grid-3-all-landscape .grid-item-golden-bottom .grid-item {
  flex: 1 1 0;
  min-width: 0;
}

/* 3 items - First portrait: left tall, right stacked */
.grid-3-first-portrait {
  display: flex;
  flex-direction: row;
  gap: 1px;
  height: 100%;
  width: 100%;
}

.grid-3-first-portrait .grid-item-left-tall {
  flex: 0 0 50%;
  min-width: 0;
}

.grid-3-first-portrait .grid-item-right-stacked {
  flex: 0 0 50%;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.grid-3-first-portrait .grid-item-right-stacked .grid-item {
  flex: 1 1 0;
  min-height: 0;
}

/* 3 items - First landscape: top wide, bottom two */
.grid-3-first-landscape {
  display: flex;
  flex-direction: column;
  gap: 1px;
  height: 100%;
  width: 100%;
}

.grid-3-first-landscape .grid-item-top-wide {
  flex: 0 0 50%;
  min-height: 0;
}

.grid-3-first-landscape .grid-item-bottom-two {
  flex: 0 0 50%;
  min-height: 0;
  display: flex;
  flex-direction: row;
  gap: 1px;
}

.grid-3-first-landscape .grid-item-bottom-two .grid-item {
  flex: 1 1 0;
  min-width: 0;
}

/* 4+ items - 2x2 grid */
.grid-4-plus {
  display: flex;
  flex-direction: column;
  gap: 1px;
  height: 100%;
  width: 100%;
  margin: 0;
  padding: 0;
}

.grid-4-plus .grid-row {
  display: flex;
  flex-direction: row;
  gap: 1px;
  flex: 1 1 0;
  min-height: 0;
  margin: 0;
  padding: 0;
  border: none;
}

.grid-4-plus .grid-row .grid-item {
  flex: 1 1 0;
  min-width: 0;
  min-height: 0;
  width: 100%;
  height: 100%;
  position: relative;
  margin: 0;
  padding: 0;
  border: none;
}

.portrait-center {
  object-fit: cover;
  object-position: center;
  width: 100%;
  height: 100%;
}

/* Ensure single attachment media fills container */
/* TweetView-specific: single attachment with cover */
.single-attachment :deep(.container) {
  width: 100% !important;
  height: 100% !important;
  display: block !important;
  position: relative !important;
  margin: 0 !important;
  padding: 0 !important;
  overflow: hidden !important;
  background-color: #000 !important;
}

.single-attachment :deep(img),
.single-attachment :deep(video),
.single-attachment :deep(.video-container),
.single-attachment :deep(.video-wrapper),
.single-attachment :deep(.video) {
  position: absolute !important;
  top: 50% !important;
  left: 50% !important;
  transform: translate(-50%, -50%) !important;
  width: 100% !important;
  height: 100% !important;
  object-fit: cover !important;
  object-position: center !important;
  display: block !important;
  margin: 0 !important;
  padding: 0 !important;
}

.card {
  width: 100%;
  margin: 0 0 1px 0;
}
.card-header {
  margin: 0;
  padding: 0;
  cursor: pointer;
  background-color: solid #888;
}
.card-body {
  margin: 0;
  padding: 0;
}

.tweet-content-wrapper {
  text-align: left;
  padding: 4px 4px 0 4px;
  cursor: pointer;
}

.tweet-content-clamp {
  margin: 0;
  white-space: pre-wrap;
  overflow: hidden;
}

.tweet-content-clamp :deep(a) {
  color: var(--bs-link-color, blue);
  text-decoration: underline;
}

.tweet-content-more {
  display: block;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--bs-link-color, blue);
  text-decoration: none;
  cursor: pointer;
}

.tweet-audio-player {
  margin-top: 8px;
  margin-left: 8px;
  margin-right: 8px;
  width: calc(100% - 16px);
}

.icon-item {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
}

.icon-number {
  position: absolute;
  bottom: -1px;
  right: -15px;
  font-size: 15px;
  color: rgba(0, 0, 0, 0.819);
}

.icon-row {
  display: flex;
  justify-content: space-around;
}

.icon {
  width: 18px;
  height: 18px;
  transition: transform 0.3s;
  cursor: pointer;
}

.icon:hover {
  transform: scale(1.1);
}

.icon-item span {
  margin-top: 5px;
  color: rgba(0, 0, 0, 0.787);
  font-weight: bold;
  pointer-events: none;
}

.document-attachments {
  margin-top: 12px;
  padding: 8px;
  border-top: 1px solid #e0e0e0;
}

.document-row {
  display: flex;
  align-items: center;
  background-color: #f8f9fa;
  border-radius: 4px;
  transition: background-color 0.2s;
  cursor: pointer;
  padding: 6px 12px;
  margin-bottom: 2px;
}

.document-row:hover {
  background-color: #e9ecef;
}

.document-row:last-child {
  margin-bottom: 0;
}

.document-icon {
  font-size: 20px;
  margin-right: 12px;
  flex-shrink: 0;
}

.document-filename {
  flex: 1;
  min-width: 0;
  font-weight: 500;
  color: #333;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.document-size {
  margin-left: 12px;
  color: #6c757d;
  font-size: 0.9em;
  white-space: nowrap;
  flex-shrink: 0;
}
</style>
