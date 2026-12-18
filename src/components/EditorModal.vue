<script setup lang='ts'>
import { ref, reactive, onMounted, onUnmounted, computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { Loading, Preview, CidPreview } from '@/views'
import { useTweetStore, useAlertStore } from '@/stores'
import { useRoute, useRouter } from 'vue-router';
import { CidModal } from '@/views'
import { attachmentTimeoutMs, postDeadline, UploadDeadline, UploadTimeoutError } from '@/utils/uploadDeadline'
import { uploadVideo, VideoFileReadError, getVideoAspectRatio, getImageAspectRatio, getMediaType, isHeicFile, convertHeicToJpeg } from '@/utils/uploadUtils'
import { attachmentReferenceId, MEDIA_TYPES, isVideoType, isImageType } from '@/lib'
import { requireLoginForWritableAction } from '@/lib/authNavigation'
import { UserAvatar } from '@/components'
import EmbeddedTweetDialog from './EmbeddedTweetDialog.vue'

interface HTMLInputEvent extends Event {
  target: HTMLInputElement & EventTarget
}
const { t } = useI18n();
const emit = defineEmits(['uploaded', 'hide'])
const props = defineProps<{
  editTweet?: Tweet
}>()
const route = useRoute()
const router = useRouter()
const tweetId = computed(() => route.params.tweetId as MimeiId | undefined)
const tweetTitle = ref()
const txtConent = ref()
const dropHere = ref()

// Every attachment of the draft in posting order: files still to upload and
// attachments already stored (an edited tweet's own, or CID links). One list
// lets the user drag any attachment to any position.
const draftAttachments = ref<(File | MimeiFileType)[]>([])
const isFile = (a: File | MimeiFileType): a is File => a instanceof File
const filesUpload = computed(() => draftAttachments.value.filter(isFile))
const mmFiles = computed(() => draftAttachments.value.filter((a): a is MimeiFileType => !isFile(a)))
// A completed attachment belongs to the draft even if saving the tweet fails.
// Key by the selected File so reordering preserves its uploaded reference.
const completedAttachments = new WeakMap<File, MimeiFileType>()
// Upload progress of each file, keyed by the File so it follows reordering.
const uploadProgress = reactive(new Map<File, number>())
// Stable v-for keys, so reordering moves tiles instead of rebuilding previews.
const attachmentKeys = new WeakMap<object, number>()
let nextAttachmentKey = 0
function attachmentKey(attachment: File | MimeiFileType): number {
  let key = attachmentKeys.get(attachment)
  if (key === undefined) {
    key = nextAttachmentKey++
    attachmentKeys.set(attachment, key)
  }
  return key
}
const draggedIndex = ref<number | null>(null)
const dragOverIndex = ref<number | null>(null)
const loading = ref(false)
const submitError = ref('')
// Names this composition for the whole time the editor is recovering from a
// failed submission: a retry after a lost response sends the same id, and the
// backend resolves the same tweet instead of creating a duplicate. Cleared on
// success so the next composition gets a fresh one.
const submitRequestId = ref<string | null>(null)
const selectFiles = ref()
const isPrivate = ref(false)
const downloadable = ref(true)  // whether the attachment is downloadable
const noResample = ref(false)   // whether to preserve original video quality
const progressiveVideo = ref(false)  // whether to store video as one progressive file instead of HLS
const isQuoting = ref(false)    // whether to also post as a quote tweet (comment mode only)
const showEditorOptions = ref(false)
const tweetStore = useTweetStore()
const tweet = ref<Tweet>()
const resolvedEditAuthor = ref<User>()
const author = computed(() =>
  resolvedEditAuthor.value
  || props.editTweet?.author
  || tweetStore.loginUser!
)
const showCidModal = ref(false);
const isEditing = computed(() => !!props.editTweet)
const canEmbedTweet = computed(() => isEditing.value || !tweetId.value)
const embeddedTweet = ref<Tweet | null>(null)
const showEmbedDialog = ref(false)
const embedChanged = computed(() =>
  (embeddedTweet.value?.mid ?? '') !== (props.editTweet?.originalTweetId ?? '')
  || (embeddedTweet.value?.authorId ?? '') !== (props.editTweet?.originalTweet?.authorId ?? props.editTweet?.originalAuthorId ?? '')
)

async function resolveEditAuthor(): Promise<User> {
  const loginUser = tweetStore.loginUser
  if (!loginUser) throw new Error(t('errors.notLoggedIn'))
  if (!props.editTweet || props.editTweet.authorId === loginUser.mid) {
    return loginUser
  }
  const targetAuthor = props.editTweet.author
    || await tweetStore.getUser(props.editTweet.authorId)
  if (!targetAuthor) {
    throw new Error(t('errors.resolveAuthor'))
  }
  resolvedEditAuthor.value = targetAuthor
  return targetAuthor
}

function displayAttachments(attachments: MimeiFileType[]): MimeiFileType[] {
  const mediaHost = author.value.writableHostIp || props.editTweet?.provider || author.value.providerIp
  const baseUrl = mediaHost ? `http://${mediaHost}` : window.location.origin
  return attachments.map(attachment => ({
    ...attachment,
    mid: tweetStore.getMediaUrl(attachmentReferenceId(attachment.mid), baseUrl),
    downloadable: downloadable.value,
  }))
}

const hasDraftContent = computed(() => {
  // Editing must remain submittable after removing the last attachment from
  // an attachment-only tweet; new tweets still require some draft content.
  if (isEditing.value) return true
  const hasText = (value: unknown) => typeof value === 'string' && value.trim().length > 0
  return hasText(tweetTitle.value)
    || hasText(txtConent.value)
    || draftAttachments.value.length > 0
    || embeddedTweet.value !== null
})

const MAX_UPLOAD_SIZE = 4 * 1024 * 1024 * 1024; // 4GB
const avatarRetry = ref(0)
async function onAvatarError() {
  if (avatarRetry.value >= 3) return
  await tweetStore.getUser(author.value.mid)
  avatarRetry.value++  // key change remounts the img, forcing browser to re-request the (possibly updated) URL
}

// Retry configuration for uploads
const UPLOAD_RETRY_CONFIG = {
  maxRetries: 3,
  initialDelay: 1000, // 1 second
  maxDelay: 10000, // 10 seconds
  backoffMultiplier: 2
}

// A submission id: random on every platform that offers it, timestamp-backed
// where it does not.
function newRequestId(): string {
  return crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

// Utility function to determine if an error is retryable
function isRetryableError(error: any): boolean {
  if (!error || error instanceof VideoFileReadError) return false;

  const errorMessage = error instanceof Error ? error.message : String(error);
  const retryablePatterns = [
    'timeout',
    'Connection request timeout',
    'Network error',
    'ECONNRESET',
    'ENOTFOUND',
    'ECONNREFUSED',
    'fetch failed',
    'Failed to fetch'
  ];

  return retryablePatterns.some(pattern =>
    errorMessage.toLowerCase().includes(pattern.toLowerCase())
  );
}

// Generic retry wrapper for upload functions
async function retryUpload<T>(
  uploadFn: () => Promise<T>,
  fileName: string,
  deadline?: UploadDeadline,
  config = UPLOAD_RETRY_CONFIG
): Promise<T> {
  let lastError: any;

  for (let attempt = 0; attempt <= config.maxRetries; attempt++) {
    try {
      deadline?.remaining();
      return await uploadFn();
    } catch (error) {
      deadline?.remaining();
      lastError = error;
      console.error(`[UPLOAD-RETRY] Attempt ${attempt + 1}/${config.maxRetries + 1} failed for ${fileName}:`, error);

      // Clear connection pool on connection timeout — pool may hold stale sockets.
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (errorMessage.includes('Connection request timeout')) {
        tweetStore.lapi.connectionPool.clearAll();
      }

      if (attempt >= config.maxRetries || !isRetryableError(error)) break;

      const delay = Math.min(
        config.initialDelay * Math.pow(config.backoffMultiplier, attempt),
        config.maxDelay
      );
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }

  throw lastError;
}

onMounted(async () => {
  if (props.editTweet) {
    tweet.value = props.editTweet
    tweetTitle.value = props.editTweet.title || ''
    txtConent.value = props.editTweet.content || ''
    draftAttachments.value = [...(props.editTweet.attachments || [])]
    downloadable.value = props.editTweet.downloadable ?? true
    isPrivate.value = props.editTweet.isPrivate ?? false
    embeddedTweet.value = props.editTweet.originalTweet ?? (props.editTweet.originalTweetId ? {
      mid: props.editTweet.originalTweetId,
      authorId: props.editTweet.originalAuthorId ?? '',
      author: null as unknown as User,
      timestamp: 0,
    } : null)
    // Most tweet surfaces already provide the author object. If they do not,
    // resolve it without delaying editor initialization; submit will retry and
    // surface an error if the target author remains unavailable.
    void resolveEditAuthor().catch(() => undefined)
  } else {
    tweet.value = {
      mid: 'dfdfd',
      authorId: author.value.mid,
      author: author.value,
      timestamp: Date.now(),
    }
  }
  document.addEventListener('paste', onSelect as EventListener)

  // Reloading /post restores account data without its session-only route/client.
  // Unlike feed/profile pages, the editor must initiate that ordinary user read.
  loading.value = true
  try {
    const user = await tweetStore.getUser(tweetStore.loginUser!.mid)
    if (!user) throw new Error(t('errors.noServer'))
  } catch (err) {
    submitError.value = err instanceof Error ? err.message : String(err)
  } finally {
    loading.value = false
  }
})

onUnmounted(() => {
  document.removeEventListener('paste', onSelect as EventListener)
})

// Upload files and store them as IPFS or Mimei type
async function uploadAttachedFiles(
  files: File[],
  uploadAuthor: User,
  postEnd?: number,
): Promise<PromiseSettledResult<MimeiFileType>[]> {
  const results: PromiseSettledResult<MimeiFileType>[] = [];

  // One post resolves its write route once: clearing an earlier write's route makes
  // the first upload resolve hostIds[0] fresh, and later files reuse that result.
  uploadAuthor.writableHostIp = null;

  for (const file of files) {
    try {
      const completed = completedAttachments.get(file);
      if (completed) {
        uploadProgress.set(file, 100);
        results.push({ status: 'fulfilled', value: completed });
        continue;
      }

      const deadline = postEnd === undefined ? undefined : new UploadDeadline(attachmentTimeoutMs(file.size), postEnd)
      const upload = () => uploadOneFile(file, uploadAuthor, deadline)
      const fi = await (deadline ? deadline.run(upload) : upload())
      completedAttachments.set(file, fi);
      results.push({ status: 'fulfilled', value: fi });

    } catch (error) {
      if (error instanceof UploadTimeoutError) throw error
      console.error(`Error uploading file ${file.name}:`, error);
      if (error instanceof VideoFileReadError) {
        results.push({ status: 'rejected', reason: error });
        continue;
      }
      
      // Provide more specific error messages
      const errorMessage = error instanceof Error ? error.message : t('common.operationFailed');
      let finalErrorMessage = errorMessage;
      
      if (errorMessage.includes('Network error')) {
        finalErrorMessage = t('editor.networkError', { name: file.name });
      } else if (errorMessage.includes('timeout')) {
        finalErrorMessage = t('editor.uploadTimeout', { name: file.name });
      } else if (errorMessage.includes('exceeds the maximum')) {
        finalErrorMessage = t('editor.fileTooLargeDetail', { name: file.name, error: errorMessage });
      } else if (errorMessage.includes('No CID returned')) {
        finalErrorMessage = t('editor.videoProcessingFailed', { name: file.name });
      }
      
      results.push({ status: 'rejected', reason: new Error(finalErrorMessage) });
    }
  }

  return results;
}

async function uploadOneFile(file: File, uploadAuthor: User, deadline?: UploadDeadline): Promise<MimeiFileType> {
  // Assign initial progress value
  uploadProgress.set(file, 0);

  const fileType = getMediaType(file.type, file.name);
  let processedFile = file;
  let cid: string = '';

  if (isImageType(fileType)) {
    cid = await retryUpload(() => uploadFileFromFile(file, uploadAuthor, deadline), file.name, deadline);

  } else if (isVideoType(fileType)) {
    uploadProgress.set(file, 5); // Show initial progress
    let backendVideoType: string = MEDIA_TYPES.VIDEO;
    let backendVideoSize: number | undefined;
    let backendVideoAspectRatio: number | undefined;

    if (uploadAuthor.cloudDrivePort) {
      try {
        const cloudDrivePort = String(uploadAuthor.cloudDrivePort);
        const rawWritableHost = uploadAuthor.writableHostIp || await tweetStore.resolveWritableHostIp(uploadAuthor);
        // Replace only the service port, preserving bracketed IPv6 hosts.
        const uploadUrl = new URL(`http://${rawWritableHost}`);
        uploadUrl.port = cloudDrivePort;
        const baseUrl = uploadUrl.origin;

        console.log(`[CLIENT-VIDEO-UPLOAD] editorRoute file="${file.name}" size=${(file.size / (1024 * 1024)).toFixed(2)}MB baseUrl=${baseUrl} cloudDrivePort=${cloudDrivePort} noResample=${noResample.value} progressive=${progressiveVideo.value}`);

        deadline?.remaining();
        const serviceAvailable = await checkServiceAvailability(baseUrl, deadline?.signal);
        if (!serviceAvailable) {
          throw new Error(`Backend service at ${baseUrl} is not available (health check failed)`);
        }

        console.log(`[CLIENT-VIDEO-UPLOAD] backend service available at ${baseUrl}; starting resumable video upload`);

        const videoResult = await retryUpload(
          () => uploadVideo(
            file,
            baseUrl,
            cloudDrivePort,
            (progress) => { uploadProgress.set(file, progress); },
            noResample.value,
            progressiveVideo.value,
            uploadAuthor.username,
            deadline
          ),
          file.name, deadline
        );

        if (!videoResult.cid || videoResult.cid.trim() === '') {
          throw new Error('Video upload failed: No CID returned from server');
        }

        cid = videoResult.cid;
        backendVideoType = videoResult.mediaType || MEDIA_TYPES.VIDEO;
        backendVideoSize = videoResult.size;
        backendVideoAspectRatio = videoResult.aspectRatio;
        uploadProgress.set(file, 100);
      } catch (error) {
        deadline?.remaining();
        if (error instanceof VideoFileReadError) throw error;
        // tus-server is optional. Its upload or conversion failure must not
        // prevent publishing the original video through the release app.
        console.warn('[CLIENT-VIDEO-UPLOAD] tus-server failed; uploading original video through IPFS:', error);
      }
    }

    if (!cid) {
      uploadProgress.set(file, 0);
      cid = await retryUpload(() => uploadFileFromFile(file, uploadAuthor, deadline), file.name, deadline);
    }

    // Store backend-selected metadata for the attachment object.
    (file as any).__backendVideoType = backendVideoType;
    (file as any).__backendVideoSize = backendVideoSize;
    (file as any).__backendVideoAspectRatio = backendVideoAspectRatio;

  } else {
    // Handle other file types with new upload_ipfs API (matches iOS)
    cid = await retryUpload(
      () => uploadFileFromFile(processedFile, uploadAuthor, deadline),
      file.name, deadline
    );
  }

  const aspectRatio = isVideoType(fileType) ? ((file as any).__backendVideoAspectRatio ?? await getVideoAspectRatio(file)) :
                     isImageType(fileType) ? await getImageAspectRatio(file) : null;

  return {
    mid: cid,
    type: isVideoType(fileType) ? ((file as any).__backendVideoType || MEDIA_TYPES.VIDEO) : fileType,
    size: isVideoType(fileType) ? ((file as any).__backendVideoSize ?? processedFile.size) : processedFile.size,
    fileName: file.name,
    timestamp: file.lastModified,
    aspectRatio: aspectRatio
  } as MimeiFileType;
}

async function onSubmit() {
  // The submit button keeps keyboard focus after a successful post. Ignore
  // repeated Enter presses once the draft is empty, and while a request is active.
  if (loading.value || !hasDraftContent.value) return

  if (!requireLoginForWritableAction(!!tweetStore.loginUser, router, route.fullPath)) {
    return
  }
  const loginUser = tweetStore.loginUser
  if (!loginUser) return

  // Base IP is providerIp in the avatar tooltip. Reject before starting uploads
  // so an account without a read route keeps its draft and gets a visible error.
  if (!loginUser.providerIp?.trim()) {
    submitError.value = t('errors.noServer')
    return
  }

  loading.value = true
  submitError.value = ''
  try {
    if (props.editTweet
      && props.editTweet.authorId !== loginUser.mid
      && loginUser.username !== 'admin') {
      throw new Error(t('errors.editUnauthorized'))
    }
    const postEnd = props.editTweet || tweetId.value ? undefined : postDeadline(filesUpload.value)
    const uploadAuthor = await resolveEditAuthor()
    if (filesUpload.value.length > 0) {
      const failed = (await uploadAttachedFiles(filesUpload.value, uploadAuthor, postEnd))
        .find(result => result.status === 'rejected')
      if (failed?.reason instanceof VideoFileReadError) {
        submitError.value = t('editor.videoFileReadFailed', { name: failed.reason.fileName })
        return
      }
      if (failed) {
        throw new Error(t('errors.attachmentsFailed'))
      }
    }

    // Every file is uploaded now; post attachments in the order the user arranged.
    const finalAttachments = draftAttachments.value.map(a =>
      isFile(a) ? completedAttachments.get(a)! : a)

    // The save APIs manage attachment retention with MMAddRef/MMDelRef.
    // MMAddRef pins each CID, so imported attachments need no separate pin call.

    if (props.editTweet) {
      const title = tweetTitle.value || ''
      const content = txtConent.value || ''
      // Feed attachments contain display URLs, while update_tweet and Mimei
      // references require the underlying CID/MID only.
      const attachmentReferences = finalAttachments.map(attachment => ({
        ...attachment,
        mid: attachmentReferenceId(attachment.mid),
      }))
      const result = await tweetStore.updateTweet(
        props.editTweet.mid,
        content,
        props.editTweet.authorId,
        attachmentReferences,
        {
          title, downloadable: downloadable.value, isPrivate: isPrivate.value,
          ...(embedChanged.value ? { embeddedTweet: embeddedTweet.value } : {}),
        },
      )
      if (!result) {
        throw new Error(t('errors.updateNoResponse'))
      }
      props.editTweet.title = title
      props.editTweet.content = content
      props.editTweet.attachments = displayAttachments(attachmentReferences)
      props.editTweet.downloadable = downloadable.value
      props.editTweet.isPrivate = isPrivate.value
      if (embedChanged.value) {
        props.editTweet.originalTweetId = embeddedTweet.value?.mid
        props.editTweet.originalAuthorId = embeddedTweet.value?.authorId
        props.editTweet.originalTweet = embeddedTweet.value
        if (!embeddedTweet.value) props.editTweet.parentTweetId = undefined
      }
      useAlertStore().success(t('tweet.updateSuccess'))
      emit('uploaded', result)
      emit('hide')
      return
    }

    if (!submitRequestId.value) submitRequestId.value = newRequestId()
    const tweet = {
      authorId: loginUser.mid,
      title: tweetTitle.value,
      content: txtConent.value,
      attachments: finalAttachments,
      isPrivate: isPrivate.value,
      downloadable: downloadable.value,
      clientRequestId: submitRequestId.value,
      timestamp: Date.now(),
      ...(canEmbedTweet.value && embeddedTweet.value ? {
        originalTweetId: embeddedTweet.value.mid,
        originalAuthorId: embeddedTweet.value.authorId,
      } : {}),
    }

    const targetTweetId = tweetId.value as MimeiId
    const result = await tweetStore.uploadTweet(tweet, targetTweetId, embeddedTweet.value ?? undefined, postEnd)
    if (!result) {
      throw new Error(t('errors.tweetNoResponse'))
    }

    useAlertStore().success(t('editor.tweetUploaded'))

    // Clear form only on success
    submitRequestId.value = null
    txtConent.value = null
    tweetTitle.value = null
    draftAttachments.value = []
    embeddedTweet.value = null

    // Fetch parent tweet once — used for both quote tweet and navigation
    let parentTweet = null
    if (targetTweetId) {
      try {
        parentTweet = await tweetStore.getTweet(targetTweetId)
      } catch (e) {
        console.warn('[TWEET-SUBMIT] Could not fetch parent tweet:', e)
      }
    }

    // If quoting, also publish as a standalone quote tweet
    if (targetTweetId && isQuoting.value && parentTweet) {
      try {
        // A quote tweet stands on its own and carries both references: it
        // quotes the target, and its body was written as a comment on it.
        const quoteTweet = {
          ...tweet,
          parentTweetId: targetTweetId,
          originalTweetId: targetTweetId,
          originalAuthorId: parentTweet.authorId,
          // The quote is a second object from the same composition; its own id
          // keeps it from colliding with the comment's.
          clientRequestId: tweet.clientRequestId + '-quote',
          timestamp: Date.now(),
        }
        await tweetStore.uploadTweet(quoteTweet, undefined, parentTweet)
      } catch (quoteError) {
        console.warn('[TWEET-SUBMIT] Quote tweet upload failed (comment still posted):', quoteError)
      }
    }

    if (targetTweetId) {
      const params: any = { tweetId: targetTweetId }
      if (parentTweet?.author) params.authorId = parentTweet.author.mid
      router.push({ name: 'TweetDetail', params })
    } else {
      emit('uploaded', result)
      emit('hide')
    }
  } catch (err) {
    console.error('onSubmit err:', err)
    // Keep submission failures with the draft instead of a toast that expires
    // while the editor is recovering or the user is reading the attachment.
    submitError.value = (err as any)?.isTimeout
      ? t('common.connectionTimeout')
      : err instanceof Error ? err.message : String(err)
    if ((err as any)?.isTimeout) return

    // Refresh loginUser: clear per-user cache and re-fetch, overwriting
    // _user and persisted login cache in place (never null them first).
    const mid = tweetStore.loginUser?.mid
    if (mid) {
      tweetStore.removeUser(mid)
      const freshUser = await tweetStore.getUser(mid, true)
      if (freshUser) {
        tweetStore._user = freshUser
        tweetStore.persistLoginUser(freshUser)
      }
    }
  } finally {
    loading.value = false
  }
}

// Upload a file via upload_ipfs (store helper handles writable-host resolution
// and chunking).
async function uploadFileFromFile(
  file: File,
  uploadAuthor: User,
  deadline?: UploadDeadline,
): Promise<string> {
  const cid = await tweetStore.uploadBlobToIpfs(
    uploadAuthor,
    file,
    (percent) => { uploadProgress.set(file, percent) },
    uploadAuthor.writableHostIp,
    deadline,
  )
  uploadProgress.set(file, 100)
  return cid
}

// Check if the cloud drive service is available at the specified URL
async function checkServiceAvailability(baseUrl: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort);
    const timeoutId = setTimeout(abort, 10000);

    const response = await fetch(`${baseUrl}/health`, {
      method: 'GET',
      signal: controller.signal,
      headers: { 'Accept': 'application/json' },
    }).catch(() => null);

    clearTimeout(timeoutId);
    signal?.removeEventListener("abort", abort);

    if (response?.ok) {
      const data = await response.json().catch(() => null);
      return data?.status === 'ok';
    }
    return false;
  } catch {
    return false;
  }
}

async function onSelect(e: Event) {
  let files: FileList | File[] | null | undefined =
    (e as HTMLInputEvent).target.files ||       // select input file
    (e as DragEvent).dataTransfer?.files        // drag and drop

  // Clipboard items can expose a named but empty File for OS-copied videos.
  // Prefer the browser's file list and keep item extraction as a fallback.
  if (!files?.length && e.type === 'paste') {
    const clipboard = (e as ClipboardEvent).clipboardData
    if (clipboard?.files?.length) {
      files = clipboard.files
    } else if (clipboard?.items?.length) {
      files = Array.from(clipboard.items)
        .filter(item => item.kind === 'file')
        .map(item => item.getAsFile())
        .filter((f): f is File => f !== null)
    }
  }

  if (files && files.length > 0) {
    // Prevent the browser from pasting the file as text/path into the textarea
    e.preventDefault()

    let totalSize = 0;
    filesUpload.value.forEach(f => totalSize += f.size);

    // Copied first: a drop's file list is emptied once this handler awaits.
    const picked = Array.from(files);
    // Let the picker fire change again when the user reattaches the same file.
    if (e.target instanceof HTMLInputElement && e.target.type === 'file') {
      e.target.value = '';
    }
    for (let i = 0; i < picked.length; i++) {
      let file = picked[i];

      if (file.size === 0) {
        useAlertStore().error(t('editor.emptyFile', { name: file.name }));
        continue;
      }

      // HEIC becomes JPEG here, so the preview, the size limit and the upload
      // all see the file that is posted.
      if (isHeicFile(file)) {
        try {
          file = await convertHeicToJpeg(file);
        } catch (error) {
          console.error(`[HEIC] Could not convert ${file.name}:`, error);
          useAlertStore().error(t('editor.heicConversionFailed', { name: file.name }));
          continue;
        }
      }

      totalSize += file.size;

      if (totalSize > MAX_UPLOAD_SIZE) {
        useAlertStore().error(t('editor.uploadSizeExceeds'));
        return; // Stop adding files
      }

      // Assign content if neither title nor content is set
      if (!isEditing.value && !tweetTitle.value && !txtConent.value) {
        txtConent.value = file.name.replace(/\.[^.]+$/, '');
      }

      // Remove duplication and add files to the upload list
      if (
        filesUpload.value.findIndex((e: File) => {
          return e.size === file.size && e.name === file.name
        }) === -1
      ) {
        draftAttachments.value.push(file)
      }
    }

    if (filesUpload.value.length > 0) {
      dropHere.value!.hidden = true;
    }
  }
  // No files — let the default paste behaviour handle text insertion into the textarea
}

function dragOver() {
  dropHere!.value!.hidden = false
}

function dragLeave(e: DragEvent) {
  const modalContent = (e.currentTarget as HTMLElement)
  const relatedTarget = e.relatedTarget as HTMLElement

  if (!modalContent.contains(relatedTarget)) {
    dropHere!.value!.hidden = true
  }
}

function removeAttachment(a: File | MimeiFileType) {
  if (isFile(a)) {
    completedAttachments.delete(a)
    uploadProgress.delete(a)
  }
  draftAttachments.value.splice(draftAttachments.value.indexOf(a), 1)
}

function goBack() {
  if (isEditing.value) {
    emit('hide')
    return
  }
  router.back()
}

function openUserPage() {
  tweetStore.addFollowing(author.value.mid)
  router.push(`/author/${author.value.mid}`)
}

const handleCids = (ids: MimeiFileType[]) => {
  ids = ids.map(file => ({ ...file, mid: file.mid.trim() }))
  if (isEditing.value) {
    const existingIds = new Set(mmFiles.value.map(file => file.mid))
    ids.forEach(file => {
      if (!existingIds.has(file.mid)) {
        existingIds.add(file.mid)
        draftAttachments.value.push(file)
      }
    })
  } else {
    // A new draft's links are replaced by each CID selection; its files stay.
    draftAttachments.value = [...filesUpload.value, ...ids];
  }
  showCidModal.value = false;
  if (ids.length > 0) {
    if (!isEditing.value && !tweetTitle.value && !txtConent.value) {
      txtConent.value = ids[0].fileName?.replace(/\.[^.]+$/, '') || '';
    }
  }
};
const cancelCidsModal = () => {
  showCidModal.value = false;
};
const openModal = () => {
  showCidModal.value = true;
}

// Drag and drop handlers for reordering files
function handleDragStart(index: number) {
  draggedIndex.value = index
}

function handleDragOver(e: DragEvent, index: number) {
  e.preventDefault()
  dragOverIndex.value = index
}

function handleDragLeave() {
  dragOverIndex.value = null
}

function handleDrop(e: DragEvent, dropIndex: number) {
  e.preventDefault()
  
  if (draggedIndex.value === null || draggedIndex.value === dropIndex) {
    draggedIndex.value = null
    dragOverIndex.value = null
    return
  }
  
  // The dragged attachment takes the drop target's position.
  const [dragged] = draftAttachments.value.splice(draggedIndex.value, 1)
  draftAttachments.value.splice(dropIndex, 0, dragged)
  
  // Reset drag state
  draggedIndex.value = null
  dragOverIndex.value = null
}

function handleDragEnd() {
  draggedIndex.value = null
  dragOverIndex.value = null
}
</script>

<template>
  <CidModal :isVisible="showCidModal" @save="handleCids" @cancel="cancelCidsModal" />
  <EmbeddedTweetDialog v-if="showEmbedDialog" :tweet="embeddedTweet" :edited-tweet-id="editTweet?.mid"
    @save="(selected) => { embeddedTweet = selected; showEmbedDialog = false }"
    @cancel="showEmbedDialog = false" />

  <div style='background-color:aliceblue;'>
      <div class='editor-header'>
        <UserAvatar :key='avatarRetry' :user='author' :alt="$t('media.userAvatar')" class='editor-avatar' @click='openUserPage' style='cursor:pointer' @error='onAvatarError' />
        <div class='editor-author' @click='openUserPage' style='cursor:pointer'>
          <div class='fw-bold'>{{ author.name }}</div>
          <div class='text-muted' style='font-size:0.85rem'>@{{ author.username }}</div>
        </div>
        <button class='cancel-btn' type='button' @click='goBack' :aria-label="$t('common.cancel')">
          <font-awesome-icon icon="circle-xmark" />
        </button>
      </div>
        <div class='editor-content' @dragover.prevent='dragOver' @dragleave='dragLeave' @drop.prevent='onSelect'>
        <div>
          <input type='text' :placeholder="$t('editor.titlePlaceholder')" v-model='tweetTitle' class='input-caption' />
        </div>
        <div class='input-container'>
          <textarea v-model='txtConent' :placeholder="$t('editor.contentPlaceholder')" class='input-textarea'></textarea>
          <div ref='dropHere' hidden class='drop-here'>
            <p>{{ $t('editor.dropHere') }}</p>
          </div>
        </div>
        <section v-if="canEmbedTweet && embeddedTweet" class="embedded-tweet-preview" :aria-label="$t('editor.embeddedTweet')">
          <div class="embedded-tweet-summary">
            <strong>{{ embeddedTweet.author?.name || embeddedTweet.author?.username || embeddedTweet.authorId }}</strong>
            <span>{{ embeddedTweet.title || embeddedTweet.content?.slice(0, 4096).replace(/<[^>]*>/g, '').slice(0, 240) || embeddedTweet.mid }}</span>
          </div>
          <button type="button" class="cancel-btn" :disabled="loading || !!editTweet?.quotedCommentAuthorId" @click="embeddedTweet = null"
            :aria-label="$t('editor.removeEmbed')" :title="$t(editTweet?.quotedCommentAuthorId ? 'editor.forwardedCommentEmbed' : 'editor.removeEmbed')">
            <font-awesome-icon icon="xmark" />
          </button>
        </section>
        <form @submit.prevent='onSubmit' enctype='multipart/form-data' class='form-container'>
          <input ref='selectFiles' @change='onSelect' type='file' hidden multiple />
          <div class='editor-toolbar'>
            <div class='toolbar-files'>
              <button
                class='toolbar-icon-button'
                type='button'
                @click.prevent='selectFiles.click()'
                :title="$t('editor.files')"
                :aria-label="$t('editor.files')"
              >
                <font-awesome-icon icon="paperclip" />
              </button>
              <button
                class='toolbar-link-button'
                type='button'
                @click.prevent='openModal'
                :title="$t('editor.link')"
                :aria-label="$t('editor.link')"
              >
                <font-awesome-icon icon="link" />
              </button>
              <button
                v-if="canEmbedTweet"
                class="toolbar-icon-button"
                type="button"
                :disabled="loading || !!editTweet?.quotedCommentAuthorId"
                @click="showEmbedDialog = true"
                :title="$t(editTweet?.quotedCommentAuthorId ? 'editor.forwardedCommentEmbed' : 'editor.embedTweet')"
                :aria-label="$t('editor.embedTweet')"
              >
                <span class="embed-card-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
                    stroke-linecap="round" stroke-linejoin="round">
                    <rect x="3" y="4" width="18" height="16" rx="2" />
                    <path d="M3 9h18" />
                  </svg>
                  <span class="embed-plus-badge">
                    <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8"
                      stroke-linecap="round">
                      <path d="M6 2v8M2 6h8" />
                    </svg>
                  </span>
                </span>
              </button>
              <button
                class='toolbar-icon-button toolbar-options-button'
                :class="{ 'is-open': showEditorOptions }"
                type='button'
                @click.prevent='showEditorOptions = !showEditorOptions'
                :title="$t('editor.options')"
                :aria-label="$t('editor.options')"
                :aria-expanded='showEditorOptions'
              >
                <font-awesome-icon icon="sliders" />
              </button>
            </div>
            <div class='toolbar-actions'>
              <button class='btn submit-button' type='submit' :disabled='loading || !hasDraftContent'>{{ submitError ? $t('editor.resubmit') : (isEditing ? $t('common.save') : $t('common.submit')) }}</button>
            </div>
            <div v-if='showEditorOptions' class='toolbar-options-panel'>
              <label class='toolbar-option' for='downloadable-checkbox'>
                <input type='checkbox' v-model='downloadable' id='downloadable-checkbox'>
                <span>{{ $t('editor.downloadable') }}</span>
              </label>
              <!-- Only a post can be private. A comment is kept by its parent's author, where its
                   writer's session does not count, so a private one would be hidden from everyone. -->
              <label v-if='isEditing || !tweetId' class='toolbar-option' for='private-checkbox'>
                <input type='checkbox' v-model='isPrivate' id='private-checkbox'>
                <span>{{ $t('editor.private') }}</span>
              </label>
              <label class='toolbar-option' for='noresample-checkbox' :title="$t('editor.preserveQualityTitle')">
                <input type='checkbox' v-model='noResample' id='noresample-checkbox'>
                <span>{{ $t('editor.preserveQuality') }}</span>
              </label>
              <label class='toolbar-option' for='progressive-checkbox' :title="$t('editor.progressiveVideoTitle')">
                <input type='checkbox' v-model='progressiveVideo' id='progressive-checkbox'>
                <span>{{ $t('editor.progressiveVideo') }}</span>
              </label>
              <label v-if='!isEditing && tweetId' class='toolbar-option' for='quoting-checkbox'>
                <input type='checkbox' v-model='isQuoting' id='quoting-checkbox'>
                <span>{{ $t('editor.quoteTweet') }}</span>
              </label>
            </div>
          </div>
          <p v-if='submitError' class='alert alert-danger submit-error' role='alert'>{{ submitError }}</p>
          <Loading :visible='loading' />
        </form>
      </div>
      <div v-show='draftAttachments.length > 0' class='preview-container'>
        <template v-for='(attachment, index) in draftAttachments' :key='attachmentKey(attachment)'>
          <Preview v-if='isFile(attachment)'
            @file-canceled='removeAttachment(attachment)'
            :src='attachment'
            :progress='uploadProgress.get(attachment)'
            :dragged="draggedIndex === index"
            :drag-over="dragOverIndex === index"
            @drag-start="handleDragStart(index)"
            @drag-over="handleDragOver($event, index)"
            @drag-leave="handleDragLeave"
            @drop="handleDrop($event, index)"
            @drag-end="handleDragEnd"
          ></Preview>
          <CidPreview v-else
            @link-removed='removeAttachment(attachment)'
            :media='attachment'
            :dragged="draggedIndex === index"
            :drag-over="dragOverIndex === index"
            @drag-start="handleDragStart(index)"
            @drag-over="handleDragOver($event, index)"
            @drag-leave="handleDragLeave"
            @drop="handleDrop($event, index)"
            @drag-end="handleDragEnd"
          />
        </template>
      </div>
    </div>
</template>

<style scoped>
.input-caption {
  border: 0px;
  width: 98%;
  margin: 8px 8px 8px 8px;
}

.editor-header {
  display: flex;
  align-items: center;
  padding: 8px 10px 4px;
}

.editor-avatar {
  width: 40px;
  height: 40px;
  border-radius: 50%;
  object-fit: cover;
  margin-right: 8px;
}

.editor-author {
  flex: 1;
}

.cancel-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  color: #495057;
  background: transparent;
  border: 1px solid #adb5bd;
  border-radius: 6px;
  padding: 0;
  margin-right: 6px;
  cursor: pointer;
  transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}

