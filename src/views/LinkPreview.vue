<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { PropType } from 'vue';
import type Hls from 'hls.js';
import { imagePreviewUrl, isImageType, isVideoType, normalizeMediaType } from '@/lib';

// Editor tile for an attachment that is already stored (an edited tweet's
// attachments, or a CID link). Edited attachments carry the feed's display URL,
// so the preview requests the same URLs the feed did and is served from the
// browser cache. A bare CID link has no serving node yet and keeps a label.
const emit = defineEmits(["linkRemoved", "dragStart", "dragOver", "dragLeave", "drop", "dragEnd"])
const props = defineProps({
    media: {type: Object as PropType<MimeiFileType>, required: true},
    dragged: {type: Boolean, required: false, default: false},
    dragOver: {type: Boolean, required: false, default: false},
})

const mediaType = computed(() => normalizeMediaType(props.media.type))
const hasUrl = computed(() => /^https?:\/\//.test(props.media.mid))
const caption = computed(() => props.media.fileName || props.media.mid)
const label = computed(() => {
    if (!hasUrl.value) return 'cid'
    const name = props.media.fileName || ''
    const dot = name.lastIndexOf('.')
    return dot >= 0 ? name.substring(dot + 1) : mediaType.value
})

const videoElement = ref<HTMLVideoElement | null>(null)
let hls: Hls | null = null

function releaseHls() {
    hls?.destroy()
    hls = null
}

// The feed's VideoJS resolves which HLS playlist a stream has and records it
// on the attachment; without that record, try the same two names it probes.
function loadHlsFrame(Hls: typeof import('hls.js').default, video: HTMLVideoElement, names: string[]) {
    const url = `${props.media.mid}/${names[0]}`
    if (!Hls.isSupported()) {
        video.src = url
        return
    }
    const instance = new Hls({ startLevel: 0, maxBufferLength: 1, maxMaxBufferLength: 2 })
    hls = instance
    // One fragment paints the first frame; the editor never plays the video.
    instance.on(Hls.Events.FRAG_BUFFERED, () => instance.stopLoad())
    instance.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return
        releaseHls()
        if (data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR && names.length > 1) {
            loadHlsFrame(Hls, video, names.slice(1))
        }
    })
    instance.loadSource(url)
    instance.attachMedia(video)
}

watch([videoElement, () => props.media.mid], async ([video], _, onCleanup) => {
    if (!video || mediaType.value !== 'hls_video') return
    let cancelled = false
    onCleanup(() => {
        cancelled = true
        releaseHls()
    })
    try {
        const { default: Hls } = await import('hls.js')
        if (cancelled) return
        const resolved = props.media.playlist
        loadHlsFrame(Hls, video, resolved ? [resolved] : ['master.m3u8', 'playlist.m3u8'])
    } catch (error) {
        console.error('Cannot load HLS preview', error)
    }
})

function onDragStart(e: DragEvent) {
    emit("dragStart")
    e.dataTransfer!.effectAllowed = 'move'
}
</script>

<template>
    <div
        class="postbox_media_photo_wrapper"
        :class="{ 'dragging': props.dragged, 'drag-over': props.dragOver }"
        @dragover="emit('dragOver', $event)"
        @dragleave="emit('dragLeave')"
        @drop="emit('drop', $event)"
    >
        <div style="position: absolute; display: flex; top: -5px; right: -5px; z-index: 20;">
            <button @click='emit("linkRemoved")' :title="$t('common.close')" class="btn-reset" type="button">
            <svg style="width:20px; height:20px;">
                <circle cx="10" cy="10" r="10" stroke="black" stroke-width="0" fill="#ee8855" />
                <line x1="5" y1="5" x2="15" y2="15" style="stroke:#fff;stroke-width:2"></line>
                <line x1="15" y1="5" x2="5" y2="15" style="stroke:#fff;stroke-width:2"></line>
            </svg>
            </button>
        </div>
        <div
            class="postbox_media_photo_img_wrapper"
            draggable="true"
            @dragstart="onDragStart"
            @dragend="emit('dragEnd')"
        >
            <img v-if="hasUrl && isImageType(mediaType)" :src="imagePreviewUrl(media)" :alt="$t('media.thumbnail')"
                class="postbox_media_photo_img" draggable="false">
            <!-- Same source as the feed's MP4 player, so its cached bytes paint the frame. -->
            <video v-else-if="hasUrl && mediaType === 'video'" :src="media.mid + '#t=1'" preload="metadata"
                muted playsinline class="postbox_media_photo_img link-preview-media"></video>
            <video v-else-if="hasUrl && isVideoType(mediaType)" ref="videoElement" preload="metadata"
                muted playsinline class="postbox_media_photo_img link-preview-media"></video>
            <div v-else class="link-preview-label">{{ label }}</div>
        </div>
        <div style="overflow:hidden; height:40px; position:absolute; bottom: 0px; left: 0px; right: 0px; padding: 5px 3px 0px 3px; background: rgba(255, 255, 255, 0.95);">
            <div style="font-size:small; overflow-wrap: break-word;">{{ caption }}</div>
        </div>
    </div>
</template>

<!-- Tile layout (.postbox_media_photo_*) is shared with Preview.vue's global styles. -->
<style scoped>
.link-preview-media {
    pointer-events: none;
}
.link-preview-label {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    background: #f5f5f5;
    color: #333;
    font: 32px serif;
}
</style>