.cancel-btn:hover,
.cancel-btn:focus-visible {
  color: #212529;
  border-color: #6c757d;
  background: #f8f9fa;
}

.editor-content {
  width: 100%;
  position: relative;
  display: flex;
  flex-direction: column;
  border-radius: 10px;
  background-color: #ebf0f3;
  border: 1px solid #888;
  margin: 4px 0 0 0;
  flex-direction: column;
  flex: 1;
}

.input-container {
  flex: 1;
  margin-bottom: 10px;
  position: relative;
}

.input-textarea {
  margin: 2px;
  border: 1px solid lightgrey;
  width: calc(100% - 4px);
  height: 40vh;
  border-radius: 5px;
  box-sizing: border-box;
}

.drop-here {
  position: absolute;
  inset: 0;
  border: 2px dashed #888;
  border-radius: 5px;
  background: rgba(235, 240, 243, 0.92);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 10;
}

.preview-container {
  width: 100%;
  margin: 10px;
  left: 0;
  border: 0px solid lightgray;
  border-radius: 5px;
  margin-bottom: 6px;
  padding-top: 0px;
}

.form-container {
  display: flex;
  flex-direction: column;
  flex: 1;
}

.submit-error {
  margin: 0 10px 10px;
  overflow-wrap: anywhere;
}

.editor-toolbar {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr) 104px;
  align-items: center;
  column-gap: 12px;
  row-gap: 8px;
  margin: 10px;
}

.toolbar-files {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.toolbar-actions {
  grid-column: 3;
  display: flex;
  justify-content: flex-end;
  min-width: 0;
}

.toolbar-options-panel {
  grid-column: 1 / -1;
  display: grid;
  grid-template-columns: repeat(4, minmax(104px, max-content));
  align-items: center;
  gap: 8px 14px;
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid #c8d0d8;
  border-radius: 6px;
  background: #f8fbfd;
}

.toolbar-option {
  display: inline-grid;
  grid-template-columns: 16px minmax(0, max-content);
  align-items: center;
  gap: 6px;
  min-width: 0;
  margin: 0;
  color: #343a40;
  font-size: 0.9rem;
  line-height: 1.2;
  white-space: nowrap;
}

.toolbar-option input {
  width: 16px;
  height: 16px;
  margin: 0;
}

.toolbar-option span {
  overflow: hidden;
  text-overflow: ellipsis;
}

.btn {
  border-radius: 5px;
  border: 1px solid rgb(26, 25, 25);
  padding: 3px 10px;
}

.submit-button {
  width: 104px;
  min-height: 36px;
}

.submit-button:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.toolbar-icon-button,
.toolbar-link-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 36px;
  border: 1px solid #b8c2cc;
  border-radius: 6px;
  cursor: pointer;
  background: #fff;
  color: #2f3a45;
  transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}

.toolbar-icon-button {
  width: 38px;
  padding: 0;
  font-size: 16px;
}

.embed-card-icon {
  display: inline-flex;
  position: relative;
  align-items: center;
  width: 21px;
  height: 20px;
  background: inherit;
}

.embed-card-icon > svg {
  width: 21px;
  height: 21px;
}

.embed-plus-badge {
  position: absolute;
  right: -4px;
  bottom: -1px;
  display: inline-flex;
  width: 12px;
  height: 12px;
  border-radius: 3px;
  background: inherit;
}

.toolbar-link-button {
  width: 38px;
  padding: 0;
  border-color: #9ec5fe;
  background: #f0f7ff;
  color: #0d6efd;
}

.toolbar-icon-button:hover,
.toolbar-icon-button:focus-visible {
  border-color: #6c757d;
  background: #f8f9fa;
}

.toolbar-link-button:hover,
.toolbar-link-button:focus-visible {
  border-color: #0d6efd;
  background: #e7f1ff;
}

.toolbar-options-button.is-open {
  border-color: #198754;
  background: #e9f7ef;
  color: #146c43;
}

@media (max-width: 760px) {
  .editor-toolbar {
    grid-template-columns: max-content minmax(0, 1fr) 104px;
    align-items: start;
  }

  .toolbar-options-panel {
    grid-template-columns: repeat(2, minmax(104px, 1fr));
  }
}

@media (max-width: 520px) {
  .editor-toolbar {
    grid-template-columns: minmax(0, 1fr) 104px;
  }

  .toolbar-files {
    flex-wrap: wrap;
    grid-column: 1;
    grid-row: 1;
  }

  .toolbar-actions {
    grid-column: 2;
    grid-row: 1;
  }

  .toolbar-options-panel {
    grid-column: 1 / -1;
    grid-row: 2;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

.embedded-tweet-preview {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 0 8px 8px;
  padding: 10px;
  border: 1px solid #c5ced8;
  border-radius: 8px;
  background: #e8f4f4;
}
.embedded-tweet-summary { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.embedded-tweet-summary span {
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  white-space: pre-line;
}
</style>
